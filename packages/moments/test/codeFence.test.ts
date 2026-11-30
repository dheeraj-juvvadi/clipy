import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { planMoments } from "../src/index.js";
import { stripCodeFence } from "../src/llm.js";

// One list of cases for both implementations: the Rust crate's unit test
// (strip_code_fence in src/provider.rs) reads the same file.
const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const CASES = ["desktop", "src-tauri", "crates", "clipy-local-moments", "tests", "code-fences.json"];
// The monorepo keeps oss/ beside desktop/; the exported repo has both at its root.
const casesFile = [join(pkg, "..", "..", ...CASES), join(pkg, "..", "..", "..", ...CASES)].find((p) => existsSync(p));

describe("stripCodeFence", () => {
  it("finds the shared cases", () => {
    expect(casesFile, "desktop/src-tauri/crates/clipy-local-moments/tests/code-fences.json").toBeDefined();
  });

  const cases = casesFile
    ? (JSON.parse(readFileSync(casesFile, "utf8")) as Array<{ case: string; answer: string; json: string }>)
    : [];
  it.each(cases.map((c) => [c.case, c] as const))("%s", (_name, c) => {
    expect(stripCodeFence(c.answer)).toBe(c.json);
  });
});

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

/** An OpenAI-compatible stand-in whose message content is `content`. */
async function answering(content: string) {
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) void _chunk;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

describe("a model answer with prose before the fenced JSON", () => {
  it("is used, not rejected as unparseable", async () => {
    const moments = { moments: [{ timestamp_ms: 1000, reason: "The speaker points at the item." }] };
    const baseUrl = await answering(`Here are the moments:\n\`\`\`json\n${JSON.stringify(moments)}\n\`\`\``);
    const { plan, planner } = await planMoments(
      {
        durationMs: 10_000,
        transcript: [{ startMs: 1000, endMs: 2500, text: "look at this item" }],
        interactions: [],
        clickElements: [],
        interactionSelection: "bounded sample; full stream retained locally",
      },
      { provider: { baseUrl, model: "test/model" } },
    );
    expect(planner).toBe("rules+model");
    expect(plan.moments.map((m) => m.timestamp_ms)).toEqual([1000]);
  });
});
