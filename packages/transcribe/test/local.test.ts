import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveThreads, transcribe } from "../src/index.js";
import { recognizerConfig, transcribeLocal } from "../src/local.js";
import { readWavInfo, wavFromPcm } from "../src/audio.js";
import type { AudioInput } from "../src/providers/common.js";
import { audioInput, tempDir } from "./helpers.js";

/** A model folder that reads as installed, holding empty files. */
function fakeParakeetDir(): string {
  const root = tempDir();
  const dir = join(root, "english-fast");
  mkdirSync(dir);
  writeFileSync(join(dir, "model.int8.onnx"), "");
  writeFileSync(join(dir, "tokens.txt"), "");
  writeFileSync(join(dir, ".installed.json"), JSON.stringify({ version: "parakeet-tdt-ctc-110m-en-int8-1" }));
  return root;
}

/** A speech engine that answers every piece with these tokens and start times (seconds into the piece). */
function fakeEngine(tokens: string[], timestamps: number[]): string {
  const path = join(tempDir(), "engine.cjs");
  const answer = JSON.stringify({ text: tokens.join(""), tokens, timestamps });
  writeFileSync(
    path,
    `exports.OfflineRecognizer = { createAsync: async () => ({ createStream: () => ({ acceptWaveform() {} }), decodeAsync: async () => (${answer}) }) };`,
  );
  return path;
}

describe("resolveThreads", () => {
  it("defaults to max(1, min(4, floor(available / 2)))", () => {
    expect(resolveThreads(undefined, 1)).toBe(1);
    expect(resolveThreads(undefined, 2)).toBe(1);
    expect(resolveThreads(undefined, 4)).toBe(2);
    expect(resolveThreads(undefined, 8)).toBe(4);
    expect(resolveThreads(undefined, 16)).toBe(4);
  });

  it("accepts explicit integer counts from 1 to available", () => {
    expect(resolveThreads(1, 8)).toBe(1);
    expect(resolveThreads(6, 8)).toBe(6);
    expect(resolveThreads(8, 8)).toBe(8);
    const hostMax = Math.max(1, availableParallelism());
    expect(resolveThreads(hostMax)).toBe(hostMax);
  });

  it("rejects out-of-range and non-integer thread counts", () => {
    expect(() => resolveThreads(0, 8)).toThrow(/threads must be an integer from 1 to 8/);
    expect(() => resolveThreads(-2, 8)).toThrow(/threads must be an integer from 1 to 8/);
    expect(() => resolveThreads(9, 8)).toThrow(/threads must be an integer from 1 to 8/);
    expect(() => resolveThreads(2.5, 8)).toThrow(/threads must be an integer from 1 to 8/);
    expect(() => resolveThreads(Number.NaN, 8)).toThrow(/threads must be an integer from 1 to 8/);
  });
});

describe("recognizerConfig", () => {
  it("passes numThreads to both local model configs", () => {
    const parakeet = recognizerConfig("english-fast", "/tmp/models", 6) as { modelConfig: { numThreads: number } };
    const whisper = recognizerConfig("multilingual", "/tmp/models", 3) as { modelConfig: { numThreads: number } };
    expect(parakeet.modelConfig.numThreads).toBe(6);
    expect(whisper.modelConfig.numThreads).toBe(3);
  });
});

describe("threads validation before starting", () => {
  it("rejects invalid threads in transcribe before probing or extracting", async () => {
    const stages: string[] = [];
    await expect(
      transcribe(
        "/nonexistent/missing-recording.mp4",
        { kind: "local", model: "english-fast" },
        { threads: 0, onProgress: (p) => stages.push(p.stage) },
      ),
    ).rejects.toThrow(/threads must be an integer from 1 to/);
    expect(stages).toEqual([]);
  });

  it("rejects invalid threads in transcribeLocal before checking the model", async () => {
    const tooMany = Math.max(1, availableParallelism()) + 1;
    await expect(transcribeLocal(await audioInput(1), "english-fast", tempDir(), undefined, tooMany)).rejects.toThrow(
      /threads must be an integer from 1 to/,
    );
  });
});

