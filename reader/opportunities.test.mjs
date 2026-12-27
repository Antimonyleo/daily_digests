// Funding calls and events judged as the brew judges them.
// Golden: tests/test_reader_opportunities.py (DAILYDIGEST_UPDATE_GOLDEN=1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  loadOpportunityProfile, assessOpportunity, opportunityDisplay, countryCode, fundingRegions, servesReader,
  opportunityContext, readerSourceSections, CALL_TYPES,
} from "./opportunities.mjs";
import {
  brewDigest, coverageError, deadlineSupply, DEADLINE_DEGRADED, feedSpecs, isActionable, opportunityRelevance, placeItem, sectionOn,
  readerSections, windowItems,
} from "./digest.mjs";
import {
  SELECT_DEFAULTS, applyReadingMode, dynamicSectionCaps, filterOffTopic, pickTopPerSection, researchCeiling,
  restoreResearchOrder,
} from "./select.mjs";

const golden = JSON.parse(readFileSync(new URL("./fixtures/opportunities-golden.json", import.meta.url)));
const today = golden.as_of;
const profiles = Object.fromEntries(Object.entries(golden.profiles).map(([k, v]) => [k, loadOpportunityProfile(v)]));
const settingsOf = (s) => ({ ...SELECT_DEFAULTS, ...s });

test("the profile is validated as OpportunityProfile validates it", () => {
  for (const c of golden.profile_inputs) {
    if (c.error) {
      assert.throws(() => loadOpportunityProfile(c.input), (e) => e.kind === "invalid", JSON.stringify(c.input));
    } else {
      assert.deepEqual(loadOpportunityProfile(c.input), c.profile, JSON.stringify(c.input));
    }
  }
  // A missing profile stops the brew as a missing data/opportunities.yaml does.
  assert.throws(() => loadOpportunityProfile(undefined), /Opportunity profile not found: data\/opportunities\.yaml/);
  assert.throws(() => loadOpportunityProfile([]), /must be a YAML mapping/);
  // A loaded profile loads again unchanged.
  for (const p of Object.values(profiles)) assert.deepEqual(loadOpportunityProfile(p), p);
});

test("eligibility matches assess_opportunity, case by case", () => {
  for (const c of golden.assess) {
    assert.deepEqual(assessOpportunity(c.metadata, profiles[c.profile], { today }), c.expected,
      `${c.profile} ${JSON.stringify(c.metadata)}`);
  }
});

test("eligibility stays conservative: unknown is never promoted, a claim needs an official source", () => {
  const us = profiles.us;
  const tags = ["Public and State controlled institutions of higher education"];
  assert.equal(assessOpportunity({}, us, { today }).eligibility, "unknown");
  assert.equal(assessOpportunity({ eligibility_tags: tags }, us, { today }).eligibility, "unknown");
  assert.equal(assessOpportunity({ eligibility_tags: tags, official: "true" }, us, { today }).eligibility, "unknown");
  assert.equal(assessOpportunity({ eligibility_tags: tags, official: true }, us, { today }).eligibility, "likely");
  // Outside the US, applicant types alone never establish eligibility.
  assert.equal(assessOpportunity({ eligibility_tags: tags, official: true }, profiles.uk, { today }).eligibility, "unknown");
  assert.equal(assessOpportunity({ record_type: "event", official: true }, us, { today }).eligibility, "unknown");
  for (const c of golden.assess) {
    if (c.expected.eligibility === "likely") assert.equal(c.metadata.official, true);
  }
  const card = opportunityDisplay({ eligibility_tags: tags }, us, "opportunities", { today });
  assert.equal(card.eligibility, "Eligibility needs verification");
  assert.equal(opportunityDisplay({ eligibility_tags: tags, official: true }, null, "opportunities").eligibility,
    "Eligibility needs verification");
});

test("card facts match opportunity_display", () => {
  for (const c of golden.display) {
    const profile = c.profile ? profiles[c.profile] : null;
    assert.deepEqual(opportunityDisplay(c.metadata, profile, c.section, { today }), c.expected, JSON.stringify(c.metadata));
  }
  // Standalone (tracked items outside today's digest): today defaults to this device's date.
  assert.equal(opportunityDisplay({ deadline: "2999-01-01" }, profiles.us, "opportunities").eligibility_reason,
    "verify official eligibility");
});

