import { describe, expect, it } from "vitest";
import { toSrt, toVtt } from "../src/index.js";
import { subtitleTime } from "../src/subtitles.js";

const two = [
  { startMs: 0, endMs: 1500, text: "Hello there." },
  { startMs: 2000, endMs: 4250, text: "This button breaks." },
];

describe("subtitleTime", () => {
  it("pads every field and picks the separator", () => {
    expect(subtitleTime(0, ",")).toBe("00:00:00,000");
    expect(subtitleTime(7, ".")).toBe("00:00:00.007");
    expect(subtitleTime(61_050, ",")).toBe("00:01:01,050");
    expect(subtitleTime(3_599_999, ".")).toBe("00:59:59.999");
  });

  it("counts hours past one, and past 99", () => {
    expect(subtitleTime(3_600_000, ",")).toBe("01:00:00,000");
    expect(subtitleTime(2 * 3_600_000 + 3 * 60_000 + 4_005, ",")).toBe("02:03:04,005");
    expect(subtitleTime(100 * 3_600_000, ".")).toBe("100:00:00.000");
  });

  it("rounds to whole ms and never goes below zero", () => {
    expect(subtitleTime(1499.6, ",")).toBe("00:00:01,500");
    expect(subtitleTime(-20, ",")).toBe("00:00:00,000");
    expect(subtitleTime(Number.NaN, ",")).toBe("00:00:00,000");
  });
});

describe("toSrt", () => {
  it("numbers cues from 1 with HH:MM:SS,mmm times", () => {
    expect(toSrt(two)).toBe(
      "1\n00:00:00,000 --> 00:00:01,500\nHello there.\n\n" + "2\n00:00:02,000 --> 00:00:04,250\nThis button breaks.\n",
    );
  });

  it("is empty for no segments", () => {
    expect(toSrt([])).toBe("");
  });

  it("handles multi-hour recordings", () => {
    expect(toSrt([{ startMs: 3 * 3_600_000 + 5, endMs: 3 * 3_600_000 + 2_000, text: "Late." }])).toBe(
      "1\n03:00:00,005 --> 03:00:02,000\nLate.\n",
    );
  });

  it("skips blank segments without leaving a hole in the numbering", () => {
    expect(toSrt([{ startMs: 0, endMs: 100, text: "  " }, ...two]).split("\n").filter((l) => /^\d+$/.test(l))).toEqual(["1", "2"]);
  });

  it("puts cues in time order and never ends before it starts", () => {
    const out = toSrt([
      { startMs: 5000, endMs: 4000, text: "B" },
      { startMs: 1000, endMs: 2000, text: "A" },
    ]);
    expect(out).toBe("1\n00:00:01,000 --> 00:00:02,000\nA\n\n2\n00:00:05,000 --> 00:00:05,000\nB\n");
  });

  it("reads a negative or missing time as 0", () => {
    expect(toSrt([{ startMs: -200, endMs: Number.NaN, text: "Hi" }])).toBe("1\n00:00:00,000 --> 00:00:00,000\nHi\n");
  });

  it("keeps a cue in one block when the text has line breaks", () => {
    expect(toSrt([{ startMs: 0, endMs: 1000, text: "one\r\n\r\ntwo\n\n\nthree" }])).toBe("1\n00:00:00,000 --> 00:00:01,000\none\ntwo\nthree\n");
  });

  it("skips a cue whose start is NaN or Infinity, and reads a non-finite end as the start", () => {
    const out = toSrt([
      { startMs: Number.NaN, endMs: 1000, text: "no start" },
      { startMs: Number.POSITIVE_INFINITY, endMs: Number.POSITIVE_INFINITY, text: "never" },
      { startMs: Number.NEGATIVE_INFINITY, endMs: 500, text: "before time" },
      { startMs: 3000, endMs: Number.POSITIVE_INFINITY, text: "open end" },
      { startMs: 1000, endMs: 2000, text: "A" },
    ]);
    expect(out).toBe("1\n00:00:01,000 --> 00:00:02,000\nA\n\n2\n00:00:03,000 --> 00:00:03,000\nopen end\n");
  });

  it("turns lone CR and CRLF into LF, so no blank line ends a cue early", () => {
    const out = toSrt([
      { startMs: 0, endMs: 1000, text: "one\rtwo\r\rthree\r\n \r\nfour\r" },
      { startMs: 1000, endMs: 2000, text: "\r\n\r" },
    ]);
    expect(out).toBe("1\n00:00:00,000 --> 00:00:01,000\none\ntwo\nthree\nfour\n");
    expect(out).not.toContain("\r");
  });
});

describe("toVtt", () => {
  it("starts with WEBVTT and uses HH:MM:SS.mmm times", () => {
    expect(toVtt(two)).toBe(
      "WEBVTT\n\n" + "00:00:00.000 --> 00:00:01.500\nHello there.\n\n" + "00:00:02.000 --> 00:00:04.250\nThis button breaks.\n",
    );
  });

  it("is only the header for no segments", () => {
    expect(toVtt([])).toBe("WEBVTT\n");
  });

  it("handles multi-hour recordings and pads milliseconds", () => {
    expect(toVtt([{ startMs: 10 * 3_600_000 + 9, endMs: 10 * 3_600_000 + 90, text: "x" }])).toBe("WEBVTT\n\n10:00:00.009 --> 10:00:00.090\nx\n");
  });

  it("skips a cue whose start is NaN or Infinity", () => {
    expect(
      toVtt([
        { startMs: Number.POSITIVE_INFINITY, endMs: 1000, text: "never" },
        { startMs: Number.NaN, endMs: Number.NaN, text: "no time" },
      ]),
    ).toBe("WEBVTT\n");
    expect(toVtt([{ startMs: 250, endMs: Number.NaN, text: "x" }])).toBe("WEBVTT\n\n00:00:00.250 --> 00:00:00.250\nx\n");
  });

  it("turns lone CR and CRLF into LF, so no blank line ends a cue early", () => {
    const out = toVtt([{ startMs: 0, endMs: 1000, text: "a\r\rb\r\n\r\nc" }]);
    expect(out).toBe("WEBVTT\n\n00:00:00.000 --> 00:00:01.000\na\nb\nc\n");
    expect(out).not.toContain("\r");
  });

  it("escapes markup and the cue arrow so speech stays plain text", () => {
    expect(toVtt([{ startMs: 0, endMs: 1000, text: "a <b> & c --> d" }])).toBe("WEBVTT\n\n00:00:00.000 --> 00:00:01.000\na &lt;b&gt; &amp; c --&gt; d\n");
  });
});
