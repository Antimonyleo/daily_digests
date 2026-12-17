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