test("countries and applicant regions match the brew", () => {
  for (const c of golden.countries) {
    assert.equal(countryCode(c.name), c.code, c.name);
    const regions = fundingRegions(c.name);
    assert.deepEqual(regions ? [...regions].sort() : null, c.regions, c.name);
  }
  for (const c of golden.serves) {
    assert.equal(servesReader(c.applicant, c.reader ? new Set(c.reader) : null), c.expected, JSON.stringify(c));
  }
  assert.ok(CALL_TYPES.has("travel_support"));
});

test("a reader's sections and country choose the sources, and calls follow the sections", () => {
  const { specs, records, cases } = golden.routing;
  const specMap = new Map(specs.map((s) => [s.name, s]));
  for (const c of cases) {
    const settings = settingsOf(c.settings);
    const profile = c.profile ? loadOpportunityProfile(c.profile) : null;
    const sections = readerSourceSections(specs, (name) => sectionOn(settings, name), profile);
    const fetched = Object.fromEntries([...sections].filter(([, s]) => s != null));
    assert.deepEqual(fetched, c.fetched, JSON.stringify(c.settings.enabled));
    const routed = records.map((r) => {
      const spec = specs[r.spec];
      const placed = placeItem({ key: "r", source: spec.name, section: spec.section, metadata: r.metadata },
        { specs: specMap, sections }, sectionOn(settings, "events"));
      return placed && { section: placed.section, record_type: placed.metadata.record_type ?? null };
    });
    assert.deepEqual(routed, c.routed, `${c.profile?.country} ${JSON.stringify(c.settings.enabled)}`);
  }
});

test("funding and events coverage: failed and empty sections are reported and never stop the papers", () => {
  for (const c of golden.coverage) {
    const feed = { sources: c.sources };
    const settings = settingsOf(c.settings);
    const profile = loadOpportunityProfile(c.profile);
    const got = coverageError(feed, null, { days: 2, settings, opportunityProfile: profile });
    const supply = deadlineSupply(feed, { days: 2, settings, opportunityProfile: profile });
    // The app stops where the Reader publishes its papers and names the section.
    assert.equal(got, null, JSON.stringify(c.sources));
    assert.equal(supply.failed.length ? DEADLINE_DEGRADED(supply.failed[0]) : null, c.expected, JSON.stringify(c.sources));
    assert.deepEqual(supply.empty, c.empty);
  }
});

test("the opportunity profile nudges funding and events by up to 0.10", () => {
  const r = golden.relevance;
  assert.equal(opportunityContext(profiles.us), r.context);
  const scored = r.items.map((it) => ({ id: it.id, topic: 0, confidence: it.score, preference: 0, score: it.score }));
  const byId = new Map(r.items.map((it) => [it.id, { section: it.section, vec: Float32Array.from(it.vec) }]));
  const out = opportunityRelevance(scored, byId, Float32Array.from(r.query));
  assert.deepEqual(out.map((x) => x.id), r.items.map((it) => it.id));
  out.forEach((x, i) => assert.ok(Math.abs(x.score - r.expected[i]) < 1e-6, `${x.id}: ${x.score} vs ${r.expected[i]}`));
  for (const [id, similarity] of Object.entries(r.similarity)) {
    assert.ok(Math.abs(out.find((x) => x.id === Number(id)).opportunityProfileScore - similarity) < 1e-6, id);
  }
  // With avoided topics the brew re-sorts by the nudged score.
  const axes = [Float32Array.from(r.query.map((x) => -x))];
  const sorted = opportunityRelevance(scored, byId, Float32Array.from(r.query), { negAxes: axes, negWeights: [1] });
  assert.deepEqual(sorted.map((x) => x.score), [...sorted.map((x) => x.score)].sort((a, b) => b - a));
});

