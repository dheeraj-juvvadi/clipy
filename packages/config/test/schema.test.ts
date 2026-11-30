import { readFileSync } from "node:fs";
import { assert, describe, expect, it } from "vitest";
import { z } from "zod";
import { configSchemaJson, storedConfigSchema } from "../src/schema.js";

const schemaFile = new URL("../config.schema.json", import.meta.url);

function checkedInSchema() {
  return z.fromJSONSchema(JSON.parse(readFileSync(schemaFile, "utf8")));
}

describe("config.schema.json", () => {
  it("matches the current stored config schema", () => {
    const checkedIn = readFileSync(schemaFile, "utf8").replace(/\r\n/g, "\n");
    expect(checkedIn, "run pnpm --filter @clipy/local-config run schema to regenerate config.schema.json").toBe(configSchemaJson());
  });

  it("accepts the JSON example in the StoredConfig doc comment", () => {
    const source = readFileSync(new URL("../src/schema.ts", import.meta.url), "utf8");
    const beforeInterface = source.split("export interface StoredConfig")[0];
    const comment = beforeInterface.slice(beforeInterface.lastIndexOf("/**"));
    const fence = /```json\r?\n([\s\S]*?)```/.exec(comment);
    assert(fence, "StoredConfig needs a fenced JSON example");
    const example: unknown = JSON.parse(fence[1].replace(/^[ \t]*\* ?/gm, ""));

    storedConfigSchema.parse(example);
    checkedInSchema().parse(example);
  });

  it("allows omitted settings, a null model and extra top-level keys", () => {
    const schema = checkedInSchema();
    expect(schema.parse({})).toEqual({});
    const config = { $schema: "./config.schema.json", model: null, futureSetting: { enabled: true } };
    expect(schema.parse(config)).toEqual(config);
    expect(storedConfigSchema.parse(config)).toEqual(config);
  });

  it("rejects nested typos and a missing key for hosted transcription", () => {
    const schema = checkedInSchema();
    expect(schema.safeParse({ model: { preset: "openai", apikey: "example" } }).success).toBe(false);
    expect(schema.safeParse({ transcription: { kind: "local", modle: "english-fast" } }).success).toBe(false);
    expect(schema.safeParse({ transcription: { kind: "groq" } }).success).toBe(false);
  });
});
