import { readFile } from "node:fs/promises";
import { BYTES_PER_SECOND, detectSilences, measureMeanVolume, readWavSlice, silenceThresholds, throwIfAborted, type WavInfo } from "../audio.js";
import { mergePieces, planChunks, speechSecIn, trimToSpeech, type ChunkPlan, type RelativeSegment, type SilenceSpan } from "../chunking.js";
import type { TranscriptGap, TranscriptSegment } from "../types.js";
import { ProviderError } from "./http.js";

/** What every engine is handed: the extracted 16 kHz mono WAV and a way to find its silences. */
export interface AudioInput {
  wavPath: string;
  info: WavInfo;
  /** Silence spans (pauses to cut at, and to trim segment edges), computed once on first use. */
  silences: () => Promise<SilenceSpan[]>;
  /**
   * Spans quiet enough that no speech can be in them, a much stricter test
   * than `silences`. A piece is skipped only when these cover it. Absent:
   * nothing is skipped.
   */
  noSpeech?: () => Promise<SilenceSpan[]>;
  /** Whether the recording as a whole is quiet (see silenceThresholds). Absent: not quiet. */
  quiet?: () => Promise<boolean>;
  signal?: AbortSignal;
  /** 0..1 over the transcription stage. */
  onProgress?: (fraction: number) => void;
}

/**
 * The AudioInput for an extracted WAV. Both silence lists are computed at
 * most once, with thresholds that follow the recording's own loudness, so
 * quiet speech is not taken for silence.
 */
export function audioInputFor(wavPath: string, info: WavInfo, signal?: AbortSignal, onProgress?: (fraction: number) => void): AudioInput {
  type Levels = ReturnType<typeof silenceThresholds>;
  let levels: Promise<Levels> | null = null;
  const thresholds = () => (levels ??= measureMeanVolume(wavPath, signal).then(silenceThresholds));
  const at = (pick: (t: Levels) => number) => {
    let spans: Promise<SilenceSpan[]> | null = null;
    return () =>
      (spans ??= thresholds()
        .then((t) => detectSilences(wavPath, signal, info.durationSec, pick(t)))
        .then((list) => list.map((x) => ({ startSec: x.startSec, endSec: Math.min(x.endSec, info.durationSec) }))));
  };
  return {
    wavPath,
    info,
    signal,
    silences: at((t) => t.splitDb),
    noSpeech: at((t) => t.skipDb),
    quiet: () => thresholds().then((t) => t.quiet),
    onProgress,
  };
}

export interface EngineOutput {
  segments: TranscriptSegment[];
  engine: string;
  language?: string;
  gaps: TranscriptGap[];
}

export interface PieceOutput {
  segments: RelativeSegment[];
  language?: string;
}

export interface ChunkLimits {
  targetSec: number;
  maxSec: number;
}

/** Longest WAV (header included) that fits in `maxBytes`. */
export function maxSecForBytes(maxBytes: number): number {
  return Math.floor((maxBytes - 44) / BYTES_PER_SECOND);
}

/** A piece with less speech than this (outside `noSpeech` spans) is not sent. */
export const MIN_SPEECH_SEC = 0.3;

export const NO_SPEECH_GAP_REASON = "no speech detected";

/**
 * Of a multi-piece plan, the pieces with no speech, which are not sent.
 *
 * - "strict" (Parakeet, which says nothing over noise): only pieces that the
 *   strict `noSpeech` spans cover.
 * - "invents" (Whisper and the hosted providers, which turn fan noise into
 *   "Thank you."): also pieces the ordinary `silences` cover, unless the
 *   recording is quiet, where those spans could hide speech.
 *
 * A recording that is one piece is always transcribed.
 */
export async function piecesWithoutSpeech(input: AudioInput, plan: ChunkPlan[], engine: "strict" | "invents"): Promise<Set<number>> {
  if (plan.length <= 1) return new Set();
  let spans: SilenceSpan[] | null = null;
  if (engine === "invents" && !(await input.quiet?.())) spans = await input.silences();
  else if (input.noSpeech) spans = await input.noSpeech();
  if (!spans) return new Set();
  const quiet = spans;
  return new Set(
    plan
      .filter((p) => {
        // Measure speech in the piece's own core, not its overlap: a core that
        // is silence is skipped even when speech sits in the overlap, which the
        // neighbouring piece owns.
        const coreStart = Math.max(p.keepStartSec, p.extractStartSec);
        const coreEnd = Math.min(p.keepEndSec, p.extractStartSec + p.extractDurSec);
        return coreEnd <= coreStart || speechSecIn(quiet, coreStart, coreEnd) < MIN_SPEECH_SEC;
      })
      .map((p) => p.index),
  );
}

