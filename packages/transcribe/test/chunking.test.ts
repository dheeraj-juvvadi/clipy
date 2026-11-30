import { describe, expect, it } from "vitest";
import {
  groupTokensIntoSegments,
  groupWordsForLanguage,
  groupWordsIntoSegments,
  mergePieces,
  parseSilencedetectOutput,
  planChunks,
  speechSecIn,
  toTimeline,
  tokensInCore,
  trimToSpeech,
  type ChunkPlan,
  type SilenceSpan,
} from "../src/chunking.js";
import { LOCAL_CHUNKING } from "../src/local.js";

/** Every piece fits the limit, cores tile [0, total) without gaps or overlap. */
function assertTiles(plan: ChunkPlan[], total: number, maxSec: number) {
  expect(plan.length).toBeGreaterThan(0);
  for (const p of plan) {
    expect(p.extractDurSec).toBeLessThanOrEqual(maxSec + 1e-9);
    expect(p.extractStartSec).toBeGreaterThanOrEqual(0);
    expect(p.extractStartSec + p.extractDurSec).toBeLessThanOrEqual(total + 1e-9);
  }
  expect(plan[0].keepStartSec).toBe(-Infinity);
  expect(plan[plan.length - 1].keepEndSec).toBe(Infinity);
  for (let i = 0; i + 1 < plan.length; i++) {
    expect(plan[i].keepEndSec).toBe(plan[i + 1].keepStartSec);
    // The core sits inside the extracted audio.
    expect(plan[i + 1].keepStartSec).toBeGreaterThanOrEqual(plan[i + 1].extractStartSec);
    expect(plan[i].keepEndSec).toBeLessThanOrEqual(plan[i].extractStartSec + plan[i].extractDurSec + 1e-9);
  }
}

describe("parseSilencedetectOutput", () => {
  it("reads spans and closes one left open at the end", () => {
    const out = [
      "[silencedetect @ 0x1] silence_start: 1.5",
      "[silencedetect @ 0x1] silence_end: 2.75 | silence_duration: 1.25",
      "[silencedetect @ 0x1] silence_start: -0.01",
      "[silencedetect @ 0x1] silence_end: 0.4 | silence_duration: 0.41",
      "[silencedetect @ 0x1] silence_start: 9",
    ].join("\n");
    expect(parseSilencedetectOutput(out, 10)).toEqual([
      { startSec: 1.5, endSec: 2.75 },
      { startSec: 0, endSec: 0.4 },
      { startSec: 9, endSec: 10 },
    ]);
    expect(parseSilencedetectOutput(out)).toHaveLength(2);
  });

  // ffmpeg prints these times with %g, so values under 1e-4 use exponent notation.
  it("reads a silence_start in exponent notation", () => {
    const spans = parseSilencedetectOutput("silence_start: 1.5e-05\nsilence_end: 2.5 | silence_duration: 2.49998");
    expect(spans).toHaveLength(1);
    expect(spans[0].startSec).toBeCloseTo(0.000015, 9);
    expect(spans[0].endSec).toBe(2.5);
  });

  it("clamps a negative silence_start in exponent notation to 0", () => {
    const out = "silence_start: -6.25e-05\nsilence_end: 0.5 | silence_duration: 0.5000625";
    expect(parseSilencedetectOutput(out)).toEqual([{ startSec: 0, endSec: 0.5 }]);
  });

  it("reads silence_end and silence_duration in exponent notation", () => {
    // No start line: the start is the end minus the duration.
    const out = "silence_end: 8e-05 | silence_duration: 5e-05";
    const spans = parseSilencedetectOutput(out);
    expect(spans).toHaveLength(1);
    expect(spans[0].startSec).toBeCloseTo(0.00003, 9);
    expect(spans[0].endSec).toBeCloseTo(0.00008, 9);
  });

  it("reads a positive exponent", () => {
    const out = "silence_start: 1e+06\nsilence_end: 1.00001e+06 | silence_duration: 10";
    expect(parseSilencedetectOutput(out)).toEqual([{ startSec: 1_000_000, endSec: 1_000_010 }]);
  });

  it("reads CRLF stderr, as ffmpeg writes it on Windows", () => {
    const out = [
      "[silencedetect @ 0x1] silence_start: 1.5",
      "[silencedetect @ 0x1] silence_end: 2.75 | silence_duration: 1.25",
      "[silencedetect @ 0x1] silence_start: 6",
      "[silencedetect @ 0x1] silence_end: 7.5 | silence_duration: 1.5",
      "",
    ].join("\r\n");
    expect(parseSilencedetectOutput(out)).toEqual([
      { startSec: 1.5, endSec: 2.75 },
      { startSec: 6, endSec: 7.5 },
    ]);
  });

  it("clamps a negative silence_start to 0", () => {
    const out = [
      "[silencedetect @ 0x1] silence_start: -0.02",
      "[silencedetect @ 0x1] silence_end: 0.5 | silence_duration: 0.52",
    ].join("\n");
    expect(parseSilencedetectOutput(out)).toEqual([{ startSec: 0, endSec: 0.5 }]);
  });

  it("derives the start from the duration when an end line has no start", () => {
    const out = "[silencedetect @ 0x1] silence_end: 4 | silence_duration: 1.5";
    expect(parseSilencedetectOutput(out)).toEqual([{ startSec: 2.5, endSec: 4 }]);
  });

  it("drops a zero-length span", () => {
    const out = [
      "[silencedetect @ 0x1] silence_start: 3",
      "[silencedetect @ 0x1] silence_end: 3 | silence_duration: 0",
      "[silencedetect @ 0x1] silence_start: 5",
      "[silencedetect @ 0x1] silence_end: 6 | silence_duration: 1",
    ].join("\n");
    expect(parseSilencedetectOutput(out)).toEqual([{ startSec: 5, endSec: 6 }]);
  });
});

