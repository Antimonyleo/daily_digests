// The reader's store: brewDigest's history from it, brews saved atomically,
// the old site's desk imported as the app read it, and backups.
// Fixtures: reader/fixtures/store-import.json (tests/test_reader_store.py) and
// reader/fixtures/digest-golden.json (tests/test_reader_digest.py).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { openStore, memoryAdapter, facetHistory } from "./store.mjs";
import { importOldSnapshot, rowsDatabase, identityKeys, parseSimpleYaml, parseEnv, decodeOldSnapshot, OLD_SNAPSHOT_FORMAT,
  oldVectorModel, readOldTables } from "./import-old.mjs";
import { exportBackup, restoreBackup, exportForApp, appDatabaseStatements, APP_SCHEMA, sqlDateTime } from "./backup.mjs";
import { brewDigest, catchUpWindow, localDate } from "./digest.mjs";
import { DEADLINE_SECTIONS } from "./select.mjs";

const DAY = 86400000;
const fixture = JSON.parse(readFileSync(new URL("./fixtures/store-import.json", import.meta.url)));
const golden = JSON.parse(readFileSync(new URL("./fixtures/digest-golden.json", import.meta.url)));
const now = Date.parse(fixture.now);
const expected = fixture.expected;

const b64 = (text) => Buffer.from(text).toString("base64");
const oldSnapshot = (extra = {}, files = {}) => JSON.stringify({ format: OLD_SNAPSHOT_FORMAT, files: Object.fromEntries(
  Object.entries({ ...fixture.files, "data/digest.db": "SQLite format 3", ...files }).map(([n, t]) => [n, b64(t)])), ...extra });
const options = { openDatabase: () => rowsDatabase(fixture.tables), feedItems: fixture.feed_items, now,
  vectorModels: [fixture.vector_model] };

async function imported() {
  const store = openStore(memoryAdapter());
  const report = await importOldSnapshot(store, oldSnapshot(), options);
  return { store, report };
}

// ---- Old-site import against what the app read ------------------------------------

test("the old site's vector model name is the one its database used", async () => {
  assert.equal(await oldVectorModel(), fixture.vector_model);
});

test("identity keys match dedupe.candidate_identity_keys for every stored paper", async () => {
  const { itemKey } = await import("./import-old.mjs");
  for (const row of fixture.tables.items) {
    const key = await itemKey(row.source, row.external_id);
    assert.deepEqual(identityKeys(row, JSON.parse(row.metadata_json)), expected.identity[key], row.external_id);
  }
});

test("imported ratings are the brew's: values, grades, reasons, times, order and what they teach", async () => {
  const { store, report } = await imported();
  const history = await store.history({ now, digestId: fixture.digest_id });
  assert.equal(history.votes.length, Object.keys(expected.votes).length);
  const approximate = [];
  for (const vote of history.votes) {
    const want = expected.votes[vote.key];
    assert.ok(want, vote.key);
    assert.equal(vote.value, want.value);
    assert.equal(vote.grade, want.grade);
    assert.deepEqual(vote.reasons, want.reasons, vote.key);
    assert.equal(vote.at, Date.parse(want.at));
    assert.equal(vote.seq, want.seq);
    assert.equal(vote.record.source, want.record.source);
    assert.deepEqual(vote.record.identity, want.record.identity);
    if (vote.record.bucket !== want.record.bucket || vote.record.facts.ctype !== want.record.facts.ctype) {
      approximate.push(vote.key);
    }
  }
  // Every kind of source the brew used was recovered (from the digest's saved
  // features, the feed, or the section); content types fell back correctly here.
  assert.deepEqual(approximate, []);
  assert.ok(report.approximate > 0);
  // Newest first; latestVotes keeps the first it meets.
  for (let i = 1; i < history.votes.length; i++) assert.ok(history.votes[i - 1].at >= history.votes[i].at);
});

test("a reason chip from the old vote_reasons.json fills in where the database had none", async () => {
  const { store } = await imported();
  const history = await store.history({ now, digestId: fixture.digest_id });
  // world-8 has reasons in the database; those win over the file.
  assert.deepEqual(history.votes.find((v) => v.key === "44f4ee4e4296a929dc06").reasons, ["promotional"]);
});

