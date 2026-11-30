import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { transcribe } from "../src/index.js";
import { transcribeAssemblyAI } from "../src/providers/assemblyai.js";
import { transcribeDeepgram } from "../src/providers/deepgram.js";
import { transcribeElevenLabs } from "../src/providers/elevenlabs.js";
import { GeminiTranscript, transcribeGemini } from "../src/providers/gemini.js";
import { ProviderError, request, requestJson, retryAfterMs } from "../src/providers/http.js";
import { isTextOnlyModel, transcribeOpenAICompatible } from "../src/providers/openai.js";
import { languageCode, runInPieces } from "../src/providers/common.js";
import { transcribeRevAI } from "../src/providers/revai.js";
import { transcribeSpeechmatics } from "../src/providers/speechmatics.js";
import { ffmpeg, hasFfmpeg, audioInput, fakeServer, formData, json, tempDir, wavSeconds, type FakeServer, type Handler, type Recorded } from "./helpers.js";

const KEY = "fake-test-key-SECRETKEY-123";
const SECRET_TEXT = "the-secret-transcript-words";

let server: FakeServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

/** A failing provider: errors name provider and status, never the key or the body. */
async function expectSafeError(p: Promise<unknown>, provider: string, status: number) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ProviderError);
  const msg = (err as Error).message;
  expect(msg).toContain(provider);
  expect(msg).toContain(String(status));
  expect(msg).not.toContain(KEY);
  expect(msg).not.toContain(SECRET_TEXT);
  expect((err as ProviderError).status).toBe(status);
}

function wavFile(path: string): File {
  return new File([new Uint8Array(readFileSync(path))], "audio.wav", { type: "audio/wav" });
}

/** Compare every byte, including the WAV and field order. The MIME boundary is random on each serialization. */
async function expectMultipart(req: Recorded, fields: Record<string, string | File>) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  const reference = new Response(form);
  const boundary = (type: string) => type.split("boundary=")[1];
  const actualBoundary = boundary(String(req.headers["content-type"]));
  expect(actualBoundary).toBeTruthy();
  const bytes = Buffer.from(await reference.arrayBuffer()).toString("latin1");
  const expected = bytes.replaceAll(boundary(reference.headers.get("content-type")!), actualBoundary);
  expect(req.body.equals(Buffer.from(expected, "latin1"))).toBe(true);
}

describe("openai-compatible", () => {
  it.each([undefined, "en"])("posts verbose_json with segment timestamps (language %s) and maps seconds to ms", async (language) => {
    server = await fakeServer(async (req, res) => {
      json(res, {
        text: "hello world. second",
        language: "english",
        segments: [
          { id: 0, start: 0.5, end: 1.25, text: " hello world." },
          { id: 1, start: 1.5, end: 2.0, text: " second" },
        ],
      });
    });
    const input = await audioInput(3);
    const r = await transcribeOpenAICompatible(input, { baseUrl: `${server.url}/v1/`, apiKey: KEY, model: "whisper-1", language });
    expect(r.segments).toEqual([
      { startMs: 500, endMs: 1250, text: "hello world." },
      { startMs: 1500, endMs: 2000, text: "second" },
    ]);
    expect(r.language).toBe(language ?? "en");
    expect(r.engine).toBe("openai-compatible:whisper-1");
    expect(input.progress.at(-1)).toBe(1);

    const [req] = server.requests;
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/v1/audio/transcriptions");
    expect(req.headers.authorization).toBe(`Bearer ${KEY}`);
    await expectMultipart(req, {
      file: wavFile(input.wavPath), model: "whisper-1", response_format: "verbose_json",
      "timestamp_granularities[]": "segment", ...(language ? { language } : {}),
    });
  });

  it("splits audio over the upload limit at silences and offsets each piece", async () => {
    const seen: number[] = [];
    server = await fakeServer(async (req, res) => {
      const file = (await formData(req)).get("file") as File;
      const dur = wavSeconds(Buffer.from(await file.arrayBuffer()));
      seen.push(dur);
      json(res, { segments: [{ start: 0.5, end: 1.5, text: `piece ${seen.length}` }] });
    });
    // 25 s of audio, 10 s upload limit, silences at 7-8 and 16-17 s.
    const input = await audioInput(25, [
      { startSec: 7, endSec: 8 },
      { startSec: 16, endSec: 17 },
    ]);
    const r = await transcribeOpenAICompatible(input, { baseUrl: server.url, apiKey: KEY, model: "whisper-large-v3-turbo", language: "es" }, { maxUploadBytes: 44 + 10 * 32000 });
    for (const req of server.requests) expect((await formData(req)).get("language")).toBe("es");
    expect(r.language).toBe("es");
    expect(seen).toHaveLength(3);
    expect(seen.every((s) => s <= 10)).toBe(true);
    expect(seen.map((s) => Math.round(s * 10) / 10)).toEqual([7.5, 9, 8.5]);
    expect(r.segments).toEqual([
      { startMs: 500, endMs: 1500, text: "piece 1" },
      { startMs: 8000, endMs: 9000, text: "piece 2" },
      { startMs: 17000, endMs: 18000, text: "piece 3" },
    ]);
  });

  it("sends no Authorization header when the key is empty (local servers)", async () => {
    server = await fakeServer((_req, res) => json(res, { text: "just text" }));
    const r = await transcribeOpenAICompatible(await audioInput(2), { baseUrl: server.url, apiKey: "", model: "m" });
    expect(server.requests[0].headers.authorization).toBeUndefined();
    // No segments: one segment over the piece.
    expect(r.segments).toEqual([{ startMs: 0, endMs: 2000, text: "just text" }]);
  });

  it.each([
    ["english", "en"],
    ["chinese", "zh"],
    ["Cantonese", "yue"],
    ["en", "en"],
  ])("reports the verbose_json language %j as %j", async (reported, code) => {
    server = await fakeServer((_req, res) => json(res, { language: reported, segments: [{ start: 0, end: 1, text: "ok" }] }));
    const r = await transcribeOpenAICompatible(await audioInput(2), { baseUrl: server.url, apiKey: KEY, model: "whisper-1" });
    expect(r.language).toBe(code);
  });

  it("has no language when the name is unknown", async () => {
    server = await fakeServer((_req, res) => json(res, { language: "klingon", segments: [{ start: 0, end: 1, text: "ok" }] }));
    const r = await transcribeOpenAICompatible(await audioInput(2), { baseUrl: server.url, apiKey: KEY, model: "whisper-1" });
    expect(r.language).toBeUndefined();
  });

  it.runIf(hasFfmpeg)("leaves language out of the transcribe() result when the name is unknown", async () => {
    server = await fakeServer((_req, res) => json(res, { language: "klingon", segments: [{ start: 0, end: 1, text: "ok" }] }));
    const media = join(tempDir(), "tone.wav");
    execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=duration=2", media]);
    const r = await transcribe(media, { kind: "openai-compatible", baseUrl: server.url, apiKey: KEY, model: "whisper-1" });
    expect(r).not.toHaveProperty("language");
  });

  it("reports HTTP errors without the key or the body", async () => {
    server = await fakeServer((_req, res) => json(res, { error: { message: `bad key ${KEY} ${SECRET_TEXT}` } }, 401));
    await expectSafeError(transcribeOpenAICompatible(await audioInput(1), { baseUrl: server.url, apiKey: KEY, model: "m" }), "openai-compatible", 401);
  });

  it("reports a clearer 404 error without the key or the body", async () => {
    server = await fakeServer((_req, res) => json(res, { error: { message: `missing ${KEY} ${SECRET_TEXT}` } }, 404));
    const err = await transcribeOpenAICompatible(await audioInput(1), { baseUrl: server.url, apiKey: KEY, model: "m" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).status).toBe(404);
    const msg = (err as Error).message;
    expect(msg).toContain("openai-compatible");
    expect(msg).toContain("404");
    expect(msg).toMatch(/endpoint or model not found/i);
    expect(msg).toMatch(/base URL/i);
    expect(msg).toMatch(/model name/i);
    expect(msg).not.toContain(KEY);
    expect(msg).not.toContain(SECRET_TEXT);
  });

  it.runIf(hasFfmpeg)("works end to end through transcribe() from a media file", async () => {
    server = await fakeServer((_req, res) => json(res, { language: "en", segments: [{ start: 0, end: 1, text: "ok" }] }));
    const dir = tempDir();
    const media = join(dir, "tone.m4a");
    execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=duration=2", "-c:a", "aac", media]);
    const stages = new Set<string>();
    const r = await transcribe(media, { kind: "openai-compatible", baseUrl: server.url, apiKey: KEY, model: "whisper-large-v3-turbo" }, { onProgress: (p) => stages.add(p.stage) });
    expect(r).toEqual({ segments: [{ startMs: 0, endMs: 1000, text: "ok" }], engine: "openai-compatible:whisper-large-v3-turbo", language: "en", gaps: [] });
    expect([...stages]).toEqual(["extract", "transcribe"]);
  });

  describe("GPT-4o transcribe models (json only, no timestamps)", () => {
    it.each([
      ["gpt-4o-transcribe", true],
      ["gpt-4o-mini-transcribe", true],
      ["gpt-4o-mini-transcribe-2025-12-15", true],
      ["gpt-4o-transcribe-diarize", true],
      ["GPT-4o-Transcribe", true],
      ["openai/gpt-4o-mini-transcribe", true],
      ["whisper-1", false],
      ["whisper-large-v3-turbo", false],
      ["gpt-4o", false],
      ["gpt-4o-transcriber", false],
      ["my-gpt-4o-transcribe", false],
    ])("treats %s as text only: %s", (model, textOnly) => {
      expect(isTextOnlyModel(model)).toBe(textOnly);
    });

    it.each([
      ["gpt-4o-transcribe", "json", []],
      ["gpt-4o-mini-transcribe", "json", []],
      ["whisper-1", "verbose_json", ["segment"]],
    ])("sends %s response_format=%s and granularities %j", async (model, format, granularities) => {
      server = await fakeServer((_req, res) => json(res, { text: "hi", segments: [{ start: 0, end: 1, text: "hi" }] }));
      await transcribeOpenAICompatible(await audioInput(2), { baseUrl: server.url, apiKey: KEY, model });
      const form = await formData(server.requests[0]);
      expect(form.get("model")).toBe(model);
      expect(form.get("response_format")).toBe(format);
      expect(form.getAll("timestamp_granularities[]")).toEqual(granularities);
    });

    it("turns the text into one segment trimmed to the speech in the piece", async () => {
      server = await fakeServer((_req, res) => json(res, { text: " hello there ", usage: { type: "duration", seconds: 3 } }));
      // 3 s with silence for the first 0.8 s and the last 0.5 s.
      const input = await audioInput(3, [
        { startSec: 0, endSec: 0.8 },
        { startSec: 2.5, endSec: 3 },
      ]);
      const r = await transcribeOpenAICompatible(input, { baseUrl: server.url, apiKey: KEY, model: "gpt-4o-transcribe" });
      expect(r.segments).toEqual([{ startMs: 800, endMs: 2500, text: "hello there" }]);
      expect(r.engine).toBe("openai-compatible:gpt-4o-transcribe");
      expect(r.language).toBeUndefined();
    });

    it("trims each piece with its own silences when the audio is split", async () => {
      const seen: number[] = [];
      server = await fakeServer(async (req, res) => {
        const file = (await formData(req)).get("file") as File;
        seen.push(wavSeconds(Buffer.from(await file.arrayBuffer())));
        json(res, { text: `piece ${seen.length}` });
      });
      // 25 s, 10 s upload limit: cut at the silences at 7-8 s and 16-17 s, as for whisper-1.
      const input = await audioInput(25, [
        { startSec: 0, endSec: 1 },
        { startSec: 7, endSec: 8 },
        { startSec: 16, endSec: 17 },
      ]);
      const r = await transcribeOpenAICompatible(input, { baseUrl: server.url, apiKey: KEY, model: "gpt-4o-mini-transcribe" }, { maxUploadBytes: 44 + 10 * 32000 });
      expect(seen.map((s) => Math.round(s * 10) / 10)).toEqual([7.5, 9, 8.5]);
      expect(r.segments).toEqual([
        { startMs: 1000, endMs: 7000, text: "piece 1" },
        { startMs: 8000, endMs: 16000, text: "piece 2" },
        { startMs: 17000, endMs: 25000, text: "piece 3" },
      ]);
    });

    it("looks for silences only when a GPT-4o model returned text", async () => {
      let asked = 0;
      const counted = async (seconds: number) => {
        const input = await audioInput(seconds);
        return { ...input, silences: async () => (asked++, []) };
      };
      server = await fakeServer((_req, res) => json(res, { text: "", segments: [{ start: 0, end: 1, text: "ok" }] }));
      await transcribeOpenAICompatible(await counted(2), { baseUrl: server.url, apiKey: KEY, model: "whisper-1" });
      expect(asked).toBe(0);
      await server.close();

      server = await fakeServer((_req, res) => json(res, { text: "  " }));
      const empty = await transcribeOpenAICompatible(await counted(2), { baseUrl: server.url, apiKey: KEY, model: "gpt-4o-transcribe" });
      expect(empty.segments).toEqual([]);
      expect(asked).toBe(0);
    });
  });
});

