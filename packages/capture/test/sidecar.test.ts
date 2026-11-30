import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { parseSampleLine, pointerGapWarning, POINTER_GAP_LIMIT_MS, samplesToEvents, samplesToEventsInSegments, startPointerSampler, type PointerSample } from "../src/sidecar.js";
import { encodePowerShell, LINUX_POINTER_SCRIPT, MAC_POINTER_SCRIPT, windowsPointerScript } from "../src/scripts.js";

const helper = vi.hoisted(() => ({
  initialLines: [] as string[],
  trailingLines: [] as string[],
  keepOpen: false,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  return {
    ...actual,
    spawn: vi.fn(() => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: InstanceType<typeof PassThrough>;
        stderr: InstanceType<typeof PassThrough>;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        kill: () => boolean;
      };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.signalCode = null;
      child.kill = () => {
        child.exitCode = 0;
        child.emit("exit", 0, null);
        return true;
      };

      let closedStreams = 0;
      const onStreamClose = () => {
        closedStreams++;
        if (closedStreams === 2) child.emit("close", child.exitCode, child.signalCode);
      };
      child.stdout.once("close", onStreamClose);
      child.stderr.once("close", onStreamClose);

      setTimeout(() => {
        for (const line of helper.initialLines) child.stdout.write(`${line}\n`);
        child.exitCode = 0;
        child.emit("exit", 0, null);
        if (!helper.keepOpen) {
          setTimeout(() => {
            for (const line of helper.trailingLines) child.stdout.write(`${line}\n`);
            child.stdout.end();
            child.stderr.end();
          }, 30);
        }
      }, 0);

      return child as ChildProcess;
    }),
  };
});

const T0 = 1_700_000_000_000;
const s = (dt: number, x: number, y: number, buttons = 0): PointerSample => ({ t: T0 + dt, x, y, buttons });

