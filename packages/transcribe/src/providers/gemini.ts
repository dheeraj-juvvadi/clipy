/**
 * Google Gemini `generateContent` with the audio inline, asked for JSON
 * segments. Gemini is a general model, not a speech recognizer, so its
 * timestamps are approximate; pieces are kept short to keep them close, and
 * every answer is validated before use.
 */
import { z } from "zod";
import type { HostedProviderConfig } from "../types.js";
import { joinUrl, ProviderError, requestJson } from "./http.js";
import { languageCode, runInPieces, type AudioInput, type EngineOutput } from "./common.js";

export const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
export const GEMINI_DEFAULT_MODEL = "gemini-3.5-flash-lite";

const PROMPT =
  "Transcribe all speech in this audio, verbatim, in the language spoken. " +
  'Answer with JSON only: {"language": "<ISO 639-1 code>", "segments": [{"start": <seconds>, "end": <seconds>, "text": "<words>"}]}. ' +
  "Times are seconds from the start of this audio. Make one segment per sentence or per pause, at most 15 seconds each, in order. " +
  'If there is no speech, answer {"segments": []}.';

const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    language: { type: "STRING" },
    segments: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: { start: { type: "NUMBER" }, end: { type: "NUMBER" }, text: { type: "STRING" } },
        required: ["start", "end", "text"],
      },
    },
  },
  required: ["segments"],
};

/**
 * One part of a clock string: unsigned decimal digits with an optional
 * fraction ("5", "05", "2.5", "2.", ".5"). `Number` alone would also take
 * "0x1E" (30), "0b11", "0o7", "1e2" and signed parts such as the "-30" in
 * "1:-30" (read as 1*60 - 30 = 30 s).
 */
const CLOCK_PART = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

/** Seconds as a number, or "SS", "MM:SS", "HH:MM:SS(.ms)" strings the model sometimes writes. */
const Seconds = z.preprocess((v) => {
  if (typeof v !== "string") return v;
  // Match the Rust port: each colon-separated part must be a plain decimal,
  // so "", "1:", ":30", " : ", "0x1E" and "1:-30" are rejected rather than
  // read as some other number of seconds.
  const parts = v.trim().replace(/s$/, "").split(":").map((p) => p.trim());
  if (parts.length > 3 || !parts.every((p) => CLOCK_PART.test(p))) return v;
  return parts.map(Number).reduce((acc, p) => acc * 60 + p, 0);
}, z.number().finite().nonnegative());

export const GeminiTranscript = z.object({
  language: z.string().optional(),
  segments: z.array(z.object({ start: Seconds, end: Seconds, text: z.string() })),
});

const Answer = z
  .object({
    candidates: z
      .array(z.object({ content: z.object({ parts: z.array(z.object({ text: z.string().optional() }).passthrough()).optional() }).passthrough().optional() }).passthrough())
      .optional(),
  })
  .passthrough();

/** Pull the JSON object out of a reply, tolerating a ```json fence. */
function parseReply(text: string): unknown {
  const fenced = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/i.exec(text);
  const body = (fenced ? fenced[1] : text).trim();
  return JSON.parse(body);
}

export async function transcribeGemini(
  input: AudioInput,
  config: HostedProviderConfig,
  limits: { maxSec?: number; targetSec?: number } = {},
): Promise<EngineOutput> {
  const provider = "gemini";
  const model = config.model || GEMINI_DEFAULT_MODEL;
  const url = joinUrl(config.baseUrl || GEMINI_BASE_URL, `models/${encodeURIComponent(model)}:generateContent`);
  // Inline requests are capped at 20 MB; 5 minutes of WAV is about 13 MB once base64 encoded.
  const maxSec = limits.maxSec ?? 300;
  const targetSec = limits.targetSec ?? 240;
  const prompt = config.language ? `${PROMPT}\nThe spoken language is ${config.language} (ISO 639-1).` : PROMPT;
  const { segments, language, gaps } = await runInPieces(input, { maxSec, targetSec }, async (wav, durSec) => {
    const body = {
      contents: [
        {
          role: "user",
          parts: [{ inline_data: { mime_type: "audio/wav", data: wav.toString("base64") } }, { text: prompt }],
        },
      ],
      generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: RESPONSE_SCHEMA },
    };
    const raw = await requestJson(
      provider,
      url,
      { method: "POST", headers: { "x-goog-api-key": config.apiKey, "Content-Type": "application/json" }, body: JSON.stringify(body) },
      input.signal,
    );
    const answer = Answer.safeParse(raw);
    const text = answer.success ? (answer.data.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("") : "";
    if (!text.trim()) throw new ProviderError(provider, 200, "the answer had no transcript");
    let json: unknown;
    try {
      json = parseReply(text);
    } catch {
      throw new ProviderError(provider, 200, "the answer was not valid JSON");
    }
    const parsed = GeminiTranscript.safeParse(json);
    if (!parsed.success) throw new ProviderError(provider, 200, "the answer did not match the transcript format");
    return {
      language: languageCode(parsed.data.language),
      segments: parsed.data.segments
        .filter((s) => s.text.trim() && s.start <= durSec + 1)
        .map((s) => {
          const start = Math.min(s.start, durSec);
          return { start, end: Math.min(Math.max(s.end, start), durSec), text: s.text };
        }),
    };
  });
  return { segments, language: config.language ?? language, engine: `gemini:${model}`, gaps };
}