describe("deepgram", () => {
  it.each([undefined, "fr"])("posts the raw WAV with a Token header (language %s) and maps utterances", async (language) => {
    server = await fakeServer((_req, res) =>
      json(res, {
        results: {
          channels: [{ detected_language: "en", alternatives: [{ transcript: "x" }] }],
          utterances: [
            { start: 0.25, end: 1.5, transcript: "Hello there." },
            { start: 2, end: 2.75, transcript: "Bye." },
          ],
        },
      }),
    );
    const input = await audioInput(3);
    const r = await transcribeDeepgram(input, { apiKey: KEY, baseUrl: server.url, language });
    expect(r.segments).toEqual([
      { startMs: 250, endMs: 1500, text: "Hello there." },
      { startMs: 2000, endMs: 2750, text: "Bye." },
    ]);
    expect(r.language).toBe(language ?? "en");
    expect(r.engine).toBe("deepgram:nova-3");
    const [req] = server.requests;
    const selection = language ? "language=fr" : "detect_language=true";
    expect(req.url).toBe(`/v1/listen?model=nova-3&smart_format=true&punctuate=true&utterances=true&${selection}`);
    expect("speaker" in r.segments[0]).toBe(false);
    expect(req.headers.authorization).toBe(`Token ${KEY}`);
    expect(req.headers["content-type"]).toBe("audio/wav");
    expect(req.body.equals(readFileSync(input.wavPath))).toBe(true);
  });

  it("sends diarize with an explicit language and labels utterances", async () => {
    server = await fakeServer((_req, res) =>
      json(res, {
        results: {
          channels: [{ detected_language: "en", alternatives: [{ transcript: "x" }] }],
          utterances: [
            { start: 0.25, end: 1.5, transcript: "Hello there.", speaker: 0 },
            { start: 2, end: 2.75, transcript: "Hi back.", speaker: 1 },
          ],
        },
      }),
    );
    const r = await transcribeDeepgram(await audioInput(3), { apiKey: KEY, baseUrl: server.url, diarize: true, language: "en" });
    expect(r.segments).toEqual([
      { startMs: 250, endMs: 1500, text: "Hello there.", speaker: "0" },
      { startMs: 2000, endMs: 2750, text: "Hi back.", speaker: "1" },
    ]);
    const url = new URL(server.requests[0].url, "http://x");
    expect(url.searchParams.get("diarize")).toBe("true");
    expect(url.searchParams.get("language")).toBe("en");
    expect(url.searchParams.has("detect_language")).toBe(false);
  });

  it("splits fallback words by speaker when diarize is enabled", async () => {
    server = await fakeServer((_req, res) =>
      json(res, {
        results: {
          channels: [
            {
              alternatives: [
                {
                  words: [
                    { word: "hi", punctuated_word: "Hi", start: 0, end: 0.3, speaker: 0 },
                    { word: "sam", punctuated_word: "Sam.", start: 0.3, end: 0.6, speaker: 0 },
                    { word: "hey", punctuated_word: "Hey", start: 0.65, end: 0.9, speaker: 1 },
                  ],
                },
              ],
            },
          ],
        },
      }),
    );
    const r = await transcribeDeepgram(await audioInput(1), { apiKey: KEY, baseUrl: server.url, diarize: true });
    expect(r.segments).toEqual([
      { startMs: 0, endMs: 600, text: "Hi Sam.", speaker: "0" },
      { startMs: 650, endMs: 900, text: "Hey", speaker: "1" },
    ]);
  });

  it("does not emit speaker labels when diarize is off even if the answer carries them", async () => {
    server = await fakeServer((_req, res) =>
      json(res, {
        results: {
          utterances: [{ start: 0, end: 1, transcript: "Hello.", speaker: 0 }],
        },
      }),
    );
    const r = await transcribeDeepgram(await audioInput(1), { apiKey: KEY, baseUrl: server.url, diarize: false });
    expect(r.segments).toEqual([{ startMs: 0, endMs: 1000, text: "Hello." }]);
    expect("speaker" in r.segments[0]).toBe(false);
    expect(new URL(server.requests[0].url, "http://x").searchParams.has("diarize")).toBe(false);
  });

  it("keeps segment times inside the recording", async () => {
    server = await fakeServer((_req, res) =>
      json(res, {
        results: {
          channels: [{ alternatives: [{ transcript: "x" }] }],
          utterances: [
            { start: -0.2, end: 1, transcript: "Early." },
            { start: 2.5, end: 3.4, transcript: "Late." },
            { start: 3.5, end: 4, transcript: "Beyond." },
          ],
        },
      }),
    );
    const r = await transcribeDeepgram(await audioInput(3), { apiKey: KEY, baseUrl: server.url });
    expect(r.segments).toEqual([
      { startMs: 0, endMs: 1000, text: "Early." },
      { startMs: 2500, endMs: 3000, text: "Late." },
    ]);
  });

  it.each(["en", undefined])("falls back to English words when there are no utterances (language %s)", async (language) => {
    server = await fakeServer((_req, res) =>
      json(res, {
        results: {
          channels: [
            {
              detected_language: language,
              alternatives: [
                {
                  words: [
                    { word: "hi", punctuated_word: "Hi", start: 0, end: 0.4 },
                    { word: "you", punctuated_word: "you.", start: 0.4, end: 0.8 },
                  ],
                },
              ],
            },
          ],
        },
      }),
    );
    const r = await transcribeDeepgram(await audioInput(1), { apiKey: KEY, baseUrl: server.url, model: "nova-2", language: "es" });
    expect(server.requests[0].url).toContain("model=nova-2&");
    expect(server.requests[0].url).toContain("&language=es");
    expect(r.language).toBe("es");
    expect(r.segments).toEqual([{ startMs: 0, endMs: 800, text: "Hi you." }]);
    expect(r.engine).toBe("deepgram:nova-2");
  });

  it("joins Japanese word pieces but keeps the space in a Latin name", async () => {
    const alternative = {
      transcript: "まず GitHub Actions を 開き ます。 次 に",
      confidence: 0.99,
      words: [
        { word: "まず", punctuated_word: "まず", start: 0.2, end: 0.6 },
        { word: "github", punctuated_word: "GitHub", start: 0.6, end: 1.2 },
        { word: "actions", punctuated_word: "Actions", start: 1.2, end: 1.9 },
        { word: "を", punctuated_word: "を", start: 1.9, end: 2.1 },
        { word: "開き", punctuated_word: "開き", start: 2.1, end: 2.7 },
        { word: "ます", punctuated_word: "ます。", start: 2.7, end: 3.4 },
        { word: "次", punctuated_word: "次", start: 3.45, end: 3.7 },
        { word: "に", punctuated_word: "に", start: 3.7, end: 3.9 },
      ],
    };
    server = await fakeServer((_req, res) => json(res, { results: { channels: [{ detected_language: "ja", alternatives: [alternative] }] } }));
    const r = await transcribeDeepgram(await audioInput(4), { apiKey: KEY, baseUrl: server.url });
    expect(r.segments).toEqual([
      { startMs: 200, endMs: 3400, text: "まずGitHub Actionsを開きます。" },
      { startMs: 3450, endMs: 3900, text: "次に" },
    ]);
  });

  it("keeps meaningful spaces when the alternative formats Chinese and Latin together", async () => {
    const transcript = "打开 GitHub CLI。";
    const words = ["打", "开", "Git", "Hub", "CLI。"].map((word, i) => ({ word, start: i / 5, end: (i + 1) / 5, confidence: 0.99 }));
    const channel = { detected_language: "zh-CN", alternatives: [{ transcript, words }] };
    server = await fakeServer((_req, res) => json(res, { results: { channels: [channel] } }));
    const r = await transcribeDeepgram(await audioInput(1), { apiKey: KEY, baseUrl: server.url });
    expect(r.segments).toEqual([{ startMs: 0, endMs: 1000, text: transcript }]);
  });

  it("reports HTTP errors safely", async () => {
    server = await fakeServer((_req, res) => json(res, { err_msg: SECRET_TEXT }, 402));
    await expectSafeError(transcribeDeepgram(await audioInput(1), { apiKey: KEY, baseUrl: server.url }), "deepgram", 402);
  });
});