/** The part of the timeline a piece owns, as a gap. */
export function pieceGap(p: ChunkPlan, reason: string): TranscriptGap {
  const start = Math.max(p.keepStartSec, p.extractStartSec);
  const end = Math.min(p.keepEndSec, p.extractStartSec + p.extractDurSec);
  return { startMs: Math.round(start * 1000), endMs: Math.round(end * 1000), reason };
}

/** Statuses that mean a setting is wrong (key, access, URL or model) or the pieces are too large. */
const STOP_STATUSES: ReadonlySet<number> = new Set([401, 403, 404, 413]);

/**
 * Whether a failed piece ends the whole run. A 400 does only while no piece
 * has succeeded: Gemini can answer 400 to a bad API key, but once the same
 * settings have worked, it is more likely about that one piece.
 */
function endsRun(err: ProviderError, succeeded: number): boolean {
  if (err.status === undefined) return false;
  return STOP_STATUSES.has(err.status) || (err.status === 400 && succeeded === 0);
}

/** The silences inside one piece, in seconds relative to the start of its audio. */
export function silencesInPiece(silences: SilenceSpan[], p: Pick<ChunkPlan, "extractStartSec" | "extractDurSec">): SilenceSpan[] {
  const end = p.extractStartSec + p.extractDurSec;
  return silences
    .filter((s) => s.endSec > p.extractStartSec && s.startSec < end)
    .map((s) => ({ startSec: Math.max(0, s.startSec - p.extractStartSec), endSec: Math.min(p.extractDurSec, s.endSec - p.extractStartSec) }));
}

/**
 * Send the audio to a provider in pieces small enough for its upload limit,
 * cut in silences, one piece at a time, and merge the results. A piece with
 * no speech at all is not sent and is reported as a gap.
 *
 * A piece the provider fails (a ProviderError) is also a gap, with the
 * error's message as its reason, and the rest are still sent. The run rejects
 * instead when cancelled, on an error that ends the run (see endsRun), on any
 * error that is not a ProviderError, and, with the first error, when every
 * piece that was sent failed.
 *
 * `run` is called once per piece with its audio and length. Its third
 * argument gives that piece's silences (relative to the piece) for engines
 * that return plain text; the silences are only looked for when it is called.
 */
export async function runInPieces(
  input: AudioInput,
  limits: ChunkLimits,
  run: (wav: Buffer, durSec: number, silences: () => Promise<SilenceSpan[]>) => Promise<PieceOutput>,
): Promise<{ segments: TranscriptSegment[]; language?: string; gaps: TranscriptGap[] }> {
  const total = input.info.durationSec;
  const silences = total > limits.maxSec ? await input.silences() : [];
  const plan = planChunks(silences, total, { targetSec: limits.targetSec, maxSec: limits.maxSec, overlapSec: 0, minSec: Math.min(15, limits.targetSec / 2) });
  const skip = await piecesWithoutSpeech(input, plan, "invents");
  const pieces: Array<{ plan: (typeof plan)[number]; segments: RelativeSegment[] }> = [];
  const gaps: TranscriptGap[] = [];
  const languageCounts = new Map<string, number>();
  let firstFailure: ProviderError | undefined;
  for (const [i, p] of plan.entries()) {
    throwIfAborted(input.signal);
    if (skip.has(p.index)) {
      gaps.push(pieceGap(p, NO_SPEECH_GAP_REASON));
      input.onProgress?.((i + 1) / plan.length);
      continue;
    }
    const wav =
      plan.length === 1 ? await readFile(input.wavPath) : await readWavSlice(input.wavPath, input.info, p.extractStartSec, p.extractDurSec);
    try {
      const out = await run(wav, p.extractDurSec, async () => silencesInPiece(await input.silences(), p));
      if (out.language !== undefined) {
        languageCounts.set(out.language, (languageCounts.get(out.language) ?? 0) + 1);
      }
      pieces.push({ plan: p, segments: out.segments });
    } catch (err) {
      // Cancellation wins over whatever the request failed with.
      throwIfAborted(input.signal);
      // `pieces` holds only the successes so far.
      if (!(err instanceof ProviderError) || endsRun(err, pieces.length)) throw err;
      firstFailure ??= err;
      // A ProviderError message never holds a key or a response body.
      gaps.push(pieceGap(p, err.message));
    }
    input.onProgress?.((i + 1) / plan.length);
  }
  if (firstFailure && pieces.length === 0) throw firstFailure;
  let language: string | undefined;
  let maxCount = 0;
  for (const [candidate, count] of languageCounts) {
    if (count > maxCount) {
      language = candidate;
      maxCount = count;
    }
  }
  return { segments: mergePieces(pieces), language, gaps };
}