test("shown papers match store.exclude_previously_shown and near_dup's lookbacks", async () => {
  const { store } = await imported();
  const { shown } = await store.history({ now, digestId: fixture.digest_id });
  const keys = (days) => [...new Set(shown.filter((s) => s.digestId !== fixture.digest_id && s.at >= now - days * DAY)
    .map((s) => s.key))].sort();
  const hidden = [...new Set(shown.filter((s) => s.digestId !== fixture.digest_id && s.at >= now - 30 * DAY
    && !DEADLINE_SECTIONS.has(s.section)).map((s) => s.key))].sort();
  assert.deepEqual(hidden, expected.hidden_as_shown);
  // Near-duplicate lookbacks (near_dup._recently_shown_rows) leave out e-mailed
  // digests; the reader has one list of shown papers, so a paper only e-mailed
  // also counts there. Only imported desks can hold e-mailed digests.
  const emailOnly = new Set((await store.dump()).shown.filter((s) => s.kind === "email").map((s) => s.key));
  for (const s of (await store.dump()).shown) if (s.kind !== "email") emailOnly.delete(s.key);
  const notEmailed = (list) => list.filter((k) => !emailOnly.has(k) || expected.recent_shown["14"].includes(k));
  assert.deepEqual(notEmailed(keys(7)), expected.recent_shown["7"]);
  assert.deepEqual(notEmailed(keys(14)), expected.recent_shown["14"]);
  assert.deepEqual(keys(7).filter((k) => !expected.recent_shown["7"].includes(k)), [...emailOnly]);
  for (const s of shown) assert.deepEqual(s.identity, expected.identity[s.key]);
});

test("known papers, topic coverage dates, Saved and tracked deadlines", async () => {
  const { store } = await imported();
  const history = await store.history({ now, digestId: fixture.digest_id });
  assert.deepEqual(history.known.map((k) => [k.key, k.identity]), expected.known);
  assert.deepEqual(Object.fromEntries(history.facetHistory),
    Object.fromEntries(Object.entries(expected.facet_history).map(([k, v]) => [k, Date.parse(v)])));
  const dump = await store.dump();
  assert.deepEqual(dump.saved.map((s) => s.key).sort(), expected.saved);
  assert.deepEqual(dump.interested.map((s) => s.key).sort(), expected.interested);
  for (const [id, picks] of Object.entries(expected.digests)) {
    assert.deepEqual((await store.digest(id)).picks.map((p) => [p.key, p.label]), picks);
  }
});

test("pins: the brew's next pass, except a paper this device holds only partly until the feed lists it", async () => {
  const { store, report } = await imported();
  const pins = (h) => h.carryover.filter((p) => p.pinnedDigestId !== fixture.digest_id).map((p) => p.item.key);
  let history = await store.history({ now, digestId: fixture.digest_id });
  assert.deepEqual([...pins(history), ...report.partialPins.filter((k) => !pins(history).includes(k)
    && expected.carryover.includes(k))], expected.carryover);
  assert.ok(report.partialPins.length);
  // Today's feed lists the pinned paper again: its exact record replaces the rebuilt one.
  const key = expected.carryover[0];
  const feedRecord = { ...fixture.feed_items[0], key, title: "from the feed", vector: [0, 1] };
  assert.equal(await store.refreshRecords([feedRecord]), 1);
  history = await store.history({ now, digestId: fixture.digest_id });
  assert.deepEqual(pins(history), expected.carryover);
  assert.equal(history.carryover.find((p) => p.item.key === key).item.title, "from the feed");
  assert.equal(history.carryover.find((p) => p.item.key === key).item.vector, undefined);
});

