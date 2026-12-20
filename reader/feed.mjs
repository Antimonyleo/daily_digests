// The daily public feed and its vectors, as the reader downloads them.
//
// browser/reader_feed.py publishes reader-feed.json (the last six days, every
// reader) and reader-feed-catchup.json (older days, only for a longer gap).
// Each paper points at its vector as [manifest number, row]; the numbers follow
// the feed header's `vectors` list of manifest checksums. Vectors are decoded
// once into one Float32Array per manifest: re-decoding per lookup cost seconds.

export const DIMENSION = 384;
const DAY = 86400000;
const MAX_FEED_BYTES = 64_000_000;

export function float16(bits) {
  const sign = bits & 0x8000 ? -1 : 1, exponent = (bits >> 10) & 0x1f, fraction = bits & 0x3ff;
  if (exponent === 0) return sign * fraction * 2 ** -24;
  if (exponent === 31) return fraction ? NaN : sign * Infinity;
  return sign * (1 + fraction / 1024) * 2 ** (exponent - 15);
}

function validFeed(feed) {
  return feed && feed.version === 1 && feed.public_only === true && Array.isArray(feed.items)
    && Array.isArray(feed.vectors) && feed.vectors.every((s) => /^[a-f0-9]{64}$/.test(s))
    && typeof feed.main_from === "string";
}

// Does a window reaching back `days` from `now` need the older file?
export function needsCatchup(main, { now, days }) {
  return (main.catchup_items || 0) > 0 && now - days * DAY < Date.parse(main.main_from);
}

// Decode a published f16 manifest after checking its bytes against the checksum.
export async function decodeVectors(manifest, bytes, { digest, signature, rows } = {}) {
  const count = rows ?? (Array.isArray(manifest.hashes) ? manifest.hashes.length : NaN);
  if (manifest.version !== 1 || manifest.public_only !== true || manifest.dimension !== DIMENSION
    || manifest.dtype !== "float16-le"
    || manifest.bytes !== count * DIMENSION * 2 || bytes.byteLength !== manifest.bytes) {
    throw new Error("Public vectors do not match the expected format");
  }
  if (signature && manifest.signature !== signature) throw new Error("Public vectors come from another model");
  if (digest && (await digest(bytes)) !== manifest.sha256) throw new Error("Public vector checksum mismatch");
  const bits = new Uint16Array(bytes.buffer ?? bytes, bytes.byteOffset ?? 0, bytes.byteLength / 2);
  const out = new Float32Array(bits.length);
  for (let i = 0; i < bits.length; i++) out[i] = float16(bits[i]);
  return out;
}

const sha256 = (crypto) => async (bytes) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
  (b) => b.toString(16).padStart(2, "0")).join("");

// Load the feed for a window and the vectors its papers point at.
// `manifests` lists the vector manifest URLs the site publishes; each is
// matched to the feed by checksum, so a feed and vectors from different builds
// never mix. Returns {feed, vectorOf, setPersonal}.
export async function loadFeed({ base, now, days, signature, normalize, manifests = ["public-embeddings.json",
  "public-catchup-embeddings.json"], fetcher = globalThis.fetch, crypto = globalThis.crypto }) {
  const get = async (name, kind) => {
    const response = await fetcher(new URL(name, base), { credentials: "omit" });
    if (!response.ok) throw new Error(`${name} unavailable (${response.status})`);
    if (kind === "bytes") return response.arrayBuffer();
    const text = await response.text();
    if (text.length > MAX_FEED_BYTES) throw new Error(`${name} is too large`);
    return JSON.parse(text);
  };
  const main = await get("reader-feed.json");
  if (!validFeed(main)) throw new Error("The reader feed is not in the expected format");
  let items = main.items;
  const olderNeeded = days && needsCatchup(main, { now, days });
  if (olderNeeded) {
    const older = await get("reader-feed-catchup.json");
    if (!older || older.version !== 1 || older.generated_at !== main.generated_at
      || older.main_from !== main.main_from || !Array.isArray(older.items)) {
      throw new Error("The older reader feed belongs to another build");
    }
    items = items.concat(older.items);
  }
  // Match browser/network.py. A retained copy can expire before the build.
  // Apply this to both files, before loading vectors or updating saved records.
  const expired = new Set();
  for (const [name, source] of Object.entries(main.sources || {})) {
    if (!source.ok || !(now - Date.parse(source.fetched_at) > 2 * DAY)) continue;
    expired.add(name);
    if (source.section === "research" && main.distinct_research) {
      // At most this many distinct papers came from the expired source.
      main.distinct_research = main.distinct_research.map((count, i) =>
        Math.max(0, count - (source.by_days?.english?.[i] ?? source.items)));
    }
    main.sources[name] = { ...source, ok: false, expired: true, items: 0, by_days: undefined };
  }
  if (expired.size) items = items.filter(it => !expired.has(it.spec ?? it.source));
  const digest = sha256(crypto);
  const readMatrix = async (manifest, rows) => {
    const bytes = await get(manifest.file, "bytes");
    const matrix = await decodeVectors(manifest, bytes, { digest, signature, rows });
    // f16 storage perturbs row lengths. Apply the same normalization as
    // embed_texts once per public row, before scoring near-tied candidates.
    if (normalize) {
      for (let i = 0; i < matrix.length; i += DIMENSION) {
        matrix.set(normalize(matrix.subarray(i, i + DIMENSION)), i);
      }
    }
    return matrix;
  };
  // A short gap only needs the recent rows. Keep offsets from before the
  // expiry filter. A missing or corrupt pack falls back to the full matrices.
  const pack = main.recent_vectors;
  const recent = pack && !olderNeeded
    ? await readMatrix(pack, main.items.length).catch(() => null) : null;
  const matrices = new Map();
  const refs = new Map();
  if (recent) {
    matrices.set(0, recent);
    main.items.forEach((item, i) => {
      if (!expired.has(item.spec ?? item.source)) refs.set(item.key, [0, i]);
    });
  } else {
    for (const item of items) if (Array.isArray(item.vector)) refs.set(item.key, item.vector);
    const wanted = new Set([...refs.values()].map(([n]) => n));
    for (const name of manifests) {
      if (matrices.size === wanted.size) break;
      let manifest;
      try { manifest = await get(name); } catch { continue; }
      const number = main.vectors.indexOf(manifest?.sha256);
      if (number < 0 || !wanted.has(number) || matrices.has(number)) continue;
      matrices.set(number, await readMatrix(manifest));
    }
    if (matrices.size !== wanted.size) throw new Error("The public vectors for this feed are unavailable");
  }
  // Only this build's references are meaningful. Older ratings and pins
  // must carry their own vector.
  const personal = new Map();
  const vectorOf = (key, record) => {
    const ref = refs.get(key);
    if (ref) {
      const matrix = matrices.get(ref[0]);
      if (matrix && (ref[1] + 1) * DIMENSION <= matrix.length) {
        return matrix.subarray(ref[1] * DIMENSION, (ref[1] + 1) * DIMENSION);
      }
    }
    return personal.get(key) ?? record?.vec ?? null;
  };
  return {
    feed: { ...main, items },
    vectorOf,
    // Vectors computed on this device (personal searches, rated papers no
    // longer in the feed), by paper key.
    setPersonal: (entries) => { for (const [key, vec] of entries) personal.set(key, vec); },
  };
}
