import { describe, expect, it } from "vitest";
import { flareOpacity, splitTrail, trailSplitDistance } from "../src/lib/flareTrail";

describe("Flare trail", () => {
  it("holds the last stroke for two seconds, then fades over 400 ms", () => {
    const lastDrawnAt = 5000;
    expect(flareOpacity(5000, lastDrawnAt)).toBe(1);
    expect(flareOpacity(7000, lastDrawnAt)).toBe(1);
    expect(flareOpacity(7200, lastDrawnAt)).toBe(0.5);
    expect(flareOpacity(7400, lastDrawnAt)).toBe(0);
    expect(flareOpacity(9000, lastDrawnAt)).toBe(0);
  });

  it.each([[600, 1000], [1000, 600]])("keeps a flick and splits a longer diagonal jump at %i × %i", (w, h) => {
    const distance = trailSplitDistance(w, h);
    const start = { t: 0, x: 100, y: 0 };
    const flick = { t: 16, x: 400, y: 400 }; // Exactly half the long edge.
    const hop = { t: 32, x: 99, y: 0 };
    expect(splitTrail([start, flick, hop], distance)).toEqual([[start, flick], [hop]]);
  });

  it("keeps a 120 ms gap but starts a new stroke after 121 ms or an explicit break", () => {
    const start = { t: 0, x: 10, y: 20 };
    const last = { ...start, t: 120 };
    const dot = { ...start, t: 241 };
    const resumed = { ...dot, t: 257, breakBefore: true };
    expect(splitTrail([start, last, dot, resumed], 500)).toEqual([[start, last], [dot], [resumed]]);
    expect(splitTrail([], 500)).toEqual([]);
  });
});
