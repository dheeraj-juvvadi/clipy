import { convertFileSrc } from "@tauri-apps/api/core";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "use-intl";
import { ClipyWordmark } from "../components/ClipyWordmark";
import { Icon } from "../components/recorder/ui";
import { followSystemLook } from "../lib/recorderLook";
import { isWindows } from "../lib/platform";
import {
  findTranscriptMatches,
  groupTranscriptLines,
  type TranscriptSearchMatch,
} from "../lib/transcriptLines";
import {
  MOMENT_BACK_GRACE_MS,
  clampSeekMs,
  findAdjacentMomentMs,
  resolveViewerShortcut,
} from "../lib/viewerShortcuts";
import {
  onLocalRecordingRenamed,
  onLocalRecordingProgress,
  readLocalRecording,
  renameLocalRecording,
  revealLocalRecordingFile,
  updateOpenLocalArec,
  type LocalRecordingDto,
} from "../lib/bridge";

function clock(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

function recordedOn(ms: number, locale: string): string {
  if (!ms) return "";
  return new Date(ms).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
}

interface IndexedMatch {
  matchIndex: number;
  start: number;
  end: number;
}

function renderHighlightedText(
  text: string,
  lineMatches: readonly IndexedMatch[] | undefined,
  activeMatchIndex: number
): ReactNode {
  if (!lineMatches || lineMatches.length === 0) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;

  for (const match of lineMatches) {
    if (match.start > cursor) {
      parts.push(text.slice(cursor, match.start));
    }
    const isCurrent = match.matchIndex === activeMatchIndex;
    parts.push(
      <mark
        key={`${match.matchIndex}-${match.start}`}
        className={
          isCurrent
            ? "rounded bg-[#f59e0b] px-0.5 text-[#111827]"
            : "rounded bg-[#fde68a] px-0.5 text-[#111827]"
        }
      >
        {text.slice(match.start, match.end)}
      </mark>
    );
    cursor = match.end;
  }

  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return parts;
}

/**
 * The AREC viewer: a local recording read straight from its folder. Video
 * on top, the moments and transcript beside it, every timestamp seeks.
 * Read-only on purpose; editing stays on the web app.
 */
export default function Viewer() {
  const t = useTranslations("desktop.viewer");
  const locale = useLocale();
  const params = useMemo(() => new URLSearchParams(window.location.hash.split("?")[1] ?? ""), []);
  const id = useMemo(() => params.get("id") ?? "", [params]);
  // Set only when Clipy opened this window itself, so the offer to stop
  // doing that appears exactly where the behaviour was just experienced.
  const openedAutomatically = useMemo(() => params.get("auto") === "1", [params]);
  const [recording, setRecording] = useState<LocalRecordingDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [position, setPosition] = useState(0);
  const [copied, setCopied] = useState(false);
  const [transcriptCopied, setTranscriptCopied] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [autoOpen, setAutoOpen] = useState<"on" | "turningOff" | "off" | "dismissed">("on");
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [savingRename, setSavingRename] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const transcriptContainerRef = useRef<HTMLDivElement | null>(null);
  const lineButtonRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const pauseAutoScrollUntilRef = useRef<number>(0);

  const PAUSE_DURATION_MS = 3500;

  useEffect(() => followSystemLook(), []);

  const handleUserScrollIntent = useCallback(() => {
    pauseAutoScrollUntilRef.current = Date.now() + PAUSE_DURATION_MS;
  }, []);

  const shortcutsWrapRef = useRef<HTMLDivElement | null>(null);
  const shortcutsButtonRef = useRef<HTMLButtonElement | null>(null);
  // Apple's on-device recognizer hands back one segment per word, so the raw
  // list reads as a column of single words. Fold them into lines for display;
  // the AREC on disk keeps every word.
  const lines = useMemo(() => groupTranscriptLines(recording?.segments ?? []), [recording?.segments]);
  const activeLine = useMemo(() => lines.findIndex((line) => position >= line.startMs && position < line.endMs), [lines, position]);
  const momentTimestamps = useMemo(
    () => (recording?.frames ?? []).map((frame) => frame.timestampMs),
    [recording?.frames],
  );
  const hasSearch = searchQuery.trim().length > 0;
  const searchMatches = useMemo<TranscriptSearchMatch[]>(
    () => findTranscriptMatches(lines, searchQuery),
    [lines, searchQuery]
  );
  const matchesByLine = useMemo(() => {
    const grouped = new Map<number, IndexedMatch[]>();
    for (let i = 0; i < searchMatches.length; i++) {
      const m = searchMatches[i];
      const bucket = grouped.get(m.lineIndex);
      const entry: IndexedMatch = { matchIndex: i, start: m.start, end: m.end };
      if (bucket) bucket.push(entry);
      else grouped.set(m.lineIndex, [entry]);
    }
    return grouped;
  }, [searchMatches]);
  const currentMatchIndex =
    searchMatches.length === 0 ? -1 : Math.min(activeMatchIndex, searchMatches.length - 1);

  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    setRenaming(false);
    setRenameError(null);
    const load = () => {
      readLocalRecording(id)
        .then((value) => {
          if (disposed) return;
          setRecording(value);
          setError(null);
          // One poll at a time: a progress event can call load while a poll is pending.
          window.clearTimeout(timer);
          if (value.stage !== "ready" && value.stage !== "failed") timer = window.setTimeout(load, 3000);
        })
        .catch((err) => {
          if (!disposed) setError(String(err));
        });
    };
    load();
    let unlistenRenamed: (() => void) | undefined;
    void onLocalRecordingRenamed((payload) => {
      if (!disposed && payload.id === id) {
        setRecording((prev) => (prev ? { ...prev, title: payload.title } : prev));
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else unlistenRenamed = fn;
      })
      .catch(() => {});
    // Polling stops at "ready" or "failed", and reopening this recording only
    // focuses this window, so a Retry would otherwise never reach it.
    const unlistenProgress = onLocalRecordingProgress((status) => {
      if (!disposed && status.id === id) load();
    });
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      unlistenRenamed?.();
      void unlistenProgress.then((stop) => stop()).catch(() => {});
    };
  }, [id]);

  // Reset auto-scroll cooldown and search when switching recordings.
  useEffect(() => {
    pauseAutoScrollUntilRef.current = 0;
    setSearchQuery("");
    setActiveMatchIndex(0);
  }, [id]);

  // Reset to the first match whenever the search query changes.
  useEffect(() => {
    setActiveMatchIndex(0);
  }, [searchQuery]);

  const scrollLineIntoView = useCallback((lineIndex: number) => {
    const container = transcriptContainerRef.current;
    const lineEl = lineButtonRefs.current.get(lineIndex);
    if (!container || !lineEl) return;

    const containerRect = container.getBoundingClientRect();
    const lineRect = lineEl.getBoundingClientRect();
    const isOutOfView =
      lineRect.top < containerRect.top || lineRect.bottom > containerRect.bottom;

    if (!isOutOfView) return;

    const prefersReducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    lineEl.scrollIntoView({
      behavior: prefersReducedMotion ? "auto" : "smooth",
      block: "nearest",
    });
  }, []);

  // Auto-scroll the active transcript line into view during playback.
  useEffect(() => {
    if (activeLine < 0) return;
    if (Date.now() < pauseAutoScrollUntilRef.current) return;
    scrollLineIntoView(activeLine);
  }, [activeLine, scrollLineIntoView]);

  // Scroll the highlighted match into view as the user searches or steps through matches.
  useEffect(() => {
    if (currentMatchIndex < 0) return;
    const target = searchMatches[currentMatchIndex];
    if (!target) return;
    handleUserScrollIntent();
    scrollLineIntoView(target.lineIndex);
  }, [currentMatchIndex, searchMatches, handleUserScrollIntent, scrollLineIntoView]);

  const seek = (ms: number) => {
    const video = videoRef.current;
    if (!video) return;
    video.currentTime = ms / 1000;
    setPosition(ms);
    void video.play().catch(() => {});
  };

  useEffect(() => {
    if (!recording) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const command = resolveViewerShortcut(e, { helpOpen: shortcutsOpen });
      if (!command) return;

      if (command.type === "closeHelp") {
        e.preventDefault();
        setShortcutsOpen(false);
        shortcutsButtonRef.current?.focus();
        return;
      }

      if (command.type === "toggleHelp") {
        e.preventDefault();
        setShortcutsOpen((open) => !open);
        return;
      }

      const video = videoRef.current;
      if (!video) return;

      if (command.type === "togglePlay") {
        e.preventDefault();
        if (video.paused || video.ended) {
          void video.play().catch(() => {});
        } else {
          video.pause();
        }
        return;
      }

      if (command.type === "seekRelative") {
        e.preventDefault();
        const durationMs =
          Number.isFinite(video.duration) && video.duration > 0 ? video.duration * 1000 : recording.durationMs;
        const nextMs = clampSeekMs(video.currentTime * 1000 + command.deltaMs, durationMs);
        video.currentTime = nextMs / 1000;
        setPosition(nextMs);
        return;
      }

      if (command.type === "seekMoment") {
        e.preventDefault();
        const graceMs = video.paused ? 0 : MOMENT_BACK_GRACE_MS;
        const nextMs = findAdjacentMomentMs(momentTimestamps, video.currentTime * 1000, command.direction, graceMs);
        if (nextMs === null) return;
        video.currentTime = nextMs / 1000;
        setPosition(nextMs);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [recording, momentTimestamps, shortcutsOpen]);

  useEffect(() => {
    if (!shortcutsOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (shortcutsWrapRef.current && e.target instanceof Node && !shortcutsWrapRef.current.contains(e.target)) {
        setShortcutsOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [shortcutsOpen]);
  const stepMatch = (delta: 1 | -1) => {
    if (searchMatches.length === 0) return;
    const base = currentMatchIndex < 0 ? 0 : currentMatchIndex;
    const nextIndex = (base + delta + searchMatches.length) % searchMatches.length;
    setActiveMatchIndex(nextIndex);
    seek(searchMatches[nextIndex].startMs);
  };

  const copyPath = async () => {
    if (!recording) return;
    await writeText(recording.arecPath);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  // One line per transcript line, with its timestamp, as shown in the list.
  const copyTranscript = async () => {
    if (lines.length === 0) return;
    await writeText(lines.map((line) => `[${clock(line.startMs)}] ${line.text}`).join("\n"));
    setTranscriptCopied(true);
    window.setTimeout(() => setTranscriptCopied(false), 1500);
  };

  const stopOpening = async () => {
    setAutoOpen("turningOff");
    try {
      await updateOpenLocalArec(false);
      setAutoOpen("off");
    } catch {
      // A preference that did not save must not claim it did.
      setAutoOpen("on");
    }
  };

  const startRename = () => {
    if (!recording) return;
    setRenameError(null);
    setRenameDraft(recording.title ?? "");
    setRenaming(true);
  };

  const cancelRename = () => {
    setRenaming(false);
    setRenameError(null);
  };

  const submitRename = async () => {
    if (!recording || savingRename) return;
    setSavingRename(true);
    setRenameError(null);
    try {
      const nextTitle = await renameLocalRecording(recording.id, renameDraft);
      setRecording((prev) => (prev ? { ...prev, title: nextTitle } : prev));
      setRenaming(false);
    } catch (err) {
      setRenameError(String(err));
    } finally {
      setSavingRename(false);
    }
  };

  if (error) {
    return (
      <main className="flex h-screen items-center justify-center bg-surface px-8 text-center text-ink-text">
        <div>
          <p className="text-[18px] font-semibold">{isWindows ? t("notOnPC") : t("notOnMac")}</p>
          <p className="mt-2 text-[14px] text-ink-secondary">{error}</p>
        </div>
      </main>
    );
  }
  if (!recording) {
    return (
      <main className="flex h-screen flex-col items-center justify-center gap-3 bg-surface text-ink-secondary" role="status" aria-live="polite">
        <span className="clipy-boot-spinner" aria-hidden="true" />
        <span className="text-[13px] font-medium">{t("loading")}</span>
      </main>
    );
  }

  const shortcutRows = [
    { label: t("shortcuts.playPause"), keys: [t("shortcuts.keys.space")] },
    { label: t("shortcuts.skip5s"), keys: ["←", "→"] },
    { label: t("shortcuts.moments"), keys: ["[", "]"] },
    { label: t("shortcuts.seekFocused"), keys: [t("shortcuts.keys.enter")] },
    { label: t("shortcuts.toggleHelp"), keys: ["?"] },
  ];

  const canRename = recording.stage === "ready" || recording.stage === "failed";
  const hasTitle = Boolean(recording.title);
  const dateText = recordedOn(recording.recordedAtMs, locale);
  const displayTitle = recording.title || (dateText ? t("recordedFrom", { date: dateText }) : t("untitled"));
  const finished = recording.stage === "ready" || recording.stage === "failed";

  return (
    <main className="flex h-screen flex-col overflow-hidden bg-surface text-ink-text">
      <header className="flex items-center gap-4 border-b border-subtle px-6 py-3">
        <ClipyWordmark size={22} />
        <div className="min-w-0 flex-1">
          {renaming ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void submitRename();
              }}
              className="flex flex-wrap items-center gap-2"
            >
              <input
                type="text"
                autoFocus
                value={renameDraft}
                disabled={savingRename}
                aria-label={t("renameLabel")}
                placeholder={t("renamePlaceholder")}
                onChange={(e) => setRenameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    cancelRename();
                  }
                }}
                className="min-w-[200px] max-w-sm flex-1 rounded-lg border border-strong bg-row px-2.5 py-1 text-[14px] font-semibold text-ink-text placeholder:text-ink-muted focus:outline-none focus:ring-2 focus:ring-flash-500/50"
              />
              <button
                type="submit"
                disabled={savingRename}
                className="rounded-full bg-flash-500 px-3 py-1 text-[12px] font-semibold text-white hover:bg-flash-600 disabled:opacity-50"
              >
                {t("save")}
              </button>
              <button
                type="button"
                disabled={savingRename}
                onClick={cancelRename}
                className="rounded-full bg-row px-3 py-1 text-[12px] font-semibold text-ink-secondary hover:bg-row-hover disabled:opacity-50"
              >
                {t("cancel")}
              </button>
              {renameError && <p role="alert" className="w-full text-[12px] text-flash-600">{renameError}</p>}
            </form>
          ) : (
            <div className="flex min-w-0 items-center gap-2">
              <p className="truncate text-[15px] font-semibold" title={displayTitle}>{displayTitle}</p>
              {canRename && (
                <button
                  type="button"
                  onClick={startRename}
                  aria-label={t("rename")}
                  title={t("rename")}
                  className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[12px] font-medium text-ink-secondary hover:bg-row hover:text-ink-text"
                >
                  <Icon name="edit" size={13} />
                  <span>{t("rename")}</span>
                </button>
              )}
            </div>
          )}
          <p className="text-[12px] text-ink-secondary">
            {clock(recording.durationMs)}
            {hasTitle && dateText ? ` · ${dateText}` : ""}
            {recording.clickCount > 0 ? ` · ${t("clicks", { count: recording.clickCount })}` : ""}
            {` · ${isWindows ? t("onThisPC") : t("onThisMac")}`}
          </p>
        </div>
        {recording.stage !== "ready" && (
          <span className="rounded-full bg-note px-3 py-1 text-[12px] font-medium text-note-ink">
            {recording.stage === "failed" ? t("processingFailed") : t("preparing")}
          </span>
        )}
        <button type="button" onClick={() => void copyPath()} className="rounded-full bg-row px-4 py-2 text-[13px] font-semibold hover:bg-row-hover">
          {copied ? t("copied") : t("copyArecPath")}
        </button>
        <button
          type="button"
          onClick={() => void revealLocalRecordingFile(recording.arecPath).catch(() => {})}
          className="rounded-full bg-row px-4 py-2 text-[13px] font-semibold hover:bg-row-hover"
        >
          {isWindows ? t("showInExplorer") : t("showInFinder")}
        </button>
        <div ref={shortcutsWrapRef} className="relative">
          <button
            ref={shortcutsButtonRef}
            type="button"
            onClick={() => setShortcutsOpen((open) => !open)}
            aria-label={t("shortcuts.buttonLabel")}
            aria-expanded={shortcutsOpen}
            aria-haspopup="dialog"
            title={t("shortcuts.buttonLabel")}
            className="flex h-9 w-9 items-center justify-center rounded-full bg-row text-[14px] font-bold hover:bg-row-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sheet-link"
          >
            ?
          </button>
          {shortcutsOpen && (
            <div
              role="dialog"
              aria-label={t("shortcuts.title")}
              className="absolute right-0 top-full z-30 mt-2 w-72 rounded-xl border border-subtle bg-surface p-3.5 shadow-pop animate-pop-in"
            >
              <p className="pb-2 text-[12px] font-bold uppercase tracking-wide text-ink-secondary">
                {t("shortcuts.title")}
              </p>
              <ul className="space-y-2 text-[13px]">
                {shortcutRows.map((row) => (
                  <li key={row.label} className="flex items-center justify-between gap-3">
                    <span className="text-ink-text">{row.label}</span>
                    <span className="flex shrink-0 items-center gap-1">
                      {row.keys.map((keycap) => (
                        <kbd
                          key={keycap}
                          className="rounded-sm border border-subtle bg-row px-1.5 py-0.5 font-sans text-[11px] font-semibold text-ink-text"
                        >
                          {keycap}
                        </kbd>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </header>

      {openedAutomatically && autoOpen !== "dismissed" && (
        <div className="flex items-center gap-3 border-b border-subtle bg-note px-6 py-2 text-[12px] text-note-ink">
          <p className="min-w-0 flex-1">
            {autoOpen === "off"
              ? t("autoOff")
              : t("autoOpened")}
          </p>
          {autoOpen === "off" ? (
            <button
              type="button"
              onClick={() => setAutoOpen("dismissed")}
              className="shrink-0 rounded-full px-3 py-1 font-semibold hover:bg-note-hover"
            >
              {t("gotIt")}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void stopOpening()}
              disabled={autoOpen === "turningOff"}
              className="shrink-0 rounded-full px-3 py-1 font-semibold hover:bg-note-hover disabled:opacity-50"
            >
              {t("dontOpen")}
            </button>
          )}
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        <section className="flex min-w-0 flex-1 flex-col bg-[#0a0d16] p-6">
          <video
            ref={videoRef}
            src={convertFileSrc(recording.videoPath)}
            controls
            playsInline
            onTimeUpdate={(e) => setPosition(e.currentTarget.currentTime * 1000)}
            className="h-full w-full rounded-xl bg-black object-contain"
          />
        </section>

        <aside
          ref={transcriptContainerRef}
          onWheel={handleUserScrollIntent}
          onTouchMove={handleUserScrollIntent}
          onPointerDown={handleUserScrollIntent}
          onKeyDown={(e) => {
            if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(e.key)) {
              handleUserScrollIntent();
            }
          }}
          className="flex w-[380px] shrink-0 flex-col overflow-y-auto border-l border-subtle"
        >
          {recording.frames.length > 0 && (
            <div className="border-b border-subtle px-5 py-4">
              <h2 className="pb-3 text-[13px] font-bold uppercase tracking-wide text-ink-secondary">{t("keyMoments")}</h2>
              <div className="space-y-3">
                {recording.frames.map((frame) => (
                  <button
                    key={`${frame.timestampMs}-${frame.path}`}
                    type="button"
                    data-viewer-seek="true"
                    onClick={() => seek(frame.timestampMs)}
                    className="flex w-full gap-3 rounded-xl p-1.5 text-left transition-colors hover:bg-row focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sheet-link"
                  >
                    <img src={convertFileSrc(frame.path)} alt="" className="h-14 w-24 shrink-0 rounded-lg bg-row object-cover" />
                    <span className="min-w-0">
                      <span className="block text-[12px] font-semibold text-sheet-link">{clock(frame.timestampMs)}</span>
                      <span className="line-clamp-2 text-[13px] leading-snug text-ink-text">{frame.reason}</span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="px-5 py-4">
            <div className="flex items-center justify-between pb-3">
              <h2 className="text-[13px] font-bold uppercase tracking-wide text-ink-secondary">{t("transcript")}</h2>
              {lines.length > 0 && (
                <button
                  type="button"
                  onClick={() => void copyTranscript().catch(() => {})}
                  className="rounded-full bg-row px-3 py-1 text-[12px] font-semibold hover:bg-row-hover"
                >
                  {transcriptCopied ? t("copied") : t("copyTranscript")}
                </button>
              )}
            </div>
            {lines.length === 0 ? (
              <p className="whitespace-pre-line text-[13px] text-ink-secondary">
                {finished
                  ? recording.transcriptGaps.join("\n") || t(recording.stage === "failed" ? "processingFailed" : "noSpeech")
                  : t("transcribing")}
              </p>
            ) : (
              <>
                <div className="mb-3 flex items-center gap-1.5 rounded-lg border border-subtle bg-row/60 px-2.5 py-1.5 focus-within:border-sheet-link">
                  <input
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        stepMatch(e.shiftKey ? -1 : 1);
                      } else if (e.key === "Escape" && searchQuery) {
                        e.preventDefault();
                        setSearchQuery("");
                      }
                    }}
                    placeholder={t("searchPlaceholder")}
                    aria-label={t("searchLabel")}
                    className="min-w-0 flex-1 bg-transparent text-[13px] text-ink-text placeholder:text-ink-secondary focus:outline-none"
                  />
                  {hasSearch && (
                    <span
                      aria-live="polite"
                      className="shrink-0 text-[12px] tabular-nums text-ink-secondary"
                    >
                      {searchMatches.length > 0
                        ? t("searchCount", {
                            current: currentMatchIndex + 1,
                            total: searchMatches.length,
                          })
                        : t("searchNoMatches")}
                    </span>
                  )}
                  {hasSearch && (
                    <>
                      <button
                        type="button"
                        onClick={() => stepMatch(-1)}
                        disabled={searchMatches.length === 0}
                        aria-label={t("previousMatch")}
                        title={t("previousMatch")}
                        className="rounded px-1.5 py-0.5 text-[12px] text-ink-secondary hover:bg-row-hover disabled:opacity-40"
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        onClick={() => stepMatch(1)}
                        disabled={searchMatches.length === 0}
                        aria-label={t("nextMatch")}
                        title={t("nextMatch")}
                        className="rounded px-1.5 py-0.5 text-[12px] text-ink-secondary hover:bg-row-hover disabled:opacity-40"
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        onClick={() => setSearchQuery("")}
                        aria-label={t("clearSearch")}
                        title={t("clearSearch")}
                        className="rounded px-1.5 py-0.5 text-[12px] text-ink-secondary hover:bg-row-hover"
                      >
                        ×
                      </button>
                    </>
                  )}
                </div>
                <div className="space-y-1">
                  {lines.map((line, index) => (
                    <button
                      key={`${line.startMs}-${index}`}
                      ref={(el) => {
                        if (el) lineButtonRefs.current.set(index, el);
                        else lineButtonRefs.current.delete(index);
                      }}
                      type="button"
                      data-viewer-seek="true"
                      onClick={() => seek(line.startMs)}
                      className={`flex w-full gap-3 rounded-lg px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sheet-link ${
                        index === activeLine ? "bg-sheet-link-soft" : "hover:bg-row"
                      }`}
                    >
                      <span className="w-11 shrink-0 pt-px text-[12px] font-semibold tabular-nums text-sheet-link">{clock(line.startMs)}</span>
                      <span className="text-[13px] leading-snug text-ink-text">
                        {renderHighlightedText(line.text, matchesByLine.get(index), currentMatchIndex)}
                      </span>
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        </aside>
      </div>
    </main>
  );
}
