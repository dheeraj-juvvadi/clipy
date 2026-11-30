import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fixture from "./fixtures/flare-sample.json" with { type: "json" };
import {
  boundInteractions,
  describePlannerError,
  LLMError,
  MAX_PLANNER_INTERACTIONS,
  MODEL_ERROR,
  planMoments,
  type LocalMomentInput,
} from "../src/index.js";
import { chatJSON, MAX_COMPLETION_BYTES, withModelProvider } from "../src/llm.js";
import { localPlannerRetry, parseLocalMoments } from "../src/generated/localMomentPlan.js";
import { buildCursorEvidenceFromTrack, detectAnnotationSpans, detectFlareSpans } from "../src/generated/keyMomentsCursorContext.js";

// The provider payload for the synthetic flare sample (27 s, see
// fixtures/make-flare-sample.mjs), built the way a desktop app builds it.
function payload(): LocalMomentInput {
  const events = (fixture.events as Record<string, unknown>[]).map((e) => {
    const out: Record<string, unknown> = {};
    for (const key of ["kind", "time_ms", "x", "y", "button", "key_code", "delta_x", "delta_y", "active"]) {
      if (key in e) out[key] = e[key];
    }
    return out;
  });
  const { x, y, width, height, output_width, output_height } = fixture.capture;
  return {
    schemaVersion: 2,
    durationMs: fixture.durationMs,
    transcript: fixture.transcript,
    interactions: events,
    clickElements: fixture.click_elements,
    interactionSelection: "bounded sample; full stream retained locally",
    capture: { x, y, width, height, output_width, output_height },
  } as LocalMomentInput;
}

function v2(plan: Awaited<ReturnType<typeof planMoments>>["plan"]) {
  if (!("schemaVersion" in plan)) throw new Error("expected a v2 plan");
  return plan.moments;
}

describe("standalone click selection", () => {
  const down = (time_ms: number, x: number, y: number) => ({ kind: "down" as const, time_ms, x, y, button: 1 });
  async function planClicks(capture: LocalMomentInput["capture"], interactions: LocalMomentInput["interactions"]) {
    const { plan } = await planMoments({
      schemaVersion: 2, durationMs: 21_000, transcript: [], clickElements: [],
      interactionSelection: "bounded sample; full stream retained locally", capture, interactions,
    });
    return v2(plan).filter((moment) => moment.source === "click");
  }

  it("keeps the visible frame after eight off-window clicks", async () => {
    const capture = { x: 0, y: 0, width: 200, height: 200 };
    const visible = down(18_000, 40, 40);
    const outside = Array.from({ length: 8 }, (_, i) => down((i + 1) * 2000, 800, 40));
    const control = await planClicks(capture, [visible]);
    expect(control).toMatchObject([{ frame_at_ms: 18_000, x: 0.2, y: 0.2 }]);
    expect(await planClicks(capture, [...outside, visible])).toEqual(control);
  });

  it("fills the eight slots by count then time using only in-window clusters", async () => {
    const capture = { x: 100, y: 50, width: 200, height: 200 };
    const outsideTriple = [2000, 2100, 2200].map((t) => down(t, 301, 250));
    const singles = Array.from({ length: 8 }, (_, i) => down(4000 + i * 2000, 100, 50));
    const visibleDouble = [20_000, 20_100].map((t) => down(t, 300, 250));
    const clicks = await planClicks(capture, [...outsideTriple, ...singles, ...visibleDouble]);
    expect(clicks.map((m) => m.frame_at_ms)).toEqual([4000, 6000, 8000, 10_000, 12_000, 14_000, 16_000, 20_000]);
    expect(clicks[0]).toMatchObject({ x: 0, y: 0 });
    expect(clicks.at(-1)).toMatchObject({ x: 1, y: 1 });
  });
});

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

/**
 * A stand-in OpenAI-compatible endpoint that records what it was sent.
 * `failFirst` answers the first request with a 503, so the planner waits and
 * retries: the retry reads the provider again after other calls have run.
 */
async function fakeProvider(reply: unknown, opts: {
  failFirst?: boolean;
  badRequest?: (body: Record<string, unknown>) => string | { message: string } | undefined;
} = {}) {
  const seen: { auth?: string; body?: Record<string, unknown>; requests: number } = { requests: 0 };
  const server = createServer(async (req: IncomingMessage, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    seen.requests += 1;
    seen.auth = req.headers.authorization;
    const body: Record<string, unknown> = JSON.parse(raw);
    seen.body = body;
    const error = opts.badRequest?.(body);
    if (error) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error }));
      return;
    }
    if (opts.failFirst && seen.requests === 1) {
      res.statusCode = 503;
      res.end("{}");
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, seen };
}

