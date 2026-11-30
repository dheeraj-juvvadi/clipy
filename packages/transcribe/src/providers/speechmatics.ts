/**
 * Speechmatics Batch v2: submit the audio, wait for the job, read its timed
 * words, then ask Speechmatics to delete the job. It keeps the audio and the
 * transcript for 7 days otherwise.
 */
import { z } from "zod";
import { readFile } from "node:fs/promises";
import { throwIfAborted } from "../audio.js";
import { groupWordsIntoSegments, toTimeline, type TimedWord } from "../chunking.js";
import type { HostedProviderConfig } from "../types.js";
import { languageCode, speakerField, uploadProgress, type AudioInput, type EngineOutput } from "./common.js";
import { joinUrl, ProviderError, request, requestJson, sleep, tryPollJson } from "./http.js";

const provider = "speechmatics";
export const SPEECHMATICS_BASE_URL = "https://eu1.asr.api.speechmatics.com";

/** These models find the languages themselves: they take `multi` and hints, and refuse `auto`. */
const MULTILINGUAL_MODELS: ReadonlySet<string> = new Set(["melia-1", "oak-1"]);

/** The longest a finished run waits for its job to be deleted. */
const DELETE_WAIT_MS = 10_000;

const Created = z.object({ id: z.string().min(1) });
const Job = z.object({ job: z.object({ status: z.enum(["created", "running", "done", "rejected", "deleted", "expired"]) }) });
const Transcript = z.object({
  metadata: z
    .object({
      language_pack_info: z
        .object({
          word_delimiter: z.string().nullish(),
          per_language_word_delimiters: z.record(z.string(), z.string()).nullish(),
        })
        .nullish(),
    })
    .nullish(),
  results: z.array(z.looseObject({ type: z.string() })),
});
type Transcript = z.infer<typeof Transcript>;
const Token = z.object({
  start_time: z.number(),
  end_time: z.number(),
  alternatives: z.array(z.object({ content: z.string(), language: z.string().nullish(), speaker: z.string().nullish() })).min(1),
  attaches_to: z.enum(["previous", "next", "both", "none"]).nullish(),
});

export interface SpeechmaticsLimits {
  pollIntervalMs?: number;
  /** Give up after this long; long recordings take a while to process. */
  timeoutMs?: number;
  deleteWaitMs?: number;
}

function jobConfig(model: string, language: string | undefined, diarize: boolean | undefined): string {
  // Speechmatics expects the ISO 639-3 code for Mandarin.
  const code = language === "zh" ? "cmn" : language;
  const multilingual = MULTILINGUAL_MODELS.has(model);
  return JSON.stringify({
    type: "transcription",
    transcription_config: {
      model,
      language: multilingual ? "multi" : (code ?? "auto"),
      language_hints: multilingual && code ? [code] : undefined,
      diarization: diarize ? "speaker" : undefined,
    },
    // A short screen recording may contain too little speech for high-confidence language ID.
    language_identification_config: multilingual || code ? undefined : { low_confidence_action: "allow" },
  });
}

/** The transcript as words. Punctuation supplies text and spacing; only spoken words set the times. */
function readWords(transcript: Transcript, diarize: boolean | undefined): { words: TimedWord[]; language?: string } {
  const pack = transcript.metadata?.language_pack_info;
  const words: TimedWord[] = [];
  let language: string | undefined;
  // Opening punctuation waiting for its word, and the space before it.
  let opening: { text: string; separator: string } | undefined;
  let attachNext = false;
  for (const result of transcript.results) {
    if (result.type !== "word" && result.type !== "punctuation") continue;
    const token = Token.safeParse(result);
    if (!token.success) throw new ProviderError(provider, 200, "unexpected transcript token");
    const { alternatives: [best], start_time, end_time, attaches_to } = token.data;
    const content = best.content.trim();
    if (!content) continue;

    const attach = result.type === "punctuation" ? (attaches_to ?? "previous") : undefined;
    const delimiter = pack?.per_language_word_delimiters?.[best.language ?? ""] ?? pack?.word_delimiter ?? " ";
    const separator = attachNext || attach === "previous" || attach === "both" ? "" : delimiter;
    attachNext = attach === "next" || attach === "both";
    if (result.type === "word") {
      const start = Math.max(0, start_time);
      words.push({
        start,
        end: Math.max(end_time, start),
        text: opening ? opening.text + separator + content : content,
        separatorBefore: opening ? opening.separator : separator,
        // "UU" means the speaker was not identified, so it is not a label.
        ...speakerField(best.speaker === "UU" ? undefined : best.speaker, diarize),
      });
      opening = undefined;
      language ??= languageCode(best.language);
    } else {
      const last = words.at(-1);
      if (opening) opening.text += separator + content;
      else if (!last || attach === "next") opening = { text: content, separator };
      else last.text += separator + content;
    }
  }
  return { words, language };
}

