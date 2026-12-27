// MSCA and Horizon refresh independently. A timeout in one must not lose the other.
// The first run queries the portal. The second, given the live site's assets URL,
// keeps the previous listing for whatever the first could not refresh.
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { publicEuListing, usableEuListing } from "../reader/funding-sources.mjs";

const previous = process.argv[2];
await Promise.all(["msca", "horizon"].map(async key => {
  const file = `eu-${key}.json`;
  const path = `browser/dist/assets/${file}`;
  try {
    let listing;
    if (previous) {
      if (existsSync(path) && !JSON.parse(await readFile(path, "utf8")).down) return;
      const response = await fetch(new URL(file, previous), { signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      listing = await response.json();
      if (!usableEuListing(listing, key, Date.now())) throw new Error("Expired or incomplete listing");
    } else {
      listing = await publicEuListing(key);
    }
    await writeFile(path, JSON.stringify(listing));
    console.log(previous ? "EU retained" : "EU listing", key, listing.total, new Date(listing.collected).toISOString());
  } catch (error) {
    // Tell brews not to wait for a portal that just failed every attempt here.
    if (!previous && error?.transient) await writeFile(path, JSON.stringify({ key, down: Date.now() }));
    const next = existsSync(path) ? "unavailable, brews will skip it" : "unavailable, using live search";
    console.warn(`::warning::EU ${key} ${previous ? next : "refresh failed"}. ${error.message}`);
  }
}));
