/**
 * On-device transcription with sherpa-onnx (k2-fsa's Node addon), run in a
 * child process (see localWorker.ts). Nothing leaves the machine.
 */
import { fork, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { throwIfAborted } from "./audio.js";
import {
  groupTokensIntoSegments,
  planChunks,
  tokensInCore,
  toTimeline,
  trimToSpeech,
  type ChunkPlan,
  type ChunkPlanOptions,
  type RelativeSegment,
  type SilenceSpan,
} from "./chunking.js";
import { formatBytes, LOCAL_MODELS, modelFilePaths, modelStatus } from "./models.js";
import { NO_SPEECH_GAP_REASON, pieceGap, piecesWithoutSpeech, type AudioInput, type EngineOutput } from "./providers/common.js";
import type { LocalModelId, TranscriptGap } from "./types.js";

/**
 * Piece sizes per model. Parakeet aborts on input much past 3 minutes, so a
 * piece is never longer than 180 s (about 130 s preferred, cut in a silence,
 * with 2.5 s of overlap so a word at a seam is whole in one piece). Whisper
 * reads at most 30 s, so pieces stay under 28 s with no overlap (it gives no
 * word times to de-duplicate with).
 */
export const LOCAL_CHUNKING: Record<LocalModelId, ChunkPlanOptions> = {
  "english-fast": { targetSec: 130, maxSec: 180, overlapSec: 2.5, minSec: 15 },
  multilingual: { targetSec: 24, maxSec: 28, overlapSec: 0, minSec: 5 },
};

/** Speech kept on each side of a trimmed piece. */
const TRIM_PAD_SEC = 0.5;

/** The piece with dead silence cut off both ends of the audio sent; the core it owns is unchanged. */
export function trimPieceToSpeech(p: ChunkPlan, quiet: SilenceSpan[]): ChunkPlan {
  const end = p.extractStartSec + p.extractDurSec;
  const speech = trimToSpeech(quiet, p.extractStartSec, end);
  if (!(speech.endSec > speech.startSec)) return p;
  const start = Math.max(p.extractStartSec, speech.startSec - TRIM_PAD_SEC);
  const stop = Math.min(end, speech.endSec + TRIM_PAD_SEC);
  return { ...p, extractStartSec: start, extractDurSec: stop - start };
}

export class ModelNotInstalledError extends Error {
  readonly model: LocalModelId;
  readonly sizeBytes: number;
  constructor(model: LocalModelId) {
    const spec = LOCAL_MODELS[model];
    super(
      `The "${spec.label}" model is not installed. It is a one-time ${formatBytes(spec.sizeBytes)} download: ` +
        `run "clipy models download ${model}" (or choose another transcription option).`,
    );
    this.name = "ModelNotInstalledError";
    this.model = model;
    this.sizeBytes = spec.sizeBytes;
  }
}

/**
 * Resolve the thread count for on-device transcription. Defaults to
 * `max(1, min(4, floor(available / 2)))`; an explicit count must be an integer
 * from 1 to `available`.
 */
export function resolveThreads(threads?: number, available = availableParallelism()): number {
  const limit = Math.max(1, available);
  if (threads === undefined) return Math.max(1, Math.min(4, Math.floor(limit / 2)));
  if (!Number.isInteger(threads) || threads < 1 || threads > limit) {
    throw new RangeError(`threads must be an integer from 1 to ${limit} (got ${threads})`);
  }
  return threads;
}

// ISO 639-1 languages with a token in the pinned Whisper base model. An unknown token terminates the native worker.
// https://github.com/k2-fsa/sherpa-onnx/blob/af2d8d81/sherpa-onnx/csrc/offline-whisper-model-config.cc
const WHISPER_LANGUAGES = new Set(`af am ar as az ba be bg bn bo br bs ca cs cy da de el en es et eu fa fi fo fr gl gu
ha he hi hr ht hu hy id is it ja jv ka kk km kn ko la lb ln lo lt lv mg mi mk ml mn mr ms mt my ne nl nn no oc pa pl
ps pt ro ru sa sd si sk sl sn so sq sr su sv sw ta te tg th tk tl tr tt uk ur uz vi yi yo zh`.split(/\s+/));

export function recognizerConfig(model: LocalModelId, dir: string, threads: number, language?: string): unknown {
  if (model === "english-fast" && language && language !== "en") {
    throw new Error('"english-fast" only supports English. Use "en" for "transcription.language" or select the "multilingual" model.');
  }
  if (model === "multilingual" && language && !WHISPER_LANGUAGES.has(language)) {
    throw new Error('The "multilingual" Whisper model cannot transcribe the language set in "transcription.language". Choose a provider that supports it.');
  }
  // Whisper names its Javanese token "jw".
  const whisperLanguage = language === "jv" ? "jw" : language ?? "";
  const p = modelFilePaths(model, dir);
  const common = { tokens: p["tokens.txt"], numThreads: threads, provider: "cpu", debug: 0 };
  return {
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig:
      model === "english-fast"
        ? { ...common, nemoCtc: { model: p["model.int8.onnx"] } }
        : { ...common, whisper: { encoder: p["encoder.int8.onnx"], decoder: p["decoder.int8.onnx"], language: whisperLanguage, task: "transcribe" } },
  };
}

function workerPath(): { path: string; execArgv: string[] } {
  const js = fileURLToPath(new URL("./localWorker.js", import.meta.url));
  if (existsSync(js)) return { path: js, execArgv: [] };
  // Running from source (tests): Node 22.18+ strips the type annotations itself.
  return { path: fileURLToPath(new URL("./localWorker.ts", import.meta.url)), execArgv: ["--no-warnings"] };
}

export interface PieceAnswer {
  text: string;
  tokens: string[];
  timestamps: number[];
  lang?: string;
}

type WorkerMessage =
  | { type: "started"; index: number }
  | ({ type: "result"; index: number } & PieceAnswer)
  | { type: "error"; index: number; message: string }
  | { type: "fatal"; message: string }
  | { type: "done" };

export interface Job {
  config: unknown;
  /** Absolute path of the sherpa-onnx-node entry file, or null to resolve it by name. */
  engine: string | null;
  wav: { path: string; dataOffset: number; dataBytes: number; sampleRate: number };
}

/** Starts the worker process; tests pass a stand-in. */
export type SpawnWorker = () => ChildProcess;

function forkWorker(): ChildProcess {
  const { path, execArgv } = workerPath();
  return fork(path, [], { execArgv, stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "advanced" });
}

/**
 * Run the pieces in one child. Resolves with the pieces it did not get to
 * when the child died mid-way (the one it was on counts as failed).
 *
 * Once the run settles (finished, failed or cancelled), the listeners on the
 * signal and the child are removed, so nothing stays attached across
 * cancel-and-retry cycles and a message the child sent just before it was
 * killed is not reported after the run was cancelled.
 *
 * @internal Exported for tests.
 */
export function runChild(
  job: Job,
  pieces: ChunkPlan[],
  signal: AbortSignal | undefined,
  onAnswer: (index: number, answer: PieceAnswer | null) => void,
  spawn: SpawnWorker = forkWorker,
): Promise<{ remaining: ChunkPlan[] }> {
  return new Promise((resolve, reject) => {
    const cancelled = () => {
      const err = new Error("Transcription was cancelled");
      err.name = "AbortError";
      return err;
    };
    // The signal can fire between two runs, after the previous child's abort
    // listener was removed; an "abort" event never fires again, so check first.
    if (signal?.aborted) return reject(cancelled());

    const child = spawn();
    const answered = new Set<number>();
    let current: number | null = null;
    let fatal: string | null = null;
    let settled = false;

    const onMessage = (m: WorkerMessage) => {
      if (settled) return;
      if (m.type === "started") current = m.index;
      else if (m.type === "result") {
        answered.add(m.index);
        current = null;
        onAnswer(m.index, { text: m.text, tokens: m.tokens, timestamps: m.timestamps, lang: m.lang });
      } else if (m.type === "error") {
        answered.add(m.index);
        current = null;
        onAnswer(m.index, null);
      } else if (m.type === "fatal") fatal = m.message;
    };
    const onError = (err: Error) => finish(() => reject(new Error(`the local speech engine could not start: ${err.message}`)));
    const onExit = () => {
      if (settled) return;
      if (fatal) return finish(() => reject(new Error(`Local transcription failed: ${fatal}`)));
      if (current !== null && !answered.has(current)) {
        answered.add(current);
        onAnswer(current, null);
      }
      finish(() => resolve({ remaining: pieces.filter((p) => !answered.has(p.index)) }));
    };
    const onAbort = () => {
      child.kill("SIGKILL");
      finish(() => reject(cancelled()));
    };
    // After the run settles, a late "error" (a failed kill or send to a dead
    // child) must still have a listener, or Node throws it as uncaught.
    const ignoreLateError = () => {};

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
      child.on("error", ignoreLateError);
      fn();
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("message", onMessage);
    child.on("error", onError);
    child.on("exit", onExit);
    child.send({ type: "run", recognizerConfig: job.config, engine: job.engine, wav: job.wav, pieces: pieces.map((p) => ({ index: p.index, startSec: p.extractStartSec, durSec: p.extractDurSec })) });
  });
}

/** The engine to load: the host's copy when it names one, else one this package can resolve. */
function resolveEngine(speechEngine: string | undefined): string | null | false {
  if (speechEngine) return existsSync(speechEngine) ? speechEngine : false;
  try {
    createRequire(import.meta.url).resolve("sherpa-onnx-node");
    return null;
  } catch {
    return false;
  }
}

export async function transcribeLocal(
  input: AudioInput,
  model: LocalModelId,
  modelDir?: string,
  speechEngine?: string,
  threads?: number,
  spokenLanguage?: string,
): Promise<EngineOutput> {
  const numThreads = resolveThreads(threads);
  const status = modelStatus(model, modelDir);
  const config = recognizerConfig(model, status.dir, numThreads, spokenLanguage);
  if (!status.installed) throw new ModelNotInstalledError(model);
  const engine = resolveEngine(speechEngine);
  if (engine === false) {
    throw new Error(
      "Local transcription needs the speech engine (sherpa-onnx-node), which is not installed: " +
        "run clipy speech install, or choose a transcription key (clipy local setup --transcribe openai --transcribe-key -).",
    );
  }
  throwIfAborted(input.signal);

  const total = input.info.durationSec;
  const opts = LOCAL_CHUNKING[model];
  const silences = await input.silences();
  const plan = planChunks(silences, total, opts);
  // A piece with no speech is not run (Whisper invents words in silence), and says so as a gap.
  const noSpeech = await piecesWithoutSpeech(input, plan, model === "english-fast" ? "strict" : "invents");
  // Parakeet loses speech in a piece that is mostly dead silence (it normalises
  // over the whole piece), so each piece is trimmed to its speech first.
  const quiet = input.noSpeech ? await input.noSpeech() : [];
  throwIfAborted(input.signal);
  const withSpeech = plan.filter((p) => !noSpeech.has(p.index));
  // Trim dead silence off the audio actually sent; a piece's owned core is
  // unchanged, so gaps and token cores still come from the untrimmed piece.
  const trimmed = withSpeech.map((p) => trimPieceToSpeech(p, quiet));

  const job: Job = {
    config,
    engine,
    wav: { path: input.wavPath, dataOffset: input.info.dataOffset, dataBytes: input.info.dataBytes, sampleRate: input.info.sampleRate },
  };
  const answers = new Map<number, PieceAnswer | null>();
  const skipped = plan.length - withSpeech.length;
  const onAnswer = (index: number, a: PieceAnswer | null) => {
    answers.set(index, a);
    input.onProgress?.((answers.size + skipped) / Math.max(1, plan.length));
  };

  let queue = trimmed;
  let restarts = 0;
  while (queue.length > 0) {
    const { remaining } = await runChild(job, queue, input.signal, onAnswer);
    throwIfAborted(input.signal);
    if (remaining.length === queue.length) restarts++;
    if (restarts > 2) {
      for (const p of remaining) answers.set(p.index, null);
      break;
    }
    queue = remaining;
  }

  // Token-level merge for models with token times (Parakeet), so a sentence
  // running across a cut is kept once; one segment per piece otherwise (Whisper).
  const timed: Array<{ token: string; t: number }> = [];
  const wholePieces: RelativeSegment[] = [];
  const gaps: TranscriptGap[] = plan.filter((p) => noSpeech.has(p.index)).map((p) => pieceGap(p, NO_SPEECH_GAP_REASON));
  const langs = new Map<string, number>();
  let succeeded = 0;
  for (let k = 0; k < withSpeech.length; k++) {
    const owned = withSpeech[k]; // the core this piece owns, for the gap
    const audio = trimmed[k]; // the trimmed audio actually sent, for token offsets
    const a = answers.get(owned.index);
    if (!a) {
      gaps.push(pieceGap(owned, "the local model could not transcribe this part"));
      continue;
    }
    succeeded++;
    if (a.lang) langs.set(a.lang, (langs.get(a.lang) ?? 0) + 1);
    if (a.tokens.length > 0 && a.timestamps.length === a.tokens.length) {
      timed.push(...tokensInCore(audio, a.tokens, a.timestamps));
    } else {
      // Whisper gives no token times: one segment over the speech in the piece.
      const text = a.text.trim();
      const span = trimToSpeech(silences, audio.extractStartSec, audio.extractStartSec + audio.extractDurSec);
      if (text) wholePieces.push({ start: span.startSec, end: span.endSec, text });
    }
  }
  timed.sort((x, y) => x.t - y.t);
  // A segment ends a short tail after its last token's start, which runs past
  // the audio when speech goes on to the end, so it is cut at the end.
  const segments = toTimeline(
    [
      ...groupTokensIntoSegments(
        timed.map((x) => x.token),
        timed.map((x) => x.t),
      ),
      ...wholePieces,
    ],
    total,
  );
  if (withSpeech.length > 0 && succeeded === 0) {
    throw new Error("Local transcription failed on every part of this recording.");
  }
  gaps.sort((a, b) => a.startMs - b.startMs);
  input.onProgress?.(1);

  let language = spokenLanguage ?? (model === "english-fast" ? "en" : undefined);
  if (!language && langs.size > 0) language = [...langs.entries()].sort((a, b) => b[1] - a[1])[0][0];
  return { segments, engine: `local:${model}`, language, gaps };
}