describe("planMoments, rules only (no provider)", () => {
  it("frames the hold-Control highlight and the clicks without any network", async () => {
    const { plan, planner } = await planMoments(payload());
    expect(planner).toBe("rules");
    const moments = v2(plan);

    const flare = moments.find((m) => m.source === "flare");
    // Timestamp: press plus the 120 ms grace. Frame: release minus 120 ms, where the pointer rests at (367, 471).
    expect(flare).toMatchObject({ timestamp_ms: 20_223, frame_at_ms: 22_633 });
    expect(flare?.x).toBeCloseTo(367 / 1512, 3);
    expect(flare?.y).toBeCloseTo(471 / 982, 3);
    expect(moments.some((m) => m.source === "click")).toBe(true);
    // No model ran, so nothing is a spoken cue.
    expect(moments.some((m) => m.source === "spoken")).toBe(false);
  });
});

describe("click cluster labels", () => {
  it("keeps the first observed label and splits when a later click has a different label", () => {
    const evidence = buildCursorEvidenceFromTrack(
      {
        events: [
          { kind: "down", time_ms: 1000, x: 100, y: 100 },
          { kind: "down", time_ms: 1500, x: 105, y: 102 },
          { kind: "down", time_ms: 1800, x: 102, y: 100 },
          { kind: "down", time_ms: 2000, x: 102, y: 101 },
        ],
        click_elements: [
          { time_ms: 1500, label: "Open" },
          { time_ms: 2000, label: "Cancel" },
        ],
      },
      { durationMs: 3000, frameWidth: null, frameHeight: null },
    );

    expect(evidence.clicks).toMatchObject([
      { count: 3, label: "Open" },
      { count: 1, label: "Cancel" },
    ]);
  });

  it("adopts selector-only metadata from a merged click", () => {
    const evidence = buildCursorEvidenceFromTrack(
      {
        events: [
          { kind: "down", time_ms: 1000, x: 100, y: 100 },
          { kind: "down", time_ms: 1500, x: 105, y: 102 },
        ],
        click_elements: [{ time_ms: 1500, selector: 'button[data-testid="save"]' }],
      },
      { durationMs: 3000, frameWidth: null, frameHeight: null },
    );

    expect(evidence.clicks).toMatchObject([
      { count: 2, label: null, selector: 'button[data-testid="save"]' },
    ]);
  });
});

