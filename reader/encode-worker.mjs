import { loadReaderEmbedder } from "./model.mjs";

let embedder;
self.onmessage = async ({ data: { texts, info, width } }) => {
  try {
    embedder ??= await loadReaderEmbedder({ info, parallel: false, progress(p) {
      if (p.phase === "encoding") self.postMessage({ progress: p });
    } });
    self.postMessage({ vectors: await embedder.engine.embed(texts, width) });
  } catch (error) { self.postMessage({ error: String(error) }); }
};