test("vectors come over when the old site computed them with the feed's model for the current text", async () => {
  const { store, report } = await imported();
  const vectors = await store.personalVectors();
  assert.deepEqual(vectors.map(([k]) => k).sort(), expected.vectors);
  for (const [, vec] of vectors) {
    assert.ok(vec instanceof Float32Array && vec.length === 384);
    assert.ok(Math.abs(Math.hypot(...vec) - 1) < 1e-5);
  }
  const missing = await store.missingVectors({ now });
  assert.equal(missing.length, report.needsEmbedding);
  assert.ok(missing.every((m) => typeof m.text === "string" && m.text));
  assert.ok(!missing.some((m) => expected.vectors.includes(m.key)));
});

test("profile, interface preferences, settings and credentials", async () => {
  const { store, report } = await imported();
  assert.deepEqual(await store.getProfile(), expected.profile);
  assert.equal(report.profile, "read");
  assert.deepEqual(await store.getUiPrefs(), { theme: "dark", density: "compact" });
  const settings = await store.getSettings();
  assert.equal(settings.enabled.world, false);
  assert.equal(settings.top.research, 9);
  assert.equal(settings.minTopicRelevance, 0.7);
  assert.equal(settings.timeZone, "Europe/Berlin");
  assert.deepEqual(settings.llm, { backend: "api", model: "gpt-4o-mini" });
  assert.ok(!JSON.stringify(settings).includes("sk-test"));
  assert.deepEqual(await store.getSecrets(), { LLM_API_KEY: "sk-test-not-real", ZOTERO_API_KEY: "zot-test" });
  // Papers the reader never rated, saved, tracked, pinned or saw stay behind.
  assert.equal(report.counts.items, fixture.tables.items.length - 2);
});

test("profile YAML reads as PyYAML reads yaml.safe_dump", () => {
  // Either the same value as PyYAML, or a refusal (the import then keeps the
  // text for review); never a different value. Real profiles always read.
  let refused = 0;
  fixture.yaml_cases.forEach(([text, value], n) => {
    let parsed;
    try { parsed = parseSimpleYaml(text); } catch (error) {
      assert.ok(n >= 2, `the profile must read: ${error.message}`);
      refused += 1;
      return;
    }
    assert.deepEqual(parsed, value, text);
  });
  assert.ok(refused <= fixture.yaml_cases.length / 4, `refused ${refused}`);
  assert.throws(() => parseSimpleYaml("a: &x 1\nb: *x\n"));
  assert.throws(() => parseSimpleYaml("a: |\n  block\n"));
  assert.throws(() => parseSimpleYaml("when: 2026-12-10\n"));
});

test(".env as the old site wrote it", () => {
  assert.deepEqual(parseEnv('A="x \\"y\\""\nB=plain # note\n# c\nexport D=\'q\'\n'), { A: 'x "y"', B: "plain", D: "q" });
});

test("the old snapshot is checked, and refused into a reader that has its own data", async () => {
  assert.throws(() => decodeOldSnapshot(JSON.stringify({ format: "dailydigest-browser-v9", files: {} })), /Unsupported/);
  assert.throws(() => decodeOldSnapshot(JSON.stringify({ format: OLD_SNAPSHOT_FORMAT, files: { "../x": "AA==" } })), /invalid private path/);
  assert.throws(() => decodeOldSnapshot(JSON.stringify({ format: OLD_SNAPSHOT_FORMAT, files: { "data/digest.db": "***" } })), /invalid encoded/);
  const { store } = await imported();
  await assert.rejects(importOldSnapshot(store, oldSnapshot(), options), (e) => e.code === "reader-not-empty");
  const before = await store.counts();
  await store.vote({ key: "new", source: "S", section: "research", identity: [] }, { value: 1, grade: 70, at: now });
  const report = await importOldSnapshot(store, oldSnapshot(), { ...options, replace: true });
  assert.equal(report.replaced, true);
  const recovery = await store.getValue("recovery");
  assert.equal(recovery.stores.votes.length, before.votes + 1);
  assert.equal((await store.counts()).votes, before.votes);
});

test("a snapshot exported without credentials keeps this reader's own keys", async () => {
  const store = openStore(memoryAdapter());
  await store.setSecret("LLM_API_KEY", "mine");
  const env = 'LLM_BACKEND="api"\nZOTERO_API_KEY="zot-test"\n';
  await importOldSnapshot(store, oldSnapshot({ credentialsIncluded: false, omittedCredentialKeys: ["LLM_API_KEY"] },
    { ".env": env }), { ...options, replace: true });
  assert.deepEqual(await store.getSecrets(), { LLM_API_KEY: "mine", ZOTERO_API_KEY: "zot-test" });
});

