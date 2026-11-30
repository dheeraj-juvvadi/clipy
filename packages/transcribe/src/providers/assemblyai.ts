/** AssemblyAI: upload the audio, start a transcript job, poll until it finishes. */
import { z } from "zod";
import { readFile } from "node:fs/promises";
import type { HostedProviderConfig } from "../types.js";
import { joinUrl, ProviderError, requestJson, sleep, tryPollJson } from "./http.js";
import { groupWordsForLanguage, toTimeline } from "../chunking.js";
import { languageCode, speakerField, uploadProgress, type AudioInput, type EngineOutput } from "./common.js";

export const ASSEMBLYAI_BASE_URL = "https://api.assemblyai.com";

const SpeakerId = z.union([z.string(), z.number()]).nullish();
const Upload = z.object({ upload_url: z.string() });
const Job = z
  .object({
    id: z.string(),
    status: z.string(),
    language_code: z.string().nullish(),
    text: z.string().nullish().catch(undefined),
    words: z.array(z.object({ text: z.string(), start: z.number(), end: z.number(), speaker: SpeakerId }).passthrough()).nullish(),
    utterances: z.array(z.object({ text: z.string(), start: z.number(), end: z.number(), speaker: SpeakerId }).passthrough()).nullish(),
  })
  .passthrough();

export interface AssemblyAILimits {
  pollIntervalMs?: number;
  /** Give up after this long; long recordings take a while to process. */
  timeoutMs?: number;
}

export async function transcribeAssemblyAI(
  input: AudioInput,
  config: HostedProviderConfig & { diarize?: boolean },
  limits: AssemblyAILimits = {},
): Promise<EngineOutput> {
  const provider = "assemblyai";
  const base = config.baseUrl || ASSEMBLYAI_BASE_URL;
  const auth = { authorization: config.apiKey };
  const pollMs = limits.pollIntervalMs ?? 3000;
  const timeoutMs = limits.timeoutMs ?? 60 * 60 * 1000;
  let reported = 0;
  const report = (fraction: number) => {
    if (fraction > reported) {
      reported = fraction;
      input.onProgress?.(fraction);
    }
  };

  const audio = await readFile(input.wavPath);
  const up = Upload.safeParse(
    await requestJson(
      provider,
      joinUrl(base, "v2/upload"),
      { method: "POST", headers: { ...auth, "Content-Type": "application/octet-stream" }, body: new Uint8Array(audio) },
      input.signal,
      undefined,
      { onUploadProgress: uploadProgress(input.onProgress ? report : undefined, 0.2) },
    ),
  );
  if (!up.success) throw new ProviderError(provider, 200, "upload answer had no upload_url");
  report(0.2);

  const body: Record<string, unknown> = { audio_url: up.data.upload_url };
  // AssemblyAI's language_code for Javanese is "jw".
  if (config.language) body.language_code = config.language === "jv" ? "jw" : config.language;
  else body.language_detection = true;
  if (config.model) body.speech_models = [config.model];
  if (config.diarize) body.speaker_labels = true;
  const created = Job.safeParse(
    await requestJson(
      provider,
      joinUrl(base, "v2/transcript"),
      { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify(body) },
      input.signal,
    ),
  );
  if (!created.success) throw new ProviderError(provider, 200, "unexpected answer shape");

  const started = Date.now();
  let job = created.data;
  const deadline = new AbortController();
  const timeoutError = new ProviderError(provider, undefined, "timed out waiting for the transcript");
  const pollSignal = input.signal ? AbortSignal.any([input.signal, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(timeoutError), timeoutMs);
  const pollFailures = { count: 0 };
  try {
    while (job.status !== "completed") {
      if (job.status === "error") throw new ProviderError(provider, undefined, "the provider reported an error for this audio");
      await sleep(pollMs, pollSignal);
      const raw = await tryPollJson(
        provider,
        joinUrl(base, `v2/transcript/${encodeURIComponent(job.id)}`),
        { headers: auth },
        pollSignal,
        pollFailures,
      );
      if (raw === null) continue;
      const next = Job.safeParse(raw);
      if (!next.success) throw new ProviderError(provider, 200, "unexpected answer shape");
      job = next.data;
      report(Math.min(0.95, 0.2 + (Date.now() - started) / Math.max(60_000, input.info.durationSec * 300)));
    }
  } catch (err) {
    if (pollSignal.reason === timeoutError) throw timeoutError;
    throw err;
  } finally {
    clearTimeout(timer);
  }

  // Times are milliseconds.
  const segments =
    job.utterances && job.utterances.length > 0
      ? job.utterances.map((u) => ({ start: u.start / 1000, end: u.end / 1000, text: u.text, ...speakerField(u.speaker, config.diarize) }))
      : groupWordsForLanguage(
          (job.words ?? []).map((w) => ({ start: w.start / 1000, end: w.end / 1000, text: w.text, ...speakerField(w.speaker, config.diarize) })),
          job.language_code,
          job.text,
        );
  report(1);
  return {
    segments: toTimeline(segments, input.info.durationSec),
    language: config.language ?? languageCode(job.language_code),
    engine: `assemblyai${config.model ? `:${config.model}` : ""}`,
    gaps: [],
  };
}
