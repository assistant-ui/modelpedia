import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Former provider id → current id, from each `_provider.json`'s `formerly`.
 *
 * The change log is append-only and keeps the id a provider had at the time, so
 * everything that joins it to today's directories has to translate first.
 */
export function readProviderRenames(providersDir: string): Map<string, string> {
  const renames = new Map<string, string>();
  for (const dir of fs.readdirSync(providersDir)) {
    const file = path.join(providersDir, dir, "_provider.json");
    if (!fs.existsSync(file)) continue;
    const provider = JSON.parse(fs.readFileSync(file, "utf-8")) as {
      id: string;
      formerly?: { id: string }[];
    };
    for (const former of provider.formerly ?? []) {
      renames.set(former.id, provider.id);
    }
  }
  return renames;
}