describe("planChunks", () => {
  const parakeet = LOCAL_CHUNKING["english-fast"];

  it("keeps a recording that fits as one piece", () => {
    const plan = planChunks([], 170, parakeet);
    expect(plan).toEqual([{ index: 0, extractStartSec: 0, extractDurSec: 170, keepStartSec: -Infinity, keepEndSec: Infinity, hardCut: false }]);
    expect(planChunks([], 0, parakeet)).toEqual([]);
  });

  it("rejects a non-positive target instead of looping forever", () => {
    expect(() => planChunks([], 200, { ...parakeet, targetSec: 0 })).toThrow("chunk target must be a positive finite number");
    expect(() => planChunks([], 200, { ...parakeet, targetSec: -1 })).toThrow("chunk target must be a positive finite number");
  });

  it("cuts inside the silence nearest the target", () => {
    const silences: SilenceSpan[] = [
      { startSec: 60, endSec: 61 },
      { startSec: 127, endSec: 129 }, // mid 128, nearest 130
      { startSec: 150, endSec: 151 },
      { startSec: 259, endSec: 261 }, // mid 260
    ];
    const plan = planChunks(silences, 400, parakeet);
    assertTiles(plan, 400, parakeet.maxSec);
    expect(plan[0].keepEndSec).toBe(128);
    expect(plan[1].keepEndSec).toBe(260);
    expect(plan.every((p) => !p.hardCut)).toBe(true);
    // Overlap on both sides of a cut.
    expect(plan[1].extractStartSec).toBe(125.5);
    expect(plan[1].extractDurSec).toBeCloseTo(260 + 2.5 - 125.5);
  });

  it("uses the earlier silence when two cuts are equally close to the target", () => {
    const plan = planChunks(
      [{ startSec: 10.5, endSec: 11.5 }, { startSec: 8.5, endSec: 9.5 }],
      30,
      { targetSec: 10, maxSec: 14, overlapSec: 0, minSec: 2 },
    );
    expect(plan[0].keepEndSec).toBe(9);
  });

  it("cuts mid-audio when there is no silence, and still never exceeds the limit", () => {
    const plan = planChunks([], 3600, parakeet);
    assertTiles(plan, 3600, parakeet.maxSec);
    expect(plan.every((p) => p.hardCut)).toBe(true);
    expect(plan.length).toBe(Math.ceil(3600 / 130));
  });

  it("ignores a silence outside the reachable window", () => {
    // Only silence at 179.5 s: beyond the first piece's core limit (177.5 s).
    const plan = planChunks([{ startSec: 179, endSec: 180 }], 300, parakeet);
    assertTiles(plan, 300, parakeet.maxSec);
    expect(plan[0].hardCut).toBe(true);
    expect(plan[0].keepEndSec).toBe(130);
  });

  it("keeps Whisper pieces under 30 s with no overlap", () => {
    const opts = LOCAL_CHUNKING.multilingual;
    const silences: SilenceSpan[] = [];
    for (let t = 7; t < 600; t += 9) silences.push({ startSec: t, endSec: t + 0.6 });
    const plan = planChunks(silences, 600, opts);
    assertTiles(plan, 600, opts.maxSec);
    for (const p of plan) {
      expect(p.extractDurSec).toBeLessThan(30);
      if (p.index > 0) expect(p.extractStartSec).toBe(p.keepStartSec);
    }
  });

  it("holds the limit across many random silence layouts", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let run = 0; run < 200; run++) {
      const total = 30 + rnd() * 4000;
      const silences: SilenceSpan[] = [];
      for (let t = rnd() * 50; t < total; t += 5 + rnd() * 300) silences.push({ startSec: t, endSec: t + 0.4 + rnd() * 3 });
      for (const opts of Object.values(LOCAL_CHUNKING)) assertTiles(planChunks(silences, total, opts), total, opts.maxSec);
    }
  });
});

