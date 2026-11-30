import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import {
  cancelTalkKeyCapture,
  captureTalkKey,
  getRecorderShortcuts,
  getTalkSettings,
  setRecorderShortcut,
  setTalkSettings,
  type RecorderShortcutAction,
  type RecorderShortcutDto,
  type TalkKey,
  type TalkKind,
  type TalkSettingsDto,
} from "../../lib/bridge";
import { formatHotkey, hotkeyKeycaps as keycaps } from "../../lib/hotkey";
import { Icon, Switch } from "./ui";

/** Rows in order; label and hint are `desktop.shortcuts.rows.<action>`. */
const ROWS: RecorderShortcutAction[] = [
  "screenshot_area",
  "screenshot_display",
  "annotation",
  "pause",
  "mic",
  "camera",
  "clipboard_history",
];

const NAMED_TALK_KEYS = ["option", "right_option", "control", "right_control", "fn", "right_shift"] as const;
type NamedTalkKey = (typeof NAMED_TALK_KEYS)[number];
/** The keys Windows names in words (`talk.keysWindows`); the Mac uses symbols. */
const WINDOWS_TALK_KEYS = ["control", "right_control", "right_shift"] as const;
type WindowsTalkKey = (typeof WINDOWS_TALK_KEYS)[number];

/** Keycaps for a talk key: one key, held or pressed twice. Names from `talk.keys`. */
function talkKeycaps(key: TalkKey, name: (key: NamedTalkKey) => string): string[] {
  if (key === "off") return [];
  return [(NAMED_TALK_KEYS as readonly string[]).includes(key) ? name(key as NamedTalkKey) : key.toUpperCase()];
}

function hotkeyFromEvent(e: KeyboardEvent): string | null {
  if (["Meta", "Control", "Alt", "Shift"].includes(e.key)) return null;
  const parts: string[] = [];
  if (e.metaKey) parts.push("Meta");
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (parts.length === 0) return null;
  parts.push(e.code);
  return parts.join("+");
}

/**
 * A configured key the backend reports as not live. An empty hotkey is off,
 * not broken. Clipboard history is left alone while its switch is off or
 * still loading: `registered: false` there means the shortcut is dormant.
 */
function unavailableShortcut(
  action: RecorderShortcutAction,
  row: RecorderShortcutDto | undefined,
  clipboardHistoryEnabled: boolean | null,
): boolean {
  if (!row?.hotkey || row.registered) return false;
  if (action === "clipboard_history" && clipboardHistoryEnabled !== true) return false;
  return true;
}

/**
 * Shortcut rows: label, keycaps, a clear ×. Click the field and press
 * the keys. The start/stop hotkey lives in the same list and reuses the
 * existing update path; the screenshot keys and recording actions go through
 * `set_recorder_shortcut`. A configured key that is not actually live shows
 * a warning under its field.
 */
