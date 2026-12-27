// The website's funding searches equal the brew's adapters: the same requests
// and waits, the same routed ingest rows, the same statuses and diagnostics.
// Golden: tests/test_reader_funding_sources.py (DAILYDIGEST_UPDATE_GOLDEN=1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  runFundingSearches, fundingSpecs, routeCalls, servesReader, deadlineRecordFields, statedDate, isoPrefixDate,
  plainText, pyDumps, timelex,
} from "./funding-sources.mjs";
import { pyIso } from "./searches.mjs";

const golden = JSON.parse(readFileSync(new URL("./fixtures/funding-sources-golden.json", import.meta.url)));
const now = Date.parse(golden.now);
const year = new Date(now).getUTCFullYear();

// The recorded answers, keyed as the Python test keys them.
async function requestOf(url, init) {
  const u = new URL(url);
  const base = `${init.method} ${u.origin}${u.pathname}`;
  const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
  const logged = { method: init.method, url, headers };
  let key;
  if (init.body instanceof FormData) {
    logged.parts = [];
    for (const [name, file] of init.body.entries()) logged.parts.push([name, file.name, file.type, await file.text()]);
    key = `${base}|page=${u.searchParams.get("pageNumber")}|query=${logged.parts.find(([n]) => n === "query")[3]}`;
  } else if (typeof init.body === "string") {
    logged.body = init.body;
    const payload = JSON.parse(init.body);
    key = "keyword" in payload ? `${base}|keyword=${payload.keyword}` : `${base}|opportunityId=${pyDumps(payload.opportunityId)}`;
  } else key = `${base}|query=${u.searchParams.get("query")}`;
  return { key, logged };
}

function recorded(table) {
  const events = [], calls = new Map();
  const fetch = async (url, init) => {
    const { key, logged } = await requestOf(url, init);
    events.push({ request: logged });
    const answers = table[key];
    if (!answers) throw new Error(`no recorded answer for ${key}`);
    const n = calls.get(key) || 0;
    calls.set(key, n + 1);
    const answer = answers[Math.min(n, answers.length - 1)];
    if ("error" in answer) throw new TypeError(answer.error);
    if ("status" in answer) return { status: answer.status, text: async () => answer.body };
    return { status: 200, text: async () => ("text" in answer ? answer.text : JSON.stringify(answer.json)) };
  };
  const sleep = async (ms) => { events.push({ sleep: ms / 1000 }); };
  return { fetch, sleep, events };
}

const run = (scenario, table = golden.http[scenario.http]) => {
  const http = recorded(table);
  return runFundingSearches({ profile: scenario.profile, specs: golden.specs, now, fetch: http.fetch, sleep: http.sleep,
    sections: scenario.sections, regions: scenario.regions }).then((out) => ({ ...out, events: http.events }));
};
const rows = (items) => items.map((item) => ({ ...item, published_at: pyIso(item.published_at) }));

for (const scenario of golden.scenarios) {
  test(`${scenario.name}: the brew's requests, rows and statuses`, async () => {
    const { items, stats, events } = await run(scenario);
    assert.deepEqual(events, scenario.expected.events, "requests and waits");
    assert.deepEqual(stats, scenario.expected.stats, "statuses");
    const got = rows(items), want = scenario.expected.items;
    assert.deepEqual(got.map((it) => `${it.source}|${it.external_id}`), want.map((it) => `${it.source}|${it.external_id}`));
    got.forEach((item, i) => assert.deepEqual(item, want[i], `${item.source} ${item.external_id}`));
  });
}

test("every request is a CORS simple request once the User-Agent is stripped", () => {
  for (const scenario of golden.scenarios) {
    for (const { request } of scenario.expected.events.filter((e) => e.request)) {
      assert.ok(["GET", "POST"].includes(request.method));
      const names = Object.keys(request.headers).filter((name) => name !== "user-agent");
      assert.ok(names.every((name) => name === "accept" || name === "content-type"), names.join());
      const type = request.headers["content-type"];
      assert.ok(type === undefined || type === "text/plain;charset=UTF-8", type);
      if (request.parts) assert.ok(request.parts.every(([, , kind]) => kind === "application/json"));
    }
  }
});