describe("speechSecIn and trimToSpeech", () => {
  const silences = [
    { startSec: 0, endSec: 2 },
    { startSec: 5, endSec: 6 },
    { startSec: 9, endSec: 12 },
  ];
  it("measures speech between silences", () => {
    expect(speechSecIn(silences, 0, 10)).toBe(6);
    expect(speechSecIn(silences, 9.5, 11)).toBe(0);
  });
  it("trims silence off both edges", () => {
    expect(trimToSpeech(silences, 1, 10)).toEqual({ startSec: 2, endSec: 9 });
    expect(trimToSpeech(silences, 3, 4)).toEqual({ startSec: 3, endSec: 4 });
  });
});

describe("mergePieces", () => {
  it("offsets each piece, keeps each overlapped segment once, and never overlaps", () => {
    const plan = planChunks([{ startSec: 129, endSec: 131 }], 250, LOCAL_CHUNKING["english-fast"]);
    expect(plan).toHaveLength(2);
    const [a, b] = plan;
    expect(a.keepEndSec).toBe(130);
    const merged = mergePieces([
      {
        plan: a,
        segments: [
          { start: 0.5, end: 3, text: "hello there" },
          { start: 127, end: 129.5, text: "end of first" },
          { start: 131, end: 132, text: "dup seen by first" }, // centre 131.5, belongs to b
        ],
      },
      {
        plan: b, // extract starts at 127.5
        segments: [
          { start: 0, end: 1.5, text: "end of first" }, // 127.5..129, centre in a's core: dropped
          { start: 3.5, end: 4.5, text: "dup seen by first" }, // 131..132
          { start: 10, end: 12, text: "later" },
        ],
      },
    ]);
    expect(merged).toEqual([
      { startMs: 500, endMs: 3000, text: "hello there" },
      { startMs: 127000, endMs: 129500, text: "end of first" },
      { startMs: 131000, endMs: 132000, text: "dup seen by first" },
      { startMs: 137500, endMs: 139500, text: "later" },
    ]);
  });

  it("nudges overlapping segments apart", () => {
    const plan = planChunks([], 10, LOCAL_CHUNKING["english-fast"]);
    const merged = mergePieces([{ plan: plan[0], segments: [{ start: 1, end: 3, text: "a" }, { start: 2.5, end: 4, text: "b" }] }]);
    expect(merged[1]).toEqual({ startMs: 3000, endMs: 4000, text: "b" });
  });

  it("preserves optional speaker labels when present", () => {
    const plan = planChunks([], 10, LOCAL_CHUNKING["english-fast"]);
    const merged = mergePieces([
      {
        plan: plan[0],
        segments: [
          { start: 0, end: 1, text: "hi", speaker: "0" },
          { start: 1, end: 2, text: "plain" },
        ],
      },
    ]);
    expect(merged).toEqual([
      { startMs: 0, endMs: 1000, text: "hi", speaker: "0" },
      { startMs: 1000, endMs: 2000, text: "plain" },
    ]);
    expect("speaker" in merged[1]).toBe(false);
  });

  it("stays sorted, never overlaps and stays inside the recording for random layouts", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const rnd = seededRandom(seed);
      const total = 1 + rnd() * 1500;
      const silences: SilenceSpan[] = [];
      for (let t = rnd() * 50; t < total; t += 2 + rnd() * 120) silences.push({ startSec: t, endSec: t + 0.2 + rnd() * 3 });
      for (const [model, opts] of Object.entries(LOCAL_CHUNKING)) {
        const pieces = planChunks(silences, total, opts).map((plan) => ({ plan, segments: madeUpSegments(rnd, plan.extractDurSec) }));
        const problem = timelineProblem(mergePieces(pieces), Math.round(total * 1000));
        expect(problem, `seed ${seed}, ${model}`).toBeNull();
      }
    }
  });

  it("clamps segments to the audio each piece was given", () => {
    const plan = planChunks([{ startSec: 129, endSec: 131 }], 250, LOCAL_CHUNKING["english-fast"]);
    const [a, b] = plan;
    const merged = mergePieces([
      { plan: a, segments: [{ start: -0.4, end: 1, text: "before zero" }] },
      { plan: b, segments: [{ start: b.extractDurSec - 1, end: b.extractDurSec + 2, text: "past the end" }] },
    ]);
    expect(merged).toEqual([
      { startMs: 0, endMs: 1000, text: "before zero" },
      { startMs: Math.round((b.extractStartSec + b.extractDurSec - 1) * 1000), endMs: 250000, text: "past the end" },
    ]);
  });

  it("drops a segment that lies wholly outside its piece's audio", () => {
    const plan = planChunks([], 10, LOCAL_CHUNKING["english-fast"]);
    const merged = mergePieces([
      {
        plan: plan[0],
        segments: [
          { start: -3, end: -1, text: "before" },
          { start: 2, end: 3, text: "inside" },
          { start: 11, end: 12, text: "after" },
        ],
      },
    ]);
    expect(merged).toEqual([{ startMs: 2000, endMs: 3000, text: "inside" }]);
  });

  it("drops a zero-length or reversed segment that lies wholly outside its piece's audio", () => {
    const plan = planChunks([], 4, LOCAL_CHUNKING["english-fast"]);
    const merged = mergePieces([
      {
        plan: plan[0],
        segments: [
          { start: -1, end: -1, text: "before" },
          { start: 1, end: 2, text: "inside" },
          { start: 30, end: 30, text: "Thank you." },
          { start: 31, end: 30, text: "reversed" },
        ],
      },
    ]);
    expect(merged).toEqual([{ startMs: 1000, endMs: 2000, text: "inside" }]);
  });

  it("keeps a zero-length segment inside the audio, and one exactly at its edges", () => {
    const plan = planChunks([], 4, LOCAL_CHUNKING["english-fast"]);
    const merged = mergePieces([
      {
        plan: plan[0],
        segments: [
          { start: 0, end: 0, text: "at the start" },
          { start: 2, end: 2, text: "inside" },
          { start: 4, end: 4, text: "at the end" },
        ],
      },
    ]);
    expect(merged.map((s) => s.text)).toEqual(["at the start", "inside", "at the end"]);
  });
});

