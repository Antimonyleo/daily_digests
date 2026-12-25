// The reader's own searches equal the brew's: the same requests and waits,
// the same feed-shaped records joined to the shared feed, and the same digest.
// Golden: tests/test_reader_searches.py (DAILYDIGEST_UPDATE_GOLDEN=1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  runPersonalSearches, personalRecords, mergePersonal, personalCoverageError, profileSearchTermGroups,
  canonicalizeUrl, normalizedUrl, articleDoi, parseXml, identityKeys,
} from "./searches.mjs";
import { brewDigest, catchUpWindow, localDate, poolDays } from "./digest.mjs";

const golden = JSON.parse(readFileSync(new URL("./fixtures/searches-golden.json", import.meta.url)));
const now = Date.parse(golden.now);
const specs = golden.feed.source_specs;

function f16(bits) {
  const s = bits & 0x8000 ? -1 : 1, e = (bits >> 10) & 0x1f, m = bits & 0x3ff;
  return e === 0 ? s * m * 2 ** -24 : s * (1 + m / 1024) * 2 ** (e - 15);
}
const decode = (raw) => {
  const bytes = Buffer.from(raw, "base64");
  return Float32Array.from(new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2), f16);
};

// The recorded answers, keyed as the Python test keys them.
function requestKey(url) {
  const u = new URL(url);
  const params = [...u.searchParams].filter(([k]) => !["reldate", "retmax", "per-page"].includes(k))
    .map(([k, v]) => `${k}=${k === "filter" ? v.replace(/\d{4}-\d{2}-\d{2}/g, "D") : v}`);
  return `${u.origin}${u.pathname}|${params.join("&")}`;
}

function recorded(table = golden.http) {
  const events = [], calls = new Map();
  const fetch = async (url, init) => {
    const u = new URL(url);
    events.push({ get: `${u.origin}${u.pathname}`, params: [...u.searchParams], ua: init.headers["User-Agent"] });
    const key = requestKey(url);
    const answers = table[key];
    if (!answers) return { status: 404, text: async () => "not recorded" };
    const n = calls.get(key) || 0;
    calls.set(key, n + 1);
    const answer = answers[Math.min(n, answers.length - 1)];
    if ("status" in answer) return { status: answer.status, text: async () => answer.body };
    return { status: 200, text: async () => ("text" in answer ? answer.text : JSON.stringify(answer)) };
  };
  const sleep = async (ms) => { events.push({ sleep: ms / 1000 }); };
  return { fetch, sleep, events };
}

const embedPassages = async (texts) => texts.map((text) => {
  const raw = golden.text_vectors[text];
  if (!raw) throw new Error(`no vector for ${text}`);
  return decode(raw);
});

async function searchAndMerge() {
  const http = recorded();
  const { items, stats } = await runPersonalSearches({ profile: golden.profile, specs, days: golden.days, now,
    fetch: http.fetch, sleep: http.sleep });
  const records = await personalRecords(items, { now, specs, embedPassages });
  return { http, stats, records, merged: mergePersonal(golden.feed, records) };
}

// tests/test_reader_searches.comparable_feed
function comparable(feed) {
  const bySeq = new Map(feed.items.map((it) => [it.seq, it.key]));
  return feed.items.map((item) => {
    const { vector, seq, group, external_id: _, ...rest } = item;
    const record = structuredClone(rest);
    for (const link of record.metadata.publication_versions || []) {
      link.item_id = bySeq.get(link.item_id) ?? null;
      const evidence = link.evidence;
      if ("between_item_ids" in evidence) evidence.between_item_ids = evidence.between_item_ids.map((i) => bySeq.get(i)).sort();
      if ("declared_by_item_id" in evidence) evidence.declared_by_item_id = bySeq.get(evidence.declared_by_item_id) ?? null;
    }
    if (group) record.group = feed.groups[group];
    return record;
  });
}

test("the same requests, User-Agents and waits as the brew's adapters", async () => {
  const { http, stats } = await searchAndMerge();
  assert.deepEqual(http.events, golden.expected.events);
  assert.deepEqual(Object.fromEntries(stats.map((s) => [s.source, s.ok])), golden.expected.sources);
  assert.equal(personalCoverageError(specs, stats), null);
});

