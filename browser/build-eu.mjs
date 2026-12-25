// MSCA and Horizon refresh independently. A timeout in one must not lose the other.
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { publicEuListing, usableEuListing } from "../reader/funding-sources.mjs";

const previous = process.argv[2];
await Promise.all(["msca", "horizon"].map(async key => {
  const file = `eu-${key}.json`;
  const path = `browser/dist/assets/${file}`;
  try {
    let listing;
    if (previous) {
      if (existsSync(path)) return;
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
    console.warn(`::warning::EU ${key} ${previous ? "unavailable, using live search" : "refresh failed"}. ${error.message}`);
  }
}));
