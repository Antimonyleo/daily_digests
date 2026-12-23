import test from "node:test";
import assert from "node:assert/strict";
import { parallelBatches } from "./model.mjs";

test("CPU workers keep the exact length-sorted groups of four, including ties and the short final group", async () => {
  const texts = Array.from({ length: 91 }, (_, i) => String(i).padStart(2, "0") + "😀".repeat(i % 11));
  const batches = [];
  const encode = async (part) => {
    for (let i = 0; i < part.length; i += 4) batches.push(part.slice(i, i + 4));
    return part.map(t => [t]);
  };
  const out = await parallelBatches(texts, [encode, encode, encode]);
  assert.deepEqual(out, texts.map(t => [t]));
  const sorted = texts.toSorted((a,b) => [...a].length - [...b].length);
  const expected = [];
  for (let i = 0; i < sorted.length; i += 4) expected.push(sorted.slice(i, i + 4));
  assert.deepEqual(batches.sort(), expected.sort());
});

test("blocked helper retries only its batches, and a primary failure stops the brew", async () => {
  const texts = Array.from({ length: 12 }, (_, i) => String(i).padStart(2, "0"));
  const calls = [];
  const encode = async part => { calls.push(part); return part; };
  const blocked = async () => { throw new Error("no worker"); };
  assert.deepEqual(await parallelBatches(texts, [encode, blocked, encode]), texts);
  assert.deepEqual(calls, [texts.slice(0,4), texts.slice(8), texts.slice(4,8)]);
  await assert.rejects(parallelBatches(texts, [blocked, encode]), /no worker/);
});

test("long paper abstracts can run in parallel even below 48 records", async () => {
  const { largePassageBatch } = await import("./model.mjs");
  assert.ok(largePassageBatch(Array(16).fill("a".repeat(1200))));
  assert.ok(!largePassageBatch(Array(8).fill("a".repeat(2000))));
  assert.ok(largePassageBatch(Array(47).fill("a".repeat(1800))));
  assert.ok(largePassageBatch(Array(100).fill("A short EU call")));
  assert.ok(!largePassageBatch(["one topic", "another topic"]));
  assert.ok(!largePassageBatch(Array(30).fill("short")));
});

test("long batches are balanced without changing ONNX batch companions", async () => {
  const sizes = [50, 60, 70, 80, 1900, 2000];
  const texts = sizes.flatMap(n => Array.from({ length: 4 }, (_, i) => String(i).padEnd(n, "x")));
  const loads = [];
  const encode = async part => { loads.push(part.reduce((n, t) => n + t.length, 0)); return part; };
  assert.deepEqual(await parallelBatches(texts, [encode, encode, encode]), texts);
  assert.ok(Math.max(...loads) <= 4 * 2000);
});

test("a helper reuses its worker between passage sets and recovers from a blocked worker", async () => {
  const { createHelper } = await import("./model.mjs");
  let loads = 0;
  const helper = createHelper({}, () => {
    loads++;
    return {
      postMessage({ texts }) {
        if (texts[0] === "fail") this.onerror(new Error("blocked"));
        else { this.onmessage({ data: { progress: texts.length } }); this.onmessage({ data: { vectors: texts } }); }
      },
      terminate() {},
    };
  });
  const updates = [];
  assert.deepEqual(await helper(["a"], p => updates.push(p)), ["a"]);
  assert.deepEqual(await helper(["b", "c"], p => updates.push(p)), ["b", "c"]);
  assert.deepEqual(updates, [1, 2]);
  assert.equal(loads, 1);
  await assert.rejects(helper(["fail"], () => {}), /blocked/);
  assert.deepEqual(await helper(["again"], () => {}), ["again"]);
  assert.equal(loads, 2);
});

test("CPU model copies stay within the browser's reported memory and core limits", async () => {
  const { cpuWorkerCount } = await import("./model.mjs");
  const count = (hardwareConcurrency, deviceMemory) => cpuWorkerCount({ hardwareConcurrency, deviceMemory });
  assert.equal(count(12, undefined), 1);
  assert.equal(count(undefined, 16), 1);
  assert.equal(count(2, 8), 1);
  assert.equal(count(8, 4), 1);
  assert.equal(count(4, 8), 2);
  assert.equal(count(8, 8), 2);
  assert.equal(count(12, 8), 2);
  assert.equal(count(8, 16), 3);
  assert.equal(count(12, 32), 5);
});

test("CPU inference leaves the Brew worker free even on a one-model device", async () => {
  const { cpuEncoder } = await import("./model.mjs");
  let models = 0;
  const progress = [];
  const encode = cpuEncoder(1, () => {
    models++;
    return async (texts, report) => { report({ phase: "encoding", completed: texts.length, total: texts.length }); return texts; };
  }, () => assert.fail("Brew thread cannot run synchronous WASM during search"), p => progress.push(p.completed));
  assert.deepEqual(await encode(["topic"]), ["topic"]);
  const papers = Array.from({ length: 49 }, (_, i) => String(i));
  assert.deepEqual(await encode(papers), papers);
  assert.equal(models, 1);
  assert.deepEqual(progress, [1, 49]);
});