describe("assemblyai", () => {
  async function queuedJob(onPoll: Handler) {
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
      if (req.method === "POST") return json(res, { id: "t1", status: "queued" });
      return onPoll(req, res);
    });
    return { apiKey: KEY, baseUrl: server.url };
  }

  it("expires between polls without sending another status request", async () => {
    let polls = 0;
    const config = await queuedJob((_req, res) => {
      polls++;
      json(res, { id: "t1", status: "completed" });
    });
    await expect(transcribeAssemblyAI(await audioInput(1), config, { pollIntervalMs: 200, timeoutMs: 30 }))
      .rejects.toThrow("timed out waiting for the transcript");
    expect(polls).toBe(0);
  });

  it.each(["deadline", "caller"] as const)("interrupts a partial status response on %s cancellation", async (cause) => {
    const controller = new AbortController();
    let responseClosed: Promise<boolean> | undefined;
    const config = await queuedJob((_req, res) => {
      res.write('{"id":"t1",');
      if (cause === "caller") controller.abort();
      // Bound the test even if the client ignores its deadline.
      const finish = setTimeout(() => res.end('"status":"completed"}'), 1000);
      responseClosed = new Promise((resolve) => res.once("close", () => {
        clearTimeout(finish);
        resolve(res.writableEnded);
      }));
    });
    const input = await audioInput(1);
    const result = transcribeAssemblyAI({ ...input, signal: controller.signal }, config, {
      pollIntervalMs: 1,
      timeoutMs: cause === "deadline" ? 200 : 5000,
    });
    if (cause === "caller") await expect(result).rejects.toMatchObject({ name: "AbortError" });
    else await expect(result).rejects.toMatchObject({ name: "ProviderError", message: expect.stringContaining("timed out waiting for the transcript") });
    expect(await responseClosed).toBe(false);
  });

  it.each([undefined, "jv"])("uploads, starts a job (language %s), polls, and groups words (ms) into segments", async (language) => {
    let polls = 0;
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "https://cdn.example/upload/abc" });
      if (req.url === "/v2/transcript" && req.method === "POST") return json(res, { id: "t1", status: "queued" });
      if (req.url === "/v2/transcript/t1") {
        polls++;
        if (polls < 2) return json(res, { id: "t1", status: "processing" });
        return json(res, {
          id: "t1",
          status: "completed",
          language_code: language ? "jw" : "en_us",
          text: "One two. Three",
          words: [
            { text: "One", start: 100, end: 400 },
            { text: "two.", start: 400, end: 3500 },
            { text: "Three", start: 5000, end: 5400 },
          ],
        });
      }
      json(res, {}, 404);
    });
    const input = await audioInput(6);
    const r = await transcribeAssemblyAI(input, { apiKey: KEY, baseUrl: server.url, language }, { pollIntervalMs: 5 });
    expect(r.segments).toEqual([
      { startMs: 100, endMs: 3500, text: "One two." },
      { startMs: 5000, endMs: 5400, text: "Three" },
    ]);
    expect(r.language).toBe(language ?? "en");
    expect(r.engine).toBe("assemblyai");
    const [upload, create] = server.requests;
    expect(upload.headers.authorization).toBe(KEY);
    expect(upload.headers["content-type"]).toBe("application/octet-stream");
    expect(upload.body.equals(readFileSync(input.wavPath))).toBe(true);
    expect(create.headers.authorization).toBe(KEY);
    expect(create.body.toString()).toBe(JSON.stringify({
      audio_url: "https://cdn.example/upload/abc", ...(language ? { language_code: "jw" } : { language_detection: true }),
    }));
    expect(server.requests.slice(2).map((req) => [req.method, req.url, req.body.length]))
      .toEqual([["GET", "/v2/transcript/t1", 0], ["GET", "/v2/transcript/t1", 0]]);
    expect(polls).toBe(2);
  });

  it("passes the model as speech_models and prefers utterances", async () => {
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
      if (req.method === "POST") return json(res, { id: "t2", status: "completed", utterances: [{ text: "Hi.", start: 0, end: 900 }] });
      json(res, {}, 404);
    });
    const r = await transcribeAssemblyAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url, model: "universal" }, { pollIntervalMs: 5 });
    expect(JSON.parse(server.requests[1].body.toString()).speech_models).toEqual(["universal"]);
    expect(JSON.parse(server.requests[1].body.toString())).not.toHaveProperty("speaker_labels");
    expect(r.segments).toEqual([{ startMs: 0, endMs: 900, text: "Hi." }]);
    expect(r.engine).toBe("assemblyai:universal");
  });

  it("sends speaker_labels with an explicit language and labels utterances", async () => {
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
      if (req.method === "POST") {
        return json(res, {
          id: "t-diarize",
          status: "completed",
          utterances: [
            { text: "First turn.", start: 100, end: 1100, speaker: "A" },
            { text: "Second turn.", start: 1200, end: 2200, speaker: "B" },
          ],
        });
      }
      json(res, {}, 404);
    });
    const r = await transcribeAssemblyAI(await audioInput(3), { apiKey: KEY, baseUrl: server.url, diarize: true, language: "en" }, { pollIntervalMs: 5 });
    expect(JSON.parse(server.requests[1].body.toString())).toEqual({ audio_url: "u", language_code: "en", speaker_labels: true });
    expect(r.segments).toEqual([
      { startMs: 100, endMs: 1100, text: "First turn.", speaker: "A" },
      { startMs: 1200, endMs: 2200, text: "Second turn.", speaker: "B" },
    ]);
  });

  it("splits AssemblyAI words on speaker change when utterances are absent", async () => {
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
      return json(res, {
        id: "t-words",
        status: "completed",
        words: [
          { text: "One", start: 0, end: 200, speaker: "A" },
          { text: "two", start: 200, end: 400, speaker: "B" },
        ],
      });
    });
    const r = await transcribeAssemblyAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url, diarize: true }, { pollIntervalMs: 5 });
    expect(r.segments).toEqual([
      { startMs: 0, endMs: 200, text: "One", speaker: "A" },
      { startMs: 200, endMs: 400, text: "two", speaker: "B" },
    ]);
  });

  it("omits speaker_labels and speaker fields when diarize is off", async () => {
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
      return json(res, {
        id: "t-off",
        status: "completed",
        utterances: [{ text: "Hi.", start: 0, end: 500, speaker: "A" }],
      });
    });
    const r = await transcribeAssemblyAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url, diarize: false }, { pollIntervalMs: 5 });
    expect(JSON.parse(server.requests[1].body.toString())).not.toHaveProperty("speaker_labels");
    expect(r.segments).toEqual([{ startMs: 0, endMs: 500, text: "Hi." }]);
    expect("speaker" in r.segments[0]).toBe(false);
  });

  it.each([
    { language: "ja", words: ["次", "は", "GitHub", "Actions", "です。"], text: "次はGitHub Actionsです。" },
    { language: "th", words: ["สวัสดี", "ครับ", "วันนี้", "อากาศ", "ดี"], text: "สวัสดีครับ วันนี้อากาศดี" },
    { language: "ko", words: ["화면을", "여세요."], text: "화면을 여세요." },
  ])("keeps the transcript's word spacing with $language word timings", async ({ language, words, text }) => {
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
      if (req.method === "POST") return json(res, { id: "t", status: "queued", text: null });
      return json(res, {
        id: "t", status: "completed", language_code: language, text, utterances: null,
        words: words.map((word, i) => ({ text: word, start: 100 + i * 300, end: 400 + i * 300, confidence: 0.99, speaker: null })),
      });
    });
    const r = await transcribeAssemblyAI(await audioInput(2), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 1 });
    expect(r.segments).toEqual([{ startMs: 100, endMs: 100 + words.length * 300, text }]);
    expect(r.language).toBe(language);
  });

  it("fails cleanly when the job errors, without the provider's message", async () => {
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
      return json(res, { id: "t3", status: "error", error: SECRET_TEXT });
    });
    const err = await transcribeAssemblyAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toMatch(/assemblyai/);
    expect((err as Error).message).not.toContain(SECRET_TEXT);
  });

  it("reports HTTP errors safely", async () => {
    server = await fakeServer((_req, res) => json(res, { error: SECRET_TEXT }, 401));
    await expectSafeError(transcribeAssemblyAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }), "assemblyai", 401);
  });

  it("survives transient HTTP errors while polling and resets the streak after a good poll", async () => {
    const replies = [503, 429, "processing", 502, 502, 502, 502, "completed"] as const;
    let polls = 0;
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
      if (req.url === "/v2/transcript" && req.method === "POST") return json(res, { id: "t-retry", status: "queued" });
      if (req.url === "/v2/transcript/t-retry") {
        const reply = replies[polls++];
        if (typeof reply === "number") return json(res, { error: SECRET_TEXT }, reply);
        if (reply === "completed") return json(res, { id: "t-retry", status: "completed", utterances: [{ text: "Recovered.", start: 0, end: 800 }] });
        return json(res, { id: "t-retry", status: "processing" });
      }
      json(res, {}, 404);
    });
    const r = await transcribeAssemblyAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 });
    expect(r.segments).toEqual([{ startMs: 0, endMs: 800, text: "Recovered." }]);
    expect(polls).toBe(replies.length);
  });

  it("fails immediately on non-transient HTTP 401 while polling", async () => {
    let polls = 0;
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
      if (req.url === "/v2/transcript" && req.method === "POST") return json(res, { id: "t-401", status: "queued" });
      polls++;
      return json(res, { error: SECRET_TEXT }, 401);
    });
    await expectSafeError(transcribeAssemblyAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 }), "assemblyai", 401);
    expect(polls).toBe(1);
  });

  it("fails once consecutive transient polling errors reach the limit", async () => {
    let polls = 0;
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
      if (req.url === "/v2/transcript" && req.method === "POST") return json(res, { id: "t-503", status: "queued" });
      polls++;
      // 500, not 503: the HTTP layer retries a 503 once itself (see request()).
      return json(res, { error: SECRET_TEXT }, 500);
    });
    await expectSafeError(transcribeAssemblyAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 }), "assemblyai", 500);
    expect(polls).toBe(5);
  });
});

describe("elevenlabs", () => {
  it.each([undefined, "en"])("posts multipart with xi-api-key (language %s) and groups words, skipping spacing", async (language) => {
    server = await fakeServer((_req, res) =>
      json(res, {
        language_code: "eng",
        text: "Good morning. Again",
        words: [
          { text: "Good", start: 0.1, end: 0.4, type: "word" },
          { text: " ", start: 0.4, end: 0.45, type: "spacing" },
          { text: "morning.", start: 0.45, end: 3.2, type: "word" },
          { text: "(laughs)", start: 3.3, end: 3.6, type: "audio_event" },
          { text: "Again", start: 5, end: 5.5, type: "word" },
        ],
      }),
    );
    const input = await audioInput(6);
    const r = await transcribeElevenLabs(input, { apiKey: KEY, baseUrl: server.url, language });
    expect(r.segments).toEqual([
      { startMs: 100, endMs: 3200, text: "Good morning." },
      { startMs: 5000, endMs: 5500, text: "Again" },
    ]);
    expect(r.language).toBe(language ?? "en");
    expect(r.engine).toBe("elevenlabs:scribe_v2");
    const [req] = server.requests;
    expect(req.url).toBe("/v1/speech-to-text");
    expect(req.headers["xi-api-key"]).toBe(KEY);
    expect(req.headers.authorization).toBeUndefined();
    await expectMultipart(req, {
      model_id: "scribe_v2", file: wavFile(input.wavPath), timestamps_granularity: "word", tag_audio_events: "false",
      ...(language ? { language_code: language } : {}),
    });
  });

  it("joins Japanese character tokens, including a literal space inside a Latin name", async () => {
    const text = "画面でAI Lab。";
    server = await fakeServer((_req, res) => json(res, {
      language_code: "jpn", language_probability: 0.99, text,
      words: Array.from(text, (char, i) => ({
        type: "word", text: char, start: (i + 1) / 10, end: (i + 2) / 10, speaker_id: "speaker_0",
      })),
    }));
    const r = await transcribeElevenLabs(await audioInput(2), { apiKey: KEY, baseUrl: server.url });
    expect(r.segments).toEqual([{ startMs: 100, endMs: 1100, text }]);
    expect(r.language).toBe("ja");
  });

  it("keeps Mandarin spacing tokens inside a segment without timing the spaces or audio events", async () => {
    server = await fakeServer((_req, res) => json(res, {
      language_code: "zho", text: "使用 D L。(音乐)打开GitHub Actions。",
      words: [
        { type: "word", text: "使", start: 0.1, end: 0.2 },
        { type: "word", text: "用", start: 0.2, end: 0.3 },
        { type: "spacing", text: " ", start: 0.3, end: 0.4 },
        { type: "word", text: "D", start: 0.4, end: 0.5 },
        { type: "spacing", text: " ", start: null, end: null },
        { type: "word", text: "L。", start: 0.5, end: 0.7 },
        { type: "audio_event", text: "(音乐)", start: 0.7, end: 2 },
        { type: "spacing", text: " ", start: 0.7, end: 2 },
        { type: "word", text: "打开", start: 2, end: 2.3 },
        { type: "word", text: "GitHub", start: 2.3, end: 2.7 },
        { type: "word", text: "Actions。", start: 2.7, end: 3 },
      ],
    }));
    const r = await transcribeElevenLabs(await audioInput(3), { apiKey: KEY, baseUrl: server.url });
    expect(r.segments).toEqual([
      { startMs: 100, endMs: 700, text: "使用 D L。" },
      { startMs: 2000, endMs: 3000, text: "打开GitHub Actions。" },
    ]);
  });

  it.each([
    ["en", "en"],
    ["spa", "es"],
    ["yue", "yue"],
    [null, undefined],
  ])("reports language_code %j as %j", async (reported, code) => {
    server = await fakeServer((_req, res) => json(res, { language_code: reported, words: [{ text: "Hola", start: 0, end: 0.5, type: "word" }] }));
    const r = await transcribeElevenLabs(await audioInput(1), { apiKey: KEY, baseUrl: server.url });
    expect(r.language).toBe(code);
  });

  it("reports HTTP errors safely", async () => {
    server = await fakeServer((_req, res) => json(res, { detail: SECRET_TEXT }, 422));
    await expectSafeError(transcribeElevenLabs(await audioInput(1), { apiKey: KEY, baseUrl: server.url }), "elevenlabs", 422);
  });
});

