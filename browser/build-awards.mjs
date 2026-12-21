// Run against the local Pages preview. Only the two fixed US award searches
// are public. No profile, search results or notice text go into the file.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { chromium } from "../prototypes/browser-compute/node_modules/playwright-core/index.mjs";
import { publicAwardSource, searchByProvider } from "../reader/funding-sources.mjs";
import { itemText } from "../reader/searches.mjs";

const assets = "browser/dist/assets/";
const feed = JSON.parse(await readFile(assets + "reader-feed.json", "utf8"));
const specs = feed.source_specs.filter(publicAwardSource);
const { items, stats } = await searchByProvider({ specs, fetch, now: Date.now() });
const texts = [...new Set(items.map(itemText))];
console.log("Public awards", stats.map(s => [s.source, s.ok, s.items]));
if (!texts.length) process.exit(0);

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || "/usr/bin/google-chrome" });
try {
  const page = await browser.newPage();
  const base = new URL("reader/build.json", process.env.DAILYDIGEST_BROWSER_URL);
  await page.goto(base.href);
  const { release, rows } = await page.evaluate(async texts => {
    const { loadReaderEmbedder, readerBuildInfo } = await import("./model.mjs");
    const { unitFloat32 } = await import("./embed.mjs");
    const info = await readerBuildInfo();
    const { engine, tokenLengths } = await loadReaderEmbedder({ info, parallel: false });
    const lengths = await tokenLengths(texts);
    const rows = [];
    for (const [i, text] of texts.entries()) {
      const n = Math.min(512, lengths[i]);
      const encode = async width => {
        const [vec] = await engine.embed([text], width);
        return btoa(String.fromCharCode(...new Uint8Array(unitFloat32(vec).buffer)));
      };
      rows.push([n, await encode(n), n <= 509 ? await encode(512) : null]);
    }
    return { release: info.release, rows };
  }, texts);
  const vectors = Object.fromEntries(texts.map((t, i) => [createHash("sha256").update(t).digest("hex"), rows[i]]));
  await writeFile(assets + "award-vectors.json", JSON.stringify({ release, vectors }));
  console.log("Public award embeddings", texts.length);
} finally {
  await browser.close();
}