describe("planMoments with an OpenAI-compatible provider", () => {
  it("adds the model's spoken cues on top of the rules", async () => {
    const { baseUrl, seen } = await fakeProvider({ moments: fixture.llmMoments });
    const { plan, planner } = await planMoments(payload(), {
      provider: { baseUrl, apiKey: "test-key", model: "test/model" },
    });
    expect(planner).toBe("rules+model");
    expect(seen.auth).toBe("Bearer test-key");
    expect(seen.body?.model).toBe("test/model");
    expect(seen.body?.response_format).toEqual({ type: "json_object" });
    expect(seen.requests).toBe(1);

    const moments = v2(plan);
    const spoken = moments.filter((m) => m.source === "spoken" || m.source === "fused" || m.source === "hover");
    expect(spoken.map((m) => m.timestamp_ms)).toEqual(expect.arrayContaining([10_120, 15_190, 25_130]));
    expect(moments.find((m) => m.source === "flare")).toBeDefined();
  });

  // The error returned by LM Studio 0.4.21 when asked for json_object.
  const formatError = "'response_format.type' must be 'json_schema' or 'text'";

  it("uses an object schema when the provider rejects json_object", async () => {
    const bodies: Record<string, unknown>[] = [];
    const { baseUrl, seen } = await fakeProvider({ moments: fixture.llmMoments }, {
      badRequest: (body) => {
        bodies.push(body);
        return (body.response_format as { type: string }).type === "json_object" ? formatError : undefined;
      },
    });
    const { plan, planner } = await planMoments(payload(), {
      provider: { baseUrl, apiKey: "test-key", model: "test/model" },
    });
    expect(planner).toBe("rules+model");
    expect(v2(plan).some((moment) => moment.timestamp_ms === 10_120)).toBe(true);
    expect(seen.auth).toBe("Bearer test-key");
    expect(bodies).toHaveLength(2);
    expect(bodies[0].response_format).toEqual({ type: "json_object" });
    expect(bodies[1]).toEqual({
      ...bodies[0],
      response_format: { type: "json_schema", json_schema: { name: "json_object", schema: { type: "object" } } },
    });
  });

  it.each([
    { name: "unrelated error", message: "unknown model", requests: 1 },
    { name: "schema also rejected", message: formatError, requests: 2 },
    { name: "oversize diagnostic", message: formatError + " ".repeat(8192), requests: 1 },
  ])("keeps a 400 final for $name", async ({ message, requests }) => {
    const { baseUrl, seen } = await fakeProvider({}, { badRequest: () => message });
    await expect(planMoments(payload(), { provider: { baseUrl, model: "test" } })).rejects.toMatchObject({
      message: "Model provider returned HTTP 400", upstreamStatus: 400, transient: false,
    });
    expect(seen.requests).toBe(requests);
  });

  it("remembers the alternative format only in the current provider scope", async () => {
    const formats: string[] = [];
    const { baseUrl } = await fakeProvider({ moments: [] }, {
      badRequest: (body) => {
        const { type } = body.response_format as { type: string };
        formats.push(type);
        if (type === "json_object") return { message: formatError };
      },
    });
    const provider = { baseUrl, model: "test" };
    const ask = () => chatJSON({ messages: [] });
    await withModelProvider(provider, async () => {
      await ask();
      await ask();
    });
    await withModelProvider(provider, ask);
    expect(formats).toEqual(["json_object", "json_schema", "json_schema", "json_object", "json_schema"]);
  });

  it("cancels the request using the alternative format", async () => {
    const controller = new AbortController();
    const { baseUrl, seen } = await fakeProvider({ moments: [] }, {
      badRequest: (body) => {
        if ((body.response_format as { type: string }).type === "json_object") return formatError;
        controller.abort();
      },
    });
    await expect(planMoments(payload(), {
      provider: { baseUrl, model: "test" }, signal: controller.signal, onModelFailure: "rules",
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(seen.requests).toBe(2);
  });

  it("reports rules only when the model is never asked (empty transcript)", async () => {
    const { baseUrl, seen } = await fakeProvider({ moments: fixture.llmMoments });
    const { plan, planner } = await planMoments(
      { ...payload(), transcript: [] },
      { provider: { baseUrl, apiKey: "test-key", model: "test/model" } },
    );
    expect(seen.requests).toBe(0);
    expect(planner).toBe("rules");
    expect(v2(plan).find((m) => m.source === "flare")).toBeDefined();
  });

  it("reports rules+model only once the model has answered", async () => {
    const { baseUrl, seen } = await fakeProvider({ moments: [] });
    const { planner } = await planMoments(payload(), { provider: { baseUrl, model: "test/model" } });
    // The model was asked and answered (with no moments): its answer is in the plan.
    expect(seen.requests).toBe(1);
    expect(planner).toBe("rules+model");
  });

  it("drops a spoken cue that only copies the prompt's example reason, without retrying", async () => {
    const copied = { timestamp_ms: 12_400, reason: "short reason grounded in the transcript" };
    const { baseUrl, seen } = await fakeProvider({ moments: [...fixture.llmMoments, copied] });
    const { plan, planner } = await planMoments(payload(), { provider: { baseUrl, model: "test/model" } });
    const [system] = seen.body?.messages as Array<{ content: string }>;
    expect(system.content).toContain(`"reason":"${copied.reason}"`);
    expect(seen.requests).toBe(1);
    expect(planner).toBe("rules+model");
    const moments = v2(plan);
    expect(moments.some((m) => m.reason.toLowerCase().includes(copied.reason))).toBe(false);
    expect(moments.map((m) => m.timestamp_ms)).toEqual(expect.arrayContaining([10_120, 15_190, 25_130]));
  });

  it("does not keep the provider for the next call", async () => {
    const { baseUrl } = await fakeProvider({ moments: fixture.llmMoments });
    await planMoments(payload(), { provider: { baseUrl, model: "test/model" } });
    const { planner } = await planMoments(payload());
    expect(planner).toBe("rules");
  });
});

describe("planMoments called concurrently", () => {
  const spokenTimestamps = [10_120, 15_190, 25_130];
  const isSpoken = (m: { source: string }) => m.source === "spoken" || m.source === "fused" || m.source === "hover";
  const realDelays = localPlannerRetry.delaysMs;

  // A short retry wait keeps the test fast; the overlap is what matters.
  beforeEach(() => {
    localPlannerRetry.delaysMs = [150, 150];
  });
  afterEach(() => {
    localPlannerRetry.delaysMs = realDelays;
  });

  async function firstRequest(seen: { requests: number }) {
    while (seen.requests === 0) await new Promise((r) => setTimeout(r, 5));
  }

  it("keeps a rules-only call and a model call apart", async () => {
    const rulesAlone = v2((await planMoments(payload())).plan);
    const { baseUrl, seen } = await fakeProvider({ moments: fixture.llmMoments }, { failFirst: true });

    const withModel = planMoments(payload(), { provider: { baseUrl, apiKey: "test-key", model: "test/model" } });
    // Start the rules-only call while the model call waits to retry.
    await firstRequest(seen);
    const rulesOnly = await planMoments(payload());
    const modelResult = await withModel;

    // The model call's retry still went to its own provider.
    expect(seen.requests).toBe(2);
    expect(seen.auth).toBe("Bearer test-key");
    expect(seen.body?.model).toBe("test/model");
    expect(modelResult.planner).toBe("rules+model");
    expect(v2(modelResult.plan).filter(isSpoken).map((m) => m.timestamp_ms)).toEqual(
      expect.arrayContaining(spokenTimestamps),
    );

    // The rules-only call made no request and matches a rules-only run on its own.
    expect(rulesOnly.planner).toBe("rules");
    expect(v2(rulesOnly.plan).some((m) => m.source === "spoken")).toBe(false);
    expect(v2(rulesOnly.plan)).toEqual(rulesAlone);
  });

  it("keeps two different providers apart", async () => {
    const a = await fakeProvider({ moments: fixture.llmMoments }, { failFirst: true });
    const b = await fakeProvider({ moments: [] });

    const fromA = planMoments(payload(), { provider: { baseUrl: a.baseUrl, apiKey: "key-a", model: "model/a" } });
    await firstRequest(a.seen);
    const fromB = planMoments(payload(), { provider: { baseUrl: b.baseUrl, apiKey: "key-b", model: "model/b" } });
    const [resultA, resultB] = await Promise.all([fromA, fromB]);

    // A's key never reached B's server, and B's never reached A's.
    expect(a.seen).toMatchObject({ requests: 2, auth: "Bearer key-a", body: { model: "model/a" } });
    expect(b.seen).toMatchObject({ requests: 1, auth: "Bearer key-b", body: { model: "model/b" } });
    expect(v2(resultA.plan).filter(isSpoken).map((m) => m.timestamp_ms)).toEqual(expect.arrayContaining(spokenTimestamps));
    expect(v2(resultB.plan).some((m) => m.source === "spoken")).toBe(false);
  });
});

describe("model answers that cannot be used", () => {
  it("names no particular provider and keeps the planner's classification", () => {
    for (const [message, kind] of [
      [MODEL_ERROR.unparseable, "unparseable_json"],
      [MODEL_ERROR.noCompletion, "empty_completion"],
      [MODEL_ERROR.tooLarge, "provider_error"],
    ] as const) {
      expect(message).not.toMatch(/openrouter/i);
      expect(describePlannerError(new LLMError({ message, transient: true }))).toMatchObject({ kind });
    }
  });

  it("refuses a completion larger than the cap without retrying", async () => {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests += 1;
      res.setHeader("Content-Type", "application/json");
      // Chunked (no Content-Length), so the streamed count has to catch it.
      res.write(`{"choices":[{"message":{"content":"`);
      res.write("x".repeat(MAX_COMPLETION_BYTES));
      res.end(`"}}]}`);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const err = await planMoments(payload(), { provider: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "test/model" } }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(LLMError);
    expect((err as Error).message).toBe(MODEL_ERROR.tooLarge);
    expect(requests).toBe(1);
  });
});

/** A provider that always fails, without retries (an over-size completion is not retried). */
async function brokenProvider() {
  let requests = 0;
  const server = createServer((_req, res) => {
    requests += 1;
    res.setHeader("Content-Type", "application/json");
    res.end(`{"choices":[{"message":{"content":"${"x".repeat(MAX_COMPLETION_BYTES)}"}}]}`);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { provider: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "test/model" }, requests: () => requests };
}

describe("planMoments when the provider fails", () => {
  it("still rejects by default", async () => {
    const { provider } = await brokenProvider();
    await expect(planMoments(payload(), { provider })).rejects.toBeInstanceOf(LLMError);
  });

  it('keeps the rule moments with onModelFailure: "rules" and says why', async () => {
    const { provider, requests } = await brokenProvider();
    const rulesOnly = await planMoments(payload());
    const r = await planMoments(payload(), { provider, onModelFailure: "rules" });
    expect(requests()).toBe(1);
    expect(r.planner).toBe("rules");
    expect(r.modelFallback).toBe("provider_error");
    expect(r.plan).toEqual(rulesOnly.plan);
    expect(v2(r.plan).find((m) => m.source === "flare")).toBeDefined();
  });

  it("does not fall back when the call was cancelled", async () => {
    const { provider } = await brokenProvider();
    const ac = new AbortController();
    ac.abort();
    await expect(planMoments(payload(), { provider, signal: ac.signal, onModelFailure: "rules" })).rejects.toBeDefined();
  });
});

describe("long captures", () => {
  // A 10-minute take: the pointer sampled at 20 Hz, plus clicks and a held key.
  function tenMinutes(): LocalMomentInput["interactions"] {
    const events: LocalMomentInput["interactions"] = [];
    for (let i = 0; i < 12_000; i++) {
      const t = i * 50;
      events.push({ kind: "move", time_ms: t, x: 100 + (i % 500), y: 200 });
      if (i % 600 === 300) events.push({ kind: "down", time_ms: t, x: 100 + (i % 500), y: 200, button: 0 }, { kind: "up", time_ms: t + 20, x: 100 + (i % 500), y: 200, button: 0 });
      if (i % 2000 === 1000) events.push({ kind: "key_down", time_ms: t, key_code: 59 }, { kind: "key_up", time_ms: t + 900, key_code: 59 });
    }
    return events;
  }

  it("thins pointer moves to the planner's limit and keeps every click and key", () => {
    const events = tenMinutes();
    const bounded = boundInteractions(events);
    expect(bounded).toHaveLength(MAX_PLANNER_INTERACTIONS);
    const edges = (list: typeof events) => list.filter((e) => e.kind !== "move");
    expect(edges(bounded)).toEqual(edges(events));
    // Original order, as a subsequence of the input.
    const at = bounded.map((e) => events.indexOf(e));
    expect(at.every((i, k) => i >= 0 && (k === 0 || i > at[k - 1]))).toBe(true);
    // Within the limit nothing changes.
    const short = events.slice(0, 500);
    expect(boundInteractions(short)).toBe(short);
  });

  it("plans a 10-minute take instead of rejecting it", async () => {
    const interactions = tenMinutes();
    expect(interactions.length).toBeGreaterThan(MAX_PLANNER_INTERACTIONS);
    const { plan } = await planMoments({
      schemaVersion: 2,
      durationMs: 600_000,
      transcript: [],
      interactions,
      clickElements: [],
      interactionSelection: "bounded sample; full stream retained locally",
    });
    expect(v2(plan).some((m) => m.source === "click")).toBe(true);
  });
});

/** Each key press and click with its release (the next one of the same key or button), in order. */
function pressesWithReleases<E extends { kind: string; key_code?: number | null; button?: number | null }>(events: readonly E[]): Array<[E, E]> {
  const open = new Map<string, E[]>();
  const pairs: Array<[E, E]> = [];
  for (const e of events) {
    const isKey = e.kind === "key_down" || e.kind === "key_up";
    if (!isKey && e.kind !== "down" && e.kind !== "up") continue;
    const id = isKey ? `key ${e.key_code}` : `button ${e.button}`;
    if (e.kind === "key_down" || e.kind === "down") {
      if (!open.has(id)) open.set(id, []);
      open.get(id)!.push(e);
    } else {
      const down = open.get(id)?.shift();
      if (down) pairs.push([down, e]);
    }
  }
  return pairs;
}

describe("long typing sessions", () => {
  // 20 minutes of typing (8 keys a second) with Control holds, Ctrl+C chords
  // and pen sessions: the key events alone are far past the planner's limit.
  function typing(): LocalMomentInput["interactions"] {
    const events: LocalMomentInput["interactions"] = [];
    const letters = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 14, 15, 16, 17, 31, 32, 34, 35, 37, 38, 40, 45, 46, 49];
    let n = 0;
    for (let t = 0; t < 1_200_000; t += 125) {
      const s = t % 60_000;
      if (s === 10_000) {
        events.push({ kind: "key_down", time_ms: t, key_code: 59 }, { kind: "key_up", time_ms: t + 1_500, key_code: 59 }); // a flare
        continue;
      }
      if (s === 30_000) {
        // Ctrl+C: a chord, never a flare.
        events.push(
          { kind: "key_down", time_ms: t, key_code: 59 },
          { kind: "key_down", time_ms: t + 300, key_code: 8 },
          { kind: "key_up", time_ms: t + 350, key_code: 8 },
          { kind: "key_up", time_ms: t + 700, key_code: 59 },
        );
        continue;
      }
      if (s === 45_000) events.push({ kind: "annotation", time_ms: t, active: true }, { kind: "annotation", time_ms: t + 4_000, active: false });
      if (s > 10_000 && s < 12_000) continue; // hands off the keys during the flare
      const code = letters[n++ % letters.length];
      events.push({ kind: "key_down", time_ms: t, key_code: code }, { kind: "key_up", time_ms: t + 60, key_code: code });
      events.push({ kind: "move", time_ms: t, x: 100 + (n % 300), y: 200 });
    }
    return events;
  }
  const asCursor = (list: LocalMomentInput["interactions"]) =>
    list.map((e) => ({ ...e, key_code: e.key_code ?? null, active: e.active ?? null })) as unknown as Parameters<typeof detectFlareSpans>[0];

  it("keeps every flare, chord and pen session when the key events alone pass the limit", () => {
    const events = typing();
    const keys = events.filter((e) => e.kind === "key_down" || e.kind === "key_up");
    expect(keys.length).toBeGreaterThan(MAX_PLANNER_INTERACTIONS);
    const bounded = boundInteractions(events);
    expect(bounded.length).toBeLessThanOrEqual(MAX_PLANNER_INTERACTIONS);
    const flares = detectFlareSpans(asCursor(events));
    expect(flares).toHaveLength(20);
    expect(detectFlareSpans(asCursor(bounded))).toEqual(flares);
    expect(detectAnnotationSpans(asCursor(bounded), 1_200_000)).toEqual(detectAnnotationSpans(asCursor(events), 1_200_000));
    // Key presses outside a Control hold survive only as whole pairs; those
    // during one (chords) are kept, and so are their releases.
    const holds: Array<[number, number]> = [];
    for (const e of events) {
      if (e.key_code !== 59) continue;
      if (e.kind === "key_down") holds.push([e.time_ms, Infinity]);
      else holds[holds.length - 1][1] = e.time_ms;
    }
    const inHold = (t: number) => holds.some(([a, b]) => t >= a && t <= b);
    const kept = new Set(bounded);
    const pairs = pressesWithReleases(events).filter(([down]) => down.key_code !== undefined && down.key_code !== 59);
    const chords = pairs.filter(([down]) => inHold(down.time_ms));
    const others = pairs.filter(([down]) => !inHold(down.time_ms));
    expect(chords.length).toBeGreaterThan(20);
    for (const [down, up] of chords) expect(kept.has(down) && kept.has(up)).toBe(true);
    for (const [down, up] of others) expect(kept.has(down)).toBe(kept.has(up));
    expect(others.some(([down]) => kept.has(down))).toBe(true);
  });
});

describe("Control chords when the edges are thinned", () => {
  type Event = LocalMomentInput["interactions"][number];
  const CONTROL = 59;
  const SHIFT = 56;

  it("keeps the release of a key pressed during a Control hold", () => {
    const events: Event[] = [
      { kind: "down", time_ms: 0, button: 1, x: 1, y: 1 },
      { kind: "up", time_ms: 1, button: 1, x: 1, y: 1 },
      { kind: "key_down", time_ms: 2, key_code: CONTROL },
      { kind: "key_down", time_ms: 3, key_code: 40 }, // "k": a chord
      { kind: "key_up", time_ms: 4, key_code: 40 },
      { kind: "key_up", time_ms: 5, key_code: CONTROL },
    ];
    // The Control hold and the whole chord fill four of the five places; the
    // click pair does not fit in the last one and goes as a pair.
    expect(boundInteractions(events, 5)).toEqual(events.slice(2));
  });

  it("drops a later plain press as a whole pair after an auto-repeated chord", () => {
    // Auto-repeat presses the chord key again with no release between, so
    // only one release follows two presses.
    const events: Event[] = [
      { kind: "key_down", time_ms: 0, key_code: CONTROL },
      { kind: "key_down", time_ms: 1, key_code: 40 }, // "k": a chord
      { kind: "key_down", time_ms: 2, key_code: 40 }, // the same key, repeating
      { kind: "key_up", time_ms: 3, key_code: 40 },
      { kind: "key_up", time_ms: 4, key_code: CONTROL },
      { kind: "key_down", time_ms: 5, key_code: 40 }, // a plain press, later
      { kind: "key_up", time_ms: 6, key_code: 40 },
    ];
    // The plain pair goes or stays together at every budget; its release must
    // never be mistaken for the repeated chord's.
    for (const limit of [5, 6, 7]) {
      const bounded = boundInteractions(events, limit);
      expect(bounded.includes(events[5])).toBe(bounded.includes(events[6]));
    }
  });

  // A seeded mix of clicks, plain key presses, pointer moves and Control holds
  // with one to three chords, sometimes with Shift pressed too (a modifier,
  // so not a chord) and sometimes with the last chord released after Control.
  function take(seed: number): { events: Event[]; alwaysKept: Set<Event> } {
    let state = seed;
    const rand = (n: number) => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return Math.floor((state / 2147483648) * n);
    };
    const events: Event[] = [];
    const alwaysKept = new Set<Event>();
    const keep = (...list: Event[]) => list.forEach((e) => alwaysKept.add(e));
    for (let step = 0; step < 40; step++) {
      const t = step * 20;
      const what = rand(4);
      if (what === 0) {
        const button = rand(2);
        events.push({ kind: "down", time_ms: t, x: 5, y: 5, button }, { kind: "up", time_ms: t + 3, x: 5, y: 5, button });
      } else if (what === 1) {
        const key_code = rand(30);
        events.push({ kind: "key_down", time_ms: t, key_code }, { kind: "key_up", time_ms: t + 3, key_code });
      } else if (what === 2) {
        events.push({ kind: "move", time_ms: t, x: rand(100), y: rand(100) });
      } else {
        const controlDown: Event = { kind: "key_down", time_ms: t, key_code: CONTROL };
        const controlUp: Event = { kind: "key_up", time_ms: t + 12, key_code: CONTROL };
        keep(controlDown, controlUp);
        events.push(controlDown);
        if (rand(2) === 0) events.push({ kind: "key_down", time_ms: t + 1, key_code: SHIFT }, { kind: "key_up", time_ms: t + 2, key_code: SHIFT });
        const chords = 1 + rand(3);
        const lateRelease = rand(2) === 0;
        let late: Event | null = null;
        for (let k = 0; k < chords; k++) {
          const key_code = rand(30);
          const down: Event = { kind: "key_down", time_ms: t + 3 + 3 * k, key_code };
          const last = k === chords - 1 && lateRelease;
          const up: Event = { kind: "key_up", time_ms: last ? t + 14 : t + 4 + 3 * k, key_code };
          keep(down, up);
          events.push(down);
          if (last) late = up;
          else events.push(up);
        }
        events.push(controlUp);
        if (late) events.push(late);
      }
    }
    return { events, alwaysKept };
  }

  it("drops key presses and clicks only with their releases, at every limit", () => {
    const failures: string[] = [];
    let chordTakes = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const { events, alwaysKept } = take(seed);
      if (alwaysKept.size > 0) chordTakes++;
      const pairs = pressesWithReleases(events);
      for (let limit = alwaysKept.size; limit < events.length; limit++) {
        const bounded = boundInteractions(events, limit);
        const kept = new Set(bounded);
        if (bounded.length > limit) failures.push(`seed ${seed}, limit ${limit}: ${bounded.length} events`);
        for (const e of alwaysKept) if (!kept.has(e)) failures.push(`seed ${seed}, limit ${limit}: dropped ${JSON.stringify(e)}`);
        for (const [down, up] of pairs) {
          if (kept.has(down) !== kept.has(up)) failures.push(`seed ${seed}, limit ${limit}: split ${JSON.stringify(down)}`);
        }
      }
    }
    expect(chordTakes).toBeGreaterThan(150);
    expect(failures.slice(0, 5)).toEqual([]);
  });
});

describe("a transcript segment over the planner's limit", () => {
  /** Plans a recording whose only segment is `text`, and returns the text the model was sent. */
  async function sentText(text: string) {
    const { baseUrl, seen } = await fakeProvider({ moments: [] });
    const input = { ...payload(), transcript: [{ startMs: 0, endMs: 1000, text }] };
    const result = await planMoments(input, { provider: { baseUrl, model: "test/model" } });
    expect(result.planner).toBe("rules+model");
    // The caller's input is left as it was.
    expect(input.transcript[0].text).toBe(text);
    const messages = seen.body!.messages as { content: string }[];
    return (JSON.parse(messages[1].content) as { transcript: { text: string }[] }).transcript[0].text;
  }

  it.each([10_000, 10_001, 25_000])("plans a segment of %i characters, sending at most 10,000", async (length) => {
    expect(await sentText("a".repeat(length))).toBe("a".repeat(10_000));
  });

  it("does not cut a surrogate pair in half", async () => {
    expect(await sentText(`${"a".repeat(9_999)}\u{1F600}`)).toBe("a".repeat(9_999));
  });
});

describe("a model answer cut off mid-way", () => {
  const realDelays = localPlannerRetry.delaysMs;
  beforeEach(() => {
    localPlannerRetry.delaysMs = [1, 1];
  });
  afterEach(() => {
    localPlannerRetry.delaysMs = realDelays;
  });

  /** Drops the connection partway through the first `cuts` answers. */
  async function flakyProvider(cuts: number) {
    const seen = { requests: 0 };
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        seen.requests += 1;
        if (seen.requests <= cuts) {
          res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "500" });
          res.write('{"choices":', () => res.socket?.destroy());
          return;
        }
        res.end(JSON.stringify({ choices: [{ message: { content: '{"moments":[]}' } }] }));
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return { provider: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "test/model" }, seen };
  }

  it("is retried like other transient failures", async () => {
    const { provider, seen } = await flakyProvider(1);
    const result = await planMoments(payload(), { provider });
    expect(seen.requests).toBe(2);
    expect(result.planner).toBe("rules+model");
  });

  it("gives up after three attempts with a message that says what happened", async () => {
    const { provider, seen } = await flakyProvider(3);
    const error = await planMoments(payload(), { provider }).catch((e: unknown) => e);
    expect(seen.requests).toBe(3);
    expect(error).toBeInstanceOf(LLMError);
    expect((error as Error).message).toBe("Model provider answer was cut off");
    expect(describePlannerError(error)).toMatchObject({ kind: "provider_error", transient: true });
  });
});