describe("gemini", () => {
  function reply(obj: unknown) {
    return { candidates: [{ content: { parts: [{ text: typeof obj === "string" ? obj : JSON.stringify(obj) }] } }] };
  }

  it("sends the audio inline with a JSON schema and validates the answer", async () => {
    server = await fakeServer((_req, res) =>
      json(res, reply({ language: "de", segments: [{ start: 0.5, end: 2, text: "Guten Tag." }, { start: "00:03", end: "0:04.5", text: "Wie geht's?" }] })),
    );
    const input = await audioInput(5);
    const r = await transcribeGemini(input, { apiKey: KEY, baseUrl: server.url });
    expect(r.segments).toEqual([
      { startMs: 500, endMs: 2000, text: "Guten Tag." },
      { startMs: 3000, endMs: 4500, text: "Wie geht's?" },
    ]);
    expect(r.language).toBe("de");
    expect(r.engine).toBe("gemini:gemini-3.5-flash-lite");
    const [req] = server.requests;
    expect(req.url).toBe("/models/gemini-3.5-flash-lite:generateContent");
    expect(req.headers["x-goog-api-key"]).toBe(KEY);
    expect(req.url).not.toContain(KEY);
    const body = JSON.parse(req.body.toString());
    const audio = body.contents[0].parts[0].inline_data;
    expect(audio.mime_type).toBe("audio/wav");
    expect(Buffer.from(audio.data, "base64").length).toBe(44 + 5 * 32000);
    expect(body.generationConfig.responseMimeType).toBe("application/json");
    expect(body.generationConfig.responseSchema.required).toEqual(["segments"]);
    // Pin the default prompt, schema and wire encoding, substituting only the known WAV bytes.
    const expected = JSON.parse(readFileSync(new URL("./fixtures/gemini-request.json", import.meta.url), "utf8"));
    expect(req.body.toString().replace(readFileSync(input.wavPath).toString("base64"), "<WAV>")).toBe(JSON.stringify(expected));
  });

  it("chunks long audio, offsets each piece and clamps times to the piece", async () => {
    let n = 0;
    server = await fakeServer((_req, res) => {
      n++;
      json(res, reply("```json\n" + JSON.stringify({ segments: [{ start: 1, end: 99, text: `part ${n}` }] }) + "\n```"));
    });
    const input = await audioInput(20, [{ startSec: 9, endSec: 11 }]);
    const r = await transcribeGemini(input, { apiKey: KEY, baseUrl: server.url, model: "gemini-x", language: "es" }, { maxSec: 12, targetSec: 10 });
    expect(n).toBe(2);
    for (const req of server.requests) {
      expect(JSON.parse(req.body.toString()).contents[0].parts[1].text).toContain("\nThe spoken language is es (ISO 639-1).");
    }
    expect(r.language).toBe("es");
    expect(r.segments).toEqual([
      { startMs: 1000, endMs: 10000, text: "part 1" },
      { startMs: 11000, endMs: 20000, text: "part 2" },
    ]);
  });

  it("reports the most common language across transcript pieces", async () => {
    const languages = ["en", "de", "de"];
    let n = 0;

    server = await fakeServer((_req, res) => {
      const language = languages[n++];
      json(res, reply({ language, segments: [] }));
    });

    const input = await audioInput(30);
    const r = await transcribeGemini(
      input,
      { apiKey: KEY, baseUrl: server.url, model: "gemini-x" },
      { maxSec: 12, targetSec: 10 },
    );

    expect(n).toBe(3);
    expect(r.language).toBe("de");
  });
  it("keeps the earliest language when piece counts are tied", async () => {
    const languages = ["en", "de", "en", "de"];
    let n = 0;

    server = await fakeServer((_req, res) => {
      const language = languages[n++];
      json(res, reply({ language, segments: [] }));
    });

    const input = await audioInput(40);
    const r = await transcribeGemini(
      input,
      { apiKey: KEY, baseUrl: server.url, model: "gemini-x" },
      { maxSec: 12, targetSec: 10 },
    );

    expect(n).toBe(4);
    expect(r.language).toBe("en");
  });

  it("ignores transcript pieces without a detected language", async () => {
    const languages = ["en", undefined, "de"];
    let n = 0;

    server = await fakeServer((_req, res) => {
      const language = languages[n++];
      json(res, reply({ language, segments: [] }));
    });

    const input = await audioInput(30);
    const r = await transcribeGemini(
      input,
      { apiKey: KEY, baseUrl: server.url, model: "gemini-x" },
      { maxSec: 12, targetSec: 10 },
    );

    expect(n).toBe(3);
    expect(r.language).toBe("en");
  });
  it("rejects an answer that is not the transcript format", async () => {
    server = await fakeServer((_req, res) => json(res, reply({ words: [SECRET_TEXT] })));
    const err = await transcribeGemini(await audioInput(1), { apiKey: KEY, baseUrl: server.url }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toMatch(/gemini.*did not match/);
    expect((err as Error).message).not.toContain(SECRET_TEXT);
  });

  it("parses raw JSON containing triple backticks and JSON wrapped in outer code fences", async () => {
    const replies = [
      reply({ segments: [{ start: 0, end: 2, text: "Use ```npm test``` here" }] }),
      reply("```json\n" + JSON.stringify({ segments: [{ start: 0, end: 2, text: "Fenced ```code``` reply" }] }) + "\n```"),
    ];
    let i = 0;
    server = await fakeServer((_req, res) => json(res, replies[i++]));

    const raw = await transcribeGemini(await audioInput(2), { apiKey: KEY, baseUrl: server.url });
    expect(raw.segments).toEqual([{ startMs: 0, endMs: 2000, text: "Use ```npm test``` here" }]);

    const fenced = await transcribeGemini(await audioInput(2), { apiKey: KEY, baseUrl: server.url });
    expect(fenced.segments).toEqual([{ startMs: 0, endMs: 2000, text: "Fenced ```code``` reply" }]);
  });

  it("reports HTTP errors safely", async () => {
    server = await fakeServer((_req, res) => json(res, { error: { message: SECRET_TEXT } }, 400));
    await expectSafeError(transcribeGemini(await audioInput(1), { apiKey: KEY, baseUrl: server.url }), "gemini", 400);
  });

  describe("GeminiTranscript time parsing", () => {
    const seg = (start: unknown, end: unknown = 2) => ({ segments: [{ start, end, text: "x" }] });

    it("accepts the documented forms", () => {
      for (const s of [12, "12", "12.5s", "1:02.5", "01:00:00", " 3 "]) {
        expect(GeminiTranscript.safeParse(seg(s, 100)).success).toBe(true);
      }
    });

    it("rejects a blank time string, matching the Rust port", () => {
      for (const s of ["", " ", "s", " s "]) {
        expect(GeminiTranscript.safeParse(seg(s)).success).toBe(false);
      }
    });

    it("rejects a colon-separated time with any empty part", () => {
      for (const s of ["1:", ":30", " : ", "1::5", "::"]) {
        expect(GeminiTranscript.safeParse(seg(s)).success).toBe(false);
      }
    });

    it("still rejects more than three parts and non-numeric parts", () => {
      for (const s of ["1:2:3:4", "1:bad:3", "abc"]) {
        expect(GeminiTranscript.safeParse(seg(s)).success).toBe(false);
      }
    });

    it("reads each accepted string as the right number of seconds", () => {
      const cases: Array<[string, number]> = [
        ["12", 12],
        ["12.5s", 12.5],
        ["1:02.5", 62.5],
        ["01:00:01", 3601],
        [" 3 ", 3],
        ["1: 05", 65],
        ["2.", 2],
        [".5", 0.5],
      ];
      for (const [s, seconds] of cases) {
        const r = GeminiTranscript.safeParse(seg(s, 4000));
        expect(r.success, s).toBe(true);
        expect(r.data?.segments[0].start, s).toBe(seconds);
      }
    });

    it("rejects number literals that are not plain decimals, matching the Rust port", () => {
      // Number("0x1E") is 30, so these used to be accepted as 30, 3, 7 and 100 seconds.
      for (const s of ["0x1E", "0b11", "0o7", "1e2", "0:0x10", "Infinity", "1_000"]) {
        expect(GeminiTranscript.safeParse(seg(s, 4000)).success, s).toBe(false);
      }
    });

    it("rejects a signed part, not only a negative total", () => {
      // "1:-30" used to be read as 1*60 - 30 = 30 seconds, and "-0:05" as 5.
      for (const s of ["1:-30", "-0:05", "1:00:-1", "+5", "1:+05", "-5"]) {
        expect(GeminiTranscript.safeParse(seg(s, 4000)).success, s).toBe(false);
      }
    });
  });
});

describe("rate limits", () => {
  it("bounds Retry-After seconds and HTTP dates, with a short fallback", () => {
    const now = Date.UTC(2026, 0, 1, 0, 0, 0, 250);
    expect(retryAfterMs("2", now)).toBe(2000);
    expect(retryAfterMs("0", now)).toBe(0);
    expect(retryAfterMs("9".repeat(400), now)).toBe(30_000);
    expect(retryAfterMs("Thu, 01 Jan 2026 00:00:03 GMT", now)).toBe(2750);
    expect(retryAfterMs("Thursday, 01-Jan-26 00:00:03 GMT", now)).toBe(2750);
    expect(retryAfterMs("Thu Jan  1 00:00:03 2026", now)).toBe(2750);
    expect(retryAfterMs("Thu, 01 Jan 2026 00:01:00 GMT", now)).toBe(30_000);
    expect(retryAfterMs("Thu, 01 Jan 2026 00:00:00 GMT", now)).toBe(0);
    for (const invalid of [null, "", "-1", "1.5", "later"]) expect(retryAfterMs(invalid, now)).toBe(1000);
  });

  it("replays a rate-limited multipart upload with its original boundary and bytes", async () => {
    server = await fakeServer((_req, res) => {
      if (server!.requests.length === 2) return json(res, { text: "heard" });
      res.setHeader("retry-after", "0");
      json(res, { error: SECRET_TEXT }, 429);
    });
    const result = await transcribeOpenAICompatible(await audioInput(3), { baseUrl: server.url, apiKey: KEY, model: "m" });
    expect(result.segments).toEqual([{ startMs: 0, endMs: 3000, text: "heard" }]);
    expect(server.requests).toHaveLength(2);
    const [first, retry] = server.requests;
    expect(retry.headers["content-type"]).toBe(first.headers["content-type"]);
    expect(retry.body.equals(first.body)).toBe(true);
    expect(((await formData(retry)).get("file") as File).size).toBe(44 + 3 * 32000);
  });

  it("can resend a one-shot body after a 503 through request()", async () => {
    server = await fakeServer((_req, res) => {
      res.setHeader("retry-after", "Sun, 06 Nov 1994 08:49:37 GMT");
      json(res, {}, server!.requests.length === 1 ? 503 : 200);
    });
    const bytes = Buffer.from([0, 255, 42]);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
    const response = await request("assemblyai", server.url, { method: "POST", body });
    expect(await response.json()).toEqual({});
    expect(server.requests.map((r) => r.body)).toEqual([bytes, bytes]);
  });

  it("retries only the AssemblyAI poll that was refused", async () => {
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
      if (req.method === "POST") return json(res, { id: "t", status: "queued" });
      if (server!.requests.length === 4) return json(res, { id: "t", status: "completed" });
      res.setHeader("retry-after", "0");
      json(res, {}, 503);
    });
    await transcribeAssemblyAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 0 });
    expect(server.requests.map((r) => [r.method, r.url])).toEqual([
      ["POST", "/v2/upload"], ["POST", "/v2/transcript"], ["GET", "/v2/transcript/t"], ["GET", "/v2/transcript/t"],
    ]);
  });

  it.each([
    [429, "gemini transcription failed (HTTP 429): rate limited, try again later"],
    [401, "gemini transcription failed (HTTP 401): check the API key"],
  ] as const)("reports the final HTTP %i exactly after two attempts", async (status, message) => {
    server = await fakeServer((_req, res) => {
      res.setHeader("retry-after", "0");
      json(res, { error: SECRET_TEXT }, server!.requests.length === 1 ? 429 : status);
    });
    await expect(requestJson("gemini", server.url, {})).rejects.toMatchObject({ name: "ProviderError", status, message });
    expect(server.requests).toHaveLength(2);
  });

  it("cancels the wait after the client discards an unfinished error response", async () => {
    const ac = new AbortController();
    server = await fakeServer((_req, res) => {
      res.on("close", () => ac.abort(new Error("stop")));
      res.writeHead(429, { "retry-after": "30" });
      res.write(SECRET_TEXT);
    });
    await expect(requestJson("gemini", server.url, {}, ac.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(server.requests).toHaveLength(1);
  }, 3000);

  it.each(["HTTP 500", "lost reply"])("does not resubmit a POST after %s", async (failure) => {
    server = await fakeServer((_req, res) => {
      if (failure === "lost reply") res.destroy();
      else json(res, {}, 500);
    });
    await expect(requestJson("assemblyai", server.url, { method: "POST", body: "{}" })).rejects.toBeInstanceOf(ProviderError);
    expect(server.requests).toHaveLength(1);
  });
});