async function withFakePython(run: (env: NodeJS.ProcessEnv) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "clipy-pointer-helper-"));
  writeFileSync(join(directory, "python3"), "");
  const env = { ...process.env, PATH: [directory, process.env.PATH ?? ""].join(delimiter) };
  try {
    await run(env);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("parseSampleLine", () => {
  it("reads a sample line and ignores everything else", () => {
    expect(parseSampleLine(`P ${T0} 640 -12 1`)).toEqual({ t: T0, x: 640, y: -12, buttons: 1 });
    expect(parseSampleLine(`P ${T0} 10.6 20.2 0\r`)).toEqual({ t: T0, x: 11, y: 20, buttons: 0 });
    expect(parseSampleLine('S [{"x":0}]')).toBeNull();
    expect(parseSampleLine("E cannot open X display")).toBeNull();
    expect(parseSampleLine("P garbage")).toBeNull();
  });

  it("keeps only the three tracked buttons", () => {
    expect(parseSampleLine(`P ${T0} 1 1 15`)?.buttons).toBe(7);
  });
});

describe("samplesToEvents", () => {
  it("emits a move only when the pointer moves, on the recording clock", () => {
    const events = samplesToEvents([s(0, 10, 10), s(50, 10, 10), s(100, 12, 10), s(150, 12, 10), s(200, 12, 30)], T0);
    expect(events).toEqual([
      { kind: "move", time_ms: 0, x: 10, y: 10 },
      { kind: "move", time_ms: 100, x: 12, y: 10 },
      { kind: "move", time_ms: 200, x: 12, y: 30 },
    ]);
  });

  it("places the position held before recording at time 0", () => {
    const events = samplesToEvents([s(-300, 5, 5), s(-100, 7, 7), s(40, 7, 7), s(90, 8, 7)], T0);
    expect(events).toEqual([
      { kind: "move", time_ms: 0, x: 7, y: 7 },
      { kind: "move", time_ms: 90, x: 8, y: 7 },
    ]);
  });

  it("keeps the last known position when the recording falls between polls", () => {
    const afterEnd = s(40, 99, 99);
    const events = samplesToEvents([afterEnd, s(-10, 30, 40, 1), s(-60, 10, 20)], T0, T0 + 20);
    expect(events).toEqual([{ kind: "move", time_ms: 0, x: 30, y: 40 }]);
    expect(samplesToEvents([afterEnd], T0, T0 + 20)).toEqual([]);
  });

  it("emits nothing when the recording ends before it starts", () => {
    expect(samplesToEvents([s(-10, 30, 40)], T0, T0 - 1)).toEqual([]);
  });

  it("turns button state changes into down and up with buttons 1 (left), 2 (right), 3 (middle)", () => {
    const events = samplesToEvents(
      [s(0, 100, 100), s(50, 100, 100, 1), s(100, 100, 100, 1), s(150, 104, 100, 0), s(200, 104, 100, 2), s(250, 104, 100, 6), s(300, 104, 100, 0)],
      T0,
    );
    expect(events).toEqual([
      { kind: "move", time_ms: 0, x: 100, y: 100 },
      { kind: "down", time_ms: 50, x: 100, y: 100, button: 1 },
      { kind: "move", time_ms: 150, x: 104, y: 100 },
      { kind: "up", time_ms: 150, x: 104, y: 100, button: 1 },
      { kind: "down", time_ms: 200, x: 104, y: 100, button: 2 },
      { kind: "down", time_ms: 250, x: 104, y: 100, button: 3 },
      { kind: "up", time_ms: 300, x: 104, y: 100, button: 2 },
      { kind: "up", time_ms: 300, x: 104, y: 100, button: 3 },
    ]);
  });

  it("never emits an up without its down for a button held when recording started", () => {
    const events = samplesToEvents([s(-50, 1, 1, 1), s(0, 1, 1, 1), s(50, 1, 1, 0), s(100, 1, 1, 1), s(150, 1, 1, 0)], T0);
    expect(events.filter((e) => e.kind !== "move")).toEqual([
      { kind: "down", time_ms: 100, x: 1, y: 1, button: 1 },
      { kind: "up", time_ms: 150, x: 1, y: 1, button: 1 },
    ]);
  });

  it("drops samples after the end and sorts samples that arrived out of order", () => {
    const events = samplesToEvents([s(100, 3, 3), s(0, 1, 1), s(50, 2, 2), s(2000, 9, 9)], T0, T0 + 1000);
    expect(events.map((e) => e.time_ms)).toEqual([0, 50, 100]);
  });

  it("closes buttons still held at endedAt at the last known position", () => {
    const events = samplesToEvents([s(0, 10, 20, 0), s(50, 10, 20, 1), s(120, 35, 45, 5), s(600, 99, 99, 0)], T0, T0 + 500);
    expect(events).toEqual([
      { kind: "move", time_ms: 0, x: 10, y: 20 },
      { kind: "down", time_ms: 50, x: 10, y: 20, button: 1 },
      { kind: "move", time_ms: 120, x: 35, y: 45 },
      { kind: "down", time_ms: 120, x: 35, y: 45, button: 3 },
      { kind: "up", time_ms: 500, x: 35, y: 45, button: 1 },
      { kind: "up", time_ms: 500, x: 35, y: 45, button: 3 },
    ]);
  });

  it("leaves held buttons open without endedAt and never closes pre-start buttons", () => {
    expect(samplesToEvents([s(0, 10, 20, 0), s(50, 10, 20, 1)], T0)).toEqual([
      { kind: "move", time_ms: 0, x: 10, y: 20 },
      { kind: "down", time_ms: 50, x: 10, y: 20, button: 1 },
    ]);
    expect(samplesToEvents([s(-50, 1, 1, 1), s(0, 1, 1, 1)], T0, T0 + 200)).toEqual([{ kind: "move", time_ms: 0, x: 1, y: 1 }]);
  });

  it("returns nothing without samples", () => {
    expect(samplesToEvents([], T0)).toEqual([]);
  });

  it("holds its promises across many random sample streams", () => {
    let seed = 11;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const pick = (n: number) => Math.floor(rnd() * n);
    for (let run = 0; run < 300; run++) {
      // Times are drawn at random, so samples arrive out of order and some
      // land before the start or after the end of the recording.
      const endedAt = T0 + 500 + pick(4000);
      const span = endedAt - T0;
      const samples: PointerSample[] = [];
      for (let i = pick(40); i >= 0; i--) samples.push({ t: T0 - 300 + pick(span + 600), x: pick(1920), y: pick(1080), buttons: pick(8) });

      const events = samplesToEvents(samples, T0, endedAt);

      const held = new Set<number>();
      let previous = 0;
      for (const e of events) {
        expect(e.time_ms).toBeGreaterThanOrEqual(previous);
        expect(e.time_ms).toBeLessThanOrEqual(span);
        previous = e.time_ms;
        if (e.kind === "down") {
          expect(held.has(e.button!)).toBe(false);
          held.add(e.button!);
        } else if (e.kind === "up") {
          expect(held.has(e.button!)).toBe(true);
          held.delete(e.button!);
        }
      }

      // A button already held when recording started stays silent until it is
      // seen released, so its first `down` can only come after that release.
      const inOrder = [...samples].sort((a, b) => a.t - b.t);
      const before = inOrder.filter((x) => x.t < T0).at(-1);
      const within = inOrder.filter((x) => x.t >= T0 && x.t <= endedAt);
      for (const [bit, button] of [
        [1, 1],
        [2, 2],
        [4, 3],
      ]) {
        if (!before || (before.buttons & bit) === 0) continue;
        const released = within.find((x) => (x.buttons & bit) === 0);
        const firstDown = events.find((e) => e.kind === "down" && e.button === button);
        if (!released) expect(firstDown).toBeUndefined();
        else if (firstDown) expect(firstDown.time_ms).toBeGreaterThanOrEqual(released.t - T0);
      }
    }
  });
});

describe("pointerGapWarning", () => {
  const end = T0 + 10_000;

  it("says nothing when the samples reach the end of the recording", () => {
    expect(pointerGapWarning([s(0, 1, 1), s(9_950, 1, 1)], end)).toBeNull();
    // Samples taken while ffmpeg was closing the file.
    expect(pointerGapWarning([s(0, 1, 1), s(10_400, 1, 1)], end)).toBeNull();
    expect(pointerGapWarning([s(10_000 - POINTER_GAP_LIMIT_MS, 1, 1)], end)).toBeNull();
  });

  it("says how long before the end the samples stopped", () => {
    expect(pointerGapWarning([s(0, 1, 1), s(4_000, 2, 2)], end)).toBe(
      "pointer positions stopped 6s before the recording ended; later moves and clicks are missing",
    );
  });

  it("goes by the latest sample, not the last one in the list", () => {
    expect(pointerGapWarning([s(9_950, 1, 1), s(50, 1, 1)], end)).toBeNull();
  });

  it("leaves a recording with no samples to the sampler's own warning", () => {
    expect(pointerGapWarning([], end)).toBeNull();
  });
});

describe("samplesToEventsInSegments", () => {
  it("matches samplesToEvents for a single segment", () => {
    const samples = [s(-100, 5, 5, 1), s(0, 5, 5, 1), s(50, 7, 5, 0), s(120, 7, 5, 1), s(2000, 9, 9, 0)];
    expect(samplesToEventsInSegments(samples, [{ startedAt: T0, endedAt: T0 + 500 }])).toEqual(samplesToEvents(samples, T0, T0 + 500));
  });

  it("drops samples taken while paused and shifts later ones onto the video clock", () => {
    const events = samplesToEventsInSegments(
      [s(0, 10, 10), s(500, 20, 20), s(1500, 99, 99), s(2500, 88, 88, 1), s(3200, 30, 30), s(3800, 40, 40)],
      [
        { startedAt: T0, endedAt: T0 + 1000, videoMs: 1000 },
        { startedAt: T0 + 3000, endedAt: T0 + 4000, videoMs: 1000 },
      ],
    );
    expect(events).toEqual([
      { kind: "move", time_ms: 0, x: 10, y: 10 },
      { kind: "move", time_ms: 500, x: 20, y: 20 },
      { kind: "move", time_ms: 1200, x: 30, y: 30 },
      { kind: "move", time_ms: 1800, x: 40, y: 40 },
    ]);
  });

  it("uses each segment's real video length for the offsets, not the wall clock", () => {
    // Segment 0 ran 1600 ms on the wall but 1770 ms of video, so the second
    // segment must begin at 1770, not 1600.
    const events = samplesToEventsInSegments(
      [s(0, 1, 1), s(5500, 2, 2)],
      [
        { startedAt: T0, endedAt: T0 + 1600, videoMs: 1770 },
        { startedAt: T0 + 5000, endedAt: T0 + 6600, videoMs: 1770 },
      ],
    );
    expect(events.find((e) => e.x === 2)?.time_ms).toBe(1770 + 500);
  });

  it("falls back to the wall-clock span when a segment's video length is unknown", () => {
    const events = samplesToEventsInSegments(
      [s(0, 1, 1), s(3500, 2, 2)],
      [
        { startedAt: T0, endedAt: T0 + 1000 },
        { startedAt: T0 + 3000, endedAt: T0 + 4000 },
      ],
    );
    expect(events.find((e) => e.x === 2)?.time_ms).toBe(1000 + 500);
  });

  it("clamps events to maxDurationMs", () => {
    const events = samplesToEventsInSegments(
      [s(0, 1, 1), s(3900, 2, 2)],
      [
        { startedAt: T0, endedAt: T0 + 1000, videoMs: 1000 },
        { startedAt: T0 + 3000, endedAt: T0 + 4000, videoMs: 1000 },
      ],
      1500,
    );
    expect(events.find((e) => e.x === 2)?.time_ms).toBe(1500);
  });

  it("keeps a button held across a pause and closes it when it is seen released", () => {
    const events = samplesToEventsInSegments(
      [s(200, 10, 10, 0), s(400, 10, 10, 1), s(1500, 50, 50, 0), s(3200, 60, 60, 0)],
      [
        { startedAt: T0, endedAt: T0 + 1000 },
        { startedAt: T0 + 3000, endedAt: T0 + 4000 },
      ],
    );
    expect(events).toEqual([
      { kind: "move", time_ms: 200, x: 10, y: 10 },
      { kind: "down", time_ms: 400, x: 10, y: 10, button: 1 },
      { kind: "move", time_ms: 1200, x: 60, y: 60 },
      { kind: "up", time_ms: 1200, x: 60, y: 60, button: 1 },
    ]);
  });

  it("closes a button still held at the very end", () => {
    const events = samplesToEventsInSegments(
      [s(200, 10, 10, 0), s(3200, 20, 20, 1)],
      [
        { startedAt: T0, endedAt: T0 + 1000, videoMs: 1000 },
        { startedAt: T0 + 3000, endedAt: T0 + 4000, videoMs: 1000 },
      ],
    );
    expect(events).toEqual([
      { kind: "move", time_ms: 200, x: 10, y: 10 },
      { kind: "move", time_ms: 1200, x: 20, y: 20 },
      { kind: "down", time_ms: 1200, x: 20, y: 20, button: 1 },
      { kind: "up", time_ms: 2000, x: 20, y: 20, button: 1 },
    ]);
  });

  it("returns nothing when there are no segments", () => {
    expect(samplesToEventsInSegments([s(0, 1, 1)], [])).toEqual([]);
  });

  it("keeps times ordered, in range and button-paired across random pauses", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const pick = (n: number) => Math.floor(rnd() * n);
    for (let run = 0; run < 300; run++) {
      const segments: { startedAt: number; endedAt: number; videoMs: number }[] = [];
      let clock = T0;
      let total = 0;
      const count = 1 + pick(4);
      for (let i = 0; i < count; i++) {
        const start = clock + (i === 0 ? 0 : 200 + pick(2000)); // a pause before every later segment
        const wall = 300 + pick(2000);
        const videoMs = Math.max(0, wall + pick(200) - 100); // video a little shorter or longer than the wall
        segments.push({ startedAt: start, endedAt: start + wall, videoMs });
        clock = start + wall;
        total += videoMs;
      }
      const samples: PointerSample[] = [];
      for (let i = pick(50); i >= 0; i--) samples.push({ t: T0 - 300 + pick(clock - T0 + 600), x: pick(1920), y: pick(1080), buttons: pick(8) });

      const events = samplesToEventsInSegments(samples, segments, total);
      const held = new Set<number>();
      let previous = 0;
      for (const e of events) {
        expect(e.time_ms).toBeGreaterThanOrEqual(previous);
        expect(e.time_ms).toBeLessThanOrEqual(total);
        previous = e.time_ms;
        if (e.kind === "down") {
          expect(held.has(e.button!)).toBe(false);
          held.add(e.button!);
        } else if (e.kind === "up") {
          expect(held.has(e.button!)).toBe(true);
          held.delete(e.button!);
        }
      }
      expect(held.size).toBe(0); // the last segment ended, so every down was closed
    }
  });
});

