import { fork, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readWavInfo, wavFromPcm } from "../src/audio.js";
import { transcribeLocal } from "../src/local.js";
import { tempDir } from "./helpers.js";

vi.mock("node:child_process", () => ({ fork: vi.fn() }));

describe("local worker post-cancellation callback guards", () => {
  const createdDirs: string[] = [];

  afterEach(() => {
    vi.clearAllMocks();
    while (createdDirs.length > 0) {
      rmSync(createdDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function setupInput() {
    const dir = tempDir("clipy-local-cancel-unit-");
    createdDirs.push(dir);
    const modelDir = join(dir, "models");
    const englishDir = join(modelDir, "english-fast");
    mkdirSync(englishDir, { recursive: true });
    writeFileSync(join(englishDir, ".installed.json"), JSON.stringify({ version: "parakeet-tdt-ctc-110m-en-int8-1" }));
    writeFileSync(join(englishDir, "model.int8.onnx"), "");
    writeFileSync(join(englishDir, "tokens.txt"), "");

    const enginePath = join(dir, "engine.cjs");
    writeFileSync(enginePath, "module.exports = {};");

    const wavPath = join(dir, "audio.wav");
    writeFileSync(wavPath, wavFromPcm(Buffer.alloc(16000 * 2)));
    const progress: number[] = [];

    return {
      modelDir,
      enginePath,
      progress,
      input: {
        wavPath,
        info: await readWavInfo(wavPath),
        silences: async () => [],
        onProgress: (f: number) => progress.push(f),
      },
    };
  }

  it("ignores late worker IPC result messages after cancellation", async () => {
    const child = Object.assign(new EventEmitter(), {
      kill: vi.fn(),
      send: vi.fn(),
    });
    vi.mocked(fork).mockReturnValueOnce(child as unknown as ChildProcess);

    const { modelDir, enginePath, progress, input } = await setupInput();
    const controller = new AbortController();

    const run = transcribeLocal({ ...input, signal: controller.signal }, "english-fast", modelDir, enginePath);
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledTimes(1));

    child.emit("message", { type: "started", index: 0 });
    controller.abort();
    child.emit("message", { type: "result", index: 0, text: "late", tokens: ["late"], timestamps: [0.1] });

    await expect(run).rejects.toMatchObject({ name: "AbortError", message: "Transcription was cancelled" });
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    expect(progress).toEqual([]);
  });

  it("ignores worker exit progress updates after cancellation", async () => {
    const child = Object.assign(new EventEmitter(), {
      kill: vi.fn(),
      send: vi.fn(),
    });
    vi.mocked(fork).mockReturnValueOnce(child as unknown as ChildProcess);

    const { modelDir, enginePath, progress, input } = await setupInput();
    const controller = new AbortController();

    const run = transcribeLocal({ ...input, signal: controller.signal }, "english-fast", modelDir, enginePath);
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledTimes(1));

    child.emit("message", { type: "started", index: 0 });
    controller.abort();
    child.emit("exit", null, "SIGKILL");

    await expect(run).rejects.toMatchObject({ name: "AbortError", message: "Transcription was cancelled" });
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    expect(progress).toEqual([]);
  });
});