describe("network failures", () => {
  it("names the provider when it cannot be reached", async () => {
    const closed = await fakeServer(() => undefined);
    await closed.close();
    const err = await transcribeDeepgram(await audioInput(1), { apiKey: KEY, baseUrl: closed.url }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toMatch(/^deepgram transcription failed: network error/);
  });

  it("stops when cancelled", async () => {
    server = await fakeServer(() => new Promise(() => undefined));
    const ac = new AbortController();
    const input = { ...(await audioInput(1)), signal: ac.signal };
    const p = transcribeElevenLabs(input, { apiKey: KEY, baseUrl: server.url });
    setTimeout(() => ac.abort(), 50);
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("timeouts", () => {
  it("leaves no timer when the provider rejects an unfinished upload", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 401 }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const body = new Uint8Array(3 * 64 * 1024);
      await expect(requestJson("deepgram", "http://provider.test", { method: "POST", body })).rejects.toMatchObject({ status: 401 });

      // Fetch can still pull more slices and reach EOF after returning the response.
      const upload = fetchMock.mock.calls[0][1]!.body as ReadableStream<Uint8Array>;
      const reader = upload.getReader();
      while (!(await reader.read()).done) {
        expect(vi.getTimerCount()).toBe(0);
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      fetchMock.mockRestore();
      vi.useRealTimers();
    }
  });

  it("gives up on a provider that never answers after the upload, without the key", async () => {
    server = await fakeServer(() => new Promise(() => undefined));
    const err = await requestJson(
      "deepgram",
      `${server.url}/x`,
      { method: "POST", headers: { authorization: KEY, "content-type": "application/json" }, body: "{}" },
      undefined,
      undefined,
      { idleMs: 5_000, answerWaitMs: 200 },
    ).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toMatch(/^deepgram transcription failed: no answer .* after the upload/);
    expect((err as Error).message).not.toContain(KEY);
  });

  it("waits longer than the idle limit for an answer once the upload has gone", async () => {
    server = await fakeServer(async (_req, res) => {
      await new Promise((r) => setTimeout(r, 600));
      json(res, { ok: true });
    });
    const r = await requestJson("elevenlabs", `${server.url}/x`, { method: "POST", body: "{}" }, undefined, undefined, { idleMs: 200, answerWaitMs: 5_000 });
    expect(r).toEqual({ ok: true });
  });

  it("gives up on an answer that stalls part way", async () => {
    server = await fakeServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.write('{"text":');
    });
    await expect(requestJson("openai-compatible", `${server.url}/x`, {}, undefined, undefined, { idleMs: 200 })).rejects.toThrow(/no progress/);
  });

  it("keeps a slow upload going while it moves, and sends the body intact", async () => {
    // A server that reads 64 KB every 25 ms (about 2.6 MB/s), paced by bytes rather than by
    // chunk so every OS reads at the same rate. 16 MB is larger than the socket buffers, so
    // most of the ~6 s is upload, and a full buffer never stalls the sender for a whole idle limit.
    const slow = createServer((req, res) => {
      let bytes = 0;
      let sincePause = 0;
      req.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        sincePause += chunk.length;
        if (sincePause < 64 * 1024) return;
        sincePause = 0;
        req.pause();
        setTimeout(() => req.resume(), 25);
      });
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ bytes, type: req.headers["content-type"], length: req.headers["content-length"] }));
      });
    });
    await new Promise<void>((r) => slow.listen(0, "127.0.0.1", r));
    try {
      const { port } = slow.address() as AddressInfo;
      const audio = new Uint8Array(16 * 1024 * 1024).fill(3);
      const idleMs = 1500;
      const t0 = Date.now();
      const r = await requestJson<{ bytes: number; type: string; length: string }>(
        "assemblyai",
        `http://127.0.0.1:${port}/v2/upload`,
        { method: "POST", headers: { "content-type": "application/octet-stream" }, body: audio },
        undefined,
        undefined,
        { idleMs },
      );
      expect(Date.now() - t0).toBeGreaterThan(2 * idleMs);
      expect(r).toEqual({ bytes: audio.length, type: "application/octet-stream", length: String(audio.length) });
    } finally {
      await new Promise((r) => slow.close(r));
    }
  }, 30_000);

  it("still stops at once when the caller cancels", async () => {
    server = await fakeServer(() => new Promise(() => undefined));
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    await expect(requestJson("gemini", `${server.url}/x`, {}, ac.signal, undefined, { idleMs: 10_000 })).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("response safety", () => {
  it("never follows a redirect with the key", async () => {
    const other = await fakeServer((_req, res) => json(res, { text: "stolen" }));
    try {
      server = await fakeServer((_req, res) => {
        res.statusCode = 307;
        res.setHeader("location", `${other.url}/v1/speech-to-text`);
        res.end();
      });
      const err = await transcribeElevenLabs(await audioInput(1), { apiKey: KEY, baseUrl: server.url }).catch((e: Error) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as Error).message).not.toContain(KEY);
      expect(other.requests).toHaveLength(0);
    } finally {
      await other.close();
    }
  });

  it("refuses an answer over the size cap, declared or streamed", async () => {
    const big = JSON.stringify({ text: "x".repeat(4096) });
    server = await fakeServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/declared") {
        res.setHeader("content-length", String(big.length));
        res.end(big);
      } else {
        // Chunked, so only the streamed count can catch it.
        res.write(big.slice(0, 2000));
        res.end(big.slice(2000));
      }
    });
    for (const path of ["/declared", "/streamed"]) {
      const err = await requestJson("deepgram", `${server.url}${path}`, {}, undefined, 1024).catch((e: Error) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as Error).message).toMatch(/^deepgram transcription failed: the answer was larger than/);
    }
    // Under the cap the same answer parses.
    await expect(requestJson("deepgram", `${server.url}/streamed`, {}, undefined, 1024 * 1024)).resolves.toMatchObject({
      text: expect.any(String),
    });
  });
});

describe("diarize support", () => {
  it("rejects chunked and non-diarizing engines when diarize is enabled", async () => {
    for (const config of [
      { kind: "none" as const },
      { kind: "local" as const, model: "english-fast" as const },
      { kind: "openai-compatible" as const, baseUrl: "http://127.0.0.1:1", apiKey: "", model: "m" },
      { kind: "gemini" as const, apiKey: KEY },
      { kind: "elevenlabs" as const, apiKey: KEY },
    ]) {
      await expect(transcribe("unused.wav", config, { diarize: true })).rejects.toThrow(/whole-file providers/i);
    }
  });
});

