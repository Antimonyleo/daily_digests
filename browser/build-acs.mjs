// Optional Pages asset. Never read a profile or publish a reader's DOI list.
import { writeFile } from "node:fs/promises";
import { publicAcsTitles } from "../reader/searches.mjs";

const listing = await publicAcsTitles(Date.now());
const count = Object.keys(listing.titles).length;
if (!count) throw new Error("No ACS titles returned");
await writeFile("browser/dist/assets/acs-titles.json", JSON.stringify(listing));
console.log("Public ACS titles", listing.day, count);
