import { test } from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { loadFeed, needsCatchup, float16, decodeVectors, DIMENSION } from "./feed.mjs";

const DAY = 86400000;
const now = Date.parse("2026-12-10T15:00:00Z");
const hex = async (bytes) => Buffer.from(await webcrypto.subtle.digest("SHA-256", bytes)).toString("hex");

function f16bits(x) { // enough for test values: exact halves
  const buf = new DataView(new ArrayBuffer(4)); buf.setFloat32(0, x);
  const b = buf.getUint32(0), sign = (b >>> 16) & 0x8000, exp = ((b >>> 23) & 0xff) - 127 + 15, frac = (b >>> 13) & 0x3ff;
  return x === 0 ? 0 : sign | (exp << 10) | frac;
}
async function manifestFor(rows, name) {
  const bits = new Uint16Array(rows.length * DIMENSION);
  rows.forEach((value, r) => { for (let i = 0; i < DIMENSION; i++) bits[r * DIMENSION + i] = f16bits(i === r ? value : 0); });
  const bytes = bits.buffer;
  const sha256 = await hex(bytes);
  return { bytes, manifest: { version: 1, public_only: true, signature: "sig", backend: "browser-onnx", dimension: DIMENSION,
    dtype: "float16-le", hashes: rows.map((_, i) => String(i).repeat(64).slice(0, 64)), bytes: bytes.byteLength, sha256,
    file: `public-embeddings-${name}.f16` } };
}

async function site({ tamper = false } = {}) {
  const a = await manifestFor([1, 0.5], "a"), b = await manifestFor([0.25], "b");
  const main = { version: 1, public_only: true, generated_at: "g", main_from: new Date(now - 6 * DAY).toISOString(),
    catchup_items: 1, vectors: [a.manifest.sha256, b.manifest.sha256],
    items: [{ key: "k1", vector: [0, 1] }, { key: "k2", vector: [0, 0] }] };
  const older = { version: 1, public_only: true, generated_at: "g", main_from: main.main_from,
    items: [{ key: "k3", vector: [1, 0] }] };
  const files = { "reader-feed.json": main, "reader-feed-catchup.json": older,
    "public-embeddings.json": a.manifest, "public-catchup-embeddings.json": b.manifest,
    [a.manifest.file]: tamper ? new Uint8Array(a.bytes.byteLength).buffer : a.bytes, [b.manifest.file]: b.bytes };
  const asked = [];
  const fetcher = async (url, init) => {
    assert.equal(init.credentials, "omit");
    const name = String(url).split("/").pop();
    asked.push(name);
    const body = files[name];
    if (!body) return { ok: false, status: 404 };
    return { ok: true, text: async () => JSON.stringify(body), arrayBuffer: async () => body };
  };
  return { fetcher, asked, main, older, files };
}

test("a short gap reads only the recent file and its vectors", async () => {
  const { fetcher, asked } = await site();
  const { feed, vectorOf } = await loadFeed({ base: "https://x.example/assets/", now, days: 4, signature: "sig",
    fetcher, crypto: webcrypto });
  assert.deepEqual(feed.items.map((it) => it.key), ["k1", "k2"]);
  assert.ok(!asked.includes("reader-feed-catchup.json") && !asked.includes("public-embeddings-b.f16"));
  assert.equal(vectorOf("k1", feed.items[0])[1], 0.5);
  assert.equal(vectorOf("k2", feed.items[1])[0], 1);
});

test("a long gap adds the older file and the vectors it points at", async () => {
  const { fetcher } = await site();
  const { feed, vectorOf } = await loadFeed({ base: "https://x.example/assets/", now, days: 9, fetcher, crypto: webcrypto });
  assert.deepEqual(feed.items.map((it) => it.key), ["k1", "k2", "k3"]);
  assert.equal(vectorOf("k3", feed.items[2])[0], 0.25);
});

test("a stored record's vector reference from an older build is never trusted", async () => {
  const { fetcher } = await site();
  const { vectorOf, setPersonal } = await loadFeed({ base: "https://x.example/assets/", now, days: 4, fetcher, crypto: webcrypto });
  assert.equal(vectorOf("old", { key: "old", vector: [0, 1] }), null);
  const own = new Float32Array(DIMENSION).fill(0.1);
  setPersonal([["old", own]]);
  assert.equal(vectorOf("old", { key: "old", vector: [0, 1] }), own);
});