test("joined to the shared feed, the records equal the feed built with every source", async () => {
  const { merged } = await searchAndMerge();
  const got = comparable(merged), want = golden.expected.items;
  assert.deepEqual(got.map((it) => it.key), want.map((it) => it.key), "pool order");
  const byKey = new Map(want.map((it) => [it.key, it]));
  for (const record of got) assert.deepEqual(record, byKey.get(record.key), record.key);
});

test("the digest over the joined feed equals the brew's", async () => {
  const { merged } = await searchAndMerge();
  const r = golden.reader;
  const reader = { profileMatrix: r.profile.slice(0, r.static_rows), staticRows: r.static_rows, facets: r.facets,
    negAxes: r.neg_axes, negWeights: r.neg_weights, downweight: r.downweight, authors: r.authors };
  const cache = new Map();
  const vectorOf = (key, record) => {
    if (!cache.has(key)) cache.set(key, golden.vectors[key] ? decode(golden.vectors[key]) : record?.vector ?? null);
    return cache.get(key);
  };
  const windowDays = catchUpWindow({ lastDigestAt: null, now });
  assert.equal(poolDays(windowDays), golden.days);
  const out = brewDigest(merged, reader, {}, { now, digestId: localDate(now), windowDays, vectorOf });
  assert.deepEqual([...out.candidates].sort(), golden.expected.pool);
  assert.deepEqual(out.picks.map((p) => p.id), golden.expected.picks);
  assert.equal(out.scored.length, Object.keys(golden.expected.scores).length);
  for (const s of out.scored) {
    const want = golden.expected.scores[s.key];
    [s.score, s.topic, s.negative, s.confidence].forEach((got, i) =>
      assert.ok(Math.abs(got - want[i]) < 1e-5, `${s.key} field ${i}: ${got} vs ${want[i]}`));
  }
});

test("every personal search failing stops the brew; the authors search alone does not count", async () => {
  const down = recorded({});
  const { stats } = await runPersonalSearches({ profile: golden.profile, specs, days: 4, now, fetch: down.fetch,
    sleep: down.sleep });
  assert.ok(stats.every((s) => !s.ok || s.source === "OpenAlex (your authors)"));
  assert.match(personalCoverageError(specs, stats), /Personalized research source coverage is degraded/);
});

test("a reader without searches leaves the feed as it is", async () => {
  assert.equal(mergePersonal(golden.feed, []), golden.feed);
  const http = recorded();
  const { items } = await runPersonalSearches({ profile: { keywords: [], authors_of_interest: [] },
    specs: specs.filter((s) => s.kind === "openalex_authors"), days: 4, now, fetch: http.fetch, sleep: http.sleep });
  assert.deepEqual(items, []);
  assert.deepEqual(http.events, []);
});

test("search terms: every core interest, canonical names, context capped", () => {
  const [core, context] = profileSearchTermGroups({ keywords: ["b", "A"], context_keywords: ["z", "y", "a"],
    canonical_facets: { C: { aliases: ["c1", "c2", "c3", "c4"] } } }, 4, { canonicalOrder: true, includeAliases: false });
  assert.deepEqual(core, ["A", "b", "C"]);
  assert.deepEqual(context, ["y"]);
  const [withAliases] = profileSearchTermGroups({ keywords: ["b"], canonical_facets: { C: { aliases: ["c1", "c2", "c3", "c4"] } } });
  assert.deepEqual(withAliases, ["b", "C", "c1", "c2", "c3"]);
});