test("an empty answer is a healthy source; an unreadable one is a failure", async () => {
  const scenario = golden.scenarios.find((s) => s.name === "failures and empty answers");
  const { stats } = await run(scenario);
  const by = Object.fromEntries(stats.map((s) => [s.source, s]));
  assert.deepEqual([by["EU Funding & Tenders"].ok, by["EU Funding & Tenders"].items], [true, 0]);
  assert.equal(by["Grants.gov"].ok, false);
  assert.match(by["Grants.gov (fellowships and career awards)"].error, /could not read any opportunity details/);
  // Nothing answers at all: every source fails, none reports an empty success.
  const down = await run(golden.scenarios[0], {});
  assert.ok(down.stats.length && down.stats.every((s) => !s.ok && s.items === 0));
  assert.deepEqual(down.items, []);
});

test("Grants.gov dates: dateutil's fuzzy reading with two defaults", () => {
  for (const [text, want] of golden.dates) assert.equal(statedDate(text, year), want, JSON.stringify(text));
  assert.deepEqual(timelex("Sep.20.2009 4:30:21.447"), ["Sep", ".", "20", ".", "2009", " ", "4", ":", "30", ":", "21.447"]);
});

test("NIH and EU dates, and HTML to plain text", () => {
  for (const [value, want] of golden.iso_dates) assert.equal(isoPrefixDate(value), want, JSON.stringify(value));
  for (const [value, want] of golden.plain_text) assert.equal(plainText(value), want, JSON.stringify(value));
});

test("source placement, regions and call routing follow the pipeline", () => {
  const specs = golden.specs;
  const names = (opts) => fundingSpecs(specs, opts).map((s) => `${s.name}@${s.section}`);
  assert.equal(names({ sections: { opportunities: true, events: true } }).length, 6);
  assert.ok(names({ sections: { opportunities: true, events: false } }).every((n) => n.endsWith("@opportunities")));
  assert.deepEqual(names({ sections: {} }), []);
  assert.ok(servesReader(["international"], new Set(["de"])) && servesReader([], new Set(["de"])));
  assert.ok(servesReader(["US"], null) && !servesReader(["us"], ["de", "eu"]) && servesReader(["eu"], ["de", "eu"]));
  const item = { section: "opportunities", metadata: { opportunity_type: "Travel support" } };
  assert.deepEqual(routeCalls({}, [item], { eventsOn: true })[0], { section: "events",
    metadata: { opportunity_type: "Travel support", record_type: "call" } });
  assert.equal(routeCalls({ calls: true }, [{ section: "events", metadata: { record_type: "event" } }])[0].metadata.record_type, "event");
  assert.deepEqual(deadlineRecordFields({ section: "events", metadata: { record_type: "call" } }, { applicant_regions: ["us"] }),
    { call: true, source_regions: ["us"] });
  assert.deepEqual(deadlineRecordFields({ section: "research", metadata: {} }, { applicant_regions: ["us"] }), {});
});

test("request bodies are written as Python's json.dumps writes them", () => {
  assert.equal(pyDumps({ rows: 25, keyword: "café \u2028\"x\"", oppStatuses: "a|b" }),
    "{\"rows\": 25, \"keyword\": \"caf\\u00e9 \\u2028\\\"x\\\"\", \"oppStatuses\": \"a|b\"}");
});

test("browser funding overlaps independent hosts, keeping each host's search order and all outputs", async () => {
  const { searchByProvider } = await import("./funding-sources.mjs");
  for (const scenario of golden.scenarios) {
    const http = recorded(golden.http[scenario.http]);
    const pending = new Map();
    let peak = 0;
    const result = await searchByProvider({ profile: scenario.profile, specs: golden.specs, now, sleep: http.sleep,
      sections: scenario.sections, regions: scenario.regions, fetch: async (url, init) => {
        const host = new URL(url).host;
        const active = pending.get(host) || 0;
        assert.ok(active < (url.endsWith("/fetchOpportunity") ? 3 : 1));
        pending.set(host, active + 1);
        peak = Math.max(peak, pending.size);
        try { return await http.fetch(url, init); } finally {
          if (pending.get(host) === 1) pending.delete(host);
          else pending.set(host, pending.get(host) - 1);
        }
      } });
    assert.deepEqual(result.stats, scenario.expected.stats);
    assert.deepEqual(rows(result.items), scenario.expected.items);
    const byHost = (events) => Object.groupBy(events.filter(e => e.request), e => new URL(e.request.url).host);
    assert.deepEqual(byHost(http.events), byHost(scenario.expected.events));
    if (Object.keys(byHost(http.events)).length > 1) assert.ok(peak > 1);
  }
});