// ---- brewDigest from the store ----------------------------------------------------

test("brewDigest from the store's history picks what the brew picked", async () => {
  const scenario = golden.scenarios.find((s) => s.gap === 1);
  const h = scenario.history;
  const byKey = new Map(golden.feed.items.map((it) => [it.key, it]));
  const store = openStore(memoryAdapter());
  // Rate in storage order, as the brew stored them.
  for (const vote of [...h.votes].sort((a, b) => a.seq - b.seq || Date.parse(a.at) - Date.parse(b.at))) {
    await store.vote({ key: vote.key, ...vote.record, section: "research" },
      { value: vote.value, grade: vote.grade, at: Date.parse(vote.at) });
    for (const reason of vote.reasons) await store.addReason(vote.key, reason);
  }
  const at = Date.parse(h.last);
  await store.recordDigest({ digestId: h.digest_id, now: at, result: { picks: h.shown.map((s) => ({ id: s.key,
    section: s.section, item: byKey.get(s.key) ?? { key: s.key, section: s.section, identity: s.identity } })),
    consumedPins: [] } });
  for (const k of h.known) await store.setKnown({ key: k.key, identity: k.identity, section: "research" }, true);
  for (const key of h.pinned) await store.pin(byKey.get(key), { digestId: h.digest_id, at });
  const nowGolden = Date.parse(golden.now);
  const history = await store.history({ now: nowGolden, digestId: localDate(nowGolden) });
  const f16 = (bits) => { const s = bits & 0x8000 ? -1 : 1, e = (bits >> 10) & 0x1f, m = bits & 0x3ff;
    return e === 0 ? s * m * 2 ** -24 : s * (1 + m / 1024) * 2 ** (e - 15); };
  const vectorOf = (key) => {
    const raw = golden.vectors[key];
    if (!raw) return null;
    const bytes = Buffer.from(raw, "base64");
    return Float32Array.from(new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2), f16);
  };
  const r = scenario.reader;
  const reader = { profileMatrix: r.profile.slice(0, r.static_rows), staticRows: r.static_rows, facets: r.facets,
    negAxes: r.neg_axes, negWeights: r.neg_weights, downweight: r.downweight, authors: r.authors };
  const windowDays = catchUpWindow({ lastDigestAt: at, now: nowGolden });
  const out = brewDigest(golden.feed, reader, history, { now: nowGolden, digestId: localDate(nowGolden), windowDays, vectorOf });
  assert.deepEqual([...out.candidates].sort(), scenario.expected.pool);
  assert.deepEqual(out.picks.map((p) => p.id), scenario.expected.picks);
  assert.deepEqual(out.consumedPins, h.pinned);

  // Saving that brew: labels per section, shown, pins used up, all at once.
  const digest = await store.recordDigest({ digestId: localDate(nowGolden), now: nowGolden, result: out, mode: "full",
    windowDays, vectorOf });
  assert.equal(digest.picks.length, out.picks.length);
  const counters = {};
  for (const p of digest.picks) {
    counters[p.section] = (counters[p.section] || 0) + 1;
    assert.equal(p.label, `${{ research: "R", industry: "I", ai: "A", regulatory: "G", world: "W" }[p.section]}${counters[p.section]}`);
  }
  assert.deepEqual((await store.history({ now: nowGolden + DAY })).carryover, []);
  const vectors = new Map(await store.personalVectors());
  for (const p of out.picks) assert.ok(vectors.has(p.id), "shown papers keep their vector");
});

// ---- Ratings and brews --------------------------------------------------------------

