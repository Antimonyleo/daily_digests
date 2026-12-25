// Independent public listings. A failed Horizon page must not prevent MSCA
// from being published, or a missing listing from falling back to live search.
import { writeFile } from "node:fs/promises";
import { publicEuListing } from "../reader/funding-sources.mjs";

await Promise.all(["msca", "horizon"].map(async key => {
  try {
    const listing = await publicEuListing(key);
    await writeFile(`browser/dist/assets/eu-${key}.json`, JSON.stringify(listing));
    console.log("EU listing", key, listing.total, new Date(listing.collected).toISOString());
  } catch (error) {
    console.warn(`::warning::EU ${key} unavailable. Reader will query the portal directly. ${error.message}`);
  }
}));