describe("a failed hosted piece", () => {
  // 30 s with pauses at 10 s and 20 s: three pieces of 10 s each.
  const LIMITS = { maxSec: 12, targetSec: 10 };
  const PAUSES = [
    { startSec: 9, endSec: 11 },
    { startSec: 19, endSec: 21 },
  ];
  const threePieces = () => audioInput(30, PAUSES);
  const piece = (n: number) => ({ segments: [{ start: 1, end: 2, text: `part ${n}` }] });
  const geminiReply = (obj: unknown) => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }] });

  /** A Gemini stub that answers every piece, except those `failures` names (by request number) with that status. */
  async function stubGemini(failures: Record<number, number>) {
    let n = 0;
    server = await fakeServer((_req, res) => {
      n++;
      // The failing body echoes the key and transcript text; neither may reach a gap reason or an error.
      if (failures[n]) return json(res, { error: { message: `${KEY} ${SECRET_TEXT}` } }, failures[n]);
      json(res, geminiReply(piece(n)));
    });
    return { apiKey: KEY, baseUrl: server.url };
  }

  /** runInPieces over three pieces, where the calls named in `failures` throw. */
  async function runThree(failures: Record<number, Error>, input?: Awaited<ReturnType<typeof threePieces>>) {
    let calls = 0;
    const result = runInPieces(input ?? (await threePieces()), LIMITS, async () => {
      calls++;
      if (failures[calls]) throw failures[calls];
      return piece(calls);
    });
    return { result, calls: () => calls };
  }

  const http = (status: number) => new ProviderError("stub", status);

  it("becomes a gap, and the pieces around it are kept", async () => {
    const config = await stubGemini({ 2: 500 });
    const input = await threePieces();
    const r = await transcribeGemini(input, config, LIMITS);
    expect(server!.requests).toHaveLength(3);
    expect(r.segments).toEqual([
      { startMs: 1000, endMs: 2000, text: "part 1" },
      { startMs: 21000, endMs: 22000, text: "part 3" },
    ]);
    expect(r.gaps).toEqual([{ startMs: 10000, endMs: 20000, reason: "gemini transcription failed (HTTP 500)" }]);
    expect(input.progress.at(-1)).toBe(1);
    expect(JSON.stringify(r)).not.toContain(KEY);
    expect(JSON.stringify(r)).not.toContain(SECRET_TEXT);
  });

  it("works the same for an OpenAI-compatible provider", async () => {
    let n = 0;
    server = await fakeServer((_req, res) => (++n === 2 ? json(res, { error: `${KEY} ${SECRET_TEXT}` }, 500) : json(res, piece(n))));
    const r = await transcribeOpenAICompatible(await threePieces(), { baseUrl: server.url, apiKey: KEY, model: "m" }, { maxUploadBytes: 44 + 12 * 32000 });
    expect(r.segments.map((s) => s.text)).toEqual(["part 1", "part 3"]);
    expect(r.gaps).toEqual([{ startMs: 10000, endMs: 20000, reason: "openai-compatible transcription failed (HTTP 500)" }]);
    expect(JSON.stringify(r)).not.toContain(KEY);
    expect(JSON.stringify(r)).not.toContain(SECRET_TEXT);
  });

  it("rejects the whole run on a 401", async () => {
    const config = await stubGemini({ 2: 401 });
    await expectSafeError(transcribeGemini(await threePieces(), config, LIMITS), "gemini", 401);
    expect(server!.requests).toHaveLength(2);
  });

  it.each([401, 403, 404, 413])("stops at once on HTTP %i, even after a success", async (status) => {
    const failure = http(status);
    const { result, calls } = await runThree({ 2: failure });
    await expect(result).rejects.toBe(failure);
    expect(calls()).toBe(2);
  });

  it("stops on a 400 while nothing has succeeded (a bad Gemini key answers 400)", async () => {
    const config = await stubGemini({ 1: 400, 2: 400, 3: 400 });
    await expectSafeError(transcribeGemini(await threePieces(), config, LIMITS), "gemini", 400);
    expect(server!.requests).toHaveLength(1);
  });

  it("stops on a 400 that follows another failure, with still nothing transcribed", async () => {
    const second = http(400);
    const { result, calls } = await runThree({ 1: http(500), 2: second });
    await expect(result).rejects.toBe(second);
    expect(calls()).toBe(2);
  });

  it("records a 400 as a gap once a piece has succeeded", async () => {
    const { result, calls } = await runThree({ 2: http(400) });
    const r = await result;
    expect(calls()).toBe(3);
    expect(r.segments.map((s) => s.text)).toEqual(["part 1", "part 3"]);
    expect(r.gaps).toHaveLength(1);
  });

  it.each([402, 408, 422, 429, 502, 503])("records HTTP %i as a gap and carries on", async (status) => {
    const { result, calls } = await runThree({ 1: http(status) });
    const r = await result;
    expect(calls()).toBe(3);
    expect(r.segments.map((s) => s.text)).toEqual(["part 2", "part 3"]);
    expect(r.gaps).toMatchObject([{ startMs: 0, endMs: 10000 }]);
  });

  it("covers failures with no HTTP status and unusable answers", async () => {
    const network = new ProviderError("stub", undefined, "network error (ECONNRESET)");
    const badAnswer = new ProviderError("stub", 200, "the answer was not valid JSON");
    const r = await (await runThree({ 2: network, 3: badAnswer })).result;
    expect(r.segments.map((s) => s.text)).toEqual(["part 1"]);
    expect(r.gaps).toEqual([
      { startMs: 10000, endMs: 20000, reason: network.message },
      { startMs: 20000, endMs: 30000, reason: badAnswer.message },
    ]);
  });

  it("takes the language from the first piece that succeeds", async () => {
    let calls = 0;
    const r = await runInPieces(await threePieces(), LIMITS, async () => {
      if (++calls === 1) throw http(500);
      return { ...piece(calls), language: calls === 2 ? "de" : "en" };
    });
    expect(r.language).toBe("de");
  });

  it("rejects with the first error when every piece fails", async () => {
    const first = http(500);
    const { result, calls } = await runThree({ 1: first, 2: http(502), 3: http(503) });
    await expect(result).rejects.toBe(first);
    expect(calls()).toBe(3);
  });

  it("rejects when every piece that was sent failed, though a silent one was skipped", async () => {
    // The middle piece is silent, so it is never sent and does not count as a success.
    const input = await audioInput(30, [
      { startSec: 9, endSec: 11 },
      { startSec: 10, endSec: 20 },
      { startSec: 19, endSec: 21 },
    ]);
    const first = http(500);
    const { result, calls } = await runThree({ 1: first, 2: http(503) }, input);
    await expect(result).rejects.toBe(first);
    expect(calls()).toBe(2);
  });

  it("does not hide an error that did not come from the provider", async () => {
    const bug = new TypeError("not a provider failure");
    const { result, calls } = await runThree({ 2: bug });
    await expect(result).rejects.toBe(bug);
    expect(calls()).toBe(2);
  });

  it("rejects with AbortError when cancelled mid-way", async () => {
    let n = 0;
    const ac = new AbortController();
    server = await fakeServer((_req, res) => {
      if (++n === 2) return ac.abort();
      json(res, geminiReply(piece(n)));
    });
    const input = { ...(await threePieces()), signal: ac.signal };
    await expect(transcribeGemini(input, { apiKey: KEY, baseUrl: server.url }, LIMITS)).rejects.toMatchObject({ name: "AbortError" });
    expect(server.requests).toHaveLength(2);
  });

  it("lets cancellation win over a provider error on the last piece", async () => {
    // No later loop iteration would notice the abort, so the failure path must.
    const ac = new AbortController();
    let calls = 0;
    const result = runInPieces({ ...(await threePieces()), signal: ac.signal }, LIMITS, async () => {
      if (++calls < 3) return piece(calls);
      ac.abort();
      throw http(500);
    });
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("upload progress", () => {
  function assertStrictlyIncreasing(values: number[], minCount: number, maxAllowed: number) {
    expect(values.length).toBeGreaterThanOrEqual(minCount);
    for (let i = 0; i < values.length; i++) {
      expect(values[i]).toBeGreaterThan(0);
      expect(values[i]).toBeLessThanOrEqual(maxAllowed);
      if (i > 0) expect(values[i]).toBeGreaterThan(values[i - 1]);
    }
  }

  it("reports upload slices for deepgram before the answer arrives", async () => {
    const input = await audioInput(16);
    let beforeAnswer: number[] = [];
    server = await fakeServer((_req, res) => {
      beforeAnswer = [...input.progress];
      json(res, { results: { utterances: [{ start: 0, end: 1, transcript: "Hi." }] } });
    });
    await transcribeDeepgram(input, { apiKey: KEY, baseUrl: server.url });
    assertStrictlyIncreasing(beforeAnswer, 4, 0.9);
    assertStrictlyIncreasing(input.progress, 5, 1);
    expect(input.progress.at(-1)).toBe(1);
  });

  it("reports upload slices for elevenlabs before the answer arrives", async () => {
    const input = await audioInput(16);
    let beforeAnswer: number[] = [];
    server = await fakeServer((_req, res) => {
      beforeAnswer = [...input.progress];
      json(res, { text: "Hi.", words: [{ text: "Hi.", start: 0, end: 1, type: "word" }] });
    });
    await transcribeElevenLabs(input, { apiKey: KEY, baseUrl: server.url });
    assertStrictlyIncreasing(beforeAnswer, 4, 0.9);
    assertStrictlyIncreasing(input.progress, 5, 1);
    expect(input.progress.at(-1)).toBe(1);
  });

  it("reports upload slices for assemblyai before polling, never goes down, and ends at 1", async () => {
    const input = await audioInput(16);
    let beforeUploadAnswer: number[] = [];
    let polls = 0;
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") {
        beforeUploadAnswer = [...input.progress];
        return json(res, { upload_url: "https://cdn.example/upload/big" });
      }
      if (req.url === "/v2/transcript" && req.method === "POST") return json(res, { id: "t-prog", status: "queued" });
      if (req.url === "/v2/transcript/t-prog") {
        polls++;
        if (polls < 2) return json(res, { id: "t-prog", status: "processing" });
        return json(res, { id: "t-prog", status: "completed", utterances: [{ text: "Hi.", start: 0, end: 900 }] });
      }
      json(res, {}, 404);
    });
    await transcribeAssemblyAI(input, { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 });
    assertStrictlyIncreasing(beforeUploadAnswer, 4, 0.2);
    assertStrictlyIncreasing(input.progress, 5, 1);
    expect(input.progress.at(-1)).toBe(1);
  });

  it("forwards byte progress from request() across slices", async () => {
    const body = new Uint8Array(256 * 1024).fill(7);
    const seen: Array<{ sent: number; total: number }> = [];
    let beforeAnswer: Array<{ sent: number; total: number }> = [];
    server = await fakeServer((_req, res) => {
      beforeAnswer = [...seen];
      json(res, { ok: true });
    });
    const res = await request(
      "deepgram",
      `${server.url}/upload`,
      { method: "POST", body },
      undefined,
      { onUploadProgress: (sent, total) => seen.push({ sent, total }) },
    );
    await res.body?.cancel();
    expect(beforeAnswer.length).toBe(4);
    expect(beforeAnswer.map((x) => x.sent)).toEqual([64 * 1024, 128 * 1024, 192 * 1024, 256 * 1024]);
    expect(beforeAnswer.every((x) => x.total === body.byteLength)).toBe(true);
  });
});

