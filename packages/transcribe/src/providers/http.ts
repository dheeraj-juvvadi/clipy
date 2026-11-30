/**
 * Shared HTTP plumbing for the hosted providers. Errors name the provider and
 * the HTTP status only: response bodies can echo transcript text, and request
 * details carry the user's key, so neither is ever put in a message or log.
 */

export class ProviderError extends Error {
  readonly provider: string;
  readonly status?: number;
  constructor(provider: string, status?: number, detail?: string) {
    let msg: string;
    if (status === undefined) {
      msg = `${provider} transcription failed: ${detail ?? "the provider could not be reached"}`;
    } else {
      msg = `${provider} transcription failed (HTTP ${status})`;
      if (status === 401 || status === 403) msg += ": check the API key";
      else if (status === 404) msg += ": endpoint or model not found, check the base URL and model name";
      else if (status === 413) msg += ": the audio is too large for this provider";
      else if (status === 429) msg += ": rate limited, try again later";
      else if (detail) msg += `: ${detail}`;
    }
    super(msg);
    this.name = "ProviderError";
    this.provider = provider;
    this.status = status;
  }
}

export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

/** Largest provider answer read into memory. A transcript of hours of speech is a few MB. */
export const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;

/**
 * A transfer is abandoned when nothing moves for this long: no upload slice
 * sent, no answer chunk read.
 */
export const PROVIDER_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * How long a provider may think after the whole upload has gone before its
 * answer starts. Long, because a synchronous provider can take many minutes
 * over a recording of a few hours.
 */
export const PROVIDER_ANSWER_WAIT_MS = 20 * 60 * 1000;

const MAX_RETRY_WAIT_MS = 30_000;

export function retryAfterMs(header: string | null, now: number): number {
  const value = header?.trim() ?? "";
  if (/^\d+$/.test(value)) return Math.min(Number(value) * 1000, MAX_RETRY_WAIT_MS);

  // HTTP dates start with a weekday. Date.parse alone also accepts "-1" and "1.5".
  if (/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*[, ]/.test(value) && /\d{2}:\d{2}:\d{2}/.test(value)) {
    // The older asctime form omits the zone but still denotes GMT.
    const at = Date.parse(value.endsWith(" GMT") ? value : `${value} GMT`);
    if (Number.isFinite(at)) return Math.min(Math.max(0, at - now), MAX_RETRY_WAIT_MS);
  }
  return 1000;
}

export interface RequestTiming {
  idleMs?: number;
  answerWaitMs?: number;
}

export type UploadProgress = (sentBytes: number, totalBytes: number) => void;

export interface RequestOptions extends RequestTiming {
  onUploadProgress?: UploadProgress;
}

/** Upload slice: progress is counted per slice handed to the connection. */
const UPLOAD_SLICE = 64 * 1024;

interface Sent {
  res: Response;
  /** The ProviderError for a timeout, or null when the clock did not run out. */
  timeoutError: () => ProviderError | null;
  /** Restart the idle clock; the caller calls it per answer chunk. */
  bump: () => void;
  done: () => void;
}

/** The request body as bytes plus the content type its encoding needs (FormData only). */
async function bodyBytes(url: string, init: RequestInit): Promise<{ bytes: Uint8Array; contentType: string | null } | null> {
  const body = init.body;
  if (body === undefined || body === null) return null;
  if (body instanceof Uint8Array) return { bytes: body, contentType: null };
  if (typeof body === "string") return { bytes: Buffer.from(body, "utf8"), contentType: "text/plain;charset=UTF-8" };
  const r = new Request(url, { method: init.method ?? "POST", body, duplex: "half" });
  return { bytes: new Uint8Array(await r.arrayBuffer()), contentType: r.headers.get("content-type") };
}

async function sendOnce(
  provider: string,
  url: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
  options: RequestOptions,
  encodedBody: ReturnType<typeof bodyBytes>,
): Promise<Sent> {
  const idleMs = options.idleMs ?? PROVIDER_IDLE_TIMEOUT_MS;
  const answerWaitMs = options.answerWaitMs ?? PROVIDER_ANSWER_WAIT_MS;
  const onUploadProgress = options.onUploadProgress;
  const clock = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waiting = false;
  let finished = false;
  const arm = (ms: number, answerWait: boolean) => {
    // Fetch can still pull from the upload after an early reply or network error.
    if (finished) return;
    clearTimeout(timer);
    waiting = answerWait;
    timer = setTimeout(() => clock.abort(), ms);
  };
  const bump = () => arm(idleMs, false);
  const done = () => {
    finished = true;
    clearTimeout(timer);
  };
  const combined = signal ? AbortSignal.any([signal, clock.signal]) : clock.signal;
  const timeoutError = () => {
    if (!clock.signal.aborted || signal?.aborted) return null;
    return new ProviderError(
      provider,
      undefined,
      waiting ? `no answer ${Math.round(answerWaitMs / 60_000)} min after the upload, gave up` : `no progress for ${Math.round(idleMs / 1000)} s, gave up`,
    );
  };
  bump();

  let res: Response;
  try {
    const body = await encodedBody;
    // Keys travel in headers, never as cookies or URL credentials, so no
    // credentials mode is needed. "omit" also matters: with credentials on,
    // Node's fetch (undici 7.21+, Node 24.14) answers a 401 to a streamed
    // upload with a network error, which would hide the "check the API key"
    // message behind "could not be reached".
    let finalInit: RequestInit & { duplex?: "half" } = { ...init, credentials: "omit", redirect: "error", signal: combined };
    if (body) {
      // Streamed in slices so a slow upload that is still moving is not cut
      // off; once it has all gone, the provider gets the longer answer wait.
      const headers = new Headers(init.headers);
      if (body.contentType && !headers.has("content-type")) headers.set("content-type", body.contentType);
      headers.set("content-length", String(body.bytes.byteLength));
      let offset = 0;
      const total = body.bytes.byteLength;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= total) {
            arm(answerWaitMs, true);
            return controller.close();
          }
          bump();
          const next = Math.min(offset + UPLOAD_SLICE, total);
          controller.enqueue(body.bytes.subarray(offset, next));
          offset = next;
          if (total > 0) onUploadProgress?.(offset, total);
        },
      });
      finalInit = { ...finalInit, headers, body: stream, duplex: "half" };
    }
    res = await fetch(url, finalInit);
    if (res.ok) {
      bump();
    } else {
      // A refusal can arrive mid-upload. Stop both streams before starting the wait.
      clock.abort();
      done();
    }
  } catch (err) {
    done();
    const timedOut = timeoutError();
    if (timedOut) throw timedOut;
    if ((err as Error).name === "AbortError" || signal?.aborted) throw err;
    const code = (err as { cause?: { code?: string } }).cause?.code;
    throw new ProviderError(provider, undefined, code ? `network error (${code})` : "the provider could not be reached");
  }
  return { res, timeoutError, bump, done };
}

