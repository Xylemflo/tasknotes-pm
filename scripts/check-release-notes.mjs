import { readFile } from "node:fs/promises";

const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
const notes = await readFile(new URL("../src/release-notes.ts", import.meta.url), "utf8");
const escapedVersion = manifest.version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const entry = notes.match(new RegExp(`version:\\s*"${escapedVersion}"\\s*,\\s*date:\\s*"([^"]+)"`));

if (!entry) {
  throw new Error(`Release notes must include an entry for v${manifest.version}.`);
}

if (!/^\d{4}-\d{2}-\d{2}$/.test(entry[1])) {
  throw new Error(`Release notes for v${manifest.version} must use a publication date in YYYY-MM-DD form.`);
}