test("a grant found by topic and by award shares its verified detail only within this brew", async () => {
  const specs = golden.specs.filter(spec => spec.kind === "grants_gov");
  let reads = 0;
  const fetch = async url => {
    const data = url.endsWith("/search2") ? { oppHits: [{ id: "42", title: "Research award" }] }
      : { opportunityNumber: "award-42", synopsis: { synopsisDesc: "Revision " + ++reads } };
    return { status: 200, text: async () => JSON.stringify({ data, errorcode: 0 }) };
  };
  for (const revision of [1, 2]) {
    const { items } = await runFundingSearches({ profile: golden.scenarios[0].profile, specs, now, fetch });
    assert.deepEqual(items.map(i => i.section), ["opportunities", "events"]);
    assert.deepEqual(items.map(i => i.abstract), Array(2).fill("Revision " + revision));
    assert.equal(reads, revision);
  }
});

test("Grants.gov details overlap within a bound and restore hit order, extensions and partial failures", async () => {
  const spec = { ...golden.specs.find(s => s.kind === "grants_gov"), profile_driven: false, query: "physics" };
  const ids = Array.from({ length: 8 }, (_, i) => String(i + 1));
  const hits = ids.map(id => ({ id, title: "Award " + id, closeDate: "2000-01-01" }));
  const deadline = new Date(now + 30 * 86400000).toISOString().slice(0, 10);
  const started = [], finished = [];
  let firstPendingAtFourth = false;
  let pending = 0, peak = 0;
  const fetch = async (url, init) => {
    const id = JSON.parse(init.body).opportunityId;
    if (!id) return Response.json({ data: { oppHits: hits } });
    started.push(id);
    if (id === "4") firstPendingAtFourth = !finished.includes("1");
    peak = Math.max(peak, ++pending);
    if (id === "1") await new Promise(resolve => setImmediate(resolve));
    pending--;
    finished.push(id);
    if (id === "2") return new Response("", { status: 404 });
    return Response.json({ data: { opportunityNumber: "number-" + id,
      synopsis: { responseDate: deadline, applicantTypes: [{ description: "University " + id }] } } });
  };
  const { items, stats } = await runFundingSearches({ specs: [spec], now, fetch });
  assert.deepEqual(started, ids);
  assert.ok(firstPendingAtFourth, "a free slot can start the next detail while the first is slow");
  assert.ok(peak > 1 && peak <= 3);
  assert.notEqual(finished[0], "1");
  assert.deepEqual(items.map(i => [i.external_id, i.metadata.deadline, i.metadata.eligibility]),
    ids.filter(id => id !== "2").map(id => ["number-" + id, deadline, "University " + id]));
  assert.match(stats[0].diagnostics.queries[0].failure, /^1 of 8 details unreadable/);
});

