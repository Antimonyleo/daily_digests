// Loads the brew's embedding model for the reader (in its Web Worker, or a page):
// BAAI/bge-small-en-v1.5 through browser/compute.mjs createEmbeddingEngine, the
// same graph, tokenizer adapter and runtime the shared paper vectors were
// computed with, wrapped by reader/embed.mjs createReaderEmbedder.
//
// Where the files live comes from reader/build.json, written by reader/build.py:
// the model and runtime folders are content-addressed and shared with the old
// site. Served from a repository checkout (no build.json) the reader uses the
// development copies under prototypes/browser-compute/ and browser/.
import { readerThreads } from "./pwa.mjs";
import { createReaderEmbedder } from "./embed.mjs";

export const DEV_BUILD_INFO = Object.freeze({
  models: "../prototypes/browser-compute/assets/models/",
  transformers: "../prototypes/browser-compute/node_modules/@huggingface/transformers/dist/transformers.min.js",
  ortWasm: "../prototypes/browser-compute/node_modules/onnxruntime-web/dist/",
  compute: "../browser/compute.mjs",
  memo: "../browser/embedding-memo.mjs",
  tokenizer: "../prototypes/browser-compute/bge-tokenizer.mjs",
  feed: "../browser/dist/assets/",
});
const URL_FIELDS = ["models", "transformers", "ortWasm", "compute", "memo", "tokenizer", "feed"];

function resolved(info, base) {
  const out = { ...info };
  for (const key of URL_FIELDS) if (typeof out[key] === "string") out[key] = new URL(out[key], base).href;
  return out;
}

// This build's file locations, as absolute URLs. A missing build.json (a
// repository checkout) means the development layout; an unreachable one is
// an error, never a silent switch to other files.
export async function readerBuildInfo({ base = new URL("./", import.meta.url), fetcher = globalThis.fetch } = {}) {
  const response = await fetcher(new URL("build.json", base), { cache: "no-cache", credentials: "omit" });
  if (response.status === 404) return resolved({ ...DEV_BUILD_INFO, dev: true }, base);
  if (!response.ok) throw Object.assign(new Error(`Reader build information unavailable (${response.status})`), { kind: "offline" });
  return resolved(await response.json(), base);
}

async function probeGPU(timeoutMs = 3000) {
  if (!globalThis.navigator?.gpu) return null;
  let timer;
  try {
    const adapter = await Promise.race([navigator.gpu.requestAdapter({ powerPreference: "high-performance" }),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); })]);
    return adapter && !adapter.info?.isFallbackAdapter ? adapter : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The reader's embedder: {embedQueries, embedPassages, signature, engine}.
 * mode: "cpu" (default; the shared vectors were computed this way), "gpu" or
 * "multicore" (needs a cross-origin isolated page, see pwa.mjs). progress gets
 * the engine's {phase, …} reports (compute.formatComputeProgress renders them).
 */
export async function loadReaderEmbedder({ info, mode = "cpu", parallel = true, progress = () => {}, shouldCancel = () => false } = {}) {
  info ??= await readerBuildInfo();
  const [transformers, compute, memo, tokenizer] = await Promise.all(
    [info.transformers, info.compute, info.memo, info.tokenizer].map((url) => import(url)));
  const { AutoTokenizer, AutoModel, Tensor, env } = transformers;
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  env.localModelPath = info.models;
  // The reader's service worker keeps the model; a second copy would double its storage.
  env.useBrowserCache = false;
  env.backends.onnx.wasm.wasmPaths = info.ortWasm;
  env.backends.onnx.wasm.proxy = false;
  const capabilities = compute.computeCapabilities();
  const plan = cpuPlan(navigator, capabilities.multicore && mode === "cpu" && !info.dev);
  // Only helpers start threads. If a browser refuses a nested worker the
  // primary engine can still retry with its own single-threaded runtime.
  if (!parallel && plan.threads > 1) {
    mode = "multicore";
    capabilities.threads = plan.threads;
    env.backends.onnx.wasm.wasmPaths = {
      mjs: new URL("./lib/ort-wasm-simd-threaded.jsep.mjs", import.meta.url).href,
      wasm: new URL("ort-wasm-simd-threaded.jsep.wasm", info.ortWasm).href,
    };
    env.backends.onnx.wasm.initTimeout = 15000;
  }
  if (mode === "gpu" && capabilities.gpu) {
    const adapter = await probeGPU();
    capabilities.gpu = Boolean(adapter);
    if (adapter) env.backends.onnx.webgpu.adapter = adapter;
  }
  const engine = compute.createEmbeddingEngine({
    mode, capabilities, env: env.backends.onnx, progress, shouldCancel,
    loadTokenizer: (options) => AutoTokenizer.from_pretrained("bge-small", { local_files_only: true, ...options }),
    loadModel: async ({ exportKind, ...options }) => {
      // The Reader reports encoding progress only. Let the browser read
      // compressed model bytes directly instead of copying streamed chunks.
      if (exportKind !== "gpu") return AutoModel.from_pretrained("bge-small",
        { local_files_only: true, ...options, progress_callback: null });
      const model = await AutoModel.from_pretrained("bge-small-webgpu", { local_files_only: true, ...options,
        session_options: { graphOptimizationLevel: "disabled" } });
      return options.device === "webgpu" ? compute.guardGPUModel(model, env.backends.onnx.webgpu.device) : model;
    },
    prepareBatch: tokenizer.prepareBertBatch,
    makeTensor: (data, dims) => new Tensor("int64", data, dims),
  });
  if (parallel && mode === "cpu" && typeof Worker !== "undefined") {
    engine.embed = cpuEncoder(plan.workers, () => createHelper(info), engine.embed, progress);
  }
  // Only the parent deduplicates. A private helper memo could remove rows
  // from a later batch and change quantized inference for its neighbours.
  const cached = parallel ? memo.withEmbeddingMemo(engine, { shouldCancel }) : engine;
  return Object.assign(createReaderEmbedder(cached), { engine: cached });
}

