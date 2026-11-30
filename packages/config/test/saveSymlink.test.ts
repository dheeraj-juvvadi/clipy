import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, saveConfig } from "../src/index.js";

// Windows needs extra rights to create a symlink.
describe.skipIf(process.platform === "win32")("saveConfig through a symlink", () => {
  let dir: string;
  let link: string;
  let real: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "clipy-config-link-"));
    mkdirSync(join(dir, "dotfiles"));
    mkdirSync(join(dir, "app"));
    real = join(dir, "dotfiles", "config.json");
    link = join(dir, "app", "config.json");
    symlinkSync("../dotfiles/config.json", link);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const save = () => saveConfig({ transcription: { kind: "none" } }, { CLIPY_LOCAL_CONFIG: link });

  it("updates the linked file and keeps the link", () => {
    writeFileSync(real, JSON.stringify({ version: 1 }));
    save();
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, "utf8")).transcription).toEqual({ kind: "none" });
    expect(loadConfig({ CLIPY_LOCAL_CONFIG: link }).transcription).toEqual({ kind: "none" });
  });

  it("creates the file when the link points at nothing yet", () => {
    save();
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, "utf8")).transcription).toEqual({ kind: "none" });
  });
});
