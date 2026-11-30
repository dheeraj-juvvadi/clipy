import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeServer, tempDir, type FakeServer } from "./helpers.js";

// Control how the next opened file handle behaves on open or write.
const disk = vi.hoisted(() => ({
  fail: null as null | "open" | "write" | "zero" | "enospc-after-partial",
  maxWriteBytes: null as number | null,
  writes: 0,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const enospc = () => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      if (disk.fail === "open") throw enospc();
      const fh = await real.open(...args);
      const realWrite = fh.write.bind(fh);
      fh.write = (async (buffer: Uint8Array, ...rest: unknown[]) => {
        disk.writes += 1;
        if (disk.fail === "write") throw enospc();
        if (disk.fail === "zero") return { bytesWritten: 0, buffer };
        if (disk.fail === "enospc-after-partial") {
          if (disk.writes === 1) return realWrite(buffer.subarray(0, 257));
          throw enospc();
        }
        if (disk.maxWriteBytes !== null && buffer instanceof Uint8Array) {
          return realWrite(buffer.subarray(0, disk.maxWriteBytes));
        }
        return (realWrite as (...a: unknown[]) => Promise<unknown>)(buffer, ...rest);
      }) as typeof fh.write;
      return fh;
    },
  };
});

const { downloadModel, downloadResumable, downloadVerified, LOCAL_MODELS, modelStatus, ModelWriteError } = await import("../src/models.js");

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const body = Buffer.from(Array.from({ length: 32_783 }, (_, i) => i % 251));
let server: FakeServer;
const savedMultilingual = structuredClone(LOCAL_MODELS.multilingual);

beforeEach(async () => {
  disk.fail = null;
  disk.maxWriteBytes = null;
  disk.writes = 0;
  server = await fakeServer((req, res) => {
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d+)-$/.exec(range);
      const start = m ? Number(m[1]) : 0;
      const slice = body.subarray(start);
      res.statusCode = 206;
      res.setHeader("content-range", `bytes ${start}-${body.length - 1}/${body.length}`);
      res.setHeader("content-length", slice.length);
      return res.end(slice);
    }
    res.setHeader("content-length", body.length);
    res.end(body);
  });
});

afterEach(async () => {
  disk.fail = null;
  disk.maxWriteBytes = null;
  disk.writes = 0;
  LOCAL_MODELS.multilingual = structuredClone(savedMultilingual);
  await server.close();
});

describe("downloadVerified when the disk fails", () => {
  it.each(["write", "open"] as const)("says the disk is full, not that the connection dropped (fails on %s)", async (where) => {
    disk.fail = where;
    const dest = join(tempDir(), "model.bin");
    const result = downloadVerified(`${server.url}/model.bin`, dest, sha(body), "Test model");
    await expect(result).rejects.toBeInstanceOf(ModelWriteError);
    await expect(result).rejects.toThrow(`Could not save Test model to ${dest}: the disk is full (ENOSPC)`);
    await expect(result).rejects.not.toThrow(/connection dropped/);
  });

  it("still downloads normally when the disk is fine", async () => {
    const dest = join(tempDir(), "model.bin");
    await expect(downloadVerified(`${server.url}/model.bin`, dest, sha(body), "Test model")).resolves.toBeUndefined();
    expect(readFileSync(dest)).toEqual(body);
  });

  it("writes the complete file across short disk writes during fresh and resumed downloads", async () => {
    disk.maxWriteBytes = 257;
    const dest = join(tempDir(), "short.bin");
    await downloadVerified(`${server.url}/model.bin`, dest, sha(body), "Test model");
    expect(readFileSync(dest)).toEqual(body);

    const resumed = join(tempDir(), "resumed.bin");
    writeFileSync(resumed, body.subarray(0, 5000));
    await downloadResumable(`${server.url}/model.bin`, resumed, sha(body), "Test model");
    expect(readFileSync(resumed)).toEqual(body);
  });

  it("never marks a model installed when short writes occur in downloadModel", async () => {
    disk.maxWriteBytes = 257;
    const root = tempDir();
    LOCAL_MODELS.multilingual = {
      label: "Short-write test model",
      sizeBytes: body.length,
      files: [{ url: `${server.url}/model.bin`, path: "model.bin", sha256: sha(body), bytes: body.length }],
    };
    const dir = await downloadModel("multilingual", { modelDir: root });
    expect(modelStatus("multilingual", root).installed).toBe(true);
    expect(readFileSync(join(dir, "model.bin"))).toEqual(body);
  });

  it("fails with ModelWriteError when ENOSPC follows a partial write", async () => {
    disk.fail = "enospc-after-partial";
    const dest = join(tempDir(), "partial-enospc.bin");
    const result = downloadVerified(`${server.url}/model.bin`, dest, sha(body), "Test model");
    await expect(result).rejects.toBeInstanceOf(ModelWriteError);
    await expect(result).rejects.toThrow(/the disk is full \(ENOSPC\)/);
  });

  it("rejects with ModelWriteError instead of looping on a zero-progress write", async () => {
    disk.fail = "zero";
    const root = tempDir();
    const stage = join(root, "model.bin");
    mkdirSync(root, { recursive: true });
    await expect(downloadVerified(`${server.url}/model.bin`, stage, sha(body), "Test model")).rejects.toBeInstanceOf(ModelWriteError);
  });
});