describe("parseLocalMoments", () => {
  it("drops reasons that only copy the prompt's example", () => {
    const moments = [
      { timestamp_ms: 1, reason: "short reason grounded in the transcript" },
      { timestamp_ms: 2, reason: " Short Reason Grounded In The Transcript. " },
      { timestamp_ms: 3, reason: "The save button: a short reason grounded in the transcript" },
      { timestamp_ms: 4, reason: "short reason grounded in the transcript" },
      { timestamp_ms: 4, reason: "The save button" },
    ];
    expect(parseLocalMoments({ moments }, 10).moments).toEqual([moments[2], moments[4]]);
  });
});

describe("flare pointer coordinates", () => {
  const move = (time_ms: number, x: number, y = 40) => ({ kind: "move" as const, time_ms, x, y });
  const ctrl = (kind: "key_down" | "key_up", time_ms: number) => ({ kind, time_ms, key_code: 59 });

  const flareInput = (
    interactions: LocalMomentInput["interactions"],
    transcript: LocalMomentInput["transcript"] = [],
  ): LocalMomentInput => ({
    schemaVersion: 2,
    durationMs: 4000,
    transcript,
    interactions,
    clickElements: [],
    interactionSelection: "bounded sample; full stream retained locally",
    capture: { x: 0, y: 0, width: 200, height: 200 },
  });

  it("uses the last known pointer position at the frame even when a late move follows it", async () => {
    for (const lateX of [40, 180, 240]) {
      const { plan } = await planMoments(
        flareInput([move(0, 40), ctrl("key_down", 500), move(2990, lateX), ctrl("key_up", 3000)]),
      );
      const flare = v2(plan).find((m) => m.source === "flare");
      expect(flare).toMatchObject({ timestamp_ms: 620, frame_at_ms: 2880, x: 0.2, y: 0.2 });
    }
  });

  it("ignores a closer post-frame move when an earlier move exists before the frame", async () => {
    const { plan } = await planMoments(
      flareInput([move(2000, 40), ctrl("key_down", 500), move(2990, 180), ctrl("key_up", 3000)]),
    );
    const flare = v2(plan).find((m) => m.source === "flare");
    expect(flare).toMatchObject({ timestamp_ms: 620, frame_at_ms: 2880, x: 0.2, y: 0.2 });
  });

  it("keeps the pre-frame pointer position for narrated flares with a late move", async () => {
    const transcript = [{ startMs: 1400, endMs: 2200, text: "this button" }];
    for (const lateX of [180, 240]) {
      const { baseUrl } = await fakeProvider({
        moments: [{ timestamp_ms: 1400, reason: "The speaker highlights this button." }],
      });
      const { plan } = await planMoments(
        flareInput([move(0, 40), ctrl("key_down", 500), move(2990, lateX), ctrl("key_up", 3000)], transcript),
        { provider: { baseUrl, model: "test/model" } },
      );
      const flare = v2(plan).find((m) => m.source === "flare");
      expect(flare).toMatchObject({ timestamp_ms: 1400, frame_at_ms: 2880, x: 0.2, y: 0.2 });
    }
  });

  it("does not place a flare using a move recorded after the screenshot frame", async () => {
    const outBeforeMoveInAfter = await planMoments(
      flareInput([move(0, 240), ctrl("key_down", 500), move(2990, 40), ctrl("key_up", 3000)]),
    );
    expect(v2(outBeforeMoveInAfter.plan).some((m) => m.source === "flare")).toBe(false);

    const onlyLateMove = await planMoments(
      flareInput([ctrl("key_down", 500), move(2990, 40), ctrl("key_up", 3000)]),
    );
    expect(v2(onlyLateMove.plan).some((m) => m.source === "flare")).toBe(false);
  });

  it("matches pointer lookup to the rounded screenshot frame on fractional releases", async () => {
    const { plan } = await planMoments(
      flareInput([
        move(0, 40),
        ctrl("key_down", 500),
        move(2881, 120),
        move(2882, 180),
        ctrl("key_up", 3000.6),
      ]),
    );
    const flare = v2(plan).find((m) => m.source === "flare");
    expect(flare).toMatchObject({ timestamp_ms: 620, frame_at_ms: 2881, x: 0.6, y: 0.2 });
  });
});