test("a blocked primary worker falls back locally without retrying worker creation for each search", async () => {
  const { cpuEncoder } = await import("./model.mjs");
  let attempts = 0;
  const encode = cpuEncoder(3, () => async () => { attempts++; throw new Error("worker blocked"); },
    async texts => texts, () => {});
  assert.deepEqual(await encode(["topic"]), ["topic"]);
  const papers = Array.from({ length: 53 }, (_, i) => String(i));
  assert.deepEqual(await encode(papers), papers);
  assert.equal(attempts, 1);
});

test("a medium search starts only as many models as batches and reports the combined count", async () => {
  const { cpuEncoder } = await import("./model.mjs");
  const sizes = [], counts = [];
  const encode = cpuEncoder(5, () => async (rows, report) => {
    sizes.push(rows.length);
    report({ completed: rows.length });
    return rows;
  }, () => assert.fail("unexpected fallback"), p => counts.push([p.completed, p.total]));
  const texts = Array.from({ length: 13 }, (_, i) => String(i).padEnd(1300, "x"));
  assert.deepEqual(await encode(texts), texts);
  assert.deepEqual(sizes.sort(), [1, 4, 4, 4]);
  assert.deepEqual(counts.at(-1), [13, 13]);
});

test("threaded inference shares two models on capable desktops and keeps the old fallback", async () => {
  const { cpuPlan } = await import("./model.mjs");
  const big = { hardwareConcurrency: 12, deviceMemory: 32 };
  assert.deepEqual(cpuPlan(big, true), { workers: 2, threads: 3 });
  assert.deepEqual(cpuPlan(big, false), { workers: 5, threads: 1 });
  assert.deepEqual(cpuPlan({ hardwareConcurrency: 8, deviceMemory: 8 }, true), { workers: 2, threads: 2 });
  assert.deepEqual(cpuPlan({ hardwareConcurrency: 4, deviceMemory: 8 }, true), { workers: 2, threads: 1 });
  assert.deepEqual(cpuPlan({ hardwareConcurrency: 12 }, true), { workers: 1, threads: 1 });
  assert.deepEqual(cpuPlan({ ...big, userAgentData: { mobile: true } }, true), { workers: 5, threads: 1 });
});

test("windowed inference keeps the original batch width even when its longest paper is out of range", async () => {
  const { windowBatches } = await import("./model.mjs");
  const texts = ["long", "a", "bb", "ccc", "x".repeat(600), "restored"];
  const wanted = new Set(["a", "bb", "restored"]);
  const calls = [];
  const widths = new Map([["restored", 29]]);
  const batches = await windowBatches(texts, wanted, widths, async rows => {
    calls.push(rows);
    return rows.map(text => text.length + 2);
  });
  assert.deepEqual(calls.flat(), ["a", "bb", "ccc", "long", texts[4]]);
  assert.deepEqual(batches, [{ texts: ["a"], width: 6 }, { texts: ["bb"], width: 6 }, { texts: ["restored"], width: 29 }]);
  assert.equal(widths.get("long"), 6);
  assert.equal(widths.get(texts[4]), 512);
});

test("blocked helpers serialize padded retries and keep later ordinary calls usable", async () => {
  const { cpuEncoder } = await import("./model.mjs");
  let busy = false;
  const encode = cpuEncoder(2, () => async () => { throw new Error("blocked"); }, async (texts, width) => {
    assert.equal(busy, false);
    busy = true;
    await new Promise(resolve => setImmediate(resolve));
    busy = false;
    return texts.map(text => [text, width]);
  });
  assert.deepEqual(await Promise.all([encode.batch(0, { texts: ["a"], width: 11 }),
    encode.batch(1, { texts: ["b"], width: 20 })]), [[["a", 11]], [["b", 20]]]);
  assert.deepEqual(await encode(["c"]), [["c", undefined]]);
});

test("public award vectors keep the original batch width and skip unverified padding", async () => {
  const { takeAwardVectors } = await import("./model.mjs");
  const values = n => btoa(String.fromCharCode(...new Uint8Array(new Float32Array(384).fill(n).buffer)));
  const packed = [101, values(1), values(2)];
  const cache = new Map([["short", packed], ["long", packed], ["near", packed], ["bad", [101, "?", "?"]]]);
  const batches = [{ texts: ["short", "unknown"], width: 101 }, { texts: ["near"], width: 102 },
    { texts: ["long", "bad"], width: 141 }];
  const vectors = takeAwardVectors(batches, cache);
  assert.deepEqual([...vectors.keys()], ["short", "long"]);
  assert.equal(vectors.get("short")[0], 1);
  assert.equal(vectors.get("long")[0], 2);
  assert.deepEqual(batches, [{ texts: ["unknown"], width: 101 }, { texts: ["near"], width: 102 },
    { texts: ["bad"], width: 141 }]);
});

test("CPU window rows run separately, trim excessive padding but keep short gaps and deferred widths intact", async () => {
  const { windowBatches } = await import("./model.mjs");
  const widths = new Map();
  const batches = await windowBatches(["a", "bb", "ccc", "dddd"], new Set(["a", "bb", "ccc"]), widths,
    async () => [101, 199, 198, 200]);
  assert.deepEqual(batches, [{ texts: ["a"], width: 104 }, { texts: ["bb"], width: 200 }, { texts: ["ccc"], width: 200 }]);
  assert.equal(widths.get("dddd"), 200);
});
