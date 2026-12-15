// Calendar files and tracked deadlines against the app's own output
// (reader/fixtures/deadlines-golden.json, written by tests/test_reader_store.py).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { calendarFile, trackedDate, trackedViews, comingDeadlines, friendlySpan, daysUntil, countdownText, countdownSoon,
  icsText } from "./ics.mjs";
import { openStore, memoryAdapter } from "./store.mjs";

const golden = JSON.parse(readFileSync(new URL("./fixtures/deadlines-golden.json", import.meta.url)));
const now = Date.parse(golden.now);
const byExternal = new Map(golden.items.map((it) => [it.record.key, it]));
const keyOf = (id) => golden.id_to_key[String(id)];
// The app's view rows name the paper by its id and link its calendar route; the reader's by key.
const asReader = (view) => {
  const { id, calendar_url: calendar, ...rest } = view;
  void calendar;
  return { ...rest, key: keyOf(id) };
};
// opportunityDisplay as the app computed it (stream C ports the function itself).
const facts = new Map(golden.items.filter((it) => it.facts).map((it) => [JSON.stringify(it.record.metadata), it.facts]));
const display = (metadata) => facts.get(JSON.stringify(metadata));
const entries = golden.items.map((it) => ({ key: it.record.key, at: Date.parse(it.at), record: it.record }));

test("calendar files are byte for byte the app's", () => {
  for (const c of golden.calendars) {
    const item = golden.items.find((it) => it.id === c.id);
    if (c.error) {
      assert.throws(() => calendarFile(item.record, item.facts, { now, id: c.id }), new RegExp(c.error), c.key);
      continue;
    }
    const file = calendarFile(item.record, item.facts, { now, id: c.id });
    assert.equal(file.text, c.text, c.key);
    assert.equal(`attachment; filename="${file.filename}"`, c.disposition);
    assert.equal(file.type, "text/calendar");
  }
  const reader = calendarFile(golden.items[1].record, golden.items[1].facts, { now });
  assert.match(reader.text, new RegExp(`UID:dailydigest-${golden.items[1].record.key}@localhost\r\n`));
  assert.equal(icsText(null), "");
});

test("tracked dates and event spans read as the app reads them", () => {
  for (const it of golden.items.filter((x) => x.facts)) {
    for (const [today, want] of Object.entries(it.tracked_date)) {
      assert.deepEqual(trackedDate(it.facts, it.facts.kind === "event", it.record.metadata, today), want, `${it.record.key} ${today}`);
    }
    assert.deepEqual([friendlySpan(it.facts.event_dates, null), friendlySpan(it.facts.event_dates, "2026-12-10")], it.spans);
  }
  for (const [text, want] of Object.entries(golden.spans)) {
    assert.deepEqual([friendlySpan(text, null), friendlySpan(text, "2026-12-10")], want, text);
  }
});

test("Tracked deadlines and Coming deadlines list what the app lists", () => {
  const onPage = new Set([byExternal.get(keyOf(golden.items[1].id))?.record.key]);
  for (const [today, want] of Object.entries(golden.views)) {
    assert.deepEqual(trackedViews(entries, { display, today }), want.tracked.map(asReader), today);
    for (const [name, limit] of [["coming", 6], ["coming_two", 2]]) {
      const got = comingDeadlines(entries, { display, today, limit, onPage });
      assert.deepEqual(got, { ...want[name], rows: want[name].rows.map(asReader) }, `${today} ${name}`);
    }
  }
});

test("the store lists tracked papers oldest mark first, and Stop tracking keeps the paper", async () => {
  const store = openStore(memoryAdapter());
  for (const e of [...entries].reverse()) await store.setInterested({ key: e.key, ...e.record }, true, { at: e.at });
  const listed = await store.trackedItems();
  assert.deepEqual(listed.map((e) => e.key), entries.map((e) => e.key));
  assert.deepEqual(trackedViews(listed, { display, today: "2026-12-10" }), golden.views["2026-12-10"].tracked.map(asReader));
  await store.setInterested(entries[0].key, false);
  assert.equal((await store.trackedItems()).length, entries.length - 1);
  assert.ok(await store.getItem(entries[0].key));
  await store.setKnown(entries[1].key, true);
  assert.deepEqual((await store.dump()).known.map((k) => k.key), [entries[1].key]);
  await store.setKnown(entries[1].key, false);
  assert.deepEqual((await store.dump()).known, []);
});

test("countdowns follow templates/_countdown.js.j2", () => {
  const today = new Date(2026, 11, 10, 15, 0);
  assert.deepEqual(["2026-12-09", "2026-12-10", "2026-12-11", "2026-12-20", "2027-01-10", "2027-06-01"]
    .map((iso) => countdownText(daysUntil(iso, today))),
  [" · passed", " · today", " · tomorrow", " · in 10 days", " · in 4 weeks", " · in 6 months"]);
  assert.deepEqual([-1, 0, 14, 15].map(countdownSoon), [false, true, true, false]);
});