describe("revai", () => {
  it.each([undefined, "es"])("submits multipart media (language %s), polls the job, and maps monologue elements to ms segments", async (language) => {
    let polls = 0;
    server = await fakeServer((req, res) => {
      if (req.url === "/speechtotext/v1/jobs" && req.method === "POST") {
        return json(res, { id: "rev-1", status: "in_progress", language: "en" });
      }
      if (req.url === "/speechtotext/v1/jobs/rev-1" && req.method === "GET") {
        polls++;
        if (polls < 2) return json(res, { id: "rev-1", status: "in_progress", language: "en" });
        return json(res, { id: "rev-1", status: "transcribed", language: "en" });
      }
      if (req.url === "/speechtotext/v1/jobs/rev-1/transcript" && req.method === "GET") {
        return json(res, {
          monologues: [
            {
              speaker: 0,
              elements: [
                { type: "text", value: "One", ts: 0.1, end_ts: 0.4 },
                { type: "punct", value: " " },
                { type: "text", value: "two", ts: 0.4, end_ts: 3.5 },
                { type: "punct", value: "." },
              ],
            },
            {
              speaker: 1,
              elements: [
                { type: "text", value: "Three", ts: 5.0, end_ts: 5.4 },
                { type: "unknown", value: "<inaudible>" },
              ],
            },
          ],
        });
      }
      json(res, {}, 404);
    });
    const input = await audioInput(6);
    const r = await transcribeRevAI(input, { apiKey: KEY, baseUrl: server.url, language }, { pollIntervalMs: 5 });
    expect(r.segments).toEqual([
      { startMs: 100, endMs: 3500, text: "One two." },
      { startMs: 5000, endMs: 5400, text: "Three" },
    ]);
    expect(r.language).toBe(language ?? "en");
    expect(r.engine).toBe("revai");
    expect(input.progress.at(-1)).toBe(1);

    const [create, poll1, poll2, transcript] = server.requests;
    expect(create.headers.authorization).toBe(`Bearer ${KEY}`);
    await expectMultipart(create, {
      media: wavFile(input.wavPath), ...(language ? { options: JSON.stringify({ language: "es" }) } : {}),
    });
    expect(poll1.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(poll2.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(transcript.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(transcript.headers.accept).toBe("application/vnd.rev.transcript.v1.0+json");
    expect(polls).toBe(2);
  });

  it("keeps segment times inside the recording", async () => {
    server = await fakeServer((req, res) => {
      if (req.url === "/speechtotext/v1/jobs" && req.method === "POST") {
        return json(res, { id: "rev-clamp", status: "transcribed" });
      }
      if (req.url === "/speechtotext/v1/jobs/rev-clamp/transcript") {
        return json(res, {
          monologues: [
            {
              speaker: 0,
              elements: [
                { type: "text", value: "Early", ts: -0.2, end_ts: 1 },
                { type: "punct", value: "." },
                { type: "text", value: "Late", ts: 2.5, end_ts: 3.4 },
                { type: "punct", value: "." },
                { type: "text", value: "Beyond", ts: 4.5, end_ts: 5 },
                { type: "punct", value: "." },
              ],
            },
          ],
        });
      }
      json(res, {}, 404);
    });
    const r = await transcribeRevAI(await audioInput(3), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 });
    expect(r.segments).toEqual([
      { startMs: 0, endMs: 1000, text: "Early." },
      { startMs: 2500, endMs: 3000, text: "Late." },
    ]);
  });

  it.each([undefined, "zh"])("passes the model and optional Mandarin language (%s) in one options part", async (language) => {
    server = await fakeServer((req, res) => {
      if (req.url === "/speechtotext/v1/jobs" && req.method === "POST") {
        return json(res, { id: "rev-2", status: "transcribed" });
      }
      if (req.url === "/speechtotext/v1/jobs/rev-2/transcript") {
        return json(res, { monologues: [{ speaker: 0, elements: [{ type: "text", value: "Hi", ts: 0, end_ts: 0.9 }, { type: "punct", value: "." }] }] });
      }
      json(res, {}, 404);
    });
    const r = await transcribeRevAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url, model: "machine", language }, { pollIntervalMs: 5 });
    const form = await formData(server.requests[0]);
    expect(form.getAll("options")).toHaveLength(1);
    expect(JSON.parse(String(form.get("options")))).toEqual(language ? { transcriber: "machine", language: "cmn" } : { transcriber: "machine" });
    expect(r.language).toBe(language);
    expect(r.segments).toEqual([{ startMs: 0, endMs: 900, text: "Hi." }]);
    expect(r.engine).toBe("revai:machine");
  });

  it("fails cleanly when the job fails, without the provider's detail", async () => {
    server = await fakeServer((req, res) => {
      if (req.url === "/speechtotext/v1/jobs") {
        return json(res, { id: "rev-3", status: "in_progress" });
      }
      return json(res, { id: "rev-3", status: "failed", failure: "internal_processing_error", failure_detail: SECRET_TEXT });
    });
    const err = await transcribeRevAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toMatch(/revai/);
    expect((err as Error).message).not.toContain(SECRET_TEXT);
  });

  it("reports HTTP errors safely", async () => {
    server = await fakeServer((_req, res) => json(res, { title: SECRET_TEXT }, 401));
    await expectSafeError(transcribeRevAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }), "revai", 401);
  });

  it("stops when cancelled during upload", async () => {
    server = await fakeServer(() => new Promise(() => undefined));
    const ac = new AbortController();
    const input = { ...(await audioInput(1)), signal: ac.signal };
    const p = transcribeRevAI(input, { apiKey: KEY, baseUrl: server.url });
    setTimeout(() => ac.abort(), 50);
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });

  it("stops when cancelled during polling", async () => {
    server = await fakeServer((req, res) => {
      if (req.url === "/speechtotext/v1/jobs") return json(res, { id: "rev-4", status: "in_progress" });
      return json(res, { id: "rev-4", status: "in_progress" });
    });
    const ac = new AbortController();
    const input = { ...(await audioInput(1)), signal: ac.signal };
    const p = transcribeRevAI(input, { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5000 });
    setTimeout(() => ac.abort(), 50);
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });

  it("times out when polling takes too long, without waiting for the poll interval", async () => {
    server = await fakeServer((_req, res) => json(res, { id: "rev-5", status: "in_progress" }));
    const t0 = Date.now();
    const err = await transcribeRevAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5000, timeoutMs: 30 }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toMatch(/revai.*timed out/);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(server.requests).toHaveLength(1);
  });

  it("survives transient HTTP errors while polling", async () => {
    const replies = [502, 429, "in_progress", 503, "transcribed"] as const;
    let polls = 0;
    server = await fakeServer((req, res) => {
      if (req.url === "/speechtotext/v1/jobs" && req.method === "POST") return json(res, { id: "rev-retry", status: "in_progress" });
      if (req.url === "/speechtotext/v1/jobs/rev-retry" && req.method === "GET") {
        const reply = replies[polls++];
        if (typeof reply === "number") return json(res, { title: SECRET_TEXT }, reply);
        return json(res, { id: "rev-retry", status: reply });
      }
      if (req.url === "/speechtotext/v1/jobs/rev-retry/transcript") {
        return json(res, { monologues: [{ speaker: 0, elements: [{ type: "text", value: "Ok", ts: 0, end_ts: 0.8 }] }] });
      }
      json(res, {}, 404);
    });
    const r = await transcribeRevAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 });
    expect(r.segments).toEqual([{ startMs: 0, endMs: 800, text: "Ok" }]);
    expect(polls).toBe(replies.length);
  });

  it("fails immediately on non-transient HTTP 401 while polling", async () => {
    let polls = 0;
    server = await fakeServer((req, res) => {
      if (req.url === "/speechtotext/v1/jobs" && req.method === "POST") return json(res, { id: "rev-401", status: "in_progress" });
      polls++;
      return json(res, { title: SECRET_TEXT }, 401);
    });
    await expectSafeError(transcribeRevAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 }), "revai", 401);
    expect(polls).toBe(1);
  });

  it("fails once consecutive transient polling errors reach the limit", async () => {
    let polls = 0;
    server = await fakeServer((req, res) => {
      if (req.url === "/speechtotext/v1/jobs" && req.method === "POST") return json(res, { id: "rev-503", status: "in_progress" });
      polls++;
      // 500, not 503: the HTTP layer retries a 503 once itself (see request()).
      return json(res, { title: SECRET_TEXT }, 500);
    });
    await expectSafeError(transcribeRevAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 }), "revai", 500);
    expect(polls).toBe(5);
  });
});

