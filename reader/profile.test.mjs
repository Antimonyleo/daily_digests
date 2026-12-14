import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { attributeItems, facetDefinitions, normalizedPriorities, profileParts, topicSelectionOrder }
  from "./profile.mjs";

const golden = JSON.parse(readFileSync(new URL("./fixtures/profile-golden.json", import.meta.url)));

golden.cases.forEach((c, n) => {
  test(`reads profile ${n} like the brew`, () => {
    const { texts, weights } = profileParts(c.profile, c.examples);
    assert.deepEqual(texts, c.parts);
    assert.deepEqual(weights, c.weights);
    const defs = facetDefinitions(c.profile);
    assert.deepEqual(defs, c.definitions);
    assert.deepEqual(normalizedPriorities(c.profile, defs.map(([label]) => label)), c.priorities);
    if (!c.matrix) return;
    const got = attributeItems(c.vectors, { matrix: c.matrix, labels: defs.map(([l]) => l),
      priorities: c.priorities });
    got.forEach((a, i) => {
      const want = c.attributions[i];
      assert.equal(a.primary, want.primary, `paper ${i}`);
      assert.deepEqual(a.secondaries, want.secondaries, `paper ${i}`);
      assert.ok(Math.abs(a.primaryScore - want.primaryScore) < 1e-5, `paper ${i}`);
      assert.ok(Math.abs(a.priorityBonus - want.priorityBonus) < 1e-9, `paper ${i}`);
    });
    const scored = c.scored.map((s) => ({ ...s, attribution: got[s.id - 1] }));
    const history = new Map(Object.entries(c.history).map(([k, v]) => [k, Date.parse(v)]));
    const bonuses = new Map();
    const order = topicSelectionOrder(scored, { history, now: Date.parse(golden.now), bonuses });
    assert.deepEqual(order.map((s) => s.id), c.order);
    assert.deepEqual([...bonuses.keys()].sort((x, y) => x - y).map(String),
      Object.keys(c.bonuses).sort((x, y) => x - y));
    for (const [id, value] of bonuses) {
      assert.ok(Math.abs(value - c.bonuses[id]) < 1e-4, `bonus ${id}: ${value} vs ${c.bonuses[id]}`);
    }
  });
});
