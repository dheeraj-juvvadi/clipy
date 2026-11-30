import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { open, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { countAudioTracks, detectSilences, extractAudio, ffmpegPath, measureMeanVolume, probeMedia, readWavInfo, readWavSlice, wavFromPcm } from "../src/audio.js";
import { transcribe } from "../src/index.js";
import type { AudioTrack } from "../src/types.js";
import { fakeServer, ffmpeg, hasFfmpeg, json, tempDir } from "./helpers.js";

const dir = tempDir();
const video = join(dir, "clip.mp4");
const gappy = join(dir, "gappy.m4a");
const silentVideo = join(dir, "silent.mp4");

function ff(args: string[]) {
  execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", ...args]);
}

beforeAll(() => {
  if (!hasFfmpeg) return;
  // 3 s of 48 kHz stereo tone with a small video track.
  ff(["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3", "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=3", "-ac", "2", "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", video]);
  // tone 2 s, silence 2 s, tone 2 s
  ff([
    "-f", "lavfi", "-i", "sine=frequency=300:duration=2",
    "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono:d=2",
    "-f", "lavfi", "-i", "sine=frequency=300:duration=2",
    "-filter_complex", "[0:a]aresample=44100[a];[2:a]aresample=44100[c];[a][1:a][c]concat=n=3:v=0:a=1",
    "-c:a", "aac", gappy,
  ]);
  ff(["-f", "lavfi", "-i", "color=c=red:s=64x64:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", silentVideo]);
});

describe("extractAudio", () => {
  const prev = process.env.CLIPY_FFMPEG;
  afterEach(() => {
    if (prev === undefined) delete process.env.CLIPY_FFMPEG;
    else process.env.CLIPY_FFMPEG = prev;
  });

  it.runIf(hasFfmpeg)("turns a video into 16 kHz mono 16-bit WAV", async () => {
    const out = join(dir, "clip.wav");
    await extractAudio(video, out);
    const info = await readWavInfo(out);
    expect(info).toMatchObject({ sampleRate: 16000, channels: 1, bitsPerSample: 16 });
    expect(info.durationSec).toBeGreaterThan(2.9);
    expect(info.durationSec).toBeLessThan(3.2);
    const slice = await readWavSlice(out, info, 1, 0.5);
    expect(slice.readUInt32LE(40)).toBe(16000);
  });

  it("says clearly when ffmpeg is missing", async () => {
    process.env.CLIPY_FFMPEG = "/nonexistent/ffmpeg";
    await expect(extractAudio(video, join(dir, "x.wav"))).rejects.toThrow(/ffmpeg was not found/);
  });

  it("treats a blank CLIPY_FFMPEG as unset and ignores spaces around a path", () => {
    process.env.CLIPY_FFMPEG = " \n";
    expect(ffmpegPath()).toBe("ffmpeg");
    process.env.CLIPY_FFMPEG = " /opt/ffmpeg/bin/ffmpeg\n";
    expect(ffmpegPath()).toBe("/opt/ffmpeg/bin/ffmpeg");
  });

  it.runIf(hasFfmpeg)("says clearly when the file has no audio", async () => {
    await expect(extractAudio(silentVideo, join(dir, "y.wav"))).rejects.toThrow(/no audio track/);
  });

  it("can be cancelled", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(extractAudio(video, join(dir, "z.wav"), ac.signal)).rejects.toThrow(/cancelled/);
  });
});

describe.skipIf(!hasFfmpeg)("probeMedia", () => {
  it.each([
    ["on one line", "Demo - Duration: 00:42:00.00"],
    ["on its own line", "Demo\n  Duration: 00:42:00.00"],
    ["after a Unicode line separator", "Demo\u2028  Duration: 00:42:00.00"],
  ])("ignores a duration written in the title %s", async (_name, title) => {
    const titled = join(dir, "titled.mkv");
    ff(["-f", "lavfi", "-i", "color=s=64x64:r=10:d=1", "-c:v", "mpeg4", "-metadata", `title=${title}`, titled]);
    expect((await probeMedia(titled)).durationSec).toBe(1);
  });
});

