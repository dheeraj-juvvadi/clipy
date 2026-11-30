import { useEffect, useState } from "react";
import {
  closeLearnedToast,
  getLearnedToast,
  onLearnedToastShow,
  undoLearnedWords,
  type LearnedToastDto,
} from "../lib/bridge";
import { Icon } from "../components/recorder/ui";
import { useDesktopT } from "../lib/messages";

/**
 * The corner pop-up shown when "Learn from my edits" adds words to the
 * dictionary (`learned_toast.rs`): which words, and Undo. It never takes
 * focus, and Rust hides it 10 s after it appears unless the pointer is over
 * it.
 */
export default function LearnedToast() {
  const t = useDesktopT();
  const [toast, setToast] = useState<LearnedToastDto | null>(null);
  const [undone, setUndone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    // A reused window gets the event; a new one reads the current words once
    // its page has loaded.
    void onLearnedToastShow((next) => {
      setToast(next);
      setUndone(false);
      setError(null);
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    getLearnedToast()
      .then((current) => {
        if (active && current) setToast(current);
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  if (!toast) return <main className="h-full w-full bg-transparent" />;

  const undo = () => {
    setUndone(true);
    setError(null);
    // Rust closes the pop-up; "Undone" shows for the moment before it does.
    window.setTimeout(() => {
      undoLearnedWords(toast.id).catch((err) => {
        setUndone(false);
        setError(String(err));
      });
    }, 300);
  };

  return (
    <main className="flex h-full w-full bg-transparent p-1.5">
      <div
        role="status"
        aria-label={t("learnedToast.title")}
        className="relative flex min-h-0 w-full flex-col overflow-hidden rounded-[16px] bg-surface text-ink-text shadow-pop"
        style={{ boxShadow: "inset 0 0 0 1px rgba(255,77,41,0.28), 0 10px 30px -10px rgba(10,13,22,0.35)" }}
      >
        <div aria-hidden className="h-1 w-full flex-shrink-0 bg-gradient-flash" />
        <div className="flex flex-shrink-0 items-start gap-2 px-3 pt-2.5">
          <span className="mt-px flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-flash-50 text-flash-500">
            <Icon name="check" size={15} />
          </span>
          <p className="min-w-0 flex-1 pt-0.5 text-[13px] font-bold leading-tight">
            {undone ? t("learnedToast.undone") : t("learnedToast.title")}
          </p>
          <button
            type="button"
            onClick={() => void closeLearnedToast().catch(() => {})}
            aria-label={t("learnedToast.close")}
            title={t("learnedToast.close")}
            className="-mr-1 -mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-ink-secondary transition-colors hover:bg-row hover:text-ink-text"
          >
            <Icon name="close" size={15} />
          </button>
        </div>
        <ul className={`mx-3 mt-2 space-y-1 rounded-xl bg-flash-50/60 px-2.5 py-2 ${undone ? "opacity-50" : ""}`}>
          {toast.words.map((item) => (
            <li key={`${item.word}\u001f${item.soundsLike ?? ""}`} className="truncate text-[12.5px] leading-snug">
              <span className={`font-semibold ${undone ? "line-through" : ""}`}>{item.word}</span>
              {item.soundsLike && (
                <span className="text-ink-secondary"> {t("learnedToast.replaces", { spelling: item.soundsLike })}</span>
              )}
            </li>
          ))}
          {toast.more > 0 && (
            <li className="text-[12px] text-ink-secondary">{t("learnedToast.more", { count: toast.more })}</li>
          )}
        </ul>
        <div className="mt-auto flex flex-shrink-0 items-center gap-2 px-3 py-2.5">
          <span className="min-w-0 flex-1 truncate text-[11px] text-ink-muted">
            {error ?? (undone ? t("learnedToast.undoneNote") : t("learnedToast.where"))}
          </span>
          <button
            type="button"
            onClick={undo}
            disabled={undone}
            className="flex h-8 shrink-0 items-center gap-1.5 rounded-xl border border-strong bg-surface px-3.5 text-[13px] font-semibold text-ink-text transition-colors hover:border-flash-400/60 hover:text-flash-600 disabled:opacity-60"
          >
            {t("learnedToast.undo")}
          </button>
        </div>
      </div>
    </main>
  );
}