// The brew's selection on a fictional day: placement, the actionable gate,
// the topic gate, section sizes, events-and-calls balance and reading amount.
function selectDay(day) {
  const settings = settingsOf(day.settings);
  const profile = loadOpportunityProfile(day.profile);
  const placement = readerSections({ source_specs: golden.routing.specs }, settings, profile);
  const eventsOn = sectionOn(settings, "events");
  const candidates = [];
  day.records.forEach((record, k) => {
    const name = golden.selection.sources[record.source];
    const spec = placement.specs.get(name);
    const item = placeItem({ key: String(day.first_id + k), source: name, section: spec.section,
      metadata: record.metadata }, placement, eventsOn);
    if (!item) return;
    candidates.push({ id: day.first_id + k, section: item.section, source: name, facts: {}, item,
      meta: { record_type: item.metadata.record_type, deadline: item.metadata.deadline }, score: record.score,
      feature: { topic: record.topic, confidence: record.score, negative: record.negative } });
  });
  for (let k = 0; k < 3; k++) {
    candidates.push({ id: 90 + k, section: "research", source: "Nature", facts: golden.selection.research_facts,
      item: { metadata: {} }, meta: {}, score: 0.9 - 0.1 * k, feature: { topic: 0.8, confidence: 0.9 - 0.1 * k, negative: 0 } });
  }
  candidates.sort((a, b) => b.score - a.score);
  const actionable = candidates.filter((c) => isActionable(c.section, c.item.metadata, profile, golden.as_of));
  const pickable = filterOffTopic(actionable, settings);
  const caps = dynamicSectionCaps(pickable, researchCeiling(1, settings), settings);
  const qualified = restoreResearchOrder(pickTopPerSection(pickable, caps, false, settings), pickable);
  const picks = applyReadingMode(qualified, day.mode, golden.as_of, true);
  return { actionable: actionable.map((c) => c.id), qualified: qualified.map((c) => c.id),
    picks: picks.map((c) => ({ id: c.id, section: c.section,
      display: c.section === "research" ? null : opportunityDisplay(c.item.metadata, profile, c.section, { today }) })) };
}

golden.selection.days.forEach((day, n) => {
  test(`funding and events chosen as the brew chooses them: day ${n} (${day.mode})`, () => {
    const got = selectDay(day);
    assert.deepEqual(got.actionable, day.actionable);
    assert.deepEqual(got.qualified, day.qualified);
    assert.deepEqual(got.picks, day.picks);
  });
});

test("reading amount: deadlines are held apart from the reading budget", () => {
  const days = golden.selection.days.filter((d) => d.mode !== "full");
  assert.ok(days.some((d) => d.picks.filter((p) => p.section !== "research").length > 1));
});

// ---- brewDigest end to end, on a small fictional feed ------------------------------

const DIM = 4;
const vec = (...xs) => Float32Array.from(xs);
function miniFeed() {
  const when = "2026-12-09T12:00:00+00:00";
  const base = (key, section, source, metadata, v, extra = {}) => ({ key, seq: Number(key.slice(1)), section, source,
    title: `Fictional ${section} record ${key}`, abstract: "", authors: "", url: `https://fictional.example/${key}`,
    published_at: extra.published ?? when, first_seen: when, window_date: when, metadata, identity: [key],
    quality_ok: true, rep_score: 0, facts: { section, bucket: section === "research" ? "published_journal" : "",
      prestige: 0.5, tier: "unknown", novelty: 0, promo: 0, ctype: "article", date_known: true, published: true,
      high_quality: true, source_key: source }, bucket: "", vector: Array.from(v) });
  const items = [
    base("k1", "research", "Fictional Journal", {}, vec(1, 0, 0, 0)),
    base("k2", "research", "Fictional Journal", {}, vec(0.95, 0.1, 0, 0)),
    base("k3", "opportunities", "Fictional Grants Office", { opportunity_type: "grant", deadline: "2027-01-20",
      official: true, eligibility_tags: ["Public and State controlled institutions of higher education"] }, vec(0.9, 0.2, 0, 0)),
    base("k4", "opportunities", "Fictional Grants Office", { opportunity_type: "fellowship", deadline: "2027-01-10" },
      vec(0.9, 0.15, 0.1, 0)),
    base("k5", "opportunities", "Fictional Grants Office", { opportunity_type: "grant", deadline: "2026-12-12" },
      vec(0.92, 0.1, 0, 0)),
    base("k6", "events", "Fictional Society Meetings", { event_start: "2027-03-01", location: "Boston, USA" },
      vec(0.9, 0, 0.2, 0), { published: "2027-02-01T00:00:00+00:00" }),
    base("k7", "opportunities", "Fictional EU Calls", { opportunity_type: "grant", deadline: "2027-02-01" },
      vec(0.9, 0, 0, 0.2)),
  ];
  const sources = Object.fromEntries(golden.routing.specs.map((s) => [s.name, { ...s, ok: true, items: 1 }]));
  sources["Fictional Journal"] = { section: "research", ok: true, items: 2 };
  return { items, sources, groups: {} };
}
const miniReader = (settings) => ({ profileMatrix: [vec(1, 0.1, 0, 0)], staticRows: 1, facets: null, negAxes: [],
  negWeights: [], downweight: [], authors: [], settings });
