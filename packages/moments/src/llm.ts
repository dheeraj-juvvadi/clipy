/**
 * The model client the generated planner calls (`chatJSON`, `LLMError`), in
 * place of Clipy's server-side OpenRouter client. It talks to any
 * OpenAI-compatible chat completions endpoint: OpenRouter (default), OpenAI,
 * Google Gemini's OpenAI endpoint, Groq, Ollama, LM Studio, or a custom URL.
 *
 * With no provider configured the planner runs on rules only: `chatJSON`
 * answers "no spoken moments", so gestures, clicks and pointer rests are still
 * found and nothing leaves the machine.
 *
 * The provider is scoped to one `planMoments` call through AsyncLocalStorage,
 * not held in module state, so concurrent calls with different providers (or
 * one with a provider and one without) never see each other's settings. The
 * generated planner calls `chatJSON` without a provider argument; this is how
 * `chatJSON` finds the provider of the call it belongs to.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export interface ModelProvider {
  /** Base URL up to and including `/v1` (or the provider's equivalent). */
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** Extra headers, e.g. OpenRouter's HTTP-Referer / X-Title. */
  headers?: Record<string, string>;
}

/** Ready-made base URLs for the providers the CLI and app offer. */
export const PROVIDER_BASE_URLS = {
  openrouter: "https://openrouter.ai/api/v1",
  openai: "https://api.openai.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
  groq: "https://api.groq.com/openai/v1",
  ollama: "http://127.0.0.1:11434/v1",
  lmstudio: "http://127.0.0.1:1234/v1",
} as const;

/** Same model the hosted endpoint uses, so results match when the key is OpenRouter. */
export const DEFAULT_OPENROUTER_MODEL = "google/gemini-3.1-flash-lite";

interface ProviderScope {
  provider: ModelProvider | null;
  /** Model answers `chatJSON` returned in this scope. */
  answers: number;
  /** This provider asked for json_schema during the current plan. */
  useObjectSchema: boolean;
}

const providerScope = new AsyncLocalStorage<ProviderScope>();

/**
 * Run `fn` with `provider` as the model provider for every `chatJSON` call it
 * makes, including calls in promises and timers it starts. null means rules
 * only. Outside such a scope there is no provider.
 */
export async function withModelProvider<T>(provider: ModelProvider | null, fn: () => Promise<T>): Promise<T> {
  return (await runWithModelProvider(provider, fn)).result;
}

/**
 * Like `withModelProvider`, and also says how many model answers the scope
 * used, so a caller can tell "a model picked moments" apart from "a model was
 * configured but never asked" (an empty transcript skips it).
 */
export async function runWithModelProvider<T>(
  provider: ModelProvider | null,
  fn: () => Promise<T>,
): Promise<{ result: T; modelAnswers: number }> {
  const scope: ProviderScope = { provider, answers: 0, useObjectSchema: false };
  const result = await providerScope.run(scope, fn);
  return { result, modelAnswers: scope.answers };
}

/** The provider of the current `withModelProvider` scope, or null. */
export function currentModelProvider(): ModelProvider | null {
  return providerScope.getStore()?.provider ?? null;
}