test("corrupt vectors and a mismatched model are refused", async () => {
  const { fetcher } = await site({ tamper: true });
  await assert.rejects(loadFeed({ base: "https://x.example/assets/", now, days: 4, fetcher, crypto: webcrypto }), /checksum/);
  const good = await site();
  await assert.rejects(loadFeed({ base: "https://x.example/assets/", now, days: 4, signature: "other",
    fetcher: good.fetcher, crypto: webcrypto }), /another model/);
});

test("half precision decodes as the build wrote it", () => {
  assert.equal(float16(0x3c00), 1);
  assert.equal(float16(0xb800), -0.5);
  assert.equal(float16(0x0001), 2 ** -24);
  assert.ok(Number.isNaN(float16(0x7e00)));
  assert.equal(needsCatchup({ catchup_items: 0, main_from: "2026-12-04T15:00:00Z" }, { now, days: 14 }), false);
  assert.equal(needsCatchup({ catchup_items: 5, main_from: "2026-12-04T15:00:00Z" }, { now, days: 6 }), false);
  assert.equal(needsCatchup({ catchup_items: 5, main_from: "2026-12-04T15:00:00Z" }, { now, days: 7 }), true);
});

test("format errors are caught before decoding", async () => {
  await assert.rejects(decodeVectors({ version: 2 }, new ArrayBuffer(0)), /format/);
});

test("public vectors are normalized for ranking after f16 decoding, including catch-up", async () => {
  const { unitFloat32 } = await import("./embed.mjs");
  const { fetcher } = await site();
  const { vectorOf } = await loadFeed({ base: "https://x.example/assets/", now, days: 9,
    fetcher, crypto: webcrypto, normalize: unitFloat32 });
  assert.equal(vectorOf("k1")[1], 1);
  assert.equal(vectorOf("k3")[0], 1);
});

test("an expired source cannot supply picks or inflate coverage in either feed file", async () => {
  const { fetcher, main, older } = await site();
  const stale = new Date(now - 2 * DAY - 1).toISOString();
  main.sources = {
    Index: { ok: true, section: "research", items: 2, fetched_at: stale, by_days: { english: [1, 2] } },
    Journal: { ok: true, section: "research", items: 1, fetched_at: new Date(now - 2 * DAY).toISOString() },
  };
  main.distinct_research = [2, 3];
  Object.assign(main.items[0], { source: "Listed journal", spec: "Index" });
  main.items[1].source = "Journal";
  older.items[0].source = "Index";
  const { feed, vectorOf } = await loadFeed({ base: "https://x.example/", now, days: 9, fetcher, crypto: webcrypto });
  assert.deepEqual(feed.items.map(it => it.key), ["k2"]);
  assert.equal(vectorOf("k3"), null);
  assert.equal(feed.sources.Index.ok, false);
  assert.equal(feed.sources.Index.expired, true);
  assert.equal(feed.sources.Index.by_days, undefined);
  assert.deepEqual(feed.distinct_research, [1, 1]);
  assert.equal(feed.sources.Journal.ok, true);
});

test("recent vectors follow original item order across expired sources and use no full manifests", async () => {
  const { fetcher, asked, main, files } = await site();
  const pack = await manifestFor([0.5, 1], "recent");
  const ordered = new Uint16Array(pack.bytes);
  ordered.fill(0);
  ordered[1] = f16bits(0.5);
  ordered[DIMENSION] = f16bits(1);
  pack.manifest.sha256 = await hex(pack.bytes);
  delete pack.manifest.hashes;
  main.recent_vectors = pack.manifest;
  files[pack.manifest.file] = pack.bytes;
  main.sources = { Index: { ok: true, fetched_at: new Date(now - 3 * DAY).toISOString() } };
  main.items[0].source = "Index";
  const load = days => loadFeed({ base: "https://x.example/", now, days, fetcher, crypto: webcrypto });
  const recent = await load(4);
  assert.deepEqual(asked, ["reader-feed.json", pack.manifest.file]);
  assert.equal(recent.vectorOf("k1"), null);
  assert.equal(recent.vectorOf("k2")[0], 1);
  asked.length = 0;
  const older = await load(9);
  assert.ok(!asked.includes(pack.manifest.file));
  assert.equal(older.vectorOf("k3")[0], 0.25);
  assert.equal(older.vectorOf("k2")[0], 1);
  files[pack.manifest.file] = new ArrayBuffer(pack.bytes.byteLength);
  assert.equal((await load(4)).vectorOf("k2")[0], 1);
});