test("a Grants.gov 429 retries the same id and slows subsequent groups for this brew", async () => {
  const spec = { ...golden.specs.find(s => s.kind === "grants_gov"), profile_driven: false, query: "physics" };
  const hits = Array.from({ length: 7 }, (_, i) => ({ id: i + 1, title: "Award " + i }));
  const waits = [];
  let throttled = false, active = 0, laterPeak = 0;
  const fetch = async (url, init) => {
    const id = JSON.parse(init.body).opportunityId;
    if (!id) return Response.json({ data: { oppHits: hits } });
    if (id === 1 && !throttled) {
      throttled = true;
      return new Response("", { status: 429 });
    }
    active++;
    if (id > 3) laterPeak = Math.max(laterPeak, active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return Response.json({ data: { opportunityNumber: String(id) } });
  };
  const { items } = await runFundingSearches({ specs: [spec], now, fetch, sleep: async ms => waits.push(ms) });
  assert.deepEqual(items.map(i => i.external_id), hits.map(h => String(h.id)));
  assert.deepEqual(waits, [2000]);
  assert.equal(laterPeak, 1);
});

test("Grants.gov excludes a stale forecast without a current round but keeps extensions and unknown years", async () => {
  const spec = { ...golden.specs.find(s => s.kind === "grants_gov"), profile_driven: false, query: "physics" };
  const forecasts = {
    old: { fiscalYear: "2024", lastUpdatedDate: "Nov 20, 2023" },
    extended: { fiscalYear: "2024", lastUpdatedDate: "Nov 20, 2023", estApplicationResponseDate: "Jan 15, 2027" },
    recent: { fiscalYear: 2025, lastUpdatedDate: "Dec 10, 2026" },
    current: { fiscalYear: "2026", lastUpdatedDate: "Nov 20, 2023" }, unknown: {},
    posted: { fiscalYear: "2024", lastUpdatedDate: "Nov 20, 2023" },
  };
  const ids = Object.keys(forecasts);
  const fetch = async (url, init) => {
    const id = JSON.parse(init.body).opportunityId;
    if (!id) return Response.json({ data: { oppHits: ids.map(id => ({ id, title: id, oppStatus: id === "posted" ? "posted" : "forecasted" })) } });
    return Response.json({ data: { opportunityNumber: id, forecast: forecasts[id] } });
  };
  const { items } = await runFundingSearches({ specs: [spec], now: Date.parse("2026-12-17T12:00Z"), fetch });
  assert.deepEqual(items.map(i => i.external_id), ids.slice(1));
});

test("Grants.gov skips completed rounds with multiple old dates, preserving rolling and extended calls", async () => {
  const spec = { ...golden.specs.find(s => s.kind === "grants_gov"), profile_driven: false, query: "climate" };
  const dates = "Letters due July 26, 2011. Full applications due October 3, 2011 or November 2, 2011.";
  const rows = {
    past: {}, extended: { responseDate: "Jan 15, 2027" },
    rolling: { responseDateDesc: dates + " Now accepting rolling applications." },
    later: { responseDateDesc: dates + " Reopened until 2027-02-10." },
    recent: { lastUpdatedDate: "Dec 10, 2026" }, unclear: { responseDateDesc: "Contact the program office." },
  };
  const fetch = async (url, init) => {
    const id = JSON.parse(init.body).opportunityId;
    if (!id) return Response.json({ data: { oppHits: Object.keys(rows).map(id => ({ id, title: "Example FY 2012" })) } });
    return Response.json({ data: { opportunityNumber: id, synopsis: {
      postingDate: "Jul 06, 2011", responseDateDesc: dates, ...rows[id] } } });
  };
  const { items } = await runFundingSearches({ specs: [spec], now: Date.parse("2026-12-17T12:00Z"), fetch });
  assert.deepEqual(items.map(i => i.external_id), Object.keys(rows).slice(1));
});

const eu = { name: "Horizon", kind: "eu_funding", section: "opportunities", profile_driven: false, fetch: "browser" };
const msca = { ...eu, name: "MSCA", section: "events", condition: "msca_fellowships", calls: true };
const euRows = [
  { metadata: { identifier: ["HORIZON-PF-1"], title: ["Fellowship"], startDate: ["2026-12-25"],
    deadlineDate: ["2026-12-24", "2027-02-05"] } },
  { metadata: { identifier: ["HORIZON-2"], title: ["Research project"], deadlineDate: ["2026-12-24"] } },
];
const portal = async () => new Response(JSON.stringify({ totalResults: euRows.length, results: euRows }));
const collected = Date.parse("2026-12-24T23:00:00Z"), brewTime = Date.parse("2026-12-25T01:00:00Z");

test("public EU listings reuse the original filters across midnight and preserve collection time and call routing", async () => {
  const { publicEuListing } = await import("./funding-sources.mjs");
  for (const [spec, key] of [[eu, "horizon"], [msca, "msca"]]) {
    const snapshot = await publicEuListing(key, portal, collected);
    const options = { specs: [spec], now: brewTime, sections: { opportunities: true, events: false } };
    const live = await runFundingSearches({ ...options, fetch: portal });
    const requested = [];
    const result = await runFundingSearches({ ...options, loadEu: async name => { requested.push(name); return snapshot; } });
    assert.deepEqual(requested, [key]);
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].metadata.deadline, "2027-02-05");
    assert.equal(result.items[0].metadata.status, "open");
    assert.equal(result.items[0].section, "opportunities");
    live.items[0].metadata.verified_at = pyIso(collected);
    live.stats[0].fetchedAt = new Date(collected).toISOString();
    assert.deepEqual(result, live);
  }
});

test("incomplete, stale, wrong or unavailable EU listings use the original portal and preserve failures", async () => {
  const { publicEuListing } = await import("./funding-sources.mjs");
  const listing = await publicEuListing("msca", portal, collected);
  const options = { now: brewTime, specs: [msca], fetch: portal, sleep: async () => {} };
  const live = await runFundingSearches(options);
  for (const value of [null, { ...listing, results: [] }, { ...listing, key: "horizon" },
    { ...listing, results: [euRows[0], euRows[0]] }, { ...listing, results: [euRows[0], { metadata: {} }] },
    { ...listing, collected: brewTime - 2 * 86400000 - 1 }, { ...listing, collected: brewTime + 1000 }]) {
    assert.deepEqual(await runFundingSearches({ ...options, loadEu: async () => value }), live);
  }
  const kept = await runFundingSearches({ ...options, loadEu: async () => ({ ...listing, collected: brewTime - 47 * 3600000 }),
    fetch: () => assert.fail("a listing under 48 hours old needs no request") });
  assert.equal(kept.items.length, live.items.length);
  const down = await runFundingSearches({ ...options, loadEu: async () => { throw Error("offline"); },
    fetch: async () => new Response("", { status: 504 }) });
  assert.equal(down.stats[0].ok, false);
  assert.deepEqual(down.items, []);
  await assert.rejects(publicEuListing("msca", async () => new Response(JSON.stringify({ totalResults: 9, results: [] })), collected));
});