export class LLMError extends Error {
  readonly transient: boolean;
  readonly upstreamStatus: number | null;
  constructor(opts: { message: string; transient: boolean; upstreamStatus?: number | null }) {
    super(opts.message);
    this.name = "LLMError";
    this.transient = opts.transient;
    this.upstreamStatus = opts.upstreamStatus ?? null;
  }
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatOptions {
  /** Ignored: the configured provider's model wins. */
  model?: string;
  temperature?: number;
  maxTokens?: number;
  /** Hosted analytics only; ignored here. */
  trace?: unknown;
  signal?: AbortSignal;
  messages: ChatMessage[];
}

/** A ```json fence around the whole answer, closed by three or more backticks. */
const WHOLE_FENCE = /^\s*```(?:json)?\s*([\s\S]*?)\s*`{3,}\s*$/i;
/**
 * The first ```json fence anywhere in the answer, closed by the first run of
 * three or more backticks that ends a line (so a ```` closer is not read as a
 * backtick of JSON and then ```). JSON keeps newlines out of its strings, so
 * backticks inside a string never end a line and never close the fence early.
 */
const FIRST_FENCE = /```(?:json)?\s*([\s\S]*?)\s*`{3,}[^\S\n]*(?:\n|$)/i;
/** The first ```json fence, closed by the next ``` wherever it is (`Here: ```json {} ``` thanks`). */
const FIRST_FENCE_INLINE = /```(?:json)?\s*([\s\S]*?)\s*```/i;

/**
 * The answer after any `<think>` reasoning it opens with, or the text itself
 * when there is none. Reasoning that never ends leaves no answer, so a draft
 * in it is not read as one.
 */
function afterReasoning(text: string): string {
  let answer = text;
  for (;;) {
    const trimmed = answer.trimStart();
    if (!trimmed.startsWith("<think>")) return answer;
    const end = trimmed.indexOf("</think>");
    if (end < 0) return "";
    answer = trimmed.slice(end + "</think>".length);
  }
}

/**
 * The JSON inside a ```json fence, or the text itself, after any `<think>`
 * reasoning the answer opens with:
 * - the whole answer is one fence: its inside;
 * - the answer starts with `{` or `[`: plain JSON, unchanged (even when a
 *   string in it holds backticks);
 * - prose around a fence, as local models often answer ("Here are the
 *   moments:" and then a ```json block): the inside of the first fence,
 *   which ends at the first run of three or more backticks that ends a line,
 *   or else at the next ```.
 *
 * strip_code_fence in the Rust crate (clipy-local-moments) does the same; both
 * are tested against one list of cases in its tests/code-fences.json.
 */
export function stripCodeFence(answer: string): string {
  const text = afterReasoning(answer);
  const whole = WHOLE_FENCE.exec(text);
  if (whole) return whole[1];
  if (/^\s*[{[]/.test(text)) return text;
  const first = FIRST_FENCE.exec(text) ?? FIRST_FENCE_INLINE.exec(text);
  return first ? first[1] : text;
}

export async function chatJSON<T = unknown>(opts: ChatOptions): Promise<{ parsed: T; raw: { text: string } }> {
  const scope = providerScope.getStore();
  const provider = scope?.provider ?? null;
  if (!scope || !provider) {
    // Rules only. The planner's schema accepts an empty list.
    return { parsed: { moments: [] } as T, raw: { text: "" } };
  }
  // Every request carries the same transcript and credentials to the same endpoint.
  const url = `${provider.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const headers = {
    "Content-Type": "application/json",
    ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}),
    ...provider.headers,
  };
  const send = (request: Record<string, unknown>) =>
    fetch(url, { method: "POST", redirect: "error", signal: opts.signal, headers, body: JSON.stringify(request) });
  let request: Record<string, unknown> = {
    model: provider.model,
    messages: opts.messages.map((message) => ({ ...message })),
    temperature: opts.temperature,
    max_tokens: opts.maxTokens,
    response_format: scope.useObjectSchema ? OBJECT_SCHEMA_FORMAT : { type: "json_object" },
  };
  let res = await send(request);
  // A 400 can ask for the request in another form: send it again in that
  // form at once. Each change is made once, so this ends.
  let reasoning = false;
  while (res.status === 400) {
    const asks = await badRequestAsks(res, opts.signal);
    if (asks === "samplingParams" && !reasoning) {
      // A reasoning model: max_completion_tokens, and only the default temperature.
      reasoning = true;
      const { max_tokens, temperature: _temperature, ...rest } = request;
      request = { ...rest, max_completion_tokens: max_tokens };
    } else if (asks === "objectSchema" && request.response_format !== OBJECT_SCHEMA_FORMAT) {
      // LM Studio refuses json_object; later calls in this plan start with the schema.
      scope.useObjectSchema = true;
      request = { ...request, response_format: OBJECT_SCHEMA_FORMAT };
    } else {
      break;
    }
    res = await send(request);
  }
  if (!res.ok) {
    // The body can echo the transcript, so it is not included in the message.
    // Cancel it, so an error body that is still open does not keep the connection open.
    await res.body?.cancel().catch(() => undefined);
    throw new LLMError({
      message: `Model provider returned HTTP ${res.status}`,
      transient: res.status === 408 || res.status === 429 || res.status >= 500,
      upstreamStatus: res.status,
    });
  }
  let raw: string;
  try {
    raw = await readCapped(res, MAX_COMPLETION_BYTES);
  } catch (error) {
    // Too large, cancelled and timed out keep their own classification.
    const name = (error as Error).name;
    if (error instanceof LLMError || opts.signal?.aborted || name === "AbortError" || name === "TimeoutError") throw error;
    // The connection dropped mid-answer: fetch reports a bare TypeError, which the planner would not retry.
    throw new LLMError({ message: "Model provider answer was cut off", transient: true, upstreamStatus: res.status });
  }
  const unparseable = () => new LLMError({ message: MODEL_ERROR.unparseable, transient: true, upstreamStatus: res.status });
  type Completion = { choices?: Array<{ message?: { content?: unknown } }> } | null;
  let body: Completion;
  try {
    body = JSON.parse(raw) as Completion;
  } catch {
    // An HTML gateway page, for example: an answer, just not a completion.
    throw unparseable();
  }
  const text = body?.choices?.[0]?.message?.content;
  if (!text) {
    throw new LLMError({ message: MODEL_ERROR.noCompletion, transient: true, upstreamStatus: res.status });
  }
  // Content parts or any other non-string are not the JSON text the planner asked for.
  if (typeof text !== "string") throw unparseable();
  let parsed: T;
  try {
    parsed = JSON.parse(stripCodeFence(text)) as T;
  } catch {
    throw unparseable();
  }
  scope.answers += 1;
  return { parsed, raw: { text } };
}


/** Largest chat completion read into memory; a moment list is a few KB. */
export const MAX_COMPLETION_BYTES = 2 * 1024 * 1024;

/**
 * Error messages for a model answer that cannot be used. The generated
 * planner's describePlannerError classifies errors by these prefixes, so keep
 * them in step with the replacements in scripts/sync-from-monorepo.mjs.
 */
export const MODEL_ERROR = {
  noCompletion: "Model provider returned no completion",
  unparseable: "Model provider JSON parse failed",
  tooLarge: "Model provider answer was too large",
} as const;

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  const tooLarge = () => new LLMError({ message: MODEL_ERROR.tooLarge, transient: false, upstreamStatus: res.status });
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/** `response_format` as a schema for any JSON object, for servers that refuse `json_object` (LM Studio). */
const OBJECT_SCHEMA_FORMAT = { type: "json_schema", json_schema: { name: "json_object", schema: { type: "object" } } };

/**
 * What a 400 asks to change in the request: it names `max_tokens` or
 * `temperature` (OpenAI's reasoning models refuse both), or it names
 * `response_format` and offers `json_schema` (LM Studio). Only the error's
 * `param` and `message` are looked at, and nothing from the body is kept.
 */
async function badRequestAsks(res: Response, signal?: AbortSignal): Promise<"samplingParams" | "objectSchema" | null> {
  try {
    const body = JSON.parse(await readCapped(res, 4096)) as { error?: unknown } | null;
    const error = body?.error;
    const field = (name: string) => {
      const value = typeof error === "object" && error !== null ? (error as Record<string, unknown>)[name] : undefined;
      return typeof value === "string" ? value : "";
    };
    const message = typeof error === "string" ? error : field("message");
    if (message.includes("response_format") && message.includes("json_schema")) return "objectSchema";
    if (/\b(max_tokens|temperature)\b/.test(`${field("param")} ${message}`)) return "samplingParams";
    return null;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}