/** A provider that only returned plain text: one segment over the speech in the piece. */
export function wholePieceSegment(text: string, durSec: number, silences: SilenceSpan[] = []): RelativeSegment[] {
  const t = text.trim();
  if (!t) return [];
  const span = trimToSpeech(silences, 0, durSec);
  return [{ start: span.startSec, end: Math.max(span.endSec, span.startSec), text: t }];
}

export function finiteNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** Map uploaded bytes to [0, maxFraction] for whole-file providers. */
export function uploadProgress(
  onProgress: ((fraction: number) => void) | undefined,
  maxFraction: number,
): ((sentBytes: number, totalBytes: number) => void) | undefined {
  if (!onProgress) return undefined;
  return (sent, total) => {
    if (total > 0) onProgress(maxFraction * Math.min(1, sent / total));
  };
}

/** Normalize a provider speaker identifier (`0`, `"A"`, …) into an optional `{ speaker }` field when enabled. */
export function speakerField(speaker: string | number | null | undefined, enabled = false): { speaker?: string } {
  if (!enabled) return {};
  if (typeof speaker === "number") return Number.isFinite(speaker) ? { speaker: String(speaker) } : {};
  if (typeof speaker === "string") {
    const trimmed = speaker.trim();
    return trimmed ? { speaker: trimmed } : {};
  }
  return {};
}

/** Every ISO 639-1 code, so a two-letter value can be told from noise. */
const ISO_639_1 = new Set(
  (
    "aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en eo es et eu " +
    "fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km kn " +
    "ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os " +
    "pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw " +
    "ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu"
  ).split(" "),
);

/** Withdrawn or non-standard two-letter codes still in use: `jw` is Whisper's and AssemblyAI's code for Javanese. */
const OLD_TWO_LETTER: Readonly<Record<string, string>> = { iw: "he", in: "id", ji: "yi", jw: "jv", mo: "ro" };

/**
 * Three-letter codes (ISO 639-3 and 639-2/B, plus the individual languages
 * providers report for a macrolanguage, such as `cmn` for Mandarin) that have
 * a two-letter form. ElevenLabs documents its `language_code` as ISO 639-3
 * (`eng`); Rev.ai reports Mandarin as `cmn`.
 */
const THREE_TO_TWO: Readonly<Record<string, string>> = {
  afr: "af", amh: "am", ara: "ar", arb: "ar", asm: "as", aze: "az", azj: "az", bak: "ba", bel: "be", ben: "bn", bod: "bo", tib: "bo",
  bos: "bs", bre: "br", bul: "bg", cat: "ca", ces: "cs", cze: "cs", cmn: "zh", cym: "cy", wel: "cy", dan: "da", deu: "de", ger: "de",
  ell: "el", gre: "el", eng: "en", est: "et", ekk: "et", eus: "eu", baq: "eu", fao: "fo", fas: "fa", per: "fa", pes: "fa", fin: "fi",
  fra: "fr", fre: "fr", ful: "ff", gle: "ga", glg: "gl", guj: "gu", hat: "ht", hau: "ha", heb: "he", hin: "hi", hrv: "hr", hun: "hu",
  hye: "hy", arm: "hy", ibo: "ig", ind: "id", isl: "is", ice: "is", ita: "it", jav: "jv", jpn: "ja", kan: "kn", kat: "ka", geo: "ka",
  kaz: "kk", khm: "km", kir: "ky", kor: "ko", kur: "ku", lao: "lo", lat: "la", lav: "lv", lvs: "lv", lin: "ln", lit: "lt", ltz: "lb",
  lug: "lg", mal: "ml", mar: "mr", mkd: "mk", mac: "mk", mlg: "mg", mlt: "mt", mon: "mn", khk: "mn", mri: "mi", mao: "mi", msa: "ms",
  may: "ms", zsm: "ms", mya: "my", bur: "my", nep: "ne", npi: "ne", nld: "nl", dut: "nl", nno: "nn", nob: "nb", nor: "no", nya: "ny",
  oci: "oc", ori: "or", ory: "or", pan: "pa", pol: "pl", por: "pt", pus: "ps", pbt: "ps", ron: "ro", rum: "ro", rus: "ru", san: "sa",
  sin: "si", slk: "sk", slo: "sk", slv: "sl", sna: "sn", snd: "sd", som: "so", spa: "es", sqi: "sq", alb: "sq", srp: "sr", sun: "su",
  swa: "sw", swh: "sw", swe: "sv", tam: "ta", tat: "tt", tel: "te", tgk: "tg", tgl: "tl", tha: "th", tuk: "tk", tur: "tr", ukr: "uk",
  urd: "ur", uzb: "uz", uzn: "uz", vie: "vi", wol: "wo", xho: "xh", yid: "yi", yor: "yo", zho: "zh", chi: "zh", zul: "zu",
};