describe("helper scripts", () => {
  it("encodes PowerShell as base64 UTF-16LE", () => {
    const encoded = encodePowerShell("Write-Output 'hi'");
    expect(Buffer.from(encoded, "base64").toString("utf16le")).toBe("Write-Output 'hi'");
  });

  it("polls at the requested interval on Windows", () => {
    expect(windowsPointerScript(50)).toContain("Start-Sleep -Milliseconds 50");
    expect(windowsPointerScript(1)).toContain("Start-Sleep -Milliseconds 10");
    expect(windowsPointerScript(50)).toContain("SetProcessDPIAware");
  });

  it("remaps swapped primary/secondary mouse buttons via SM_SWAPBUTTON on Windows", () => {
    const script = windowsPointerScript(50);
    expect(script).toContain("GetSystemMetrics(int nIndex)");
    expect(script).toContain("GetSystemMetrics(23)");
    expect(script).toMatch(/if \(\$swapped\)\s*\{\s*2\s*\}\s*else\s*\{\s*1\s*\}/);
    expect(script).toMatch(/if \(\$swapped\)\s*\{\s*1\s*\}\s*else\s*\{\s*2\s*\}/);
  });

  it("prints the shared line protocol on every OS", () => {
    for (const script of [LINUX_POINTER_SCRIPT, MAC_POINTER_SCRIPT, windowsPointerScript(50)]) {
      expect(script).toMatch(/["']P /);
      expect(script).toMatch(/["']S /);
    }
  });
});

describe("pointer sampler process lifecycle", () => {
  const screenLine = 'S [{"name":"DISPLAY1","x":0,"y":0,"width":1920,"height":1080,"primary":true}]';

  it("reads trailing samples and screens before stop resolves", async () => {
    helper.initialLines = [];
    helper.trailingLines = [screenLine, `P ${T0} 10 10 0`, `P ${T0 + 50} 20 20 1`, `P ${T0 + 100} 20 20 0`];
    helper.keepOpen = false;
    await withFakePython(async (env) => {
      const sampler = startPointerSampler("linux", { env });
      await sampler.ready;
      expect(sampler.screens()).toEqual([{ name: "DISPLAY1", x: 0, y: 0, width: 1920, height: 1080, primary: true, deviceIndex: 0 }]);

      const result = await sampler.stop();
      expect(result.samples).toEqual([s(0, 10, 10), s(50, 20, 20, 1), s(100, 20, 20)]);
      expect(result.warnings).toEqual([]);
    });
  });

  it("waits for a trailing helper error and screens line before ready", async () => {
    helper.initialLines = [];
    helper.trailingLines = [screenLine, "E cannot open X display :9"];
    helper.keepOpen = false;
    await withFakePython(async (env) => {
      const sampler = startPointerSampler("linux", { env });
      await sampler.ready;
      expect(sampler.screens()).toEqual([{ name: "DISPLAY1", x: 0, y: 0, width: 1920, height: 1080, primary: true, deviceIndex: 0 }]);
      expect(await sampler.stop()).toEqual({
        samples: [],
        warnings: ["no pointer positions were recorded (cannot open X display :9)"],
      });
    });
  });

  it("bounds stop when a grandchild keeps stdout open", async () => {
    helper.initialLines = [`P ${T0} 10 10 0`];
    helper.trailingLines = [];
    helper.keepOpen = true;
    await withFakePython(async (env) => {
      const sampler = startPointerSampler("linux", { env });
      await sampler.ready;

      const stopStartedAt = Date.now();
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          sampler.stop(),
          new Promise<never>((_, reject) => {
            deadline = setTimeout(() => reject(new Error("stop did not resolve after stdout was closed")), 2500);
          }),
        ]);
        expect(result.samples).toEqual([s(0, 10, 10)]);
        const elapsed = Date.now() - stopStartedAt;
        expect(elapsed).toBeGreaterThanOrEqual(850);
        expect(elapsed).toBeLessThan(2000);
      } finally {
        if (deadline) clearTimeout(deadline);
      }
    });
  });
});
