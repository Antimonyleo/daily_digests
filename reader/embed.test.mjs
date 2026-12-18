import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildReader, createReaderEmbedder, normalizeDoi, QUERY_PREFIX, readerCacheKey, readerSettings,
  resolvePaperExamples } from "./embed.mjs";

const golden = JSON.parse(readFileSync(new URL("./fixtures/embed-golden.json", import.meta.url)));

function close(got, want, label, tol = 1e-6) {
  assert.equal(got.length, want.length, `${label}: rows`);
  got.forEach((row, i) => {
    assert.equal(row.length, want[i].length, `${label}: width of row ${i}`);
    row.forEach((x, d) => assert.ok(Math.abs(x - want[i][d]) <= tol, `${label}[${i}][${d}]: ${x} vs ${want[i][d]}`));
  });
}

// The brew's fake embedder, replayed: each text's stored query vector.
function fakeQueries(calls) {
  return async (texts) => {
    calls.push(texts);
    return texts.map((t) => {
      assert.ok(Object.hasOwn(golden.vectors, t), `the brew never embedded ${JSON.stringify(t)}`);
      return Float32Array.from(golden.vectors[t]);
    });
  };
}

golden.cases.forEach((c, n) => {
  test(`builds reader ${n} like the brew`, async () => {
    const calls = [];
    const reader = await buildReader(c.profile, { embedQueries: fakeQueries(calls), paperTitles: golden.titles });
    const want = c.reader;
    assert.ok(calls.length <= 1, "one embedding call per profile");
    if (calls.length) assert.equal(new Set(calls[0]).size, calls[0].length, "each text embedded once");
    close(reader.profileMatrix, want.profileMatrix, "profileMatrix");
    assert.equal(reader.staticRows, want.staticRows);
    close(reader.facets.matrix, want.facets.matrix, "facets");
    assert.deepEqual(reader.facets.labels, want.facets.labels);
    assert.deepEqual(reader.facets.priorities, want.facets.priorities);
    close(reader.negAxes, want.negAxes, "negAxes");
    assert.deepEqual(reader.negWeights, want.negWeights);
    assert.deepEqual(reader.downweight, want.downweight);
    assert.deepEqual(reader.authors, want.authors);
    assert.deepEqual(reader.settings, golden.settings[0].js);
  });
});

test("maps Settings fields like the brew", () => {
  for (const { raw, js } of golden.settings) assert.deepEqual(readerSettings(raw), js);
});

test("resolves DOI examples like the store", () => {
  assert.equal(normalizeDoi("https://doi.org/10.1000/ABC(1))."), "10.1000/abc(1)");
  assert.equal(normalizeDoi("doi: 10.1000/x"), "10.1000/x");
  assert.equal(normalizeDoi("https://example.org/10.1000/x"), null);
  assert.equal(normalizeDoi("see 10.1000/x"), null);
  assert.deepEqual(resolvePaperExamples(["A", "A", "12345"]), { examples: ["A", "A", "12345"], missing: [] });
  assert.deepEqual(resolvePaperExamples(["10.1000/a", "10.1000/b", "T"], { "10.1000/a": "T" }),
    { examples: ["T"], missing: ["10.1000/b"] });
});

test("the embedder prefixes queries, not passages, and returns unit float32 rows", async () => {
  const seen = [];
  const engine = { cacheBackend: "browser-onnx",
    async embed(texts) { seen.push(texts); return texts.map((t) => [t.length, 1, 0]); } };
  const embedder = createReaderEmbedder(engine);
  const [q] = await embedder.embedQueries(["enzymes"]);
  const [p] = await embedder.embedPassages(["enzymes"]);
  assert.deepEqual(seen, [[`${QUERY_PREFIX}enzymes`], ["enzymes"]]);
  for (const v of [q, p]) {
    assert.ok(v instanceof Float32Array);
    assert.ok(Math.abs(Math.hypot(...v) - 1) < 1e-6);
  }
  assert.deepEqual(await embedder.embedQueries([]), []);
  assert.equal(seen.length, 2, "no model call for nothing");
  const gpu = createReaderEmbedder({ ...engine, cacheBackend: "browser-onnx-unfused-v1" });
  assert.notEqual(embedder.signature, gpu.signature);
});

test("the cache key changes only with what the reader object is built from", async () => {
  const base = golden.cases[1].profile;
  const key = (profile, options = {}) => readerCacheKey(profile, { paperTitles: golden.titles, ...options });
  const k = await key(base);
  assert.match(k, /^[0-9a-f]{64}$/);
  assert.equal(await key(structuredClone(base)), k);
  assert.equal(await key({ ...base, keywords: [...base.keywords, "   "] }), k);
  assert.equal(await key(base, { settings: { top_ai: 4, top_world: 3 } }),
    await key(base, { settings: { top_world: 3, top_ai: 4 } }));
  const changed = [
    { ...base, keywords: [...base.keywords, "biocatalysis"] },
    { ...base, bio: "I build enzymes." },
    { ...base, context_keywords: [] },
    { ...base, negative_interests: { ...base.negative_interests, sports: 1 } },
    { ...base, topic_priorities: { "enzyme engineering": 1 } },
    { ...base, downweight: [] },
    { ...base, authors_of_interest: ["Ada Byron"] },
    { ...base, seed_works: [] },
  ];
  for (const profile of changed) assert.notEqual(await key(profile), k);
  assert.notEqual(await key(base, { paperTitles: {} }), k);
  assert.notEqual(await key(base, { settings: { top_research: 5 } }), k);
  assert.notEqual(await key(base, { signature: "other model" }), k);
});

test("normalizing a shared row keeps the original bytes and float32 rounding", async () => {
  const { unitFloat32 } = await import("./embed.mjs");
  const matrix = new Float32Array([8, 0.075, -1.003, 7.25, 0]);
  const original = matrix.slice();
  const row = matrix.subarray(1, 4);
  const norm = Math.fround(Math.sqrt(row.reduce((n, x) => n + x * x, 0)));
  assert.deepEqual(unitFloat32(row), row.map(x => x / norm));
  assert.deepEqual(unitFloat32([0, 0]), new Float32Array(2));
  assert.deepEqual(matrix, original);
});