/** Three-letter values that name no language: undetermined, multiple, no linguistic content. */
const NOT_A_LANGUAGE: ReadonlySet<string> = new Set(["und", "mul", "zxx", "mis"]);

/**
 * English language names, as OpenAI and Groq `verbose_json` report them
 * (Whisper's names, `"english"`), with Whisper's aliases. Names of languages
 * with no two-letter code map to their three-letter code.
 */
const NAME_TO_CODE: Readonly<Record<string, string>> = {
  afrikaans: "af", albanian: "sq", amharic: "am", arabic: "ar", armenian: "hy", assamese: "as", azerbaijani: "az", bashkir: "ba",
  basque: "eu", belarusian: "be", bengali: "bn", bosnian: "bs", breton: "br", bulgarian: "bg", burmese: "my", myanmar: "my",
  cantonese: "yue", castilian: "es", catalan: "ca", chinese: "zh", mandarin: "zh", croatian: "hr", czech: "cs", danish: "da",
  dutch: "nl", flemish: "nl", english: "en", estonian: "et", faroese: "fo", finnish: "fi", french: "fr", galician: "gl",
  georgian: "ka", german: "de", greek: "el", gujarati: "gu", "haitian creole": "ht", haitian: "ht", hausa: "ha", hawaiian: "haw",
  hebrew: "he", hindi: "hi", hungarian: "hu", icelandic: "is", indonesian: "id", irish: "ga", italian: "it", japanese: "ja",
  javanese: "jv", kannada: "kn", kazakh: "kk", khmer: "km", korean: "ko", lao: "lo", latin: "la", latvian: "lv", lingala: "ln",
  lithuanian: "lt", luxembourgish: "lb", letzeburgesch: "lb", macedonian: "mk", malagasy: "mg", malay: "ms", malayalam: "ml",
  maltese: "mt", maori: "mi", marathi: "mr", moldavian: "ro", moldovan: "ro", mongolian: "mn", nepali: "ne", norwegian: "no",
  nynorsk: "nn", occitan: "oc", pashto: "ps", pushto: "ps", persian: "fa", polish: "pl", portuguese: "pt", punjabi: "pa",
  panjabi: "pa", romanian: "ro", russian: "ru", sanskrit: "sa", serbian: "sr", shona: "sn", sindhi: "sd", sinhala: "si",
  sinhalese: "si", slovak: "sk", slovenian: "sl", somali: "so", spanish: "es", sundanese: "su", swahili: "sw", swedish: "sv",
  tagalog: "tl", tajik: "tg", tamil: "ta", tatar: "tt", telugu: "te", thai: "th", tibetan: "bo", turkish: "tr", turkmen: "tk",
  ukrainian: "uk", urdu: "ur", uzbek: "uz", valencian: "ca", vietnamese: "vi", welsh: "cy", yiddish: "yi", yoruba: "yo",
};

/**
 * One form for the language a provider reports: the lowercase ISO 639-1 code
 * (`"en"`), or for a language that has none, its ISO 639-3 code (`"yue"`,
 * `"haw"`). Accepts what the engines send: Whisper names (`"english"`),
 * ISO 639-3 (`"eng"`), regional tags (`"en_us"`, `"en-US"`) and two-letter
 * codes in any case. Anything else, and blank or undetermined values, is
 * `undefined`, so the result leaves `language` out.
 */
export function languageCode(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim().toLowerCase();
  if (!value) return undefined;
  const named = NAME_TO_CODE[value];
  if (named) return named;
  // The language subtag of a regional or script tag: en_us, en-US, zh-Hant-TW.
  const base = value.split(/[-_]/)[0];
  if (/^[a-z]{2}$/.test(base)) return OLD_TWO_LETTER[base] ?? (ISO_639_1.has(base) ? base : undefined);
  if (/^[a-z]{3}$/.test(base)) return THREE_TO_TWO[base] ?? (NOT_A_LANGUAGE.has(base) ? undefined : base);
  return undefined;
}
