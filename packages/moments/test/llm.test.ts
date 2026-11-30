import { createServer, type IncomingHttpHeaders, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  chatJSON,
  LLMError,
  MAX_COMPLETION_BYTES,
  MODEL_ERROR,
  withModelProvider,
  type ChatOptions,
  type ModelProvider,
} from "../src/llm.js";

const servers: Server[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) {
    s.close();
  }
});

async function createMockServer(handler: RequestListener): Promise<{ baseUrl: string }> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}/v1` };
}

const defaultOpts: ChatOptions = {
  messages: [{ role: "user", content: "summarize moments" }],
};

describe("chatJSON", () => {
  it("returns empty moments without network when no provider is configured", async () => {
    const result = await chatJSON(defaultOpts);
    expect(result).toEqual({ parsed: { moments: [] }, raw: { text: "" } });
  });

  it("returns empty moments when provider is null in withModelProvider", async () => {
    const result = await withModelProvider(null, () => chatJSON(defaultOpts));
    expect(result).toEqual({ parsed: { moments: [] }, raw: { text: "" } });
  });

  it("drops a trailing slash on baseUrl", async () => {
    let requestedUrl = "";
    const server = await createMockServer((req, res) => {
      requestedUrl = req.url ?? "";
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));
    });

    const provider: ModelProvider = {
      baseUrl: `${server.baseUrl}/`,
      model: "test-model",
    };
    const result = await withModelProvider(provider, () => chatJSON(defaultOpts));
    expect(result.parsed).toEqual({ ok: true });
    expect(requestedUrl).toBe("/v1/chat/completions");
  });

  it("drops multiple trailing slashes on baseUrl", async () => {
    let requestedUrl = "";
    const server = await createMockServer((req, res) => {
      requestedUrl = req.url ?? "";
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));
    });

    const provider: ModelProvider = {
      baseUrl: `${server.baseUrl}///`,
      model: "test-model",
    };
    const result = await withModelProvider(provider, () => chatJSON(defaultOpts));
    expect(result.parsed).toEqual({ ok: true });
    expect(requestedUrl).toBe("/v1/chat/completions");
  });

  it("sends no Authorization header without a key", async () => {
    let authHeader: string | undefined = "sentinel";
    const server = await createMockServer((req, res) => {
      authHeader = req.headers.authorization;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));
    });

    const provider: ModelProvider = {
      baseUrl: server.baseUrl,
      model: "test-model",
    };
    await withModelProvider(provider, () => chatJSON(defaultOpts));
    expect(authHeader).toBeUndefined();
  });

  it("sends an Authorization header when a key is provided", async () => {
    let authHeader: string | undefined;
    const server = await createMockServer((req, res) => {
      authHeader = req.headers.authorization;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));
    });

    const provider: ModelProvider = {
      baseUrl: server.baseUrl,
      apiKey: "sk-test-secret-key",
      model: "test-model",
    };
    await withModelProvider(provider, () => chatJSON(defaultOpts));
    expect(authHeader).toBe("Bearer sk-test-secret-key");
  });

  it("sends provider headers", async () => {
    let receivedHeaders: IncomingHttpHeaders = {};
    const server = await createMockServer((req, res) => {
      receivedHeaders = req.headers;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));
    });

    const provider: ModelProvider = {
      baseUrl: server.baseUrl,
      model: "test-model",
      headers: {
        "HTTP-Referer": "https://clipy.online",
        "X-Title": "Clipy Moments Test",
      },
    };
    await withModelProvider(provider, () => chatJSON(defaultOpts));
    expect(receivedHeaders["http-referer"]).toBe("https://clipy.online");
    expect(receivedHeaders["x-title"]).toBe("Clipy Moments Test");
  });

  it("parses a reply in a ```json code fence", async () => {
    const server = await createMockServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      const fenced = '```json\n{"moments": [{"time_ms": 1500, "label": "save clicked"}]}\n```';
      res.end(JSON.stringify({ choices: [{ message: { content: fenced } }] }));
    });

    const provider: ModelProvider = { baseUrl: server.baseUrl, model: "test-model" };
    const result = await withModelProvider(provider, () =>
      chatJSON<{ moments: Array<{ time_ms: number; label: string }> }>(defaultOpts),
    );
    expect(result.parsed).toEqual({
      moments: [{ time_ms: 1500, label: "save clicked" }],
    });
    expect(result.raw.text).toContain("```json");
  });

  it("parses a reply in a generic ``` code fence", async () => {
    const server = await createMockServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      const fenced = '```\n{"moments": []}\n```';
      res.end(JSON.stringify({ choices: [{ message: { content: fenced } }] }));
    });

    const provider: ModelProvider = { baseUrl: server.baseUrl, model: "test-model" };
    const result = await withModelProvider(provider, () => chatJSON(defaultOpts));
    expect(result.parsed).toEqual({ moments: [] });
  });

  it.each([
    { status: 400, expectedTransient: false },
    { status: 401, expectedTransient: false },
    { status: 408, expectedTransient: true },
    { status: 429, expectedTransient: true },
    { status: 503, expectedTransient: true },
  ])(
    "HTTP $status gives LLMError with transient: $expectedTransient",
    async ({ status, expectedTransient }) => {
      const server = await createMockServer((_req, res) => {
        res.statusCode = status;
        res.end(JSON.stringify({ error: `Failure status ${status}` }));
      });

      const provider: ModelProvider = { baseUrl: server.baseUrl, model: "test-model" };
      let caught: unknown;
      try {
        await withModelProvider(provider, () => chatJSON(defaultOpts));
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(LLMError);
      const llmErr = caught as LLMError;
      expect(llmErr.upstreamStatus).toBe(status);
      expect(llmErr.transient).toBe(expectedTransient);
      expect(llmErr.message).toBe(`Model provider returned HTTP ${status}`);
    },
  );

  it("releases the connection of an error answer instead of leaving its body unread", async () => {
    // A proxy or gateway that sends the status and headers of a 503 but keeps
    // the body open. The planner retries a 503, so an error body left unread
    // keeps one connection open per failed attempt.
    let connectionClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      connectionClosed = resolve;
    });
    const server = await createMockServer((req, res) => {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.write('{"error":');
      req.socket.on("close", () => connectionClosed());
    });

    const provider: ModelProvider = { baseUrl: server.baseUrl, model: "test-model" };
    await expect(withModelProvider(provider, () => chatJSON(defaultOpts))).rejects.toMatchObject({
      name: "LLMError",
      upstreamStatus: 503,
      transient: true,
    });

    const outcome = await Promise.race([
      closed.then(() => "closed"),
      new Promise<string>((resolve) => setTimeout(() => resolve("still open"), 1000)),
    ]);
    expect(outcome).toBe("closed");
  });

  it("rejects a response whose Content-Length exceeds the limit without downloading the body", async () => {
    let responseClosed!: Promise<void>;
    let responseEnded: boolean | undefined;
    const prefix = Buffer.from('{"choices":');
    const server = await createMockServer((_req, res) => {
      responseClosed = new Promise<void>((resolve) => {
        res.once("close", () => {
          responseEnded = res.writableEnded;
          resolve();
        });
      });
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": String(MAX_COMPLETION_BYTES + 1),
      });
      res.write(prefix);
      // Let the request finish if a regression stops cancelling oversized bodies.
      const finishIfNotCancelled = setTimeout(() => res.end(), 100);
      res.once("close", () => clearTimeout(finishIfNotCancelled));
    });

    const provider: ModelProvider = { baseUrl: server.baseUrl, model: "test-model" };
    await expect(withModelProvider(provider, () => chatJSON(defaultOpts))).rejects.toMatchObject({
      name: "LLMError",
      message: MODEL_ERROR.tooLarge,
      transient: false,
      upstreamStatus: 200,
    });
    await responseClosed;
    expect(responseEnded).toBe(false);
  });

  it("stops reading a streamed response after it exceeds the limit", async () => {
    const chunk = Buffer.alloc(64 * 1024, 0x78);
    const maxChunks = (MAX_COMPLETION_BYTES / chunk.byteLength) * 4;
    let contentLength: string | number | undefined;
    let streamedBytes = 0;
    let responseClosed!: Promise<void>;
    let responseEnded: boolean | undefined;
    const server = await createMockServer((_req, res) => {
      responseClosed = new Promise<void>((resolve) => {
        res.once("close", () => {
          responseEnded = res.writableEnded;
          resolve();
        });
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      contentLength = res.getHeader("content-length") as string | number | undefined;

      void (async () => {
        for (let index = 0; index < maxChunks && !res.destroyed; index++) {
          const canContinue = res.write(chunk);
          streamedBytes += chunk.byteLength;
          if (!canContinue) {
            await Promise.race([
              new Promise<void>((resolve) => res.once("drain", resolve)),
              responseClosed,
            ]);
          } else {
            await Promise.race([new Promise((resolve) => setTimeout(resolve, 2)), responseClosed]);
          }
        }
        if (!res.destroyed) res.end();
      })().catch(() => undefined);
    });

    const provider: ModelProvider = { baseUrl: server.baseUrl, model: "test-model" };
    await expect(withModelProvider(provider, () => chatJSON(defaultOpts))).rejects.toMatchObject({
      name: "LLMError",
      message: MODEL_ERROR.tooLarge,
      transient: false,
      upstreamStatus: 200,
    });
    await responseClosed;
    expect(contentLength).toBeUndefined();
    expect(responseEnded).toBe(false);
    expect(streamedBytes).toBeLessThan(maxChunks * chunk.byteLength);
  });

  it("refuses a 302 redirect rather than following it", async () => {
    let followedRedirect = false;
    const server = await createMockServer((req, res) => {
      if (req.url === "/v1/redirected") {
        followedRedirect = true;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));
        return;
      }
      res.writeHead(302, { Location: "/v1/redirected" });
      res.end();
    });

    const provider: ModelProvider = { baseUrl: server.baseUrl, model: "test-model" };
    await expect(withModelProvider(provider, () => chatJSON(defaultOpts))).rejects.toThrow();
    expect(followedRedirect).toBe(false);
  });

  it("throws no-completion error when choices is empty", async () => {
    const server = await createMockServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [] }));
    });

    const provider: ModelProvider = { baseUrl: server.baseUrl, model: "test-model" };
    let caught: unknown;
    try {
      await withModelProvider(provider, () => chatJSON(defaultOpts));
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(LLMError);
    const llmErr = caught as LLMError;
    expect(llmErr.message).toBe(MODEL_ERROR.noCompletion);
    expect(llmErr.transient).toBe(true);
    expect(llmErr.upstreamStatus).toBe(200);
  });

  it("throws no-completion error when choices[0].message.content is null", async () => {
    const server = await createMockServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: null } }] }));
    });

    const provider: ModelProvider = { baseUrl: server.baseUrl, model: "test-model" };
    await expect(withModelProvider(provider, () => chatJSON(defaultOpts))).rejects.toThrow(
      MODEL_ERROR.noCompletion,
    );
  });

  it("throws unparseable error on invalid JSON completion", async () => {
    const server = await createMockServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: "not valid json {" } }] }));
    });

    const provider: ModelProvider = { baseUrl: server.baseUrl, model: "test-model" };
    let caught: unknown;
    try {
      await withModelProvider(provider, () => chatJSON(defaultOpts));
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(LLMError);
    const llmErr = caught as LLMError;
    expect(llmErr.message).toBe(MODEL_ERROR.unparseable);
    expect(llmErr.transient).toBe(true);
    expect(llmErr.upstreamStatus).toBe(200);
  });

  it("throws unparseable error on an HTTP 200 body that is not JSON", async () => {
    const server = await createMockServer((_req, res) => {
      res.setHeader("Content-Type", "text/html");
      res.end("<html>502 Bad Gateway</html>");
    });

    const provider: ModelProvider = { baseUrl: server.baseUrl, model: "test-model" };
    const error = await withModelProvider(provider, () => chatJSON(defaultOpts)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LLMError);
    expect(error).toMatchObject({ message: MODEL_ERROR.unparseable, transient: true, upstreamStatus: 200 });
  });

  it.each([
    ["content parts", [{ type: "text", text: "{}" }]],
    ["an array holding the JSON text", ['{"moments":[]}']],
    ["an object", { text: "{}" }],
    ["a number", 5],
    ["true", true],
  ])("throws unparseable error when the content is %s, not a string", async (_name, content) => {
    const server = await createMockServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });

    const provider: ModelProvider = { baseUrl: server.baseUrl, model: "test-model" };
    await expect(withModelProvider(provider, () => chatJSON(defaultOpts))).rejects.toThrow(MODEL_ERROR.unparseable);
  });
});

