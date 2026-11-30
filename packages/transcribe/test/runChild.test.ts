import { EventEmitter, getEventListeners } from "node:events";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it } from "vitest";
import type { ChunkPlan } from "../src/chunking.js";
import { runChild, type Job, type PieceAnswer } from "../src/local.js";

/** A stand-in for the forked worker: records what it was sent and whether it was killed. */
class FakeChild extends EventEmitter {
  sent: unknown[] = [];
  killed: NodeJS.Signals | number | undefined;
  send(message: unknown): boolean {
    this.sent.push(message);
    return true;
  }
  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = signal;
    return true;
  }
  asChild(): ChildProcess {
    return this as unknown as ChildProcess;
  }
}

const job: Job = { config: {}, engine: null, wav: { path: "/tmp/x.wav", dataOffset: 44, dataBytes: 0, sampleRate: 16000 } };

function piece(index: number): ChunkPlan {
  return { index, extractStartSec: index * 10, extractDurSec: 10, keepStartSec: index * 10, keepEndSec: index * 10 + 10, hardCut: false };
}

const result = (index: number) => ({ type: "result", index, text: `p${index}`, tokens: [], timestamps: [] });

function listenerCounts(child: FakeChild) {
  return {
    message: child.listenerCount("message"),
    exit: child.listenerCount("exit"),
  };
}

describe("runChild", () => {
  it("removes its child listeners when the run is cancelled", async () => {
    const child = new FakeChild();
    const controller = new AbortController();
    const run = runChild(job, [piece(0), piece(1)], controller.signal, () => {}, () => child.asChild());
    expect(listenerCounts(child)).toEqual({ message: 1, exit: 1 });

    controller.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(child.killed).toBe("SIGKILL");
    expect(listenerCounts(child)).toEqual({ message: 0, exit: 0 });
  });

  it("does not report answers the child sends after the run was cancelled", async () => {
    const child = new FakeChild();
    const controller = new AbortController();
    const answers: Array<[number, PieceAnswer | null]> = [];
    const run = runChild(job, [piece(0), piece(1)], controller.signal, (i, a) => answers.push([i, a]), () => child.asChild());
    child.emit("message", result(0));
    controller.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });

    // Already queued on the IPC channel when the child was killed.
    child.emit("message", result(1));
    child.emit("exit", null, "SIGKILL");
    expect(answers.map(([i]) => i)).toEqual([0]);
  });

  it("keeps a listener for a late error, so it is not thrown as uncaught", async () => {
    const child = new FakeChild();
    const controller = new AbortController();
    const run = runChild(job, [piece(0)], controller.signal, () => {}, () => child.asChild());
    controller.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(() => child.emit("error", new Error("kill EPERM"))).not.toThrow();
    expect(() => child.emit("error", new Error("channel closed"))).not.toThrow();
  });

  it("removes its listeners after a normal finish, signal included", async () => {
    const child = new FakeChild();
    const controller = new AbortController();
    const run = runChild(job, [piece(0), piece(1)], controller.signal, () => {}, () => child.asChild());
    child.emit("message", { type: "started", index: 0 });
    child.emit("message", result(0));
    child.emit("message", { type: "started", index: 1 });
    child.emit("exit", 1, null);
    await expect(run).resolves.toEqual({ remaining: [] });
    expect(listenerCounts(child)).toEqual({ message: 0, exit: 0 });

    // Aborting afterwards no longer touches this child.
    controller.abort();
    expect(child.killed).toBeUndefined();
  });

  it("returns the pieces the child did not reach when it dies mid-way", async () => {
    const child = new FakeChild();
    const answers: Array<[number, PieceAnswer | null]> = [];
    const run = runChild(job, [piece(0), piece(1), piece(2)], undefined, (i, a) => answers.push([i, a]), () => child.asChild());
    child.emit("message", { type: "started", index: 0 });
    child.emit("message", result(0));
    child.emit("message", { type: "started", index: 1 });
    child.emit("exit", null, "SIGSEGV");
    const { remaining } = await run;
    expect(remaining.map((p) => p.index)).toEqual([2]);
    expect(answers).toEqual([
      [0, { text: "p0", tokens: [], timestamps: [], lang: undefined }],
      [1, null],
    ]);
  });

  it("rejects without starting a child when the signal is already aborted", async () => {
    // The signal can fire between two runs (after one child exits, before the
    // retry starts); "abort" never fires again, so the retry must check first.
    const controller = new AbortController();
    controller.abort();
    let spawned = 0;
    await expect(
      runChild(job, [piece(0)], controller.signal, () => {}, () => {
        spawned++;
        return new FakeChild().asChild();
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(spawned).toBe(0);
  });

  it("leaves listeners that other code put on the child alone", async () => {
    const child = new FakeChild();
    const other = () => {};
    child.on("message", other);
    child.on("exit", other);
    child.on("error", other);
    const run = runChild(job, [piece(0)], undefined, () => {}, () => child.asChild());
    child.emit("exit", 0, null);
    await run;
    expect(child.listeners("message")).toEqual([other]);
    expect(child.listeners("exit")).toEqual([other]);
    expect(child.listeners("error")).toContain(other);
  });

  it("does not pile up listeners on a signal reused across cancel and retry cycles", async () => {
    const controller = new AbortController();
    const children: FakeChild[] = [];
    for (let i = 0; i < 5; i++) {
      const child = new FakeChild();
      children.push(child);
      const run = runChild(job, [piece(0)], controller.signal, () => {}, () => child.asChild());
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
      child.emit("exit", null, "SIGSEGV");
      await run;
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    }
    controller.abort();
    expect(children.every((c) => c.killed === undefined)).toBe(true);
  });

  it("settles once when terminal events race", async () => {
    const child = new FakeChild();
    const answers: number[] = [];
    const run = runChild(job, [piece(0), piece(1)], undefined, (i) => answers.push(i), () => child.asChild());
    child.emit("message", { type: "started", index: 0 });
    child.emit("exit", null, "SIGSEGV");
    // A duplicate exit and a late error after it must not change the outcome.
    child.emit("exit", null, "SIGSEGV");
    expect(() => child.emit("error", new Error("late"))).not.toThrow();
    await expect(run).resolves.toEqual({ remaining: [piece(1)] });
    expect(answers).toEqual([0]);
  });

  it("rejects with the worker's fatal message when it exits after one", async () => {
    const child = new FakeChild();
    const run = runChild(job, [piece(0)], undefined, () => {}, () => child.asChild());
    child.emit("message", { type: "fatal", message: "model file is corrupt" });
    child.emit("exit", 1, null);
    await expect(run).rejects.toThrow("Local transcription failed: model file is corrupt");
    expect(listenerCounts(child)).toEqual({ message: 0, exit: 0 });
  });

  it("rejects when the worker cannot start, and an abort afterwards does nothing", async () => {
    const child = new FakeChild();
    const controller = new AbortController();
    const run = runChild(job, [piece(0)], controller.signal, () => {}, () => child.asChild());
    child.emit("error", new Error("spawn ENOENT"));
    await expect(run).rejects.toThrow("the local speech engine could not start: spawn ENOENT");
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    controller.abort();
    expect(child.killed).toBeUndefined();
  });
});