test("addresses and identifiers read as dedupe.py reads them", () => {
  assert.equal(canonicalizeUrl("HTTPS://Example.ORG/a/b/?utm_source=x&id=2#frag"), "https://example.org/a/b/?id=2");
  assert.equal(normalizedUrl("https://www.example.org/a%20b/?b=2&a=1&utm_x=3&fbclid=9"), "https://example.org/a%20b?a=1&b=2");
  assert.equal(articleDoi("https://doi.org/10.1000/ABC(1)).") , "10.1000/abc(1)");
  assert.equal(articleDoi("https://www.nature.com/articles/s41586-026-01234-5"), "10.1038/s41586-026-01234-5");
  assert.equal(articleDoi("https://pubs.acs.org/doi/full/10.1021/acsnano.6c01234"), "10.1021/acsnano.6c01234");
  const row = { source: "PubMed (your topics)", section: "research", external_id: "123", title: "A title long enough here",
    url: "https://pubmed.ncbi.nlm.nih.gov/123/", metadata: { doi: "10.1000/x" }, published_at: Date.parse("2026-12-08T12:00:00Z") };
  // The same keys as candidate_identity_keys gives for this row.
  assert.deepEqual(identityKeys(row), ["doi:10.1000/x", "pmid:123", "url:https://pubmed.ncbi.nlm.nih.gov/123",
    "title_day:t12h:41591:a title long enough here", "title_day:t12h:41590:a title long enough here"]);
});

test("the XML reader keeps inline markup text and rejects what expat rejects", () => {
  const root = parseXml('<?xml version="1.0"?>\n<!DOCTYPE A PUBLIC "x" "y">\n<A><B k="v">x <i>y</i> z&amp;&#946;</B><C/></A>');
  assert.equal(root.tag, "A");
  assert.deepEqual(root.content.map((c) => c.tag), ["B", "C"]);
  assert.throws(() => parseXml("<A><B></A>"));
  assert.throws(() => parseXml("<A>&nbsp;</A>"));
});

test("a topic lost after retries limits only that provider, a recovered 429 does not", async () => {
  const profile = { keywords: ["alpha", "beta"] };
  const empty = { status: 200, text: async () => '{"results":[],"meta":{"count":0}}' };
  const busy = { status: 429, text: async () => "" };
  for (const refusals of [2, 3]) {
    let attempts = 0;
    const fetch = async url => new URL(url).searchParams.get("search.title_abstract_keywords") === "alpha"
      && ++attempts <= refusals ? busy : empty;
    const topics = specs.filter(s => s.kind === "openalex" && s.profile_driven);
    const { stats } = await runPersonalSearches({ profile, specs: topics, days: 4, now, fetch, sleep: async () => {} });
    assert.equal(attempts, 3);
    assert.equal(stats[0].ok, true);
    assert.equal(Boolean(stats[0].partial), refusals === 3);
    assert.equal(personalCoverageError(topics, stats), null);
  }
});

test("missing PubMed fallback and author queries leave other successful searches intact", async () => {
  const replies = structuredClone(golden.http);
  for (const key of Object.keys(replies)) {
    if (key.includes(" NOT ") || key.includes("authors|search=Lin Wei")) delete replies[key];
  }
  const { fetch, sleep } = recorded(replies);
  const { stats } = await runPersonalSearches({ profile: golden.profile, specs, days: golden.days, now, fetch, sleep });
  for (const source of ["PubMed (your topics)", "OpenAlex (your authors)"]) {
    const row = stats.find(s => s.source === source);
    assert.ok(row.ok && row.partial && row.items > 0, JSON.stringify(row));
  }
});

test("OpenAlex reports how many watched names had a unique match without storing the names in diagnostics", async () => {
  const { stats } = await searchAndMerge();
  const row = stats.find(s => s.source === "OpenAlex (your authors)");
  assert.deepEqual(row.authorChecks, { requested: 2, matched: 1 });
  assert.doesNotMatch(JSON.stringify(row), /Grace Hopper|Lin Wei/);
});

test("PubMed starts during OpenAlex, with the same provider requests, waits and ordered results", async () => {
  const { searchByProvider } = await import("./searches.mjs");
  const options = { profile: golden.profile, specs, days: golden.days, now };
  const baseline = recorded();
  const expected = await runPersonalSearches({ ...options, ...baseline });
  const http = recorded();
  const started = [];
  let resume;
  const barrier = new Promise(resolve => { resume = resolve; });
  const pending = searchByProvider({ ...options, sleep: http.sleep, fetch: async (url, init) => {
    started.push(new URL(url).hostname);
    if (started.length === 1) await barrier;
    return http.fetch(url, init);
  } });
  await new Promise(resolve => setImmediate(resolve));
  const beforeRelease = [...started];
  resume();
  assert.deepEqual(await pending, expected);
  assert.equal(beforeRelease[0], "api.openalex.org");
  assert.ok(beforeRelease.slice(1).some(host => host === "eutils.ncbi.nlm.nih.gov"));
  assert.ok(beforeRelease.slice(1).every(host => host === "eutils.ncbi.nlm.nih.gov"));
  // The complete PubMed chain finished first. Restore the recorded provider
  // order to check every parameter, User-Agent and wait against the fixture.
  const firstOpenAlex = http.events.findIndex(e => e.get?.startsWith("https://api.openalex.org/"));
  assert.deepEqual([...http.events.slice(firstOpenAlex), ...http.events.slice(0, firstOpenAlex)], golden.expected.events);
});

