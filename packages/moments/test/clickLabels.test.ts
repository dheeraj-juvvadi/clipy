import { expect, it } from "vitest";
import { planMoments, type LocalMomentInput } from "../src/index.js";
import { buildCursorEvidenceFromTrack } from "../src/generated/keyMomentsCursorContext.js";

const down = (time_ms: number, x: number) => ({ kind: "down" as const, time_ms, x, y: 20, button: 1 });
const label = (time_ms: number, label: string) => ({ time_ms, label, role: "button" });
const capture = { x: 0, y: 0, width: 200, height: 200 };

async function captions(clickElements: LocalMomentInput["clickElements"], interactions = [down(1000, 20)]) {
  const { plan } = await planMoments({
    schemaVersion: 2, durationMs: 2000, transcript: [], capture, clickElements, interactions,
    interactionSelection: "bounded sample; full stream retained locally",
  });
  if (!("schemaVersion" in plan)) throw new Error("expected a v2 plan");
  return plan.moments.map(m => [m.frame_at_ms, m.reason]);
}

const caption = (target: string) => `Clicks ${target} (no narration at this moment)`;

it("labels rapid clicks with their own exact metadata in either input order", async () => {
  const save = label(1000, "Save");
  const cancel = label(1040, "Cancel");
  for (const entries of [[save, cancel], [cancel, save]]) {
    expect(await captions(entries, [down(1000, 20), down(1040, 120)])).toEqual([
      [1000, caption("'Save'")], [1040, caption("'Cancel'")],
    ]);
  }
});

it("preserves input order for ties and the inclusive 50 ms fallback", async () => {
  expect(await captions([label(1000, "A"), label(1000, "B")])).toEqual([[1000, caption("'A'")]]);
  expect(await captions([label(950, "First"), label(999, "Closer"), label(1000, " ")])).toEqual([[1000, caption("'First'")]]);
  expect(await captions([label(1050, "Later")])).toEqual([[1000, caption("'Later'")]]);
  expect(await captions([label(949, "Early"), label(1051, "Late")])).toEqual([[1000, caption("here")]]);
});

it("accepts exact selector-only metadata in a cursor track", () => {
  const evidence = buildCursorEvidenceFromTrack({
    events: [down(1000, 20)], capture,
    click_elements: [label(999, "Fallback"), { time_ms: 1000, selector: "#save" }],
  }, { durationMs: 2000, frameWidth: 200, frameHeight: 200 });
  expect(evidence.clicks).toMatchObject([{ label: null, selector: "#save" }]);
});