describe("toTimeline", () => {
  it("clamps to the start of the recording and, when given, its length", () => {
    const segs = [
      { start: -0.25, end: 1, text: "a" },
      { start: 4, end: 5.5, text: "b" },
      { start: 6, end: 7, text: "c" },
    ];
    expect(toTimeline(segs, 5)).toEqual([
      { startMs: 0, endMs: 1000, text: "a" },
      { startMs: 4000, endMs: 5000, text: "b" },
    ]);
    expect(toTimeline(segs).map((s) => [s.startMs, s.endMs])).toEqual([
      [0, 1000],
      [4000, 5500],
      [6000, 7000],
    ]);
  });

  it("drops a zero-length segment after the end of the recording", () => {
    const segs = [
      { start: 1, end: 1.5, text: "hi" },
      { start: 9, end: 9, text: "bye." },
    ];
    expect(toTimeline(segs, 4)).toEqual([{ startMs: 1000, endMs: 1500, text: "hi" }]);
  });
});

/** A small deterministic generator, so a failing seed can be replayed. */
function seededRandom(seed: number): () => number {
  let s = seed;
  return () => (s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
}

/**
 * Segments relative to one piece's audio, all inside it. A segment often
 * starts before the previous one ends, as engine output can.
 */
function madeUpSegments(rnd: () => number, durSec: number): Array<{ start: number; end: number; text: string }> {
  const segs: Array<{ start: number; end: number; text: string }> = [];
  let start = rnd() * 2;
  while (start < durSec) {
    const len = 0.1 + rnd() * 6;
    segs.push({ start, end: Math.min(durSec, start + len), text: `w${segs.length}` });
    start += rnd() * len * 1.5;
  }
  return segs;
}

/** The first way the merged timeline breaks its promise, or null. */
function timelineProblem(segs: Array<{ startMs: number; endMs: number }>, totalMs: number): string | null {
  for (let i = 0; i < segs.length; i++) {
    const { startMs, endMs } = segs[i];
    if (startMs < 0) return `segment ${i} starts at ${startMs} ms`;
    if (endMs < startMs) return `segment ${i} ends at ${endMs} ms, before its start ${startMs} ms`;
    if (endMs > totalMs) return `segment ${i} ends at ${endMs} ms, after the recording (${totalMs} ms)`;
    // Not before the previous end also means sorted by start.
    if (i > 0 && startMs < segs[i - 1].endMs) return `segment ${i} starts at ${startMs} ms, before segment ${i - 1} ends at ${segs[i - 1].endMs} ms`;
  }
  return null;
}

describe("grouping", () => {
  it("groups tokens at pauses", () => {
    const segs = groupTokensIntoSegments([" Hello", " world", ".", " Next", " one"], [0.1, 0.4, 0.6, 2.0, 2.3]);
    expect(segs.map((s) => s.text)).toEqual(["Hello world.", "Next one"]);
    expect(segs[0].start).toBe(0.1);
    expect(segs[1].start).toBe(2.0);
    expect(segs[0].end).toBeLessThanOrEqual(segs[1].start);
  });

  it("keeps a full stop emitted after the pause with its sentence", () => {
    const segs = groupTokensIntoSegments([" Done", ".", " Next"], [1.0, 2.5, 2.6]);
    expect(segs.map((s) => s.text)).toEqual(["Done.", "Next"]);
    expect(segs[0].end).toBeCloseTo(1.4);
  });

  it("only splits a long run where a word starts", () => {
    const tokens = [" a"];
    const ts = [0];
    for (let i = 1; i <= 40; i++) {
      tokens.push(i === 37 ? "x" : " w");
      ts.push(i * 0.5);
    }
    const segs = groupTokensIntoSegments(tokens, ts);
    // At 18.5 s the token "x" continues a word, so the split waits for " w" at 19 s.
    expect(segs.map((s) => s.text)).toEqual([`a${" w".repeat(36)}x`, "w w w"]);
  });

  it("ignores non-finite initial timestamps instead of producing NaN segments", () => {
    const segs = groupTokensIntoSegments([" Hello", " world"], [Number.NaN, 0.5]);
    expect(segs).toEqual([{ start: 0, end: 0.9, text: "Hello world" }]);

    const infSegs = groupTokensIntoSegments([" Hello", " world"], [Number.POSITIVE_INFINITY, 0.5]);
    expect(infSegs).toEqual([{ start: 0, end: 0.9, text: "Hello world" }]);
  });

  it("skips leading empty or whitespace-only tokens before anchoring a segment start", () => {
    const segs = groupTokensIntoSegments(["", " ", "Hello", " world"], [0, 0.1, 0.5, 0.8]);
    expect(segs).toHaveLength(1);
    expect(segs[0].start).toBe(0.5);
    expect(segs[0].end).toBeCloseTo(1.2);
    expect(segs[0].text).toBe("Hello world");
  });

  it("assigns each token to the piece whose core holds it", () => {
    const [a, b] = planChunks([{ startSec: 129, endSec: 131 }], 250, LOCAL_CHUNKING["english-fast"]);
    // A sentence running across the cut at 130 s, seen by both pieces.
    const fromA = tokensInCore(a, [" one", " two", " three"], [128, 129.5, 131]);
    const fromB = tokensInCore(b, [" one", " two", " three"], [128 - 127.5, 129.5 - 127.5, 131 - 127.5]);
    expect(fromA).toEqual([{ token: " one", t: 128 }, { token: " two", t: 129.5 }]);
    expect(fromB).toEqual([{ token: " three", t: 131 }]);
  });

  it("groups words at sentence ends and pauses", () => {
    const words = [
      { start: 0, end: 0.5, text: "This" },
      { start: 0.5, end: 1, text: "is" },
      { start: 1, end: 3.2, text: "first." },
      { start: 3.3, end: 3.6, text: "Then" },
      { start: 3.6, end: 4, text: "more" },
      { start: 6, end: 6.5, text: "after" },
      { start: 6.5, end: 7, text: "pause" },
    ];
    expect(groupWordsIntoSegments(words)).toEqual([
      { start: 0, end: 3.2, text: "This is first." },
      { start: 3.3, end: 4, text: "Then more" },
      { start: 6, end: 7, text: "after pause" },
    ]);
  });

  it("keeps the space before a word that starts with a dot, such as a file name", () => {
    const at = (text: string, start: number) => ({ start, end: start + 0.3, text });
    const text = (words: string[]) => groupWordsIntoSegments(words.map((w, i) => at(w, i * 0.3)))[0].text;
    expect(text(["Open", "the", ".env", "file"])).toBe("Open the .env file");
    expect(text(["It's", "a", ".NET", "app."])).toBe("It's a .NET app.");
    expect(text(["about", ".5", "seconds"])).toBe("about .5 seconds");
    expect(text(["rename", "it", ".tsx"])).toBe("rename it .tsx");
  });

  it("still joins punctuation that arrives as its own word", () => {
    const at = (text: string, start: number) => ({ start, end: start + 0.3, text });
    const text = (words: string[]) => groupWordsIntoSegments(words.map((w, i) => at(w, i * 0.3)))[0].text;
    expect(text(["Yes", ",", "and", "no", "."])).toBe("Yes, and no.");
    expect(text(["wait", "...", "what", "?!"])).toBe("wait... what?!");
    expect(text(["Note", ":", "done", ";", "next"])).toBe("Note: done; next");
  });

  it("splits segments on speaker changes and preserves speaker labels", () => {
    const words = [
      { start: 0, end: 0.4, text: "Hello", speaker: "A" },
      { start: 0.45, end: 0.8, text: "team.", speaker: "A" },
      { start: 0.85, end: 1.2, text: "Hi", speaker: "B" },
      { start: 1.25, end: 1.6, text: "Alex.", speaker: "B" },
    ];
    expect(groupWordsIntoSegments(words)).toEqual([
      { start: 0, end: 0.8, text: "Hello team.", speaker: "A" },
      { start: 0.85, end: 1.6, text: "Hi Alex.", speaker: "B" },
    ]);
  });

  it("splits segments when transitioning between labeled and unlabeled speakers", () => {
    const words = [
      { start: 0, end: 0.5, text: "Intro" },
      { start: 0.6, end: 1.0, text: "Hello", speaker: "A" },
      { start: 1.1, end: 1.5, text: "there.", speaker: "A" },
      { start: 1.6, end: 2.0, text: "Outro" },
    ];
    expect(groupWordsIntoSegments(words)).toEqual([
      { start: 0, end: 0.5, text: "Intro" },
      { start: 0.6, end: 1.5, text: "Hello there.", speaker: "A" },
      { start: 1.6, end: 2.0, text: "Outro" },
    ]);
  });

  it.each([
    "done.",
    "done!",
    "done?",
    "終わり。",
    "終わり！",
    "終わり？",
    "wait…",
    'done.”',
    "done.’",
    'done."',
    "done.)",
    "done.]",
    "done.}",
    "「終わり。」",
    "『終わり。』",
    "（終わり。）",
  ])("breaks after viewer-supported sentence ending %s", (text) => {
    const words = [
      { start: 0, end: 3, text },
      { start: 3.1, end: 3.5, text: "Next" },
    ];
    expect(groupWordsIntoSegments(words).map((segment) => segment.text)).toEqual([text, "Next"]);
  });

  it.each(["。", "！", "？"])("breaks at %s after three seconds of Japanese speech", (mark) => {
    const words = [
      { start: 0.1, end: 1.1, text: "まだ" },
      { start: 1.1, end: 3.2, text: "です" + mark },
      { start: 3.3, end: 3.8, text: "次" },
    ];
    expect(groupWordsForLanguage(words, "ja-JP")).toEqual([
      { start: 0.1, end: 3.2, text: "まだです" + mark },
      { start: 3.3, end: 3.8, text: "次" },
    ]);
  });

  it("uses timed tokens if the full transcript disagrees, even after a matching prefix", () => {
    const words = ["省", "下", "8", "0", "%"].map((text, i) => ({ text, start: i / 5, end: (i + 1) / 5 }));
    for (const language of ["ZH_hant", "cmn", "yue"]) {
      expect(groupWordsForLanguage(words, language, "省 下80%额外")).toEqual([{ start: 0, end: 1, text: "省下80%" }]);
    }
  });

  it.each([
    ["lo", "ຂອບ", "ໃຈ", "ຂອບໃຈ"],
    ["khm", "អរ", "គុណ", "អរគុណ"],
    ["mya", "ကျေးဇူး", "တင်ပါတယ်", "ကျေးဇူးတင်ပါတယ်"],
    ["ko-KR", "화면을", "여세요", "화면을 여세요"],
    ["und", "read", "on", "read on"],
  ])("groups bare words for %s", (language, first, second, expected) => {
    const words = [{ start: 0, end: 0.5, text: first }, { start: 0.5, end: 1, text: second }];
    expect(groupWordsForLanguage(words, language)).toEqual([{ start: 0, end: 1, text: expected }]);
  });
});
