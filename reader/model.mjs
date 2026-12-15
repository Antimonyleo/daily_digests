// Loads the brew's embedding model for the reader (in its Web Worker, or a page):
// BAAI/bge-small-en-v1.5 through browser/compute.mjs createEmbeddingEngine, the
// same graph, tokenizer adapter and runtime the shared paper vectors were
// computed with, wrapped by reader/embed.mjs createReaderEmbedder.
//
// Where the files live comes from reader/build.json, written by reader/build.py:
// the model and runtime folders are content-addressed and shared with the old
// site. Served from a repository checkout (no build.json) the reader uses the
// development copies under prototypes/browser-compute/ and browser/.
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
export async function loadReaderEmbedder({ info, mode = "cpu", progress = () => {}, shouldCancel = () => false } = {}) {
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
  if (mode === "gpu" && capabilities.gpu) {
    const adapter = await probeGPU();
    capabilities.gpu = Boolean(adapter);
    if (adapter) env.backends.onnx.webgpu.adapter = adapter;
  }
  const engine = memo.withEmbeddingMemo(compute.createEmbeddingEngine({
    mode, capabilities, env: env.backends.onnx, progress, shouldCancel,
    loadTokenizer: (options) => AutoTokenizer.from_pretrained("bge-small", { local_files_only: true, ...options }),
    loadModel: async ({ exportKind, ...options }) => {
      if (exportKind !== "gpu") return AutoModel.from_pretrained("bge-small", { local_files_only: true, ...options });
      const model = await AutoModel.from_pretrained("bge-small-webgpu", { local_files_only: true, ...options,
        session_options: { graphOptimizationLevel: "disabled" } });
      return options.device === "webgpu" ? compute.guardGPUModel(model, env.backends.onnx.webgpu.device) : model;
    },
    prepareBatch: tokenizer.prepareBertBatch,
    makeTensor: (data, dims) => new Tensor("int64", data, dims),
  }), { shouldCancel });
  return Object.assign(createReaderEmbedder(engine), { engine });
}