const vectorOf = (_key, record) => (record?.vector ? Float32Array.from(record.vector) : null);
const now = Date.parse("2026-12-10T12:00:00Z");

test("brewDigest places, judges and describes funding and events picks", () => {
  const settings = { enabled: { ...SELECT_DEFAULTS.enabled, opportunities: true, events: true },
    minOpportunityRelevance: 0.5 };
  const out = brewDigest(miniFeed(), miniReader(settings), {}, { now, digestId: "2026-12-10", windowDays: 1,
    vectorOf, opportunityProfile: golden.profiles.us, opportunityQuery: vec(1, 0, 0, 0) });
  const by = new Map(out.picks.map((p) => [p.id, p]));
  // A fellowship from a funding source is a call in Events & Calls; the grant closing in 2 days is too late;
  // the EU-only call does not serve a US reader; the event is kept although announced ahead.
  assert.equal(by.get("k4")?.section, "events");
  assert.equal(by.get("k4").opportunity.kind, "call");
  assert.ok(!by.has("k5") && !by.has("k7"));
  assert.equal(by.get("k6")?.opportunity.kind, "event");
  assert.equal(by.get("k3").opportunity.eligibility, "Potentially eligible");
  assert.equal(by.get("k3").opportunity.amount, "Amount not stated");
  assert.equal(by.get("k1").opportunity, null);
  assert.deepEqual(out.emptyDeadlineSections, []);
  // Events off: the fellowship returns to Funding.
  const fundingOnly = brewDigest(miniFeed(), miniReader({ ...settings, enabled: { ...settings.enabled, events: false } }),
    {}, { now, digestId: "2026-12-10", windowDays: 1, vectorOf, opportunityProfile: golden.profiles.us });
  assert.equal(fundingOnly.picks.find((p) => p.id === "k4")?.section, "opportunities");
  assert.ok(!fundingOnly.picks.some((p) => p.id === "k6"));
  // No profile with Funding on: the brew stops as the app does without data/opportunities.yaml.
  assert.throws(() => brewDigest(miniFeed(), miniReader(settings), {}, { now, digestId: "2026-12-10", windowDays: 1,
    vectorOf }), /Opportunity profile not found/);
  // Sections off: no profile needed, and no deadline picks.
  const plain = brewDigest(miniFeed(), miniReader({}), {}, { now, digestId: "2026-12-10", windowDays: 1, vectorOf });
  assert.ok(plain.picks.every((p) => p.section === "research"));
  // The profile can also come with the reader's settings.
  const viaSettings = brewDigest(miniFeed(), miniReader({ ...settings, opportunityProfile: golden.profiles.us }), {},
    { now, digestId: "2026-12-10", windowDays: 1, vectorOf });
  assert.ok(viaSettings.picks.some((p) => p.section === "events"));
});

