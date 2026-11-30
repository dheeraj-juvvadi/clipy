import { useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import {
  getDictationPillState,
  onDictationPillLevel,
  onDictationPillState,
  type DictationPillState,
} from "../lib/bridge";

/** Relative height of each bar at full level: tallest in the middle. */
const BAR_SHAPE = [0.38, 0.56, 0.78, 0.94, 1, 0.94, 0.78, 0.56, 0.38];
const BAR_MIN = 4;
const BAR_MAX = 22;

/**
 * The floating pill a dictation shows (Dictate key, `dictation.rs`): live
 * microphone bars while the key is held, three pulsing dots between the
 * release and the paste. The window ignores the mouse and never takes focus;
 * it only ever receives a state and a level.
 */
export default function DictationPill() {
  const t = useTranslations("desktop.dictationPill");
  const [state, setState] = useState<DictationPillState | null>("listening");
  const target = useRef(0);
  const bars = useRef<Array<HTMLSpanElement | null>>([]);

  useEffect(() => {
    let disposed = false;
    let receivedEvent = false;
    const unlisteners: Array<() => void> = [];
    void onDictationPillState((next) => {
      receivedEvent = true;
      if (!disposed) setState(next);
      if (next !== "listening") target.current = 0;
    }).then(async (off) => {
      if (disposed) return off();
      unlisteners.push(off);
      const initial = await getDictationPillState().catch(() => null);
      if (!disposed && !receivedEvent && initial) setState(initial);
    });
    void onDictationPillLevel((level) => {
      target.current = Math.max(0, Math.min(1, level));
    }).then((off) => {
      if (disposed) off();
      else unlisteners.push(off);
    });
    return () => {
      disposed = true;
      unlisteners.forEach((off) => off());
    };
  }, []);

  // Bars are driven outside React: ~30 levels a second would otherwise
  // re-render the tree on every one. The shown level rises fast and falls
  // slowly, like a meter, and each bar wobbles a little so speech reads as
  // speech rather than one block moving up and down.
  useEffect(() => {
    if (state !== "listening") return;
    let shown = 0;
    let frame = 0;
    const tick = (now: number) => {
      const goal = Math.sqrt(target.current);
      shown += (goal - shown) * (goal > shown ? 0.5 : 0.12);
      bars.current.forEach((bar, i) => {
        if (!bar) return;
        const wobble = 0.82 + 0.18 * Math.sin(now / 140 + i * 1.7);
        const height = BAR_MIN + (BAR_MAX - BAR_MIN) * shown * BAR_SHAPE[i] * wobble;
        bar.style.height = `${height.toFixed(1)}px`;
      });
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [state]);

  return (
    <main className="pointer-events-none flex h-full w-full items-center justify-center bg-transparent">
      {state && (
        <div
          className="dictation-pill"
          data-state={state}
          role="status"
          aria-live="polite"
          aria-label={state === "listening" ? t("listening") : t("working")}
        >
          <span className="dictation-pill-dot" aria-hidden />
          {state === "listening" ? (
            <span className="dictation-pill-bars" aria-hidden>
              {BAR_SHAPE.map((_, i) => (
                <span
                  key={i}
                  ref={(el) => {
                    bars.current[i] = el;
                  }}
                  className="dictation-pill-bar"
                  style={{ height: BAR_MIN }}
                />
              ))}
            </span>
          ) : (
            <span className="dictation-pill-working" aria-hidden>
              <span />
              <span />
              <span />
            </span>
          )}
        </div>
      )}
    </main>
  );
}