test("a slow ACS listing does not block the remaining searches and repairs titles before use", async () => {
  const { searchByProvider, applyAcsTitles } = await import("./searches.mjs");
  const options = { profile: golden.profile, specs, days: golden.days, now };
  const expected = await runPersonalSearches({ ...options, ...recorded() });
  const http = recorded(), listings = new Map();
  let release, started;
  const barrier = new Promise(resolve => { release = resolve; });
  const requested = new Promise(resolve => { started = resolve; });
  let ready = false;
  const pending = searchByProvider({ ...options, listings, sleep: http.sleep, fetch: async (url, init) => {
    const reply = await http.fetch(url, init);
    if (url.includes("api.crossref.org")) { started(); await barrier; }
    return reply;
  } }).then(result => { ready = true; return result; });
  await requested;
  await new Promise(resolve => setImmediate(resolve));
  const overlapped = ready;
  release();
  const result = await pending;
  assert.ok(overlapped);
  assert.equal(http.events.filter(e => e.get?.includes("api.crossref.org")).length, 1);
  assert.equal(await applyAcsTitles(result.items, listings), true);
  assert.deepEqual(result, expected);
  assert.equal(await applyAcsTitles(result.items, listings), false);
});

test("an unavailable ACS listing keeps OpenAlex titles and never repeats the failed listing per paper", async () => {
  const http = recorded();
  let attempts = 0;
  const { items, stats } = await runPersonalSearches({ profile: golden.profile, specs, days: golden.days, now,
    sleep: http.sleep, fetch: (url, init) => {
      if (!url.includes("api.crossref.org")) return http.fetch(url, init);
      attempts++;
      return Response.json({}, { status: 403 });
    } });
  assert.equal(attempts, 1);
  const papers = items.filter(item => item.metadata.doi === "10.1021/acsnano.6c01234");
  assert.ok(papers.length > 0);
  assert.ok(papers.every(item => /^DNA origami scaffolds ?for enzyme cascades$/.test(item.title)));
  assert.equal(personalCoverageError(specs, stats), null);
});

test("OpenAlex respects Retry-After and recovers the full topic list", async () => {
  const options = { profile: { keywords: ["alpha", "beta"] }, days: 4, now,
    specs: specs.filter(s => s.kind === "openalex" && s.profile_driven) };
  const success = url => Response.json({ results: [{ title: "Paper", id: url }] });
  const expected = await runPersonalSearches({ ...options, fetch: success });
  const waits = [], progress = [];
  let elapsed = 0;
  const result = await runPersonalSearches({ ...options, onRateLimit: ms => progress.push(ms),
    sleep: async ms => { waits.push(ms); elapsed += ms; },
    fetch: async url => elapsed < 37000
      ? new Response("", { status: 429, headers: { "Retry-After": "37" } }) : success(url) });
  assert.deepEqual(waits, [37000]);
  assert.deepEqual(progress, waits);
  assert.deepEqual(result, expected);
});

test("a long OpenAlex cooldown stops further requests and protects the previous digest", async () => {
  const topics = specs.filter(s => s.kind === "openalex" && s.profile_driven);
  for (const delays of [[3600], [40, 35]]) {
    let attempts = 0, elapsed = 0;
    const { stats } = await runPersonalSearches({ profile: { keywords: ["alpha", "beta"] },
      specs: topics, days: 4, now, sleep: async ms => { elapsed += ms; },
      fetch: async () => new Response("", { status: 429, headers: { "Retry-After": String(delays[attempts++]) } }) });
    assert.equal(attempts, delays.length);
    assert.equal(elapsed, delays.length === 1 ? 0 : 40000);
    assert.equal(stats[0].ok, false);
    const pubmed = { name: "PubMed", kind: "pubmed", profile_driven: true };
    assert.match(personalCoverageError([...topics, pubmed], [...stats, { source: "PubMed", ok: true }]), /OpenAlex.*429/);
  }
});