describe.skipIf(!hasFfmpeg)("audio streams written in metadata", () => {
  // A line that looks like ffmpeg's own stream line, in a title.
  const fake = "Stream #0:1: Audio: aac (LC), 48000 Hz, stereo";
  const titles = [
    ["as the whole title", fake],
    ["after other words", `Demo - ${fake}`],
    ["on its own line", `Demo\n  ${fake}`],
    ["after a Unicode line separator", `Demo\u2028  ${fake}`],
  ];

  it.each(titles)("does not count a stream line written in the title of a file with no audio, %s", async (_name, title) => {
    const titled = join(dir, "titled-silent.mkv");
    ff(["-f", "lavfi", "-i", "color=s=64x64:r=10:d=1", "-c:v", "mpeg4", "-metadata", `title=${title}`, titled]);
    expect(await countAudioTracks(titled)).toBe(0);
    expect((await probeMedia(titled)).hasAudio).toBe(false);
  });

  it.each(titles)("counts one track for a file with one audio stream and a stream line in its title, %s", async (_name, title) => {
    const titled = join(dir, "titled-tone.mkv");
    ff(["-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "aac", "-metadata", `title=${title}`, titled]);
    expect(await countAudioTracks(titled)).toBe(1);
    // "mix" asks for every track; counting the title as a second one used to fail with "no audio track".
    const out = join(dir, "titled-tone.wav");
    await extractAudio(titled, out, undefined, "mix");
    expect((await readWavInfo(out)).durationSec).toBeGreaterThan(0.9);
  });
});

describe.skipIf(!hasFfmpeg)("extractAudio with more than one audio track", () => {
  // A take that keeps two sounds apart: track 0 is stereo silence (the system
  // sound), track 1 a mono tone (the microphone). On its own ffmpeg picks the
  // track with the most channels, so the tone is left out.
  const twoTracks = join(dir, "two-tracks.mp4");
  const meanDb = async (track: AudioTrack | undefined, name: string) => {
    const out = join(dir, name);
    await extractAudio(twoTracks, out, undefined, track);
    // AAC silence decodes to about -91 dB rather than -inf; null means -inf.
    return (await measureMeanVolume(out)) ?? -Infinity;
  };

  beforeAll(() => {
    ff([
      "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=3",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3",
      "-map", "0:a", "-map", "1:a", "-c:a", "aac", twoTracks,
    ]);
  });

  it("counts the audio tracks", async () => {
    expect(await countAudioTracks(twoTracks)).toBe(2);
    expect(await countAudioTracks(video)).toBe(1);
    expect(await countAudioTracks(silentVideo)).toBe(0);
  });

  it("keeps ffmpeg's own pick by default, which here is the silent track", async () => {
    expect(await meanDb(undefined, "track-default.wav")).toBeLessThan(-60);
  });

  it("takes the track asked for", async () => {
    expect(await meanDb(0, "track-0.wav")).toBeLessThan(-60);
    expect(await meanDb(1, "track-1.wav")).toBeGreaterThan(-35);
  });

  it("mixes every track, so the tone is in", async () => {
    expect(await meanDb("mix", "track-mix.wav")).toBeGreaterThan(-35);
  });

  it("keeps a track that starts late on the recording's timeline, mixed or alone", async () => {
    // 3 s of silence, and a 2 s tone whose first sample is at 1 s.
    const delayed = join(dir, "delayed-track.mkv");
    ff([
      "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=3",
      "-itsoffset", "1", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
      "-map", "0:a", "-map", "1:a", "-c:a", "pcm_s16le", delayed,
    ]);
    for (const track of ["mix", 1] as const) {
      const out = join(dir, `delayed-${track}.wav`);
      await extractAudio(delayed, out, undefined, track);
      expect((await readWavInfo(out)).durationSec).toBeCloseTo(3, 1);
      const [first, ...rest] = await detectSilences(out);
      expect(first.startSec).toBeCloseTo(0, 1);
      expect(first.endSec).toBeCloseTo(1, 1);
      expect(rest).toEqual([]);
    }
  });

  it("says clearly when the track does not exist", async () => {
    await expect(extractAudio(twoTracks, join(dir, "track-2.wav"), undefined, 2)).rejects.toThrow(
      /has 2 audio tracks, so there is no audio track 2 \(tracks are numbered from 0\)/,
    );
  });

  it("refuses a track that is not a whole number from 0", async () => {
    await expect(extractAudio(twoTracks, join(dir, "track-bad.wav"), undefined, -1)).rejects.toThrow(/whole number from 0/);
    await expect(extractAudio(twoTracks, join(dir, "track-bad.wav"), undefined, 1.5)).rejects.toThrow(/whole number from 0/);
  });

  it("still reports a file with no audio as having no audio track", async () => {
    await expect(extractAudio(silentVideo, join(dir, "track-none.wav"), undefined, "mix")).rejects.toThrow(/no audio track/);
  });
});

describe.skipIf(!hasFfmpeg)("MPEG-TS program audio", () => {
  const shared = join(dir, "shared.ts");
  beforeAll(() => {
    ff([
      "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-map", "0:a", "-c:a", "mp2",
      "-metadata:s:a:0", "language=eng", "-program", "program_num=1:st=0", "-program", "program_num=2:st=0", shared,
    ]);
  });

  it("counts one stream shared by two programs once", async () => {
    expect(await countAudioTracks(shared)).toBe(1);
  });

  it("mixes the shared stream into the same PCM as track zero", async () => {
    const first = join(dir, "first.wav");
    const mix = join(dir, "mix.wav");
    await extractAudio(shared, first, undefined, 0);
    await extractAudio(shared, mix, undefined, "mix");
    const info = await readWavInfo(mix);
    expect(info).toMatchObject({ sampleRate: 16000, channels: 1, bitsPerSample: 16 });
    expect(info.dataBytes).toBeGreaterThan(0);
    const pcm = readFileSync(mix).subarray(info.dataOffset, info.dataOffset + info.dataBytes);
    expect(pcm.some(byte => byte !== 0)).toBe(true);
    const firstInfo = await readWavInfo(first);
    expect(pcm.equals(readFileSync(first).subarray(firstInfo.dataOffset, firstInfo.dataOffset + firstInfo.dataBytes))).toBe(true);
  });

  it("rejects a second audio ordinal when both programs use the first", async () => {
    await expect(extractAudio(shared, join(dir, "missing.wav"), undefined, 1)).rejects.toThrow(/has 1 audio track, so there is no audio track 1/);
  });

  it("counts distinct streams with identical audio formats separately", async () => {
    const distinct = join(dir, "distinct.mkv");
    ff([
      "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-map", "0:a", "-map", "0:a", "-c:a", "mp2",
      // Header-like text in the title is not a third stream.
      "-metadata", "title=Stream listing\u2028  Stream #0:2: Audio: mp2", distinct,
    ]);
    expect(await countAudioTracks(distinct)).toBe(2);
  });

  it("transcribes the shared stream when mixing is requested", async () => {
    const server = await fakeServer((_req, res) => json(res, {
      results: { utterances: [{ start: 0, end: 0.5, transcript: "Shared track." }] },
    }));
    try {
      const result = await transcribe(shared, { kind: "deepgram", apiKey: "test", baseUrl: server.url }, { audioTrack: "mix" });
      expect(server.requests).toHaveLength(1);
      expect(result.segments).toEqual([{ startMs: 0, endMs: 500, text: "Shared track." }]);
      expect(result.gaps).not.toContainEqual(expect.objectContaining({ reason: "no audio track" }));
    } finally {
      await server.close();
    }
  });
});

describe("detectSilences", () => {
  it.runIf(hasFfmpeg)("finds the silent stretch", async () => {
    const wav = join(dir, "gappy.wav");
    await extractAudio(gappy, wav);
    const spans = await detectSilences(wav);
    expect(spans.length).toBeGreaterThanOrEqual(1);
    const mid = spans.find((s) => s.startSec > 1.5 && s.endSec < 4.5);
    expect(mid).toBeDefined();
    expect(mid!.endSec - mid!.startSec).toBeGreaterThan(1.5);
  });
});

describe("readWavSlice", () => {
  const path = join(dir, "slice.wav");
  const pcm = Buffer.from(Array.from({ length: 32_000 }, (_, i) => (i % 251) + 1));

  beforeAll(async () => {
    await writeFile(path, wavFromPcm(pcm));
  });

  async function withShortReads<T>(max: number, read: () => Promise<T>): Promise<T> {
    const handle = await open(path, "r");
    const prototype = Object.getPrototypeOf(handle);
    await handle.close();
    const originalRead = prototype.read;
    prototype.read = function (
      this: typeof handle,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ) {
      return originalRead.call(this, buffer, offset, Math.min(length, max), position);
    };
    try {
      return await read();
    } finally {
      prototype.read = originalRead;
    }
  }

  it("fills a full slice across short reads", async () => {
    const info = await readWavInfo(path);
    const slice = await withShortReads(257, () => readWavSlice(path, info, 0, 1));
    expect(slice.subarray(44)).toEqual(pcm);
  });

  it("fills a slice from a non-zero start across short reads", async () => {
    const info = await readWavInfo(path);
    const slice = await withShortReads(257, () => readWavSlice(path, info, 0.25, 0.5));
    expect(slice.subarray(44)).toEqual(pcm.subarray(8_000, 24_000));
  });

  it("rejects a truncated audio slice", async () => {
    const short = join(dir, "slice-truncated.wav");
    await writeFile(short, wavFromPcm(pcm));
    const info = await readWavInfo(short);
    await truncate(short, 44 + 16_000);
    await expect(readWavSlice(short, info, 0, 1)).rejects.toThrow(/unexpected end of audio/);
  });
});

describe("transcribe with transcription off", () => {
  it.runIf(hasFfmpeg)("returns no segments and one gap over the file, and cleans up its temp folder", async () => {
    const prevTmpdir = process.env.TMPDIR;
    const prevTemp = process.env.TEMP;
    const prevTmp = process.env.TMP;
    const scratch = tempDir();
    process.env.TMPDIR = scratch;
    process.env.TEMP = scratch;
    process.env.TMP = scratch;
    const stages: string[] = [];
    let r;
    try {
      expect(tmpdir()).toBe(scratch);
      r = await transcribe(video, { kind: "none" }, { onProgress: (p) => stages.push(p.stage) });
    } finally {
      if (prevTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpdir;
      if (prevTemp === undefined) delete process.env.TEMP;
      else process.env.TEMP = prevTemp;
      if (prevTmp === undefined) delete process.env.TMP;
      else process.env.TMP = prevTmp;
    }
    expect(r.segments).toEqual([]);
    expect(r.engine).toBe("none");
    expect(r.gaps).toHaveLength(1);
    expect(r.gaps[0]).toMatchObject({ startMs: 0, reason: "transcription off" });
    expect(r.gaps[0].endMs).toBeGreaterThan(2900);
    expect(stages).toContain("extract");
    expect(readdirSync(scratch)).toEqual([]);
  });
});

describe.skipIf(!hasFfmpeg)("an input ffmpeg cannot read", () => {
  // `none` fails while probing the length; a hosted kind fails while extracting
  // the audio, before any request (nothing listens on port 9).
  const kinds = [
    ["transcription off", { kind: "none" }],
    ["a hosted kind", { kind: "openai-compatible", baseUrl: "http://127.0.0.1:9", apiKey: "k", model: "m" }],
  ] as const;

  describe.each(kinds)("with %s", (_label, config) => {
    it("says when the file does not exist", async () => {
      const missing = join(dir, "missing.mp4");
      await expect(transcribe(missing, config)).rejects.toThrow(`${missing} does not exist`);
    });

    it("says when the file is not a video or audio file", async () => {
      const text = join(dir, "notes.txt");
      writeFileSync(text, "just some text\n");
      await expect(transcribe(text, config)).rejects.toThrow(`${text} is not a video or audio file`);
    });

    // On Windows ffmpeg reports a folder as "Permission denied", not "Is a directory".
    it("says when the path is a folder", async () => {
      const folder = tempDir();
      await expect(transcribe(folder, config)).rejects.toThrow(`${folder} is a folder`);
    });

    // Windows ignores the mode bits and root reads anything, so only a POSIX user can check this.
    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("says when the file cannot be opened", async () => {
      const locked = join(tempDir(), "locked.mp4");
      copyFileSync(video, locked);
      chmodSync(locked, 0o000);
      await expect(transcribe(locked, config)).rejects.toThrow(`${locked} cannot be opened: permission denied`);
    });
  });

  // Choosing a track reads the track list first, which used to give only "ffmpeg could not read".
  describe.each([0, "mix"] as const)("with audioTrack %s", (track) => {
    const config = { kind: "openai-compatible", baseUrl: "http://127.0.0.1:9", apiKey: "k", model: "m" } as const;

    it("says when the file does not exist", async () => {
      const missing = join(dir, "missing.mp4");
      await expect(transcribe(missing, config, { audioTrack: track })).rejects.toThrow(`${missing} does not exist`);
    });

    it("says when the file is not a video or audio file", async () => {
      const text = join(dir, "notes.txt");
      writeFileSync(text, "just some text\n");
      await expect(transcribe(text, config, { audioTrack: track })).rejects.toThrow(`${text} is not a video or audio file`);
    });

    it("says when the path is a folder", async () => {
      const folder = tempDir();
      await expect(transcribe(folder, config, { audioTrack: track })).rejects.toThrow(`${folder} is a folder`);
    });
  });
});