async function send(provider: string, url: string, init: RequestInit, signal: AbortSignal | undefined, options: RequestOptions): Promise<Sent> {
  // Encode once, including the multipart boundary. Each attempt streams the same bytes from offset zero.
  const encodedBody = bodyBytes(url, init);
  for (let attempt = 1; ; attempt++) {
    const sent = await sendOnce(provider, url, init, signal, options, encodedBody);
    const { res } = sent;
    if (res.ok) return sent;
    if (attempt === 2 || (res.status !== 429 && res.status !== 503)) throw new ProviderError(provider, res.status);
    await sleep(retryAfterMs(res.headers.get("retry-after"), Date.now()), signal);
  }
}

/**
 * fetch that turns network failures and non-2xx answers into a ProviderError.
 * Redirects are refused: requests carry the user's key in headers
 * (xi-api-key, x-goog-api-key, Authorization), and a redirect must not take
 * it to another host. Times out per `options` until the answer starts; the
 * caller owns reading the body.
 */
export async function request(provider: string, url: string, init: RequestInit, signal?: AbortSignal, options: RequestOptions = {}): Promise<Response> {
  const sent = await send(provider, url, init, signal, options);
  sent.done();
  return sent.res;
}

/**
 * Read a response body as UTF-8, failing once it passes `maxBytes` (checked
 * against Content-Length first, then while streaming) so a broken or hostile
 * endpoint cannot fill memory. `onTooLarge` builds the error to throw.
 */
export async function readCappedText(res: Response, maxBytes: number, onTooLarge: () => Error, onChunk?: () => void): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw onTooLarge();
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    onChunk?.();
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw onTooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

export async function requestJson<T = unknown>(
  provider: string,
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
  maxBytes: number = MAX_RESPONSE_BYTES,
  options: RequestOptions = {},
): Promise<T> {
  const { res, timeoutError, bump, done } = await send(provider, url, init, signal, options);
  let text: string;
  try {
    text = await readCappedText(
      res,
      maxBytes,
      () => new ProviderError(provider, undefined, `the answer was larger than ${Math.round(maxBytes / (1024 * 1024))} MB`),
      bump,
    );
  } catch (err) {
    const timedOut = timeoutError();
    if (timedOut) throw timedOut;
    if (err instanceof ProviderError || (err as Error).name === "AbortError" || signal?.aborted) throw err;
    throw new ProviderError(provider, undefined, "the answer was cut off");
  } finally {
    done();
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ProviderError(provider, res.status, "the answer was not valid JSON");
  }
}

/** Consecutive transient poll errors tolerated before abandoning an async job. */
export const MAX_POLL_FAILURES = 5;

export function isTransientProviderError(err: unknown): boolean {
  if (!(err instanceof ProviderError)) return false;
  if (err.status === undefined) return true;
  return err.status === 408 || err.status === 429 || (err.status >= 500 && err.status < 600);
}

/**
 * Run one job-status poll. Resets `failures.count` on success; on a transient
 * failure within `maxFailures` (while `signal` has not aborted), returns `null`
 * so the caller can try again on the next tick.
 */
export async function tryPollJson<T = unknown>(
  provider: string,
  url: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
  failures: { count: number },
  maxFailures: number = MAX_POLL_FAILURES,
): Promise<T | null> {
  try {
    const data = await requestJson<T>(provider, url, init, signal);
    failures.count = 0;
    return data;
  } catch (err) {
    if (!signal?.aborted && isTransientProviderError(err) && ++failures.count < maxFailures) {
      return null;
    }
    throw err;
  }
}

function cancelled(): Error {
  const err = new Error("Transcription was cancelled");
  err.name = "AbortError";
  return err;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelled());
    const onAbort = () => {
      clearTimeout(t);
      reject(cancelled());
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