export function ShortcutsEditor({
  stopHotkey,
  onStopHotkeyChange,
  onChange,
  clipboardHistoryEnabled,
}: {
  stopHotkey: string;
  onStopHotkeyChange: (hotkey: string) => Promise<void>;
  /** Called with the fresh rows after any change. */
  onChange?: (rows: RecorderShortcutDto[]) => void;
  /**
   * Clipboard history's own switch. `null` while that preference is still
   * loading.
   */
  clipboardHistoryEnabled: boolean | null;
}) {
  const t = useTranslations("desktop.shortcuts");
  const tTalk = useTranslations("desktop.settings.talk");
  const tShortcuts = useTranslations("desktop.local.preferences.shortcuts");
  const id = useId();
  const fields = useRef<Partial<Record<RecorderShortcutAction | "stop" | TalkKind, HTMLButtonElement | null>>>({});
  const [rows, setRows] = useState<RecorderShortcutDto[]>([]);
  const [listening, setListening] = useState<RecorderShortcutAction | "stop" | TalkKind | null>(null);
  const listeningTalk = listening === "show" || listening === "dictate";
  const [talk, setTalk] = useState<TalkSettingsDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Drops a slower response once a newer read has started, so a focus
  // recheck cannot paint status from before the latest edit.
  const requestSeq = useRef(0);

  const refresh = useCallback((reportError = true) => {
    const seq = ++requestSeq.current;
    getRecorderShortcuts()
      .then((next) => {
        if (seq !== requestSeq.current) return;
        setRows(next);
        onChange?.(next);
      })
      .catch((err) => {
        if (seq !== requestSeq.current || !reportError) return;
        setError(String(err));
      });
  }, [onChange]);
  useEffect(() => {
    refresh();
  }, [refresh]);
  // Another app can take a key while this window is in the background.
  // Recheck when it comes back. A failed recheck leaves the list and any
  // edit error as they are.
  useEffect(() => {
    const onFocus = () => refresh(false);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  const refreshTalk = useCallback(() => {
    getTalkSettings()
      .then(setTalk)
      .catch(() => setTalk(null));
  }, []);
  useEffect(refreshTalk, [refreshTalk]);
  // The Fn setting can change in System Settings while this is open.
  useEffect(() => {
    window.addEventListener("focus", refreshTalk);
    return () => window.removeEventListener("focus", refreshTalk);
  }, [refreshTalk]);

  const talkChanged = refreshTalk;

  // The talk keys are read by the app itself, so Fn and left or right
  // modifiers can be told apart; the page only shows that it is listening.
  const recordTalkKey = useCallback(
    async (kind: TalkKind) => {
      setError(null);
      setListening(kind);
      try {
        await captureTalkKey(kind);
      } catch (err) {
        setError(String(err));
      } finally {
        // A newer field may have taken over; leave it listening.
        setListening((current) => (current === kind ? null : current));
        talkChanged();
      }
    },
    [talkChanged],
  );

  // Leaving a talk field (another field, another tab, closing Settings)
  // stops the native capture, so a later key press elsewhere is not saved.
  useEffect(() => {
    if (!listeningTalk) return;
    return () => {
      void cancelTalkKeyCapture();
    };
  }, [listeningTalk]);

  const clearTalkKey = useCallback(
    async (kind: TalkKind) => {
      setError(null);
      try {
        await setTalkSettings(kind === "show" ? { key: "off" } : { dictateKey: "off" });
      } catch (err) {
        setError(String(err));
      } finally {
        talkChanged();
      }
    },
    [talkChanged],
  );

  // Pause Music, Spotify or TV while a talk take runs. Off by default.
  const savePauseMedia = useCallback(
    async (pauseMedia: boolean) => {
      setError(null);
      try {
        await setTalkSettings({ pauseMedia });
      } catch (err) {
        setError(String(err));
      } finally {
        talkChanged();
      }
    },
    [talkChanged],
  );

  const commit = useCallback(
    async (target: RecorderShortcutAction | "stop", hotkey: string) => {
      setBusy(true);
      setError(null);
      try {
        if (target === "stop") {
          if (!hotkey) throw new Error(t("stopNeedsKey"));
          await onStopHotkeyChange(hotkey);
        } else {
          await setRecorderShortcut(target, hotkey);
        }
        refresh();
      } catch (err) {
        setError(String(err));
      } finally {
        setBusy(false);
        setListening(null);
      }
    },
    [onStopHotkeyChange, refresh, t],
  );

  useEffect(() => {
    if (!listening || listening === "show" || listening === "dictate" || busy) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        setListening(null);
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setListening(null);
        return;
      }
      if ((e.key === "Backspace" || e.key === "Delete") && listening !== "stop") {
        void commit(listening, "");
        return;
      }
      const hotkey = hotkeyFromEvent(e);
      if (hotkey) void commit(listening, hotkey);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [listening, busy, commit]);

  const keyField = ({
    target,
    caps,
    name,
    hotkey,
    onCapture,
    onCancel,
    onClear,
    pressText,
    describedBy,
  }: {
    target: RecorderShortcutAction | "stop" | TalkKind;
    caps: string[];
    name: string;
    hotkey: string;
    onCapture: () => void;
    onCancel: () => void;
    onClear?: () => void;
    pressText: string;
    /** Extra description, such as a warning under the row. */
    describedBy?: string;
  }) => {
    const active = listening === target;
    const hintId = `${id}-${target}-hint`;
    const listeningId = `${id}-listening`;
    return (
      <div
        className={`flex h-11 w-full items-center gap-2 rounded-xl border bg-surface px-2.5 transition-colors ${
          active ? "border-flash-500 ring-2 ring-flash-500/25" : "border-subtle"
        }`}
      >
        <button
          type="button"
          ref={(node) => { fields.current[target] = node; }}
          aria-disabled={busy || undefined}
          aria-describedby={[hintId, active ? listeningId : null, describedBy].filter(Boolean).join(" ")}
          onBlur={() => { if (active) onCancel(); }}
          onKeyDown={(event) => {
            if (!active || event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            onCancel();
          }}
          onClick={() => { if (!busy) onCapture(); }}
          aria-label={hotkey ? t("fieldLabelSet", { name, hotkey }) : t("fieldLabel", { name })}
          className="flex h-full min-w-0 flex-1 items-center rounded-lg text-left"
        >
          {active ? (
            <span id={listeningId} role="status" className="text-[12px] text-ink-secondary">{pressText}</span>
          ) : caps.length === 0 ? (
            <span className="text-[12px] text-ink-secondary">{t("clickToSet")}</span>
          ) : (
            <span className="flex items-center gap-1">
              {caps.map((cap, i) => (
                <kbd
                  key={`${cap}-${i}`}
                  className="inline-flex h-7 min-w-[26px] items-center justify-center whitespace-nowrap rounded-md border border-strong bg-row px-1.5 font-sans text-[12px] font-semibold text-ink-text"
                >
                  {cap}
                </kbd>
              ))}
            </span>
          )}
        </button>
        {onClear && caps.length > 0 && !active && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              fields.current[target]?.focus();
              onClear();
            }}
            aria-label={tShortcuts("clearLabel", { label: name })}
            title={t("clear")}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-ink-text text-canvas hover:bg-ink-text/80"
          >
            <Icon name="close" size={12} />
          </button>
        )}
      </div>
    );
  };

  const field = (target: RecorderShortcutAction | "stop", name: string, hotkey: string, describedBy?: string) =>
    keyField({
      target,
      caps: keycaps(hotkey),
      name,
      hotkey: hotkey ? formatHotkey(hotkey) : "",
      onCapture: () => setListening(listening === target ? null : target),
      onCancel: () => setListening((current) => current === target ? null : current),
      onClear: target === "stop" || !hotkey ? undefined : () => void commit(target, ""),
      pressText: t("pressKeys"),
      describedBy,
    });

  return (
    <div>
      <Row id={`${id}-stop`} label={t("startStop")} hint={t("worksAnywhere")}>
        {field("stop", t("stopName"), stopHotkey)}
      </Row>
      {talk?.supported &&
        (talk.showSupported ? (["show", "dictate"] as const) : (["dictate"] as const)).map((kind) => {
          const key = kind === "show" ? talk.key : talk.dictateKey;
          const name = kind === "show" ? t("talk.label") : t("talk.dictateLabel");
          const caps = talkKeycaps(key, (k) =>
            talk.platform === "windows" && (WINDOWS_TALK_KEYS as readonly string[]).includes(k)
              ? t(`talk.keysWindows.${k as WindowsTalkKey}`)
              : t(`talk.keys.${k}`),
          );
          return (
            <Row key={kind} id={`${id}-${kind}`} label={name} hint={kind === "show" ? t("talk.hint") : t("talk.dictateHint")}>
              {keyField({
                target: kind,
                caps,
                name,
                hotkey: caps.join(" "),
                // Only one native capture runs at a time: a click while the
                // other talk field listens just stops that one.
                onCapture: () => (listeningTalk ? void cancelTalkKeyCapture() : void recordTalkKey(kind)),
                onCancel: () => void cancelTalkKeyCapture(),
                onClear: () => void clearTalkKey(kind),
                pressText: t("talk.press"),
              })}
            </Row>
          );
        })}
      {talk?.supported && (
        <p className="px-5 pb-2 text-[12px] leading-snug text-ink-secondary">
          {talk.platform === "windows" ? t("talk.howToWindows") : t("talk.howTo")}
        </p>
      )}
      {/* Only when they apply: macOS's own use of Fn, and its dictation
          shortcut on a double Control press. */}
      {talk?.supported &&
        [talk.key, talk.dictateKey].includes("fn") &&
        talk.fnUsage !== "nothing" && (
          <p className="px-5 pb-2 text-[12px] leading-snug text-flash-600">{tTalk("fnClash")}</p>
        )}
      {talk?.supported && talk.platform === "mac" && [talk.key, talk.dictateKey].includes("control") && (
        <p className="px-5 pb-2 text-[12px] leading-snug text-ink-secondary">{tTalk("controlHint")}</p>
      )}
      {talk?.supported && talk.pauseMediaSupported && (
        <div className={`flex items-center gap-3 px-5 py-2 ${talk.key === "off" && talk.dictateKey === "off" ? "opacity-50" : ""}`}>
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-semibold leading-tight text-ink-text">{tTalk("pauseMedia.title")}</div>
            <div className="text-[11px] leading-snug text-ink-secondary">{tTalk("pauseMedia.subtitle")}</div>
          </div>
          <Switch
            checked={talk.pauseMedia}
            disabled={talk.key === "off" && talk.dictateKey === "off"}
            onChange={(on) => void savePauseMedia(on)}
            label={tTalk("pauseMedia.title")}
          />
        </div>
      )}
      {ROWS.map((action) => {
        const current = rows.find((r) => r.action === action);
        // Hidden while that field is listening: the warning describes the
        // key that is saved, and the field is asking for a new one.
        const unavailable =
          listening !== action && unavailableShortcut(action, current, clipboardHistoryEnabled);
        const warningId = `${id}-${action}-unavailable`;
        return (
          <Row
            key={action}
            id={`${id}-${action}`}
            label={t(`rows.${action}.label`)}
            hint={t(`rows.${action}.hint`)}
            warning={
              unavailable ? (
                <p id={warningId} role="status" className="text-[11px] leading-snug text-flash-600">
                  {t("unavailable")}
                </p>
              ) : null
            }
          >
            {field(action, t(`rows.${action}.label`), current?.hotkey ?? "", unavailable ? warningId : undefined)}
          </Row>
        );
      })}
      {error && <p role="alert" className="px-5 pb-2 text-[12px] text-flash-600">{error}</p>}
    </div>
  );
}

function Row({
  id,
  label,
  hint,
  children,
  warning,
}: {
  id: string;
  label: string;
  hint: string;
  children: React.ReactNode;
  warning?: React.ReactNode;
}) {
  return (
    <div className="grid grid-cols-[96px_minmax(0,1fr)] items-center gap-x-3 px-5 py-2">
      <div>
        <div className="text-[14px] font-semibold leading-tight text-ink-text">{label}</div>
        <div id={`${id}-hint`} className="text-[11px] leading-snug text-ink-secondary">{hint}</div>
      </div>
      <div className="min-w-0">{children}</div>
      {warning && <div className="col-start-2 min-w-0 pt-1">{warning}</div>}
    </div>
  );
}
