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

test("personal papers are processed while funding is still in flight, then calls use the same pipeline", async () => {
  const { runReaderBrew } = await import("./worker.mjs");
  const store = openStore(memoryAdapter());
  await store.setProfile({ keywords: ["Soft matter"] });
  await store.setSettings({ opportunityProfile: profile });
  const order = [];
  const searchByProvider = async () => {
    order.push("fetch calls");
    await new Promise(resolve => setImmediate(resolve));
    order.push("received calls");
    return { items: ["call"], stats: [] };
  };
  const deps = {
    store, readerCacheKey: () => "test",
    settingsFields: () => ({ include_opportunities: true, include_events: true, top_opportunities: 5, top_events: 5 }),
    loadFeed: async ({ normalize }) => {
      // The real Brew must request unit-length rows for public comparisons.
      assert.deepEqual(normalize([3, 4]), new Float32Array([0.6, 0.8]));
      return { feed: { items: [], source_specs: [{ fetch: "browser" }] }, setPersonal() {} };
    },
    loadEmbedder: async () => ({
      embedPassages: async () => [new Float32Array([1])],
    }), buildReader: async () => { order.push("topics"); return { settings: on }; },
    funding: { searchByProvider, runFundingSearches: searchByProvider },
    searches: {
      isPersonalSource: () => true, searchByProvider: async () => { order.push("fetch papers"); return { items: ["paper"], stats: [] }; },
      personalCoverageError: () => null, mergePersonal: feed => feed,
      personalRecords: async ([item], { embedPassages }) => {
        order.push(item);
        await embedPassages([item]);
        return [];
      },
    },
  };
  const progress = stage => { if (stage === "dedupe") throw new Error("finished ingest"); };
  await assert.rejects(runReaderBrew({ now: Date.UTC(2026, 11, 15) }, progress, deps), /finished ingest/);
  assert.deepEqual(order, ["fetch calls", "fetch papers", "topics", "paper", "received calls", "call"]);
});

test("source check distinguishes unavailable funding from a successful empty search", async () => {
  const { sourceCheck } = await import("./worker.mjs");
  const rows = sourceCheck({ sources: { Journal: { ok: true, items: 3 } } },
    [{ source: "PubMed", ok: true, items: 1 }], [
      { source: "NIH Guide", ok: false, items: 0, error: "Network error" },
      { source: "Grants.gov", ok: true, items: 0 },
    ]);
  assert.deepEqual(rows.map(({ source, status, items }) => [source, status, items]), [
    ["Journal", "ok", 3], ["PubMed", "ok", 1], ["NIH Guide", "failed", 0], ["Grants.gov", "ok", 0],
  ]);
  assert.equal(rows[2].error, "Network error");
  assert.deepEqual(sourceCheck({}, [], null), []);
});

test("source check keeps partial searches, unreadable details, page limits and retained copies distinct", async () => {
  const { sourceCheck, oldestPublicUpdate } = await import("./worker.mjs");
  const earlier = "2026-12-15T12:04:00+00:00";
  const feed = { generated_at: "2026-12-16T21:00:00Z", sources: {
    Journal: { ok: true, items: 3, fetched_at: earlier, carried_forward: true },
    Meetings: { ok: true, items: 2, fetched_at: "2026-12-16T20:00:00Z" },
  } };
  const rows = sourceCheck(feed, [{ source: "PubMed", ok: true, partial: true, items: 5 }],
    ["failure", "page_budget"].map(stop_reason => ({ source: stop_reason, ok: true, items: 7,
      diagnostics: { queries: [{ query: "private", truncated: true, stop_reason }] } })));
  assert.deepEqual(rows.map(r => r.status), ["retained", "ok", "partial", "partial", "partial"]);
  assert.equal(rows[0].fetchedAt, earlier);
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  assert.equal(oldestPublicUpdate(feed), earlier);
  assert.equal(oldestPublicUpdate({ generated_at: feed.generated_at }), feed.generated_at);
});