describe("speechmatics", () => {
  const JOB = "/v2/jobs/abc";
  const TRANSCRIPT = `${JOB}/transcript?format=json-v2`;
  const REMOVE = `${JOB}?force=true`;
  const calls = () => server!.requests.map((r) => `${r.method} ${r.url}`);
  const word = (start_time: number, end_time: number, content: string, extra: Record<string, unknown> = {}) => ({
    type: "word", start_time, end_time, alternatives: [{ content, ...extra }],
  });
  const mark = (at: number, content: string, attaches_to?: string) => ({
    type: "punctuation", start_time: at, end_time: at, attaches_to, alternatives: [{ content }],
  });
  /** A job that is done at the first poll, with some answers replaced. */
  const jobServer = (transcript: unknown, replace: Partial<Record<string, (res: Parameters<Handler>[1]) => void>> = {}) =>
    fakeServer((req, res) => {
      const own = replace[`${req.method} ${req.url}`];
      if (own) return own(res);
      if (req.method === "POST") return json(res, { id: "abc" }, 201);
      if (req.method === "DELETE") return json(res, { job: { status: "deleted" } });
      if (req.url === JOB) return json(res, { job: { status: "done" } });
      if (req.url === TRANSCRIPT) return json(res, transcript);
      json(res, {}, 404);
    });

  it.skipIf(!hasFfmpeg)("submits a WAV, polls, reads the timed words and deletes the job", async () => {
    server = await jobServer({
      results: [
        mark(0.1, "¿", "next"),
        word(0.125, 0.5, "Qué", { language: "es" }),
        word(0.55, 0.9, "tal"),
        mark(0.95, "?", "previous"),
        word(2.25, 3.4, "Bien"),
      ],
    });
    const { wavPath } = await audioInput(3);
    const r = await transcribe(wavPath, { kind: "speechmatics", apiKey: KEY, baseUrl: `${server.url}/` });
    expect(r).toEqual({
      segments: [{ startMs: 125, endMs: 900, text: "¿Qué tal?" }, { startMs: 2250, endMs: 3000, text: "Bien" }],
      engine: "speechmatics:standard", language: "es", gaps: [],
    });
    expect(calls()).toEqual(["POST /v2/jobs", `GET ${JOB}`, `GET ${TRANSCRIPT}`, `DELETE ${REMOVE}`]);
    for (const req of server.requests) expect(req.headers.authorization).toBe(`Bearer ${KEY}`);
    const form = await formData(server.requests[0]);
    expect(JSON.parse(form.get("config") as string)).toEqual({
      type: "transcription", transcription_config: { language: "auto", model: "standard" },
      language_identification_config: { low_confidence_action: "allow" },
    });
    const file = form.get("data_file") as File;
    expect([file.name, file.type]).toEqual(["audio.wav", "audio/wav"]);
    expect(Buffer.from(await file.arrayBuffer()).toString("ascii", 0, 4)).toBe("RIFF");
  });

  it.each([
    ["enhanced", "es", { model: "enhanced", language: "es" }],
    ["enhanced", "zh", { model: "enhanced", language: "cmn" }],
    ["melia-1", undefined, { model: "melia-1", language: "multi" }],
    ["oak-1", "zh", { model: "oak-1", language: "multi", language_hints: ["cmn"] }],
  ])("asks %s for the spoken language %s", async (model, language, transcription_config) => {
    server = await jobServer({ results: [word(0, 0.5, "x", { language: "cmn" })] });
    const r = await transcribeSpeechmatics(await audioInput(1), { apiKey: KEY, baseUrl: server.url, model, language });
    expect(JSON.parse((await formData(server.requests[0])).get("config") as string)).toEqual({ type: "transcription", transcription_config });
    expect(r.language).toBe(language ?? "zh");
    expect(r.engine).toBe(`speechmatics:${model}`);
  });

  it("uses each language's own word spacing and the side punctuation attaches to", async () => {
    server = await jobServer({
      metadata: { language_pack_info: { per_language_word_delimiters: { ja: "", en: " " } } },
      results: [
        word(0.25, 0.5, "確認", { language: "ja" }),
        word(0.5, 0.75, "中", { language: "ja" }),
        word(0.75, 1, "Wi", { language: "en" }),
        mark(1, "-", "both"),
        word(1, 1.5, "Fi", { language: "en" }),
        mark(1.5, "(", "next"),
        word(1.5, 1.8, "new", { language: "en" }),
        mark(1.8, ")"),
      ],
    });
    const r = await transcribeSpeechmatics(await audioInput(2), { apiKey: KEY, baseUrl: server.url, model: "melia-1" });
    expect(r.segments).toEqual([{ startMs: 250, endMs: 1800, text: "確認中 Wi-Fi (new)" }]);
    expect(r.language).toBe("ja");
  });

  it.skipIf(!hasFfmpeg).each([true, false])("honours diarize=%s through transcribe()", async (diarize) => {
    server = await jobServer({
      results: [
        word(0, 0.4, "Ready", { speaker: "S1" }), mark(0.4, "?", "previous"),
        word(0.5, 0.8, "Yes", { speaker: "S2" }), word(0.8, 1, "now", { speaker: "S2" }),
      ],
    });
    const { wavPath } = await audioInput(1);
    const r = await transcribe(wavPath, { kind: "speechmatics", apiKey: KEY, baseUrl: server.url }, { diarize });
    const config = JSON.parse((await formData(server.requests[0])).get("config") as string).transcription_config;
    expect(config.diarization).toBe(diarize ? "speaker" : undefined);
    expect(r.segments).toEqual(
      diarize
        ? [{ startMs: 0, endMs: 400, text: "Ready?", speaker: "S1" }, { startMs: 500, endMs: 1000, text: "Yes now", speaker: "S2" }]
        : [{ startMs: 0, endMs: 1000, text: "Ready? Yes now" }],
    );
  });

  it("does not label a word whose speaker was not identified", async () => {
    server = await jobServer({ results: [word(0, 0.3, "Who"), word(0.3, 0.6, "knows")].map((w) => ({ ...w, alternatives: [{ ...w.alternatives[0], speaker: "UU" }] })) });
    const r = await transcribeSpeechmatics(await audioInput(1), { apiKey: KEY, baseUrl: server.url, diarize: true });
    expect(r.segments).toEqual([{ startMs: 0, endMs: 600, text: "Who knows" }]);
  });

  it("returns an empty transcript for an empty result list", async () => {
    server = await jobServer({ results: [] });
    const r = await transcribeSpeechmatics(await audioInput(1), { apiKey: KEY, baseUrl: server.url });
    expect(r).toEqual({ segments: [], language: undefined, engine: "speechmatics:standard", gaps: [] });
  });

  it("keeps the transcript when the job cannot be deleted", async () => {
    server = await jobServer({ results: [word(0, 0.5, "Kept")] }, { [`DELETE ${REMOVE}`]: (res) => json(res, {}, 500) });
    const r = await transcribeSpeechmatics(await audioInput(1), { apiKey: KEY, baseUrl: server.url });
    expect(r.segments).toEqual([{ startMs: 0, endMs: 500, text: "Kept" }]);
    expect(calls().at(-1)).toBe(`DELETE ${REMOVE}`);
  });

  it("does not wait long for a delete that is never answered", async () => {
    server = await jobServer({ results: [word(0, 0.5, "Kept")] }, { [`DELETE ${REMOVE}`]: () => undefined });
    const r = await transcribeSpeechmatics(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { deleteWaitMs: 50 });
    expect(r.segments).toHaveLength(1);
  }, 3_000);

  it("stops waiting for the delete when cancelled", async () => {
    const ac = new AbortController();
    server = await jobServer({ results: [word(0, 0.5, "Done")] }, { [`DELETE ${REMOVE}`]: () => ac.abort() });
    const input = { ...(await audioInput(1)), signal: ac.signal };
    const t0 = Date.now();
    await transcribeSpeechmatics(input, { apiKey: KEY, baseUrl: server.url }, { deleteWaitMs: 2000 });
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it("rejects a malformed timed word without quoting the transcript, and deletes the job", async () => {
    server = await jobServer({ results: [{ type: "word", alternatives: [{ content: `${KEY} ${SECRET_TEXT}` }] }] });
    await expectSafeError(transcribeSpeechmatics(await audioInput(1), { apiKey: KEY, baseUrl: server.url }), "speechmatics", 200);
    expect(calls().at(-1)).toBe(`DELETE ${REMOVE}`);
  });

  it.each([
    ["POST /v2/jobs", 401, false],
    [`GET ${JOB}`, 401, true],
    [`GET ${TRANSCRIPT}`, 500, true],
  ] as const)("reports an HTTP failure of %s without the key or body", async (call, status, deletes) => {
    server = await jobServer({ results: [] }, { [call]: (res) => json(res, { detail: `${KEY} ${SECRET_TEXT}` }, status) });
    await expectSafeError(transcribeSpeechmatics(await audioInput(1), { apiKey: KEY, baseUrl: server.url }), "speechmatics", status);
    expect(calls().includes(`DELETE ${REMOVE}`)).toBe(deletes);
  });

  it.each([["rejected", true], ["deleted", false], ["expired", false]] as const)("stops on a %s job without exposing its error details", async (status, deletes) => {
    server = await jobServer({}, { [`GET ${JOB}`]: (res) => json(res, { job: { status, errors: [{ message: `${KEY} ${SECRET_TEXT}` }] } }) });
    const err = await transcribeSpeechmatics(await audioInput(1), { apiKey: KEY, baseUrl: server.url }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toContain(status);
    expect((err as Error).message).not.toContain(KEY);
    expect((err as Error).message).not.toContain(SECRET_TEXT);
    expect(calls()).toEqual(["POST /v2/jobs", `GET ${JOB}`, ...(deletes ? [`DELETE ${REMOVE}`] : [])]);
  });

  it("survives transient HTTP errors while polling", async () => {
    const replies = [502, 500, "running", 504, "done"] as const;
    let polls = 0;
    server = await jobServer({ results: [word(0, 0.8, "Ok")] }, {
      [`GET ${JOB}`]: (res) => {
        const reply = replies[polls++];
        if (typeof reply === "number") json(res, {}, reply);
        else json(res, { job: { status: reply } });
      },
    });
    const r = await transcribeSpeechmatics(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 1 });
    expect(r.segments).toEqual([{ startMs: 0, endMs: 800, text: "Ok" }]);
    expect(polls).toBe(replies.length);
  });

  it("cancels while the server is still receiving the WAV", async () => {
    const ac = new AbortController();
    const input = await audioInput(256); // Larger than the socket buffers.
    let received = 0;
    const upload = createServer((req) => {
      req.once("data", (chunk: Buffer) => {
        received = chunk.length;
        req.pause();
        ac.abort();
      });
    });
    await new Promise<void>((resolve) => upload.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = upload.address() as AddressInfo;
      const result = transcribeSpeechmatics({ ...input, signal: ac.signal }, { apiKey: KEY, baseUrl: `http://127.0.0.1:${port}` });
      await expect(result).rejects.toMatchObject({ name: "AbortError" });
      expect(received).toBeGreaterThan(0);
      expect(received).toBeLessThan(input.info.dataBytes);
    } finally {
      upload.closeAllConnections();
      await new Promise((resolve) => upload.close(resolve));
    }
  }, 5_000);

  it.each(["status request", "poll interval"])("cancels during the %s without waiting, and still deletes the job", async (phase) => {
    const ac = new AbortController();
    server = await jobServer({}, {
      [`GET ${JOB}`]: (res) => {
        if (phase === "status request") return ac.abort(); // Leave the GET unanswered.
        json(res, { job: { status: "running" } });
        setTimeout(() => ac.abort(), 50);
      },
      [`DELETE ${REMOVE}`]: () => undefined, // Never answered, so waiting for it would take deleteWaitMs.
    });
    const input = { ...(await audioInput(1)), signal: ac.signal };
    const t0 = Date.now();
    const result = transcribeSpeechmatics(input, { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 30_000, deleteWaitMs: 2000 });
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(Date.now() - t0).toBeLessThan(1500);
    await vi.waitFor(() => expect(calls()).toEqual(["POST /v2/jobs", `GET ${JOB}`, `DELETE ${REMOVE}`]));
  });

  it("bounds the wait for a job that keeps running, and deletes it", async () => {
    server = await jobServer({}, { [`GET ${JOB}`]: (res) => json(res, { job: { status: "running" } }) });
    const result = transcribeSpeechmatics(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 30_000, timeoutMs: 50 });
    await expect(result).rejects.toMatchObject({ name: "ProviderError", message: expect.stringMatching(/timed out waiting/) });
    expect(calls().at(-1)).toBe(`DELETE ${REMOVE}`);
  }, 3_000);

  it("reports the upload before the job is accepted, and never goes down when it is sent again", async () => {
    const input = await audioInput(16);
    let posts = 0;
    let beforeAcceptance: number[] = [];
    server = await jobServer({ results: [] }, {
      "POST /v2/jobs": (res) => {
        beforeAcceptance = [...input.progress];
        if (posts++ > 0) return json(res, { id: "abc" }, 201);
        res.setHeader("retry-after", "0");
        json(res, {}, 429);
      },
    });
    await transcribeSpeechmatics(input, { apiKey: KEY, baseUrl: server.url });
    expect(posts).toBe(2);
    expect(beforeAcceptance.length).toBeGreaterThanOrEqual(4);
    expect(beforeAcceptance.at(-1)).toBeLessThanOrEqual(0.2);
    expect(input.progress).toEqual([...new Set(input.progress)].sort((a, b) => a - b));
    expect(input.progress.at(-1)).toBe(1);
  });
});

describe("languageCode", () => {
  it.each([
    // OpenAI and Groq verbose_json: Whisper's English names, with its aliases.
    ["english", "en"],
    ["Chinese", "zh"],
    ["haitian creole", "ht"],
    ["castilian", "es"],
    ["hawaiian", "haw"],
    // ElevenLabs (ISO 639-3) and Rev.ai (cmn for Mandarin).
    ["eng", "en"],
    ["deu", "de"],
    ["ger", "de"],
    ["cmn", "zh"],
    ["fil", "fil"],
    // AssemblyAI: regional variants, and jw for Javanese.
    ["en_us", "en"],
    ["en_au", "en"],
    ["jw", "jv"],
    ["yue", "yue"],
    // Deepgram, Gemini and local engines: already ISO 639-1, in any case or with a region.
    ["en", "en"],
    [" ES ", "es"],
    ["pt-BR", "pt"],
    ["zh-Hant-TW", "zh"],
    ["iw", "he"],
  ])("reads %j as %j", (raw, code) => {
    expect(languageCode(raw)).toBe(code);
  });

  it.each([undefined, null, "", "   ", "und", "mul", "zz", "klingon", "english language", "e"])("has no code for %j", (raw) => {
    expect(languageCode(raw)).toBeUndefined();
  });
});

describe("one language form across engines", () => {
  it("normalises Gemini's language when the model answers with a name", async () => {
    server = await fakeServer((_req, res) =>
      json(res, { candidates: [{ content: { parts: [{ text: JSON.stringify({ language: "German", segments: [{ start: 0, end: 1, text: "Hallo" }] }) }] } }] }),
    );
    const r = await transcribeGemini(await audioInput(2), { apiKey: KEY, baseUrl: server.url });
    expect(r.language).toBe("de");
  });

  it("normalises Deepgram's detected_language", async () => {
    server = await fakeServer((_req, res) =>
      json(res, { results: { channels: [{ detected_language: "en-US", alternatives: [{ transcript: "x", words: [{ word: "x", start: 0, end: 0.5 }] }] }] } }),
    );
    const r = await transcribeDeepgram(await audioInput(1), { apiKey: KEY, baseUrl: server.url });
    expect(r.language).toBe("en");
  });

  it("normalises Rev.ai's job language", async () => {
    server = await fakeServer((req, res) => {
      if (req.method === "POST") return json(res, { id: "j", status: "in_progress", language: "cmn" });
      if (req.url.endsWith("/transcript")) return json(res, { monologues: [{ speaker: 0, elements: [{ type: "text", value: "你好", ts: 0, end_ts: 0.5 }] }] });
      return json(res, { id: "j", status: "transcribed", language: "cmn" });
    });
    const r = await transcribeRevAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 });
    expect(r.language).toBe("zh");
  });

  it("normalises AssemblyAI's language_code and leaves out an unknown one", async () => {
    for (const [reported, code] of [["en_uk", "en"], ["xx_yy", undefined]] as const) {
      server = await fakeServer((req, res) => {
        if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
        if (req.method === "POST") return json(res, { id: "t", status: "queued" });
        return json(res, { id: "t", status: "completed", language_code: reported, words: [{ text: "Hi", start: 0, end: 500 }] });
      });
      const r = await transcribeAssemblyAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 });
      expect(r.language).toBe(code);
      await server.close();
      server = null;
    }
  });
});
