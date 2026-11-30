import { describe, expect, it } from "vitest";
import { recognizerConfig } from "../src/local.js";

describe("local recognizer language", () => {
  it.each([[undefined, ""], ["es", "es"], ["jv", "jw"]])("configures Whisper for %s", (language, token) => {
    expect(recognizerConfig("multilingual", "models", 2, language)).toMatchObject({
      modelConfig: { numThreads: 2, whisper: { language: token, task: "transcribe" } },
    });
  });

  it("rejects a language outside Whisper base's vocabulary before starting a worker", () => {
    expect(() => recognizerConfig("multilingual", "models", 2, "eo")).toThrow(/multilingual.*transcription.language/);
  });

  it("accepts English on Parakeet without changing its native config", () => {
    expect(recognizerConfig("english-fast", "models", 2, "en")).toStrictEqual(recognizerConfig("english-fast", "models", 2));
    expect(() => recognizerConfig("english-fast", "models", 2, "de")).toThrow(/english-fast.*transcription.language.*multilingual/);
  });
});