test("brewDigest reports deadline sections whose sources answered empty", () => {
  const feed = miniFeed();
  feed.sources["Fictional Society Meetings"].items = 0;
  const settings = { enabled: { ...SELECT_DEFAULTS.enabled, opportunities: true, events: true } };
  const out = brewDigest(feed, miniReader(settings), {}, { now, digestId: "2026-12-10", windowDays: 1, vectorOf,
    opportunityProfile: golden.profiles.us });
  // The career-awards source (calls) also fills Events & Calls and answered with records.
  assert.deepEqual(out.emptyDeadlineSections, []);
  for (const name of ["Fictional Career Awards", "Fictional Mobility Fellowships"]) feed.sources[name].items = 0;
  const empty = brewDigest(feed, miniReader(settings), {}, { now, digestId: "2026-12-10", windowDays: 1, vectorOf,
    opportunityProfile: golden.profiles.us });
  assert.deepEqual(empty.emptyDeadlineSections, ["events"]);
  assert.equal(feedSpecs(feed).get("Fictional Grants Office").kind, "grants_gov");
});

test("funding and events stay in the window by fetch date, even when dated ahead", () => {
  const at = Date.parse("2026-12-10T12:00:00Z");
  const item = (section) => ({ section, window_date: "2026-12-09T00:00:00Z", published_at: "2027-05-01T00:00:00Z" });
  assert.equal(windowItems([item("events"), item("research")], { now: at, days: 4 }).length, 1);
  assert.equal(DIM, 4);
});

test("the shared feed's calls, applicant regions, app-only and browser-fetched sources", () => {
  const settingsWith = (opportunities, events) => settingsOf({ enabled: { ...SELECT_DEFAULTS.enabled, opportunities, events } });
  const feed = { sources: {
    "Fictional Grants Office": { section: "opportunities", kind: "grants_gov", fetch: "browser", ok: false, items: 0 },
    "Fictional Society Meetings": { section: "events", kind: "events_rss", fetch: "snapshot", ok: true, items: 1 },
    "Fictional Installed Calls": { section: "opportunities", kind: "rss", fetch: "local", ok: true, items: 3 },
  } };
  const call = { key: "c", source: "A Fellowship Funder", section: "events", call: true,
    metadata: { record_type: "call" }, source_regions: ["us"] };
  const place = (settings, profile) => placeItem(call, readerSections(feed, settings, profile));
  assert.equal(place(settingsWith(true, true), profiles.us).section, "events");
  assert.equal(place(settingsWith(true, false), profiles.us).section, "opportunities");
  assert.equal(place(settingsWith(false, false), profiles.us), null);
  // A US-only source's call does not reach a reader in Germany; an unplaceable country sees everything.
  assert.equal(place(settingsWith(true, true), profiles.de), null);
  assert.equal(place(settingsWith(true, true), profiles.gov).section, "events");
  // The installed app's own sources are listed, never fetched or counted.
  const settings = settingsWith(true, true);
  const sections = readerSections(feed, settings, profiles.us).sections;
  assert.equal(sections.get("Fictional Installed Calls"), null);
  const out = brewDigest({ ...miniFeed(), sources: { ...miniFeed().sources, ...feed.sources } },
    miniReader({ enabled: settings.enabled }), {}, { now, digestId: "2026-12-10", windowDays: 1, vectorOf,
      opportunityProfile: golden.profiles.us });
  assert.deepEqual(out.appOnlySources, ["Fictional Installed Calls"]);
  // Browser-fetched sources: the feed's own record stands until this browser reports its fetch.
  const supply = (deadlineStats) => deadlineSupply(feed, { days: 1, settings, opportunityProfile: profiles.us, deadlineStats });
  assert.deepEqual(supply(null).failed, []);
  assert.deepEqual(supply([{ source: "Fictional Grants Office", ok: false, items: 0 }]).failed, ["opportunities"]);
  assert.equal(coverageError(feed, null, { days: 1, settings, opportunityProfile: profiles.us,
    deadlineStats: [{ source: "Fictional Grants Office", ok: false, items: 0 }] }), null);
  assert.deepEqual(supply([{ source: "Fictional Grants Office", ok: true, items: 0 }]).empty, ["opportunities"]);
  assert.equal(coverageError(feed, null, { days: 1, settings, opportunityProfile: profiles.us,
    deadlineStats: [{ source: "Fictional Grants Office", ok: true, items: 2 }] }), null);
});
