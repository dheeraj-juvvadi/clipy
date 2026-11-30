import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { audioInput, fakeServer, hasCommand, tempDir, type FakeServer } from "./helpers.js";
import {
  ChecksumError,
  defaultModelDir,
  downloadModel,
  downloadResumable,
  downloadVerified,
  DownloadTooLargeError,
  extractArchiveMembers,
  formatBytes,
  LOCAL_MODELS,
  modelStatus,
  ModelWriteError,
  type LocalModel,
} from "../src/models.js";
import { ModelNotInstalledError, transcribeLocal } from "../src/local.js";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

let server: FakeServer;
const files = new Map<string, Buffer>();
let saved: Record<string, LocalModel>;

beforeEach(async () => {
  files.clear();
  server = await fakeServer((req, res) => {
    const body = files.get(req.url);
    if (!body) {
      res.statusCode = 404;
      return res.end();
    }
    res.setHeader("content-length", body.length);
    res.end(body);
  });
  saved = JSON.parse(JSON.stringify(LOCAL_MODELS));
});

afterEach(async () => {
  await server.close();
  Object.assign(LOCAL_MODELS, saved);
});

describe("LOCAL_MODELS", () => {
  it("pins a checksum for every file and a size for every model", () => {
    for (const m of Object.values(LOCAL_MODELS)) {
      expect(m.sizeBytes).toBeGreaterThan(50_000_000);
      expect(m.files.reduce((n, f) => n + (f.bytes ?? 0), 0)).toBe(m.sizeBytes);
      for (const f of m.files) {
        expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(f.url).toMatch(/^https:\/\//);
        for (const member of f.archive?.members ?? []) expect(member.sha256).toMatch(/^[0-9a-f]{64}$/);
      }
      // Model weights carry their own licenses, which the notices repeat.
      expect(m.license).toMatch(/^(MIT|CC-BY-4\.0)$/);
      expect(m.attribution).toMatch(/https:\/\//);
    }
  });

  it("uses a per-user cache folder", () => {
    expect(defaultModelDir()).toMatch(/clipy-local[\\/]models$/);
  });
});

describe("formatBytes", () => {
  it("formats 0 as 0 KB", () => {
    expect(formatBytes(0)).toBe("0 KB");
  });

  it("formats 999999 as 1000 KB", () => {
    expect(formatBytes(999999)).toBe("1000 KB");
  });

  it("formats 161000000 as 161 MB", () => {
    expect(formatBytes(161000000)).toBe("161 MB");
  });

  it("formats 1600000000 as 1.6 GB", () => {
    expect(formatBytes(1600000000)).toBe("1.6 GB");
  });
});

describe("defaultModelDir", () => {
  it("uses an absolute XDG_CACHE_HOME on Linux, else ~/.cache", () => {
    expect(defaultModelDir({ HOME: "/home/ana", XDG_CACHE_HOME: "/xdg" }, "linux")).toBe("/xdg/clipy-local/models");
    expect(defaultModelDir({ HOME: "/home/ana" }, "linux")).toBe("/home/ana/.cache/clipy-local/models");
    // The XDG spec says to ignore a blank or relative value, as configPath does.
    expect(defaultModelDir({ HOME: "/home/ana", XDG_CACHE_HOME: "rel/cache" }, "linux")).toBe(
      "/home/ana/.cache/clipy-local/models",
    );
    expect(defaultModelDir({ HOME: "/home/ana", XDG_CACHE_HOME: "  " }, "linux")).toBe(
      "/home/ana/.cache/clipy-local/models",
    );
  });

  it("uses Caches on macOS, ignoring XDG_CACHE_HOME", () => {
    expect(defaultModelDir({ HOME: "/Users/ana", XDG_CACHE_HOME: "/xdg" }, "darwin")).toBe(
      "/Users/ana/Library/Caches/clipy-local/models",
    );
  });

  it("uses %LOCALAPPDATA% on Windows, else the profile folder", () => {
    expect(defaultModelDir({ LOCALAPPDATA: "C:\\Users\\ana\\AppData\\Local" }, "win32")).toBe(
      "C:\\Users\\ana\\AppData\\Local\\clipy-local\\models",
    );
    expect(defaultModelDir({ USERPROFILE: "C:\\Users\\ana" }, "win32")).toBe(
      "C:\\Users\\ana\\AppData\\Local\\clipy-local\\models",
    );
  });
});

describe("downloadVerified", () => {
  it("rejects a file whose checksum does not match", async () => {
    files.set("/f.bin", Buffer.from("tampered"));
    const dest = join(tempDir(), "f.bin");
    await expect(downloadVerified(`${server.url}/f.bin`, dest, sha("original"), "Test model")).rejects.toBeInstanceOf(ChecksumError);
  });

  it("stops a download that is larger than expected, declared or streamed", async () => {
    files.set("/big.bin", Buffer.alloc(5000, 1));
    const dest = join(tempDir(), "big.bin");
    // Declared too large: refused before anything is written.
    await expect(downloadVerified(`${server.url}/big.bin`, dest, sha(Buffer.alloc(5000, 1)), "Test model", undefined, undefined, 1000)).rejects.toBeInstanceOf(
      DownloadTooLargeError,
    );
    // No Content-Length: cut off while streaming, never past the cap.
    const streamed = await fakeServer((_req, res) => {
      res.write(Buffer.alloc(800, 1));
      res.end(Buffer.alloc(800, 1));
    });
    try {
      let written = 0;
      await expect(
        downloadVerified(`${streamed.url}/x`, dest, sha("x"), "Test model", undefined, (n) => (written += n), 1000),
      ).rejects.toBeInstanceOf(DownloadTooLargeError);
      expect(written).toBeLessThanOrEqual(1000);
    } finally {
      await streamed.close();
    }
  });

  it("gives up on a connection that stops sending, and keeps going while it sends", async () => {
    const dest = join(tempDir(), "slow.bin");
    // Headers never come.
    const silent = await fakeServer(() => new Promise(() => undefined));
    // Starts, then stalls mid-body.
    const stalls = await fakeServer((_req, res) => {
      res.setHeader("content-length", 1000);
      res.write(Buffer.alloc(100, 1));
    });
    // Slow but steady: a chunk every 80 ms, well inside the idle limit, 640 ms in all.
    const body = Buffer.alloc(800, 2);
    const steady = await fakeServer(async (_req, res) => {
      res.setHeader("content-length", body.length);
      for (let i = 0; i < 8; i++) {
        res.write(body.subarray(i * 100, (i + 1) * 100));
        await new Promise((r) => setTimeout(r, 80));
      }
      res.end();
    });
    try {
      await expect(downloadVerified(`${silent.url}/x`, dest, sha("x"), "Test model", undefined, undefined, undefined, 200)).rejects.toThrow(
        /stalled/,
      );
      await expect(downloadVerified(`${stalls.url}/x`, dest, sha("x"), "Test model", undefined, undefined, undefined, 200)).rejects.toThrow(
        /stalled/,
      );
      await downloadVerified(`${steady.url}/x`, dest, sha(body), "Test model", undefined, undefined, undefined, 300);
      expect(readFileSync(dest)).toEqual(body);
    } finally {
      await Promise.all([silent.close(), stalls.close(), steady.close()]);
    }
  });

  it("reports HTTP failures with the status only", async () => {
    await expect(downloadVerified(`${server.url}/missing`, join(tempDir(), "x"), sha("x"), "Test model")).rejects.toThrow(
      "Could not download Test model (HTTP 404)",
    );
  });
});

describe("downloadModel", () => {
  function pointMultilingualAtServer(corrupt = false) {
    const parts = { "encoder.int8.onnx": "enc-bytes", "decoder.int8.onnx": "dec-bytes".repeat(1000), "tokens.txt": "tok" };
    LOCAL_MODELS.multilingual = {
      label: "Test multilingual",
      sizeBytes: 0,
      files: Object.entries(parts).map(([path, content]) => {
        files.set(`/${path}`, Buffer.from(corrupt && path === "tokens.txt" ? "bad" : content));
        return { url: `${server.url}/${path}`, sha256: sha(content), path, bytes: content.length };
      }),
    };
  }

  it("installs, verifies, writes a marker, and is idempotent", async () => {
    pointMultilingualAtServer();
    const root = tempDir();
    expect(modelStatus("multilingual", root)).toEqual({ installed: false, dir: join(root, "multilingual") });
    const progress: number[] = [];
    const dir = await downloadModel("multilingual", { modelDir: root, onProgress: (f) => progress.push(f) });
    expect(dir).toBe(join(root, "multilingual"));
    expect(modelStatus("multilingual", root).installed).toBe(true);
    expect(readFileSync(join(dir, "tokens.txt"), "utf8")).toBe("tok");
    expect(progress[progress.length - 1]).toBe(1);
    expect(progress.every((p, i) => i === 0 || p >= progress[i - 1])).toBe(true);
    expect(readdirSync(root)).toEqual(["multilingual"]);
    const requests = server.requests.length;
    await downloadModel("multilingual", { modelDir: root });
    expect(server.requests.length).toBe(requests);
  });

  it("repairs a marked install even when the damaged file has the expected size", async () => {
    pointMultilingualAtServer();
    const root = tempDir();
    const dir = await downloadModel("multilingual", { modelDir: root });
    const encoder = join(dir, "encoder.int8.onnx");
    writeFileSync(encoder, "bad-bytes"); // Same length as "enc-bytes".
    await downloadModel("multilingual", { modelDir: root });
    expect(readFileSync(encoder, "utf8")).toBe("enc-bytes");
  });

  it("installs nothing when a checksum fails and leaves no partial folder", async () => {
    pointMultilingualAtServer(true);
    const root = tempDir();
    await expect(downloadModel("multilingual", { modelDir: root })).rejects.toBeInstanceOf(ChecksumError);
    expect(modelStatus("multilingual", root).installed).toBe(false);
    expect(readdirSync(root)).toEqual([]);
  });

  it("replaces a broken install", async () => {
    pointMultilingualAtServer();
    const root = tempDir();
    mkdirSync(join(root, "multilingual"));
    writeFileSync(join(root, "multilingual", "encoder.int8.onnx"), "half");
    expect(modelStatus("multilingual", root).installed).toBe(false);
    await downloadModel("multilingual", { modelDir: root });
    expect(readFileSync(join(root, "multilingual", "encoder.int8.onnx"), "utf8")).toBe("enc-bytes");
  });

  it.runIf(hasCommand("bzip2"))("unpacks the verified files from a .tar.bz2 archive", async () => {
    const src = tempDir();
    const inner = join(src, "pkg");
    mkdirSync(inner);
    writeFileSync(join(inner, "model.int8.onnx"), "model-bytes");
    writeFileSync(join(inner, "tokens.txt"), "tokens-bytes");
    writeFileSync(join(inner, "README"), "skip me");
    execFileSync("tar", ["-cjf", join(src, "m.tar.bz2"), "-C", src, "pkg"]);
    const archive = readFileSync(join(src, "m.tar.bz2"));
    files.set("/m.tar.bz2", archive);
    const members = (bad = false) => [
      { name: "pkg/model.int8.onnx", path: "model.int8.onnx", sha256: sha(bad ? "other" : "model-bytes") },
      { name: "pkg/tokens.txt", path: "tokens.txt", sha256: sha("tokens-bytes") },
    ];
    const spec = (bad = false): LocalModel => ({
      label: "Test english",
      sizeBytes: archive.length,
      files: [{ url: `${server.url}/m.tar.bz2`, sha256: sha(archive), path: "m.tar.bz2", bytes: archive.length, archive: { members: members(bad) } }],
    });

    LOCAL_MODELS["english-fast"] = spec(true);
    const bad = tempDir();
    await expect(downloadModel("english-fast", { modelDir: bad })).rejects.toBeInstanceOf(ChecksumError);
    expect(readdirSync(bad)).toEqual([]);

    LOCAL_MODELS["english-fast"] = spec();
    const root = tempDir();
    const dir = await downloadModel("english-fast", { modelDir: root });
    expect(readdirSync(dir).sort()).toEqual([".installed.json", "model.int8.onnx", "tokens.txt"]);
    expect(readFileSync(join(dir, "model.int8.onnx"), "utf8")).toBe("model-bytes");
    expect(modelStatus("english-fast", root).installed).toBe(true);

    // The downloaded archive is gone. Verify the files that were installed from it.
    const requests = server.requests.length;
    await downloadModel("english-fast", { modelDir: root });
    expect(server.requests.length).toBe(requests);
    writeFileSync(join(dir, "tokens.txt"), "broken-bytes");
    await downloadModel("english-fast", { modelDir: root });
    expect(readFileSync(join(dir, "tokens.txt"), "utf8")).toBe("tokens-bytes");
  });

  it.runIf(hasCommand("bzip2"))("extracts a multi-chunk member by its long name and honours cancellation before unpacking", async () => {
    const src = tempDir();
    const archive = join(src, "model.tar.bz2");
    const name = "speech-model-".repeat(10) + ".onnx";
    const data = Buffer.alloc(150_003);
    for (let i = 0; i < data.length; i++) data[i] = i % 251;
    writeFileSync(join(src, name), data);
    writeFileSync(join(src, "skip"), Buffer.alloc(96_731, 7));
    execFileSync("tar", ["-cjf", archive, "-C", src, "skip", name]);
    const members = [{ name, path: "model.onnx", sha256: sha(data) }];
    const dest = tempDir();
    await expect(extractArchiveMembers(archive, members, dest, "English", AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
    expect(readdirSync(dest)).toEqual([]);
    await extractArchiveMembers(archive, members, dest, "English");
    expect(readdirSync(dest)).toEqual(["model.onnx"]);
    expect(readFileSync(join(dest, "model.onnx"))).toEqual(data);
    await expect(extractArchiveMembers(archive, [{ ...members[0], name: "absent" }], dest, "English")).rejects.toThrow("missing model.onnx");
    await expect(extractArchiveMembers(archive, members, join(dest, "absent"), "English")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.runIf(hasCommand("bzip2"))("cancels while a member is being written and preserves an existing destination", async () => {
    const src = tempDir();
    const dest = tempDir();
    const archive = join(src, "model.tar.bz2");
    const data = Buffer.alloc(8 * 1024 * 1024, 3);
    writeFileSync(join(src, "model"), data);
    execFileSync("tar", ["-cjf", archive, "-C", src, "model"]);
    writeFileSync(join(dest, "model"), "previous");
    const controller = new AbortController();
    const watcher = watch(dest, (_event, name) => {
      if (name?.endsWith(".tmp")) controller.abort();
    });
    try {
      await expect(extractArchiveMembers(archive, [{ name: "model", path: "model", sha256: sha(data) }], dest, "English", controller.signal))
        .rejects.toMatchObject({ name: "AbortError" });
    } finally {
      watcher.close();
    }
    expect(readdirSync(dest)).toEqual(["model"]);
    expect(readFileSync(join(dest, "model"), "utf8")).toBe("previous");
  });

  it.runIf(hasCommand("bzip2"))("closes archive and temp file descriptors when extraction is cancelled", async () => {
    const src = tempDir();
    const dest = tempDir();
    const archive = join(src, "model.tar.bz2");
    const data = Buffer.alloc(8 * 1024 * 1024, 3);
    writeFileSync(join(src, "model"), data);
    execFileSync("tar", ["-cjf", archive, "-C", src, "model"]);
    const realArchive = realpathSync(archive);
    const realDest = realpathSync(dest);

    for (let i = 0; i < 3; i++) {
      const controller = new AbortController();
      const watcher = watch(dest, (_event, name) => {
        if (name?.endsWith(".tmp")) controller.abort();
      });
      try {
        await expect(extractArchiveMembers(archive, [{ name: "model", path: "model", sha256: sha(data) }], dest, "English", controller.signal))
          .rejects.toMatchObject({ name: "AbortError" });
      } finally {
        watcher.close();
      }
      expect(readdirSync(dest)).toEqual([]);
    }

    if (process.platform === "linux") {
      const openPaths = readdirSync("/proc/self/fd").flatMap((fd) => {
        try {
          return [readlinkSync(`/proc/self/fd/${fd}`)];
        } catch {
          return [];
        }
      });
      expect(openPaths.some((p) => p === realArchive || p.startsWith(realDest))).toBe(false);
    } else if (process.platform === "darwin" && hasCommand("lsof", ["-v"])) {
      const out = execFileSync("lsof", ["-p", String(process.pid), "-Fn"], { encoding: "utf8" });
      const openPaths = out
        .split("\n")
        .filter((line) => line.startsWith("n"))
        .map((line) => line.slice(1));
      expect(openPaths.some((p) => p === realArchive || p.startsWith(realDest))).toBe(false);
    }

    unlinkSync(archive);
  });

  it("refuses a file larger than its pinned size and leaves no partial folder", async () => {
    pointMultilingualAtServer();
    LOCAL_MODELS.multilingual.files[1].bytes = 100;
    const root = tempDir();
    await expect(downloadModel("multilingual", { modelDir: root })).rejects.toBeInstanceOf(DownloadTooLargeError);
    expect(readdirSync(root)).toEqual([]);
  });

  it("removes its staging folder when cancelled mid-download", async () => {
    const ac = new AbortController();
    const slow = await fakeServer((_req, res) => {
      res.write(Buffer.alloc(1000, 1));
      // Never finishes; the download is cancelled while this is pending.
      setTimeout(() => ac.abort(), 100);
    });
    try {
      LOCAL_MODELS.multilingual = {
        label: "Test multilingual",
        sizeBytes: 0,
        files: [{ url: `${slow.url}/slow`, sha256: sha("x"), path: "encoder.int8.onnx", bytes: 100_000 }],
      };
      const root = tempDir();
      const p = downloadModel("multilingual", { modelDir: root, signal: ac.signal });
      // While it runs, the staging folder exists.
      while (readdirSync(root).length === 0) await new Promise((r) => setTimeout(r, 5));
      expect(readdirSync(root)[0]).toMatch(/^\.multilingual\.partial-/);
      await expect(p).rejects.toMatchObject({ name: "AbortError" });
      expect(readdirSync(root)).toEqual([]);
    } finally {
      await slow.close();
    }
  });

  it("clears staging folders left by a process that died", async () => {
    pointMultilingualAtServer();
    const root = tempDir();
    // A pid that cannot be running (above the kernel's maximum).
    const dead = join(root, ".multilingual.partial-4194305-abcd1234");
    mkdirSync(dead);
    writeFileSync(join(dead, "encoder.int8.onnx"), "half");
    // One belonging to this (live) process stays: it may be a download in progress.
    const live = join(root, `.english-fast.partial-${process.pid}-abcd1234`);
    mkdirSync(live);
    await downloadModel("multilingual", { modelDir: root });
    expect(readdirSync(root).sort()).toEqual([`.english-fast.partial-${process.pid}-abcd1234`, "multilingual"]);
  });

  it("can be cancelled", async () => {
    pointMultilingualAtServer();
    const ac = new AbortController();
    ac.abort();
    const root = tempDir();
    await expect(downloadModel("multilingual", { modelDir: root, signal: ac.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(readdirSync(root)).toEqual([]);
  });

  it("keeps an existing resumable staging folder when already aborted", async () => {
    pointMultilingualAtServer();
    const root = tempDir();
    const partial = join(root, ".multilingual.partial-4194305-abcd1234");
    mkdirSync(partial);
    writeFileSync(join(partial, "encoder.int8.onnx"), "partial");
    await expect(downloadModel("multilingual", { modelDir: root, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    expect(readdirSync(root)).toEqual([".multilingual.partial-4194305-abcd1234"]);
    expect(readFileSync(join(partial, "encoder.int8.onnx"), "utf8")).toBe("partial");
  });
});

describe("downloadModel when the model folder cannot be used", () => {
  // Windows answers ENOENT for a path under a file, and chmod does not deny writes there.
  it.skipIf(process.platform === "win32")("reports a path that is not a folder as a write error", async () => {
    const parent = tempDir();
    const file = join(parent, "not-a-folder");
    writeFileSync(file, "");
    const modelDir = join(file, "models");
    const attempt = downloadModel("multilingual", { modelDir });
    const err = (await attempt.catch((e: unknown) => e)) as NodeJS.ErrnoException & { cause?: NodeJS.ErrnoException };
    expect(err).toBeInstanceOf(ModelWriteError);
    expect(err.code).toBe("ENOTDIR");
    // The original syscall error is kept for anyone logging the cause.
    expect(err.cause?.code).toBe("ENOTDIR");
    expect(err.message).toBe(
      `Could not save ${LOCAL_MODELS.multilingual.label} to ${modelDir}: the folder cannot be written to (ENOTDIR). Nothing was installed.`,
    );
    // Nothing was attempted over the network, and no half-made folder is left behind.
    expect(server.requests).toEqual([]);
    expect(existsSync(modelDir)).toBe(false);
  });

  it("reports a model folder path that is already a file as a write error", async () => {
    const modelDir = join(tempDir(), "models");
    writeFileSync(modelDir, "");
    const attempt = downloadModel("multilingual", { modelDir });
    await expect(attempt).rejects.toBeInstanceOf(ModelWriteError);
    await expect(attempt).rejects.toThrow(
      `Could not save ${LOCAL_MODELS.multilingual.label} to ${modelDir}: the folder cannot be written to (EEXIST). Nothing was installed.`,
    );
    expect(server.requests).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("reports a folder it cannot create inside as a write error", async () => {
    const modelDir = tempDir();
    chmodSync(modelDir, 0o500);
    try {
      const attempt = downloadModel("multilingual", { modelDir });
      await expect(attempt).rejects.toBeInstanceOf(ModelWriteError);
      await expect(attempt).rejects.toThrow(
        `Could not save ${LOCAL_MODELS.multilingual.label} to ${modelDir}: the folder cannot be written to (EACCES). Nothing was installed.`,
      );
      expect(server.requests).toEqual([]);
    } finally {
      chmodSync(modelDir, 0o700);
    }
  });
});

describe("resuming an interrupted download", () => {
  const body = Buffer.from(Array.from({ length: 200_000 }, (_, i) => i % 251));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** Serves `body`, honouring `Range` unless told not to; with `drop`, the first request is cut off halfway. */
  function rangeServer(opts: { drop?: boolean; ignoreRange?: boolean } = {}) {
    let calls = 0;
    return fakeServer(async (req, res) => {
      calls++;
      if (opts.drop && calls === 1) {
        res.setHeader("content-length", body.length);
        res.write(body.subarray(0, body.length / 2));
        await sleep(50);
        res.destroy();
        return;
      }
      const range = /^bytes=(\d+)-$/.exec(String(req.headers.range ?? ""));
      if (range && !opts.ignoreRange) {
        const from = Number(range[1]);
        if (from >= body.length) {
          res.statusCode = 416;
          return res.end();
        }
        res.statusCode = 206;
        res.setHeader("content-range", `bytes ${from}-${body.length - 1}/${body.length}`);
        res.setHeader("content-length", body.length - from);
        return res.end(body.subarray(from));
      }
      res.setHeader("content-length", body.length);
      res.end(body);
    });
  }

  function oneFileModel(url: string) {
    LOCAL_MODELS.multilingual = {
      label: "Test multilingual",
      sizeBytes: body.length,
      files: [{ url: `${url}/decoder`, sha256: sha(body), path: "decoder.int8.onnx", bytes: body.length }],
    };
  }

  const partName = `decoder.int8.onnx.${sha(body).slice(0, 16)}.part`;

  it("keeps the partial file when the connection drops, and asks only for the rest next time", async () => {
    const srv = await rangeServer({ drop: true });
    try {
      oneFileModel(srv.url);
      const root = tempDir();
      await expect(downloadModel("multilingual", { modelDir: root })).rejects.toThrow(/connection dropped/);
      const [stage] = readdirSync(root);
      expect(stage).toMatch(/^\.multilingual\.partial-/);
      const have = readFileSync(join(root, stage, partName)).length;
      expect(have).toBeGreaterThan(0);
      expect(have).toBeLessThan(body.length);

      const progress: number[] = [];
      const dir = await downloadModel("multilingual", { modelDir: root, onProgress: (f) => progress.push(f) });
      expect(srv.requests).toHaveLength(2);
      expect(srv.requests[0].headers.range).toBeUndefined();
      expect(srv.requests[1].headers.range).toBe(`bytes=${have}-`);
      expect(readFileSync(join(dir, "decoder.int8.onnx"))).toEqual(body);
      expect(modelStatus("multilingual", root).installed).toBe(true);
      expect(readdirSync(root)).toEqual(["multilingual"]);
      // Progress counts the bytes kept from the first attempt and never goes backwards.
      expect(progress[1]).toBeCloseTo(have / body.length, 5);
      expect(progress.every((p, i) => i === 0 || p >= progress[i - 1])).toBe(true);
      expect(progress[progress.length - 1]).toBe(1);
    } finally {
      await srv.close();
    }
  });

  it("starts the file over when the server ignores Range and sends it whole", async () => {
    const srv = await rangeServer({ drop: true, ignoreRange: true });
    try {
      oneFileModel(srv.url);
      const root = tempDir();
      await expect(downloadModel("multilingual", { modelDir: root })).rejects.toThrow(/connection dropped/);
      const dir = await downloadModel("multilingual", { modelDir: root });
      expect(srv.requests[1].headers.range).toMatch(/^bytes=\d+-$/);
      expect(readFileSync(join(dir, "decoder.int8.onnx"))).toEqual(body);
      expect(readdirSync(root)).toEqual(["multilingual"]);
    } finally {
      await srv.close();
    }
  });

  it("resumes a partial file left by a process that died", async () => {
    const srv = await rangeServer();
    try {
      oneFileModel(srv.url);
      const root = tempDir();
      const dead = join(root, ".multilingual.partial-4194305-abcd1234");
      mkdirSync(dead);
      writeFileSync(join(dead, partName), body.subarray(0, 500));
      // Leftover of an older model version: never resumed, and not installed.
      writeFileSync(join(dead, "decoder.int8.onnx.0123456789abcdef.part"), "old version");
      const dir = await downloadModel("multilingual", { modelDir: root });
      expect(srv.requests.map((r) => r.headers.range)).toEqual(["bytes=500-"]);
      expect(readFileSync(join(dir, "decoder.int8.onnx"))).toEqual(body);
      expect(readdirSync(dir).sort()).toEqual([".installed.json", "decoder.int8.onnx"]);
      expect(readdirSync(root)).toEqual(["multilingual"]);
    } finally {
      await srv.close();
    }
  });

  it("throws away resumed bytes that fail the checksum, so they are not resumed again", async () => {
    const srv = await rangeServer();
    try {
      oneFileModel(srv.url);
      const root = tempDir();
      const dead = join(root, ".multilingual.partial-4194305-abcd1234");
      mkdirSync(dead);
      writeFileSync(join(dead, partName), Buffer.alloc(500, 7));
      await expect(downloadModel("multilingual", { modelDir: root })).rejects.toBeInstanceOf(ChecksumError);
      expect(readdirSync(root)).toEqual([]);
      // The next attempt starts clean and succeeds.
      await downloadModel("multilingual", { modelDir: root });
      expect(srv.requests.map((r) => r.headers.range)).toEqual(["bytes=500-", undefined]);
      expect(modelStatus("multilingual", root).installed).toBe(true);
    } finally {
      await srv.close();
    }
  });

  it("does not download a file again that finished before another one failed", async () => {
    const parts = { "encoder.int8.onnx": "enc-bytes", "tokens.txt": "tok" };
    LOCAL_MODELS.multilingual = {
      label: "Test multilingual",
      sizeBytes: 0,
      files: Object.entries(parts).map(([path, content]) => ({ url: `${server.url}/${path}`, sha256: sha(content), path, bytes: content.length })),
    };
    files.set("/encoder.int8.onnx", Buffer.from("enc-bytes"));
    const root = tempDir();
    await expect(downloadModel("multilingual", { modelDir: root })).rejects.toThrow("Could not download Test multilingual (HTTP 404)");
    files.set("/tokens.txt", Buffer.from("tok"));
    await downloadModel("multilingual", { modelDir: root });
    expect(server.requests.map((r) => r.url)).toEqual(["/encoder.int8.onnx", "/tokens.txt", "/tokens.txt"]);
    expect(readFileSync(join(root, "multilingual", "encoder.int8.onnx"), "utf8")).toBe("enc-bytes");
  });

  it("downloadResumable sends no request for a file already complete on disk", async () => {
    const srv = await rangeServer();
    try {
      const dest = join(tempDir(), "f.part");
      writeFileSync(dest, body);
      let reported = 0;
      await downloadResumable(`${srv.url}/f`, dest, sha(body), "Test model", undefined, (n) => (reported += n), body.length);
      expect(srv.requests).toHaveLength(0);
      expect(reported).toBe(body.length);
    } finally {
      await srv.close();
    }
  });

  it("downloadResumable starts over on 416 or on a 206 for the wrong range", async () => {
    const full = await rangeServer();
    // Answers every request with the whole file as a 206 from byte 0.
    const wrongRange = await fakeServer((_req, res) => {
      res.statusCode = 206;
      res.setHeader("content-range", `bytes 0-${body.length - 1}/${body.length}`);
      res.setHeader("content-length", body.length);
      res.end(body);
    });
    try {
      // Longer than the file and no size cap given: the server answers 416, then the file comes whole.
      const a = join(tempDir(), "a.part");
      writeFileSync(a, Buffer.concat([body, Buffer.alloc(10)]));
      await downloadResumable(`${full.url}/a`, a, sha(body), "Test model");
      expect(full.requests.map((r) => r.headers.range)).toEqual([`bytes=${body.length + 10}-`, undefined]);
      expect(readFileSync(a)).toEqual(body);

      // A 206 that does not start at byte 1000 is not appended: the file is asked for again without Range.
      const b = join(tempDir(), "b.part");
      writeFileSync(b, body.subarray(0, 1000));
      await downloadResumable(`${wrongRange.url}/b`, b, sha(body), "Test model");
      expect(wrongRange.requests.map((r) => r.headers.range)).toEqual(["bytes=1000-", undefined]);
      expect(readFileSync(b)).toEqual(body);
    } finally {
      await Promise.all([full.close(), wrongRange.close()]);
    }
  });
});

describe("transcribeLocal without a model", () => {
  it("never downloads on its own and says how to install", async () => {
    const root = tempDir();
    const err = await transcribeLocal(await audioInput(1), "english-fast", root).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ModelNotInstalledError);
    expect((err as Error).message).toMatch(/English, fast .*not installed.*104 MB download.*clipy models download english-fast/);
    expect(existsSync(join(root, "english-fast"))).toBe(false);
    expect(server.requests).toHaveLength(0);
  });
});

describe("transcribeLocal with a broken model", () => {
  it("fails with a clear error in the child process and leaves this process running", async () => {
    const root = tempDir();
    const dir = join(root, "english-fast");
    mkdirSync(dir);
    writeFileSync(join(dir, "model.int8.onnx"), "not a model");
    writeFileSync(join(dir, "tokens.txt"), "a 0\n");
    writeFileSync(join(dir, ".installed.json"), JSON.stringify({ version: "parakeet-tdt-ctc-110m-en-int8-1" }));
    expect(modelStatus("english-fast", root).installed).toBe(true);
    await expect(transcribeLocal(await audioInput(2), "english-fast", root)).rejects.toThrow(/Local transcription failed/);
  });
});


describe("unknown local model", () => {
  it("lists the models you can pick when the name is wrong", () => {
    expect(() => modelStatus("nope" as never)).toThrow(/Unknown local model "nope"\. Available models: english-fast, multilingual/);
  });

  it("gives the same hint when downloading", async () => {
    await expect(downloadModel("nope" as never)).rejects.toThrow(/Available models: english-fast, multilingual/);
  });
});