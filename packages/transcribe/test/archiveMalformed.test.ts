import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extractArchiveMembers } from "../src/models.js";

// Small bzip2-compressed tar fixtures, not model downloads. Keep these fixed so
// the worker's malformed-input checks run without system tar or bzip2 binaries.
const archives = {
  complete: "QlpoOTFBWSZTWdiQVJoAAB55gMIAIAAAAmgAdgaeIAEIIAAhlJ6ZT1NMjNTahRoyBo0yNGW85oBpgSVoroavZo7gZCaEj4Qj7vO5Un8XckU4UJDYkFSa",
  empty: "QlpoOTFBWSZTWRCGlH4AABZpgMCAIABAAGYGngAAGCAAIaJoAw1ChppgAVtkB8ABLrmyQ0y8Gq0eFkHxdyRThQkBCGlH4A==",
  invalidOctal: "QlpoOTFBWSZTWc/AbW0AAA7pgMEAIABAQGYGngABACAAMUNNMABCNqNDAgHXBEaY3k4UTLxdUt+tPi7kinChIZ+A2to=",
  negativeSize: "QlpoOTFBWSZTWcz+6moAAA95gMIAIAAAAmAAZgaeAAEAIAAxTTIxMTEIRppkMCGfX0ACWIQhVTmXi6pLey+LuSKcKEhmf3U1AA==",
  incompleteMember: "QlpoOTFBWSZTWX6FqoIAABZpgMgAIABQAGYm3gABCCAAIaaERoHiahTCaaA0xGHVwrhAHJyU4M849qqhpm9lRq/Kt0/F3JFOFCQfoWqggA==",
  incompleteBlock: "QlpoOTFBWSZTWffyhzoAABDpgMIAIABoAGYGngABACAAIaRiNBpiFNMjExMRU26AEdsXL2WWIDjw5UiWrtH8XckU4UJD38oc6A==",
  oversizedName: "QlpoOTFBWSZTWXj3MWkAABHtgOAAIABkAAAEYgMeAAEAIAAiGo00aMj1ChppgAZ4llRMhQAi9jTQKxVEFybfF3JFOFCQePcxaQ==",
} as const;

const roots: string[] = [];
function directory() {
  const root = mkdtempSync(join(tmpdir(), "clipy-archive-test-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function archive(kind: keyof typeof archives) {
  const path = join(directory(), "model.tar.bz2");
  writeFileSync(path, Buffer.from(archives[kind], "base64"));
  return path;
}
const member = (data: string) => [{
  name: "model", path: "model.onnx",
  sha256: createHash("sha256").update(data).digest("hex"),
}];

describe("archive worker malformed input", () => {
  it.each([
    ["invalidOctal", "Invalid tar member size"],
    ["negativeSize", "Invalid tar member size"],
    ["incompleteMember", "Incomplete tar member"],
    ["incompleteBlock", "Incomplete tar block"],
    ["oversizedName", "Oversized tar name record"],
  ] as const)(
    "rejects %s, removes staging files and preserves an existing model", async (kind, cause) => {
      const dest = directory();
      writeFileSync(join(dest, "model.onnx"), "previous model");
      const result = extractArchiveMembers(archive(kind), member("model-bytes"), dest, "Test");
      await expect(result).rejects.toMatchObject({
        message: "The model archive could not be unpacked",
        cause: { message: cause },
      });
      expect(readdirSync(dest)).toEqual(["model.onnx"]);
      expect(readFileSync(join(dest, "model.onnx"), "utf8")).toBe("previous model");
    },
  );

  it.each([["complete", "model-bytes"], ["empty", ""]] as const)(
    "publishes a verified %s member without leaving staging files", async (kind, data) => {
      const dest = directory();
      await extractArchiveMembers(archive(kind), member(data), dest, "Test");
      expect(readdirSync(dest)).toEqual(["model.onnx"]);
      expect(readFileSync(join(dest, "model.onnx"), "utf8")).toBe(data);
    },
  );
});
