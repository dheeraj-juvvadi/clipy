import { useEffect, useState } from "react";
import {
  closePasteFallback,
  copyPasteFallback,
  getPasteFallback,
  onPasteFallbackShow,
  type PasteFallbackDto,
} from "../lib/bridge";
import { Icon } from "../components/recorder/ui";
import { useDesktopT } from "../lib/messages";

/**
 * The corner pop-up shown when a Talk take's paste may not have landed
 * (`paste_fallback.rs`): the words, a Copy button and a close button. It
 * never takes focus, and Rust hides it 10 s after it appears unless the
 * pointer is over it.
 */
export default function PasteFallback() {
  const t = useDesktopT();
  const [fallback, setFallback] = useState<PasteFallbackDto | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    // A window reused for the next take gets the event; a new one reads the
    // current text once its page has loaded.
    void onPasteFallbackShow((next) => {
      setFallback(next);
      setCopied(false);
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    getPasteFallback()
      .then((current) => {
        if (active && current) setFallback(current);
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  if (!fallback) return <main className="h-full w-full bg-transparent" />;

  const copy = () => {
    setCopied(true);
    // Rust closes the pop-up; the tick shows for the moment before it does.
    window.setTimeout(() => {
      copyPasteFallback().catch(() => setCopied(false));
    }, 350);
  };

  return (
    <main className="flex h-full w-full bg-transparent p-1.5">
      <div
        role="dialog"
        aria-label={t(`pasteFallback.title.${fallback.kind}`)}
        className="relative flex min-h-0 w-full flex-col overflow-hidden rounded-[16px] bg-surface text-ink-text shadow-pop"
        style={{ boxShadow: "inset 0 0 0 1px rgba(255,77,41,0.28), 0 10px 30px -10px rgba(10,13,22,0.35)" }}
      >
        <div aria-hidden className="h-1 w-full flex-shrink-0 bg-gradient-flash" />
        <div className="flex flex-shrink-0 items-start gap-2 px-3 pt-2.5">
          <span className="mt-px flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-flash-50 text-flash-500">
            <Icon name="mic" size={15} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-[13px] font-bold leading-tight">{t(`pasteFallback.title.${fallback.kind}`)}</p>
            <p className="mt-0.5 text-[11.5px] leading-snug text-ink-secondary">
              {t(`pasteFallback.reasons.${fallback.reason}`)}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void closePasteFallback().catch(() => {})}
            aria-label={t("pasteFallback.close")}
            title={t("pasteFallback.close")}
            className="-mr-1 -mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-ink-secondary transition-colors hover:bg-row hover:text-ink-text"
          >
            <Icon name="close" size={15} />
          </button>
        </div>
        <div className="clipy-scroll mx-3 mt-2 rounded-xl bg-flash-50/60 px-2.5 py-2">
          <p className="select-text whitespace-pre-wrap text-[12.5px] leading-snug text-ink-text [overflow-wrap:anywhere]">
            {fallback.text}
          </p>
        </div>
        <div className="flex flex-shrink-0 items-center gap-2 px-3 py-2.5">
          <span className="min-w-0 flex-1 truncate text-[11px] text-ink-muted">{t("pasteFallback.saved")}</span>
          <button
            type="button"
            onClick={copy}
            className={`flex h-8 shrink-0 items-center gap-1.5 rounded-xl px-3.5 text-[13px] font-semibold text-white transition-colors ${
              copied ? "bg-status-ok" : "bg-flash-500 hover:bg-flash-600"
            }`}
          >
            <Icon name={copied ? "check" : "copy"} size={15} />
            {copied ? t("pasteFallback.copied") : t("pasteFallback.copy")}
          </button>
        </div>
      </div>
    </main>
  );
}