test("old papers retain batch widths, stay cheap on repeat and come back for catch-up", async () => {
  const { keptPassageVectors, SEARCH_VECTORS } = await import("./worker.mjs");
  const store = openStore(memoryAdapter());
  const now = Date.UTC(2026, 11, 20);
  const calls = [];
  const embed = async (texts, wanted, widths) => {
    calls.push(texts);
    return texts.map(text => {
      if (wanted.has(text)) return [widths.get(text) ?? 9];
      widths.set(text, 12);
      return null;
    });
  };
  const run = (texts, wanted) => keptPassageVectors(texts, { now, store, tag: "model", embed, wanted: new Set(wanted) });
  const first = await run(["A", "B", "B"], ["B"]);
  assert.equal(first.embedded, 1);
  assert.equal(first.vectors[0], null);
  assert.deepEqual(first.vectors[1], first.vectors[2]);
  assert.equal(Object.values((await store.getValue(SEARCH_VECTORS)).entries).filter(e => e.width === 12).length, 1);
  assert.equal((await run(["B", "A"], ["B"])).embedded, 0);
  const wider = await run(["A", "B", "C"], ["A", "B", "C"]);
  assert.deepEqual(wider.vectors.map(v => v[0]), [12, 9, 9]);
  assert.deepEqual(calls, [["A", "B"], ["A", "C"]]);
});

test("only defer older research with no history or matching current text", async () => {
  const { wantedPassages } = await import("./worker.mjs");
  const old = { window: 99, section: "research" };
  const rows = [old, { ...old, window: 100 }, { ...old, key: "pin" }, { ...old, section: "events" },
    old, { ...old, window: 101 }, { ...old, section: "opportunities" }];
  const texts = ["old", "boundary", "saved", "event", "shared", "shared", "grant"];
  assert.deepEqual([...wantedPassages(texts, rows, 100, new Set(["pin"]))],
    ["boundary", "saved", "event", "shared", "grant"]);
});

test("award lookup is local, optional and specific to this Reader release", async () => {
  const { awardVectors } = await import("./worker.mjs");
  const info = { release: "current", feed: "https://example.org/assets/" };
  const missing = new Map([["match", "private text"], ["absent", "other"]]);
  const urls = [];
  const fetcher = async (url, init) => {
    urls.push(url.href);
    assert.equal(init.credentials, "omit");
    return Response.json({ release: "current", vectors: { match: [10, "vec"], unused: [5, "unused"] } });
  };
  assert.deepEqual(await awardVectors(info, missing, fetcher), new Map([["private text", [10, "vec"]]]));
  assert.deepEqual(urls, ["https://example.org/assets/award-vectors.json"]);
  assert.equal((await awardVectors({ ...info, release: "old" }, missing, fetcher)).size, 0);
  for (const fail of [() => new Response("", { status: 404 }), () => new Response("bad"), () => { throw Error("offline"); }]) {
    assert.equal((await awardVectors(info, missing, fail)).size, 0);
  }
});

test("only fixed public US award sources can populate the shared file", async () => {
  const { publicAwardSource } = await import("./funding-sources.mjs");
  const fixed = { fetch: "browser", profile_driven: false, calls: true, kind: "grants_gov" };
  assert.ok(publicAwardSource(fixed));
  assert.ok(publicAwardSource({ ...fixed, kind: "nih_guide" }));
  for (const patch of [{ profile_driven: true }, { profile_driven: undefined }, { calls: false }, { kind: "eu_funding" }]) {
    assert.ok(!publicAwardSource({ ...fixed, ...patch }));
  }
});