test("only matching public ACS titles can avoid the live Crossref listing", async () => {
  const topics = specs.filter(s => s.kind === "openalex" && s.profile_driven);
  const doi = "10.1021/test", title = "An ACS paper";
  const profile = { keywords: ["alpha", "beta"] };
  const day = new Date(now).toISOString().slice(0, 10);
  for (const [stamp, days, cached, expected] of [
    [day, 4, title, 0], [day, 4, "Different", 1], [day, 4, null, 1],
    ["2000-01-01", 4, title, 1], [day, 7, title, 1],
  ]) {
    let calls = 0, reads = 0;
    const { items } = await runPersonalSearches({ specs: topics, profile, now, days,
      loadAcs: async () => { reads++; return { day: stamp, titles: { [doi]: cached } }; },
      fetch: async url => {
        if (url.includes("api.crossref.org")) {
          calls++;
          return Response.json({ message: { items: [{ DOI: doi, title: ["Corrected"] }] } });
        }
        return Response.json({ results: [{ title, doi }] });
      } });
    assert.equal(calls, expected);
    assert.equal(reads, days === 4 ? 1 : 0);
    assert.equal(items[0].title, expected ? "Corrected" : title);
  }
});

test("Pages requests only the public four-day ACS listing and publishes plain titles", async () => {
  const { publicAcsTitles } = await import("./searches.mjs");
  const result = await publicAcsTitles(Date.UTC(2026, 11, 24), async url => {
    const u = new URL(url);
    assert.equal(u.origin + u.pathname, "https://api.crossref.org/prefixes/10.1021/works");
    assert.deepEqual(Object.fromEntries(u.searchParams), {
      filter: "from-pub-date:2026-12-20,until-pub-date:2026-12-24", select: "DOI,title",
      rows: "1000", sort: "published", order: "desc",
    });
    return Response.json({ message: { items: [{ DOI: "10.1021/TEST", title: ["Paper<br>title"] }] } });
  });
  assert.deepEqual(result, { day: "2026-12-24", titles: { "10.1021/test": "Paper title" } });
});

test("OpenAlex credentials are confined to that host and unavailable credentials stop publication", async () => {
  const options = { profile: { keywords: ["alpha", "beta"], authors_of_interest: ["Test Author"] }, days: 4, now,
    specs: specs.filter(s => s.kind.startsWith("openalex")), openAlexKey: "fixture-only" };
  const calls = [];
  const results = await runPersonalSearches({ ...options, fetch: async (url, init) => {
    calls.push([new URL(url).hostname, init.headers.Authorization, init.redirect]);
    return Response.json({ results: url.includes("/authors?") ? [] :
      [{ title: "Paper", id: "W1", doi: "10.1021/example" }] });
  } });
  assert.ok(calls.some(([host]) => host === "api.crossref.org"));
  for (const [host, token, redirect] of calls) {
    assert.equal(token, host === "api.openalex.org" ? "Bearer fixture-only" : undefined);
    if (token) assert.equal(redirect, "error");
  }
  assert.doesNotMatch(JSON.stringify(results), /fixture-only/);
  let attempts = 0;
  const { stats } = await runPersonalSearches({ ...options, fetch: async () => {
    attempts++;
    return new Response("fixture-only", { status: 401 });
  } });
  assert.equal(attempts, 1);
  assert.match(personalCoverageError(options.specs, stats), /OpenAlex.*key/i);
  assert.doesNotMatch(JSON.stringify(stats), /fixture-only/);
  const failed = await runPersonalSearches({ ...options, sleep: async () => {},
    fetch: async () => { throw new Error("Invalid header fixture-only"); } });
  assert.doesNotMatch(JSON.stringify(failed), /fixture-only/);
});