test("ratings: latest wins, a like clears reasons, clearing keeps the log", async () => {
  const store = openStore(memoryAdapter());
  const item = { key: "k1", source: "Nature", section: "research", bucket: "published_journal", facts: { ctype: "research" },
    identity: ["doi:10.1/x"], vector: [0, 5] };
  await store.vote(item, { value: -1, grade: 10, at: 1000, vec: new Float32Array(384).fill(0.1) });
  assert.equal(await store.addReason("k1", "off_topic"), true);
  assert.equal(await store.addReason("k1", "not_a_reason"), false);
  let h = await store.history({ now: 2000 });
  assert.deepEqual(h.votes[0].reasons, ["off_topic"]);
  assert.deepEqual(h.votes[0].record, { source: "Nature", bucket: "published_journal", facts: { ctype: "research" },
    identity: ["doi:10.1/x"] });
  assert.equal((await store.getItem("k1")).record.vector, undefined, "a feed vector pointer is not kept");
  await store.vote(item, { value: 1, grade: 100, at: 1500 });
  assert.equal(await store.addReason("k1", "off_topic"), false);
  h = await store.history({ now: 2000 });
  assert.equal(h.votes.length, 1);
  assert.deepEqual([h.votes[0].value, h.votes[0].reasons], [1, []]);
  assert.equal(await store.clearVote("k1", { at: 1600 }), true);
  assert.equal((await store.history({ now: 2000 })).votes.length, 0);
  assert.deepEqual((await store.dump()).voteLog.map((e) => e.value), [-1, 1, 0]);
  assert.equal((await store.personalVectors()).length, 1);
});

test("a same-day rebrew replaces the slate, keeps the digest's date and what the reader viewed", async () => {
  const store = openStore(memoryAdapter());
  const item = (key) => ({ key, section: "research", identity: [`url:${key}`] });
  const pick = (key, facet) => ({ id: key, section: "research", item: item(key), score: 0.8,
    attribution: { primary: facet, primaryScore: 0.9 }, feature: { topic: 0.8 } });
  await store.pin(item("p"), { digestId: "2026-12-09", at: 0 });
  await store.recordDigest({ digestId: "d", now: 1000, result: { picks: [pick("a", "Topic A"), pick("b", "")], consumedPins: [] } });
  assert.equal(await store.markViewed("d", ["a"]), 1);
  await store.recordDigest({ digestId: "d", now: 5000, result: { picks: [pick("c", "Topic C")], consumedPins: ["p"] } });
  const d = await store.digest("d");
  assert.equal(d.createdAt, 1000);
  assert.deepEqual(d.picks.map((p) => [p.key, p.label]), [["c", "R1"]]);
  const { shown, carryover } = await store.history({ now: 6000, digestId: "e" });
  assert.deepEqual(shown.map((s) => [s.key, s.at]).sort(), [["a", 1000], ["c", 1000]]);
  assert.deepEqual(carryover, []);
  // Facet coverage counts the latest run's viewed confident research picks.
  await store.markViewed("d");
  assert.deepEqual([...facetHistory(await store.digests(), { now: 6000, digestId: "e" })], [["topic c", 1000]]);
  assert.deepEqual([...facetHistory(await store.digests(), { now: 6000, digestId: "d" })], []);
});

test("a failed save leaves nothing half-written", async () => {
  const store = openStore(memoryAdapter());
  await store.pin({ key: "p", section: "research", identity: [] }, { digestId: "x" });
  const before = await store.dump();
  await assert.rejects(store.recordDigest({ digestId: "d", now: 1, result: { picks: [{ id: "a", section: "research",
    item: { key: "a" } }], consumedPins: ["p"] }, vectorOf: () => { throw new Error("boom"); } }), /boom/);
  assert.deepEqual(await store.dump(), before);
});

// ---- Backups -------------------------------------------------------------------------