/** Best effort: the audio and transcript go from Speechmatics now, and a failure never fails the run. */
async function deleteJob(jobUrl: string, headers: Record<string, string>, waitMs: number): Promise<void> {
  try {
    const res = await request(provider, `${jobUrl}?force=true`, { method: "DELETE", headers }, AbortSignal.timeout(waitMs));
    await res.body?.cancel();
  } catch {
    // Speechmatics deletes the job itself after 7 days.
  }
}

export async function transcribeSpeechmatics(
  input: AudioInput,
  config: HostedProviderConfig & { diarize?: boolean },
  limits: SpeechmaticsLimits = {},
): Promise<EngineOutput> {
  const model = config.model?.trim() || "standard";
  const jobs = joinUrl(config.baseUrl || SPEECHMATICS_BASE_URL, "v2/jobs");
  const headers = { Authorization: `Bearer ${config.apiKey}` };
  let reported = 0;
  const report = (fraction: number) => {
    if (fraction > reported) {
      reported = fraction;
      input.onProgress?.(fraction);
    }
  };

  throwIfAborted(input.signal);
  const audio = await readFile(input.wavPath);
  const form = new FormData();
  form.append("config", jobConfig(model, config.language, config.diarize));
  form.append("data_file", new Blob([new Uint8Array(audio)], { type: "audio/wav" }), "audio.wav");
  const created = Created.safeParse(
    await requestJson(provider, jobs, { method: "POST", headers, body: form }, input.signal, undefined, {
      onUploadProgress: uploadProgress(input.onProgress ? report : undefined, 0.2),
    }),
  );
  if (!created.success) throw new ProviderError(provider, 201, "the answer had no job id");
  report(0.2);

  const jobUrl = joinUrl(jobs, encodeURIComponent(created.data.id));
  let transcript: Transcript;
  let gone = false;
  try {
    const started = Date.now();
    const deadline = new AbortController();
    const timeoutError = new ProviderError(provider, undefined, "timed out waiting for the transcript");
    const pollSignal = input.signal ? AbortSignal.any([input.signal, deadline.signal]) : deadline.signal;
    const timer = setTimeout(() => deadline.abort(timeoutError), limits.timeoutMs ?? 60 * 60 * 1000);
    const pollFailures = { count: 0 };
    try {
      for (;;) {
        const raw = await tryPollJson(provider, jobUrl, { headers }, pollSignal, pollFailures);
        if (raw !== null) {
          const reply = Job.safeParse(raw);
          if (!reply.success) throw new ProviderError(provider, 200, "unexpected job status");
          const { status } = reply.data.job;
          if (status === "done") break;
          if (status === "rejected") throw new ProviderError(provider, undefined, "the provider rejected this audio");
          if (status === "deleted" || status === "expired") {
            gone = true;
            throw new ProviderError(provider, undefined, `the job was ${status}`);
          }
          report(Math.min(0.95, 0.2 + (Date.now() - started) / Math.max(60_000, input.info.durationSec * 300)));
        }
        await sleep(limits.pollIntervalMs ?? 3000, pollSignal);
      }
    } catch (err) {
      if (pollSignal.reason === timeoutError) throw timeoutError;
      throw err;
    } finally {
      clearTimeout(timer);
    }
    report(0.95);
    const answer = Transcript.safeParse(await requestJson(provider, `${jobUrl}/transcript?format=json-v2`, { headers }, input.signal));
    if (!answer.success) throw new ProviderError(provider, 200, "unexpected transcript shape");
    transcript = answer.data;
  } finally {
    // Whatever happened, the job has no more use. A cancelled run does not wait for this.
    if (!gone) {
      const deleted = deleteJob(jobUrl, headers, limits.deleteWaitMs ?? DELETE_WAIT_MS);
      if (!input.signal?.aborted) await untilAborted(deleted, input.signal);
    }
  }

  const { words, language } = readWords(transcript, config.diarize);
  report(1);
  return {
    segments: toTimeline(
      groupWordsIntoSegments(words, (_previous, next) => next.separatorBefore ?? " "),
      input.info.durationSec,
    ),
    language: config.language ?? language,
    engine: `${provider}:${model}`,
    gaps: [],
  };
}

/** Wait for `work`, or only until the run is cancelled. */
async function untilAborted(work: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return work;
  let onAbort = () => {};
  const aborted = new Promise<void>((resolve) => {
    onAbort = resolve;
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
