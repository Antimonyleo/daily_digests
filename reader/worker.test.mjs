// The worker's own helpers: the opportunity query cache. Fictional profile.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openStore, memoryAdapter } from "./store.mjs";
import { OPPORTUNITY_QUERY, opportunityQueryVector } from "./worker.mjs";
import { isLocalCacheName } from "./store.mjs";

const profile = { career_stage: "postdoc", institution_type: "university", country: "United Kingdom",
  applicant_role: "principal investigator", opportunity_types: ["grant", "fellowship"], event_types: ["conference"],
  event_regions: ["Europe"], event_formats: ["in_person"], minimum_lead_days: 14 };
const on = { top: { research: 12, opportunities: 5, events: 5 }, enabled: { opportunities: true, events: true } };

test("the opportunity query is embedded once per profile text and vector space", async () => {
  const store = openStore(memoryAdapter());
  const seen = [];
  const embedQueries = async (texts) => { seen.push(...texts); return texts.map(() => [0.6, 0.8]); };
  const args = { store, settings: { opportunityProfile: profile }, readerSettings: on, tag: "m1", embedQueries };
  const first = await opportunityQueryVector(args);
  assert.deepEqual(Array.from(first), [Math.fround(0.6), Math.fround(0.8)]);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /postdoc/);
  await opportunityQueryVector(args);
  assert.equal(seen.length, 1, "kept");
  await opportunityQueryVector({ ...args, tag: "m2" });
  assert.equal(seen.length, 2, "another model embeds again");
  await opportunityQueryVector({ ...args, tag: "m2", settings: { opportunityProfile: { ...profile, country: "Ireland" } } });
  assert.equal(seen.length, 3, "a changed profile embeds again");
  assert.ok(isLocalCacheName(OPPORTUNITY_QUERY), "backups leave the cache out");
});

test("no opportunity query when both deadline sections are off or the profile is missing", async () => {
  const store = openStore(memoryAdapter());
  const embedQueries = async () => { throw new Error("must not embed"); };
  const off = { top: { research: 12, opportunities: 0, events: 0 }, enabled: {} };
  assert.equal(await opportunityQueryVector({ store, settings: { opportunityProfile: profile }, readerSettings: off, tag: "m", embedQueries }), null);
  assert.equal(await opportunityQueryVector({ store, settings: {}, readerSettings: on, tag: "m", embedQueries }), null);
});