test("backup and restore round-trip, without keys unless asked", async () => {
  const { store } = await imported();
  const backup = await exportBackup(store, { now });
  assert.ok(!backup.text.includes("sk-test-not-real"));
  assert.deepEqual(JSON.parse(backup.text).omittedCredentialKeys.sort(), ["LLM_API_KEY", "ZOTERO_API_KEY"]);
  const other = openStore(memoryAdapter());
  await other.setSecret("LLM_API_KEY", "theirs");
  const result = await restoreBackup(other, backup.text, { now });
  assert.equal(result.kind, "backup");
  const [a, b] = [await store.dump(), await other.dump()];
  for (const name of Object.keys(a)) if (name !== "secrets") assert.deepEqual(b[name], a[name], name);
  assert.deepEqual(await other.getSecrets(), { LLM_API_KEY: "theirs" });
  const withKeys = await exportBackup(store, { includeCredentials: true, now, compress: true });
  assert.equal(withKeys.bytes[0], 0x1f);
  const third = openStore(memoryAdapter());
  await restoreBackup(third, withKeys.bytes, { now });
  assert.deepEqual(await third.getSecrets(), await store.getSecrets());
});

test("restore refuses what it cannot vouch for", async () => {
  const store = openStore(memoryAdapter());
  const body = (extra) => JSON.stringify({ format: "dailydigest-reader-v1", schemaVersion: 1, stores: {}, ...extra });
  await assert.rejects(restoreBackup(store, "not json"), /not a DailyDigest backup/);
  await assert.rejects(restoreBackup(store, JSON.stringify({ format: "something-else" })), /Unsupported/);
  await assert.rejects(restoreBackup(store, JSON.stringify({ format: "dailydigest-reader-v2", schemaVersion: 2, stores: {} })), /newer version/);
  await assert.rejects(restoreBackup(store, body({ stores: { mystery: [] } })), /unknown data/);
  await assert.rejects(restoreBackup(store, body({ stores: { votes: [{ key: "a", value: 5 }] } })), /rating/);
  await assert.rejects(restoreBackup(store, body({ stores: { vectors: [{ key: "a", vec: { $f32: "AAAA" } }] } })), /wrong size/);
  await assert.rejects(restoreBackup(store, body({ stores: { kv: [{ name: "recovery", value: {} }] } })), /local-only/);
  await assert.rejects(restoreBackup(store, "x".repeat(128 * 1024 * 1024 + 1)), /limit/);
  assert.equal((await store.counts()).votes, 0);
});

test("a backup file the old site exported restores through the import", async () => {
  const store = openStore(memoryAdapter());
  const result = await restoreBackup(store, oldSnapshot({ credentialsIncluded: false }), { ...options });
  assert.equal(result.kind, "old-site");
  assert.equal((await store.counts()).votes, Object.keys(expected.votes).length);
});

// ---- Bring over to the app --------------------------------------------------------------

test("bring over: the app's schema, every rating and the files the app reads", async () => {
  const { store } = await imported();
  let statements;
  const { snapshot, report } = await exportForApp(store, { createDatabase: async (s) => { statements = s; return new Uint8Array([7]); } });
  const files = JSON.parse(snapshot).files;
  assert.equal(JSON.parse(snapshot).format, OLD_SNAPSHOT_FORMAT);
  assert.deepEqual(Object.keys(files).sort(), ["data/digest.db", "data/opportunities.yaml", "data/profile.yaml", "data/ui_prefs.json"]);
  assert.ok(!snapshot.includes(b64(fixture.files[".env"])), ".env stays the app's own");
  assert.deepEqual(statements.slice(0, APP_SCHEMA.length).map(([sql]) => sql), APP_SCHEMA);
  const votes = statements.filter(([sql]) => sql.startsWith("INSERT INTO votes"));
  assert.equal(votes.length, Object.keys(expected.votes).length);
  assert.equal(report.missingExternalId, 0);
  assert.equal(sqlDateTime(Date.parse("2026-12-09T12:00:00Z")), "2026-12-09 12:00:00.000000");
  // A paper rated from the feed without its own id still goes over, under a reader id.
  const fresh = openStore(memoryAdapter());
  await fresh.vote({ key: "abc", source: "S", section: "research", title: "T", identity: [] }, { value: 1, at: 0 });
  assert.equal(appDatabaseStatements(await fresh.dump()).report.missingExternalId, 1);
});

test("readOldTables asks only for the tables an old database has", () => {
  const tables = readOldTables(rowsDatabase({ items: [], votes: [] }));
  assert.deepEqual(tables.items, []);
  assert.deepEqual(tables.impressions, []);
});
