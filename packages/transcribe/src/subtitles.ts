/**
 * Standard subtitle files from transcript segments, for video players and
 * editors next to the AREC. Pure string formatting: nothing is read, written
 * or sent anywhere.
 */
import type { TranscriptSegment } from "./types.js";

/** Whole, non-negative ms; anything else is 0. */
function wholeMs(v: number): number {
  return Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0;
}

/** `HH:MM:SS<sep>mmm`. Hours grow past two digits on very long recordings. */
export function subtitleTime(ms: number, sep: "," | "."): string {
  const total = wholeMs(ms);
  const h = Math.floor(total / 3_600_000);
  const m = Math.floor(total / 60_000) % 60;
  const s = Math.floor(total / 1000) % 60;
  const pad = (n: number, width: number) => String(n).padStart(width, "0");
  return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)}${sep}${pad(total % 1000, 3)}`;
}

interface Cue {
  startMs: number;
  endMs: number;
  text: string;
}

/**
 * Segments with text, in time order, each ending no earlier than it starts.
 * A segment whose start is not a finite number (NaN, Infinity) has no place
 * on the timeline and is skipped; an end that is not finite reads as the
 * start. Line breaks (\r\n, \r, \n) become \n, and a blank line ends a cue
 * in both formats, so blank lines inside the text are dropped.
 */
function cues(segments: TranscriptSegment[]): Cue[] {
  return segments
    .filter((s) => Number.isFinite(s.startMs))
    .map((s) => ({
      startMs: wholeMs(s.startMs),
      endMs: wholeMs(s.endMs),
      text: s.text
        .split(/\r\n|\r|\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .join("\n"),
    }))
    .filter((c) => c.text)
    .sort((a, b) => a.startMs - b.startMs)
    .map((c) => ({ ...c, endMs: Math.max(c.endMs, c.startMs) }));
}

/** SubRip (`.srt`): 1-based cue numbers, `HH:MM:SS,mmm` times. Empty input gives "". */
export function toSrt(segments: TranscriptSegment[]): string {
  return cues(segments)
    .map((c, i) => `${i + 1}\n${subtitleTime(c.startMs, ",")} --> ${subtitleTime(c.endMs, ",")}\n${c.text}\n`)
    .join("\n");
}

/** Cue text is markup in WebVTT; escape it so speech stays plain text and cannot end the cue. */
function vttText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** WebVTT (`.vtt`): the `WEBVTT` header, then cues with `HH:MM:SS.mmm` times. */
export function toVtt(segments: TranscriptSegment[]): string {
  const body = cues(segments)
    .map((c) => `${subtitleTime(c.startMs, ".")} --> ${subtitleTime(c.endMs, ".")}\n${vttText(c.text)}\n`)
    .join("\n");
  return body ? `WEBVTT\n\n${body}` : "WEBVTT\n";
}