type Body = Record<string, unknown>;

/** A stand-in chat completions endpoint that records each request body and answers with `reply`. */
async function stub(reply: (body: Body, res: ServerResponse) => void) {
  const bodies: Body[] = [];
  const server = createServer(async (req: IncomingMessage, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as Body;
    bodies.push(body);
    res.setHeader("Content-Type", "application/json");
    reply(body, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, bodies };
}

const ok = (res: ServerResponse) => res.end(JSON.stringify({ choices: [{ message: { content: '{"moments":[]}' } }] }));

function badRequest(res: ServerResponse, param: string, message: string) {
  res.statusCode = 400;
  res.end(JSON.stringify({ error: { message, type: "invalid_request_error", param, code: "unsupported_parameter" } }));
}

/** Answers like an OpenAI reasoning model: no max_tokens, and only the default temperature. */
function reasoningModel(body: Body, res: ServerResponse) {
  if ("max_tokens" in body) {
    return badRequest(res, "max_tokens", "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.");
  }
  if ("temperature" in body && body.temperature !== 1) {
    return badRequest(res, "temperature", "Unsupported value: 'temperature' does not support 0 with this model. Only the default (1) value is supported.");
  }
  ok(res);
}

const ask = (baseUrl: string) =>
  withModelProvider({ baseUrl, model: "gpt-5-mini" }, () =>
    chatJSON({ temperature: 0, maxTokens: 4096, messages: [{ role: "user", content: "hi" }] }),
  );

describe("chatJSON and OpenAI reasoning models", () => {
  it("retries once with max_completion_tokens and no temperature after a 400 naming them", async () => {
    const { baseUrl, bodies } = await stub(reasoningModel);
    const { parsed } = await ask(baseUrl);
    expect(parsed).toEqual({ moments: [] });
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ max_tokens: 4096, temperature: 0 });
    expect(bodies[1]).toMatchObject({ max_completion_tokens: 4096 });
    expect(bodies[1]).not.toHaveProperty("max_tokens");
    expect(bodies[1]).not.toHaveProperty("temperature");
    // Nothing else in the request changes.
    const { max_tokens: _a, temperature: _b, ...firstRest } = bodies[0];
    const { max_completion_tokens: _c, ...secondRest } = bodies[1];
    expect(secondRest).toEqual(firstRest);
  });

  it("sends the request unchanged, once, to a model that accepts it", async () => {
    const { baseUrl, bodies } = await stub((_body, res) => ok(res));
    await ask(baseUrl);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ max_tokens: 4096, temperature: 0 });
    expect(bodies[0]).not.toHaveProperty("max_completion_tokens");
  });

  it("does not retry a 400 about something else", async () => {
    const { baseUrl, bodies } = await stub((_body, res) => badRequest(res, "messages", "Invalid 'messages'."));
    const err = await ask(baseUrl).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LLMError);
    expect((err as LLMError).upstreamStatus).toBe(400);
    expect(bodies).toHaveLength(1);
  });
});