// WASM runs synchronously. Keep the Brew worker free to process network
// responses and cancellation. Helpers load their model only on first use.
export function cpuEncoder(count, create, fallback, progress) {
  const helpers = Array.from({ length: count }, create);
  let blocked = false;
  return async texts => {
    if (blocked) return fallback(texts);
    const primary = async (part, report) => {
      if (!blocked) {
        try { return await helpers[0](part, report); }
        catch { blocked = true; } // Nested workers unavailable in this browser.
      }
      return fallback(part);
    };
    if (count === 1 || !largePassageBatch(texts)) return primary(texts, progress);
    const completed = Array(count).fill(0);
    const encoders = helpers.slice(0, Math.ceil(texts.length / 4)).map((helper, i) => part => (i ? helper : primary)(part, p => {
      completed[i] = p.completed;
      progress({ phase: "encoding", completed: completed.reduce((a, b) => a + b), total: texts.length });
    }));
    return parallelBatches(texts, encoders);
  };
}

export function cpuPlan(nav, isolated) {
  const threads = isolated ? readerThreads(nav) : 1;
  return { workers: threads > 1 ? 2 : cpuWorkerCount(nav), threads };
}

// Each Worker owns a WASM model session. Three concurrent sessions can
// exceed 2.5 GiB during startup, even when the CPU has plenty of cores.
// Limit simultaneous model copies and keep unknown devices single-threaded.
export function cpuWorkerCount({ hardwareConcurrency: cores, deviceMemory: memory }) {
  if (memory >= 16 && cores >= 12) return 5;
  if (memory >= 16 && cores >= 8) return 3;
  if (memory >= 8 && cores >= 4) return 2;
  return 1;
}

// Loading a second model costs more than it saves on short searches.
export function largePassageBatch(texts) {
  return texts.length >= 48 || (texts.length >= 12 && texts.reduce((n, t) => n + Math.min(t.length, 2048), 0) >= 12000);
}

// Quantized ONNX inference depends on batch companions. Match compute.mjs's
// stable length sort and send whole four-row batches to each CPU worker.
export async function parallelBatches(texts, encoders) {
  const ordered = texts.map((text, index) => ({ text, index, length: Array.from(text).length }))
    .sort((a, b) => a.length - b.length);
  const parts = encoders.map(() => []);
  // Assign expensive batches first. Estimate padding from the longest text,
  // capping only the estimate since the tokenizer already limits token count.
  const batches = [];
  for (let i = 0; i < ordered.length; i += 4) {
    const rows = ordered.slice(i, i + 4);
    batches.push({ rows, cost: rows.length * Math.min(2048, rows.at(-1).length) });
  }
  const load = encoders.map(() => 0);
  for (const batch of [...batches].sort((a, b) => b.cost - a.cost)) {
    batch.owner = load.indexOf(Math.min(...load));
    load[batch.owner] += batch.cost;
  }
  // Keep ties stable and the only partial batch last on its worker.
  for (const batch of batches) parts[batch.owner].push(...batch.rows);
  const result = Array(texts.length);
  const inputs = parts.map(part => part.map(row => row.text));
  const runs = await Promise.allSettled(encoders.map((encode, i) => encode(inputs[i])));
  if (runs[0].status === "rejected") throw runs[0].reason;
  // Some browsers block nested workers. Retry only their batches on the
  // original engine, serially, so two calls never share an active session.
  for (const [i, part] of parts.entries()) {
    const vectors = runs[i].status === "fulfilled" ? runs[i].value : await encoders[0](inputs[i]);
    part.forEach((row, j) => { result[row.index] = vectors[j]; });
  }
  return result;
}

export function createHelper(info, spawn = () => new Worker(new URL("./encode-worker.mjs", import.meta.url), { type: "module" })) {
  let worker;
  return async (texts, progress) => {
    worker ??= spawn();
    try {
      return await new Promise((resolve, reject) => {
        worker.onmessage = ({ data }) => {
          if (data.progress) progress(data.progress);
          else if (data.error) reject(new Error(data.error));
          else resolve(data.vectors);
        };
        worker.onerror = worker.onmessageerror = reject;
        worker.postMessage({ texts, info });
      });
    } catch (error) {
      worker.terminate();
      worker = null;
      throw error;
    }
  };
}
