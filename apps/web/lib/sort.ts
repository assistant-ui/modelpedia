export function sortProviders<T extends { name: string; models: unknown[] }>(
  list: T[],
): T[] {
  return [...list].sort((a, b) => {
    const aEmpty = a.models.length === 0;
    const bEmpty = b.models.length === 0;
    if (aEmpty !== bEmpty) return aEmpty ? 1 : -1;
    return a.name.localeCompare(b.name);
  });
}

const VER_RE = /(\d+(?:\.\d+)*)/g;
const DATE_RE = /\d{4}-\d{2}-\d{2}/;

function extractVersion(s?: string): number {
  if (!s) return -1;
  let best = -1;
  // A snapshot's date would otherwise outrank the version it pins.
  for (const m of s.split(DATE_RE).join(" ").matchAll(VER_RE)) {
    const v = Number.parseFloat(m[1]);
    if (v > best) best = v;
  }
  return best;
}

const TYPE_PRIORITY: Record<string, number> = {
  chat: 0,
  reasoning: 0,
  code: 1,
  embed: 2,
  rerank: 2,
  image: 3,
  video: 3,
  audio: 4,
  tts: 4,
  transcription: 4,
  moderation: 5,
  translation: 5,
  other: 6,
};

/**
 * Rank live models first, then by type, then newest first.
 *
 * Numbers in a name are often not versions (`mistral-7b`, `command-a-05-2026`),
 * so they only break ties and order the models nobody publishes a date for.
 */
export function sortModels<
  T extends {
    id: string;
    name: string;
    status?: string;
    family?: string;
    model_type?: string;
  },
>(models: T[], releaseDate: (model: T) => string | undefined): T[] {
  const dates = new Map(models.map((m) => [m, releaseDate(m) ?? ""]));
  return [...models].sort((a, b) => {
    const aD = a.status === "deprecated" ? 1 : 0;
    const bD = b.status === "deprecated" ? 1 : 0;
    if (aD !== bD) return aD - bD;

    const aT = TYPE_PRIORITY[a.model_type ?? ""] ?? 6;
    const bT = TYPE_PRIORITY[b.model_type ?? ""] ?? 6;
    if (aT !== bT) return aT - bT;

    const aR = dates.get(a) ?? "";
    const bR = dates.get(b) ?? "";
    if (aR !== bR) return aR < bR ? 1 : -1;

    const afv = extractVersion(a.family);
    const bfv = extractVersion(b.family);
    if (afv !== bfv) return bfv - afv;

    const amv = extractVersion(a.name);
    const bmv = extractVersion(b.name);
    if (amv !== bmv) return bmv - amv;

    const aS = DATE_RE.test(a.id) ? 1 : 0;
    const bS = DATE_RE.test(b.id) ? 1 : 0;
    if (aS !== bS) return aS - bS;

    return a.name.localeCompare(b.name);
  });
}