describe("local transcription cancellation", () => {
  const createdDirs: string[] = [];

  afterEach(() => {
    while (createdDirs.length > 0) {
      const dir = createdDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupFakeLocalFixture(options: { crashOnDecode?: number } = {}) {
    const dir = tempDir("clipy-local-cancel-");
    createdDirs.push(dir);

    const modelDir = join(dir, "models");
    const englishDir = join(modelDir, "english-fast");
    mkdirSync(englishDir, { recursive: true });
    writeFileSync(join(englishDir, ".installed.json"), JSON.stringify({ version: "parakeet-tdt-ctc-110m-en-int8-1" }));
    writeFileSync(join(englishDir, "model.int8.onnx"), "");
    writeFileSync(join(englishDir, "tokens.txt"), "");

    const multiDir = join(modelDir, "multilingual");
    mkdirSync(multiDir, { recursive: true });
    writeFileSync(join(multiDir, ".installed.json"), JSON.stringify({ version: "whisper-base-int8-1" }));
    writeFileSync(join(multiDir, "encoder.int8.onnx"), "");
    writeFileSync(join(multiDir, "decoder.int8.onnx"), "");
    writeFileSync(join(multiDir, "tokens.txt"), "");

    const markerPath = join(dir, "worker-invocations.log");
    const counterPath = join(dir, "decode-count.txt");
    writeFileSync(markerPath, "");
    writeFileSync(counterPath, "0");

    const enginePath = join(dir, "fake-engine.cjs");
    const crashTarget = options.crashOnDecode ?? 0;
    writeFileSync(
      enginePath,
      [
        'const fs = require("node:fs");',
        `const markerPath = ${JSON.stringify(markerPath)};`,
        `const counterPath = ${JSON.stringify(counterPath)};`,
        `const crashOnDecode = ${crashTarget};`,
        "module.exports = {",
        "  OfflineRecognizer: {",
        "    async createAsync() {",
        '      fs.appendFileSync(markerPath, "init\\n");',
        "      return {",
        "        createStream() {",
        "          return { acceptWaveform() {} };",
        "        },",
        "        async decodeAsync() {",
        '          const count = Number(fs.readFileSync(counterPath, "utf8")) + 1;',
        "          fs.writeFileSync(counterPath, String(count));",
        "          if (crashOnDecode > 0 && count === crashOnDecode) {",
        "            process.exit(1);",
        "          }",
        '          fs.appendFileSync(markerPath, "decode\\n");',
        '          return { text: "hello", tokens: ["hello"], timestamps: [0.1] };',
        "        },",
        "      };",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const readInvocations = (): string[] =>
      readFileSync(markerPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean);

    return { dir, modelDir, enginePath, readInvocations };
  }

  async function makeSyntheticAudioInput(
    dir: string,
    seconds: number,
    overrides: Partial<AudioInput> = {},
  ): Promise<AudioInput> {
    const samples = Math.round(seconds * 16000);
    const pcm = Buffer.alloc(samples * 2);
    for (let i = 0; i < samples; i++) pcm.writeInt16LE((i % 2000) - 1000, i * 2);
    const wavPath = join(dir, "audio.wav");
    writeFileSync(wavPath, wavFromPcm(pcm));
    return {
      wavPath,
      info: await readWavInfo(wavPath),
      silences: async () => [],
      ...overrides,
    };
  }

  it("does not start a worker when cancelled during asynchronous silence analysis", async () => {
    const { dir, modelDir, enginePath, readInvocations } = setupFakeLocalFixture();
    const controller = new AbortController();
    const progress: number[] = [];

    const input = await makeSyntheticAudioInput(dir, 1, {
      signal: controller.signal,
      silences: async () => {
        controller.abort();
        return [];
      },
      onProgress: (f) => progress.push(f),
    });

    await expect(transcribeLocal(input, "english-fast", modelDir, enginePath)).rejects.toMatchObject({
      name: "AbortError",
      message: "Transcription was cancelled",
    });
    expect(readInvocations()).toEqual([]);
    expect(progress).toEqual([]);
  });

  it("does not start a worker when cancelled during asynchronous noSpeech analysis", async () => {
    const { dir, modelDir, enginePath, readInvocations } = setupFakeLocalFixture();
    const controller = new AbortController();

    const input = await makeSyntheticAudioInput(dir, 1, {
      signal: controller.signal,
      noSpeech: async () => {
        controller.abort();
        return [];
      },
    });

    await expect(transcribeLocal(input, "english-fast", modelDir, enginePath)).rejects.toMatchObject({
      name: "AbortError",
      message: "Transcription was cancelled",
    });
    expect(readInvocations()).toEqual([]);
  });

  it("does not start a replacement worker when cancelled during progress after a worker crash", async () => {
    const { dir, modelDir, enginePath, readInvocations } = setupFakeLocalFixture({ crashOnDecode: 1 });
    const controller = new AbortController();

    const input = await makeSyntheticAudioInput(dir, 40, {
      signal: controller.signal,
      onProgress: () => {
        controller.abort();
      },
    });

    await expect(transcribeLocal(input, "multilingual", modelDir, enginePath)).rejects.toMatchObject({
      name: "AbortError",
      message: "Transcription was cancelled",
    });
    expect(readInvocations()).toEqual(["init"]);
  });

  it("does not start a replacement worker when cancelled asynchronously between worker restarts", async () => {
    const { dir, modelDir, enginePath, readInvocations } = setupFakeLocalFixture({ crashOnDecode: 1 });
    const controller = new AbortController();

    const input = await makeSyntheticAudioInput(dir, 40, {
      signal: controller.signal,
      onProgress: () => {
        queueMicrotask(() => controller.abort());
      },
    });

    await expect(transcribeLocal(input, "multilingual", modelDir, enginePath)).rejects.toMatchObject({
      name: "AbortError",
      message: "Transcription was cancelled",
    });
    expect(readInvocations()).toEqual(["init"]);
  });

  it("rejects with AbortError when cancelled asynchronously as the final worker exits", async () => {
    const { dir, modelDir, enginePath, readInvocations } = setupFakeLocalFixture({ crashOnDecode: 2 });
    const controller = new AbortController();
    const progress: number[] = [];

    const input = await makeSyntheticAudioInput(dir, 40, {
      signal: controller.signal,
      onProgress: (f) => {
        progress.push(f);
        if (progress.length === 2) {
          queueMicrotask(() => controller.abort());
        }
      },
    });

    await expect(transcribeLocal(input, "multilingual", modelDir, enginePath)).rejects.toMatchObject({
      name: "AbortError",
      message: "Transcription was cancelled",
    });
    expect(readInvocations()).toEqual(["init", "decode"]);
    expect(progress).toEqual([0.5, 1]);
  });

  it("rejects with AbortError and closes the active worker's socket when cancelled during inference", async () => {
    const { dir, modelDir } = setupFakeLocalFixture();
    const controller = new AbortController();

    const withWatchdog = <T>(promise: Promise<T>, ms: number, label: string): Promise<T> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
        promise.then(
          (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          (err) => {
            clearTimeout(timer);
            reject(err);
          },
        );
      });

    let resolveStarted!: () => void;
    let rejectStarted!: (err: Error) => void;
    const started = new Promise<void>((resolve, reject) => {
      resolveStarted = resolve;
      rejectStarted = reject;
    });
    started.catch(() => {});
    let activeSocket: Socket | null = null;
    let resolveSocketClosed!: () => void;
    const socketClosed = new Promise<void>((r) => {
      resolveSocketClosed = r;
    });

    const server = createServer((socket) => {
      activeSocket = socket;
      socket.on("error", () => {});
      socket.once("close", () => resolveSocketClosed());
      resolveStarted();
    });
    server.on("error", (err) => rejectStarted(err));

    let run: Promise<unknown> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
      const port = (server.address() as { port: number }).port;

      const hangingEngine = join(dir, "hanging-engine.cjs");
      writeFileSync(
        hangingEngine,
        [
          'const net = require("node:net");',
          "module.exports = {",
          "  OfflineRecognizer: {",
          "    async createAsync() {",
          "      return {",
          "        createStream() { return { acceptWaveform() {} }; },",
          "        decodeAsync() {",
          `          net.connect(${port}, "127.0.0.1");`,
          "          return new Promise(() => {});",
          "        },",
          "      };",
          "    },",
          "  },",
          "};",
        ].join("\n"),
      );

      const input = await makeSyntheticAudioInput(dir, 1, {
        signal: controller.signal,
      });

      run = transcribeLocal(input, "english-fast", modelDir, hangingEngine);
      run.catch(() => {});
      await withWatchdog(Promise.race([started, run]), 2_500, "active worker connection");
      controller.abort();

      await expect(run).rejects.toMatchObject({
        name: "AbortError",
        message: "Transcription was cancelled",
      });
      await withWatchdog(socketClosed, 1_500, "worker socket closure");
    } finally {
      if (!controller.signal.aborted) controller.abort();
      await run?.catch(() => {});
      (activeSocket as Socket | null)?.destroy();
      if (server.listening) await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("rejects with AbortError when cancelled during preparation even if all chunks are skipped", async () => {
    const { dir, modelDir, enginePath, readInvocations } = setupFakeLocalFixture();
    const controller = new AbortController();
    const progress: number[] = [];

    const input = await makeSyntheticAudioInput(dir, 40, {
      signal: controller.signal,
      silences: async () => [{ startSec: 0, endSec: 40 }],
      noSpeech: async () => {
        controller.abort();
        return [{ startSec: 0, endSec: 40 }];
      },
      onProgress: (f) => progress.push(f),
    });

    await expect(transcribeLocal(input, "multilingual", modelDir, enginePath)).rejects.toMatchObject({
      name: "AbortError",
      message: "Transcription was cancelled",
    });
    expect(readInvocations()).toEqual([]);
    expect(progress).toEqual([]);
  });

  it("preserves uncancelled local transcription with the fake engine", async () => {
    const { dir, modelDir, enginePath, readInvocations } = setupFakeLocalFixture();
    const progress: number[] = [];

    const input = await makeSyntheticAudioInput(dir, 1, {
      onProgress: (f) => progress.push(f),
    });

    const result = await transcribeLocal(input, "english-fast", modelDir, enginePath);
    expect(result.engine).toBe("local:english-fast");
    expect(result.segments).toHaveLength(1);
    expect(result.segments[0].text).toBe("hello");
    expect(readInvocations()).toEqual(["init", "decode"]);
    expect(progress[progress.length - 1]).toBe(1);
  });

  it("preserves worker crash recovery and previously completed pieces when uncancelled", async () => {
    const { dir, modelDir, enginePath, readInvocations } = setupFakeLocalFixture({ crashOnDecode: 2 });
    const progress: number[] = [];

    const input = await makeSyntheticAudioInput(dir, 60, {
      onProgress: (f) => progress.push(f),
    });

    const result = await transcribeLocal(input, "multilingual", modelDir, enginePath);
    expect(result.engine).toBe("local:multilingual");
    expect(result.segments).toHaveLength(2);
    expect(result.segments.map((s) => s.text)).toEqual(["hello", "hello"]);
    expect(result.segments[0].endMs).toBeLessThanOrEqual(result.segments[1].startMs);
    expect(result.gaps).toHaveLength(1);
    expect(result.gaps[0].reason).toBe("the local model could not transcribe this part");
    expect(result.gaps[0].startMs).toBeGreaterThanOrEqual(result.segments[0].endMs);
    expect(result.gaps[0].endMs).toBeLessThanOrEqual(result.segments[1].startMs);
    expect(readInvocations()).toEqual(["init", "decode", "init", "decode"]);
    expect(progress).toEqual([1 / 3, 2 / 3, 1, 1]);
  });
});

// The worker runs from its TypeScript source here, so Node must strip types.
describe.runIf(process.features.typescript)("transcribeLocal timeline", () => {
  it("cuts the last segment at the end of the recording when speech runs to the end", async () => {
    // A 3 s take: "open settings", a pause, then "click save" whose last
    // token starts 0.2 s before the end. Each segment ends 0.4 s after its
    // last token's start, so the second would run to 3.2 s.
    const engine = fakeEngine([" open", " settings", " click", " save"], [0.5, 1.0, 2.3, 2.8]);
    const r = await transcribeLocal(await audioInput(3), "english-fast", fakeParakeetDir(), engine);
    expect(r.segments).toEqual([
      { startMs: 500, endMs: 1400, text: "open settings" },
      { startMs: 2300, endMs: 3000, text: "click save" },
    ]);
  });
});