test("a brew retries a quick EU failure but not a slow one, and the build retries both", async (t) => {
  const { publicEuListing } = await import("./funding-sources.mjs");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: brewTime });
  let calls = 0, ms = 0;
  const failing = async () => { calls++; t.mock.timers.tick(ms); return new Response("", { status: 504 }); };
  const brew = (specs = [msca]) => runFundingSearches({ specs, now: brewTime, fetch: failing, sleep: async () => {} });
  assert.equal((await brew()).stats[0].ok, false);
  assert.equal(calls, 3);
  calls = 0; ms = 30000;
  assert.equal((await brew()).stats[0].ok, false);
  assert.equal(calls, 1);
  // A second EU search does not wait for the same outage, and the next brew asks again.
  calls = 0;
  assert.deepEqual((await brew([eu, msca])).stats.map((s) => s.ok), [false, false]);
  assert.equal(calls, 1);
  await brew([eu, msca]);
  assert.equal(calls, 2);
  calls = 0; ms = 0;
  await brew([eu, msca]);
  assert.equal(calls, 6);
  calls = 0; ms = 30000;
  const build = assert.rejects(publicEuListing("msca", failing, collected), /504/);
  for (let i = 0; i < 40; i++) { await new Promise(setImmediate); t.mock.timers.tick(1000); }
  await build;
  assert.equal(calls, 3);
});

test("a brew skips the portal the latest build found down, for at most twelve hours", async () => {
  const hour = 3600000;
  const brew = (marker) => {
    let calls = 0;
    return runFundingSearches({ specs: [msca], now: brewTime, sleep: async () => {}, loadEu: async () => marker,
      fetch: async (...args) => { calls++; return portal(...args); } }).then((r) => [calls, r.stats[0].ok, r.stats[0].error]);
  };
  const [calls, ok, error] = await brew({ key: "msca", down: brewTime - 11 * hour });
  assert.deepEqual([calls, ok], [0, false]);
  assert.match(error, /did not answer the latest site build/);
  // An old, future, wrong or unreadable marker leaves the live search in place.
  for (const marker of [{ key: "msca", down: brewTime - 13 * hour }, { key: "msca", down: brewTime + hour },
    { key: "horizon", down: brewTime }, { key: "msca", down: true }]) {
    assert.deepEqual((await brew(marker)).slice(0, 2), [1, true], JSON.stringify(marker));
  }
});

test("a repeated EU page cannot replace missing opportunities, and custom programmes stay live", async () => {
  const { publicEuListing } = await import("./funding-sources.mjs");
  const duplicate = async () => new Response(JSON.stringify({ totalResults: 2, results: [euRows[0], euRows[0]] }));
  await assert.rejects(publicEuListing("horizon", duplicate, collected), /Incomplete/);
  let loaded = false;
  const custom = await runFundingSearches({ specs: [{ ...eu, query: "custom" }], now: brewTime, fetch: portal,
    loadEu: () => { loaded = true; } });
  assert.equal(loaded, false);
  assert.equal(custom.items.length, 1);
});

test("Horizon builds overlap at most two known pages and preserve portal order", async () => {
  const { publicEuListing } = await import("./funding-sources.mjs");
  const pages = [];
  const finished = [];
  let active = 0, peak = 0;
  const listing = await publicEuListing("horizon", async url => {
    const page = Number(new URL(url).searchParams.get("pageNumber"));
    pages.push(page);
    peak = Math.max(peak, ++active);
    if (page === 2) await new Promise(resolve => setTimeout(resolve, 10));
    finished.push(page);
    active--;
    const results = Array.from({ length: page === 4 ? 1 : 100 }, (_, i) => ({ metadata: { identifier: [String((page - 1) * 100 + i)] } }));
    return Response.json({ totalResults: 301, results });
  });
  assert.equal(peak, 2);
  assert.deepEqual(pages, [1, 2, 3, 4]);
  assert.deepEqual(finished, [1, 3, 4, 2]);
  assert.deepEqual(listing.results.map(r => r.metadata.identifier[0]), Array.from({ length: 301 }, (_, i) => String(i)));
});