test("only the repaired ACS title and its final vector reach storage, including on Warm Brew", async () => {
  const { runReaderBrew, SEARCH_VECTORS } = await import("./worker.mjs");
  const searches = await import("./searches.mjs");
  const store = openStore(memoryAdapter());
  await store.setProfile({ keywords: ["Soft matter"] });
  const spec = { name: "OpenAlex", kind: "openalex", profile_driven: true };
  const now = Date.UTC(2026, 11, 22), calls = [], merged = [];
  const deps = {
    store, searches: { ...searches, mergePersonal(feed, records) { merged.push(records); return feed; } },
    readerCacheKey: () => "key", settingsFields: () => ({}),
    loadFeed: async () => ({ feed: { items: [], source_specs: [spec] }, setPersonal() {} }),
    loadEmbedder: async () => ({ embedWindow: async texts => {
      calls.push(...texts);
      return texts.map(t => [t.length]);
    } }),
    buildReader: async () => ({ settings: on }),
    fetch: async url => url.includes("api.crossref.org")
      ? Response.json({ message: { items: [{ DOI: "10.1021/test", title: ["A <i>corrected</i> title"] }] } })
      : Response.json({ results: [{ doi: "10.1021/test", title: "Uncorrected", publication_date: "2026-12-22" }] }),
  };
  const stop = stage => { if (stage === "dedupe") throw new Error("finished ingest"); };
  for (let i = 0; i < 2; i++) {
    await assert.rejects(runReaderBrew({ now }, stop, deps), /finished ingest/);
    assert.equal(merged[i][0].title, "A corrected title");
    const saved = Object.values((await store.getValue(SEARCH_VECTORS)).entries);
    assert.deepEqual(saved.map(row => row.vec[0]), ["A corrected title".length]);
  }
  assert.deepEqual(calls, ["Uncorrected", "A corrected title"]);
});

test("compare funding while Crossref is pending and cache only the final papers and awards", async () => {
  const { runReaderBrew, SEARCH_VECTORS } = await import("./worker.mjs");
  const { applyAcsTitles } = await import("./searches.mjs");
  const store = openStore(memoryAdapter());
  await store.setProfile({ keywords: ["Soft matter"] });
  await store.setSettings({ opportunityProfile: profile });
  const spec = { name: "OpenAlex", kind: "openalex", profile_driven: true };
  const paper = { title: "First title", spec: spec.name, metadata: { doi: "10.1021/abc" } };
  const calls = [], merged = [];
  let release, early, provisional, downloads = 0;
  const titles = new Promise(resolve => { release = resolve; });
  const deps = {
    store, readerCacheKey: () => "key", settingsFields: () => ({ include_opportunities: true, top_opportunities: 5 }),
    loadFeed: async () => ({ feed: { items: [], source_specs: [spec, { name: "Grant", fetch: "browser" }] }, setPersonal() {} }),
    buildReader: async () => ({ settings: on }),
    loadEmbedder: async () => ({ embedPassages: async texts => {
      calls.push(...texts);
      return texts.map(t => [t.length]);
    } }),
    awards: async () => { downloads++; return new Map(); },
    funding: {
      publicAwardSource: spec => spec?.fetch === "browser",
      searchByProvider: async () => ({ items: [{ title: "Award", spec: "Grant" }], stats: [] }),
    },
    searches: {
      isPersonalSource: s => s === spec, personalCoverageError: () => null,
      async applyAcsTitles(...args) {
        early = [...calls];
        provisional = await store.getValue(SEARCH_VECTORS);
        release(new Map([["10.1021/abc", "Corrected"]]));
        return applyAcsTitles(...args);
      },
      searchByProvider: async ({ listings }) => {
        listings.set(spec.name, titles);
        return { items: [paper], stats: [] };
      },
      personalRecords: async ([item], { embedPassages }) => {
        const [vector] = await embedPassages([item.title], [item]);
        return [{ title: item.title, vector }];
      },
      mergePersonal: (feed, [item]) => { merged.push(item.title); return feed; },
    },
  };
  const stop = stage => { if (stage === "dedupe") throw new Error("finished ingest"); };
  await assert.rejects(runReaderBrew({ now: Date.UTC(2026, 11, 23) }, stop, deps), /finished ingest/);
  assert.deepEqual(early, ["First title", "Award"]);
  assert.equal(provisional, null);
  assert.equal(downloads, 1);
  assert.deepEqual(merged, ["Corrected", "Award"]);
  const saved = Object.values((await store.getValue(SEARCH_VECTORS)).entries);
  assert.deepEqual(saved.map(row => row.vec[0]).sort(), [5, 9]);
});

test("a substitute venue listing is identified as limited even when it returns papers", async () => {
  const { sourceCheck } = await import("./worker.mjs");
  const { sourceCoverage } = await import("./app.mjs");
  const rows = sourceCheck({ sources: { Nature: { ok: true, items: 4, venue_fallback: "S137773608" } } });
  assert.equal(rows[0].status, "partial");
  assert.match(sourceCoverage(rows).details, /Nature.*RSS.*OpenAlex.*coverage/i);
});
