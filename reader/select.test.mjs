import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  applyReadingMode, dynamicSectionCaps, filterOffTopic, pickTopPerSection, researchCeiling,
  restoreResearchOrder, selectDigest,
} from "./select.mjs";

const golden = JSON.parse(readFileSync(new URL("./fixtures/select-golden.json", import.meta.url)));

function pool(day) {
  return day.items.map(([src, score, topic, confidence, negative, deadline], k) => {
    const source = golden.sources[src];
    const meta = { ...source.meta };
    if (deadline != null) {
      meta.deadline = new Date(Date.parse(`${golden.as_of}T00:00:00Z`) + deadline * 86400000)
        .toISOString().slice(0, 10);
    }
    return { id: day.first_id + k, section: source.section, source: source.source, facts: source.facts,
      meta, score, feature: { topic, confidence, negative } };
  });
}

test("picks like the Python brew on every golden day", () => {
  golden.days.forEach((day, n) => {
    const s = day.js_settings;
    const candidates = pool(day);
    const pickable = filterOffTopic(candidates, s);
    const caps = dynamicSectionCaps(pickable, researchCeiling(day.window, s), s);
    assert.deepEqual(caps, day.caps, `day ${n} caps`);
    let picked = pickTopPerSection(pickable, caps, day.window > 2, s);
    picked = restoreResearchOrder(picked, pickable);
    picked = applyReadingMode(picked, day.mode, golden.as_of, true);
    assert.deepEqual(picked.map((c) => c.id), day.picks, `day ${n} picks`);
    const whole = selectDigest(candidates, { windowDays: day.window, mode: day.mode, asOf: golden.as_of,
      settings: s });
    assert.deepEqual(whole.map((c) => c.id), day.picks, `day ${n} selectDigest`);
  });
});
