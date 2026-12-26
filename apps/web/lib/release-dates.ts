import type { Model } from "@modelpedia/data";

type Dated = Pick<
  Model,
  "id" | "provider" | "created_by" | "release_date" | "snapshots"
>;

const MONTH = "(0[1-9]|1[0-2])";
const FULL_DATE_RE = new RegExp(
  `(20\\d{2})-?${MONTH}-?(0[1-9]|[12]\\d|3[01])(?!\\d)`,
);
/** `command-a-plus-05-2026` */
const MONTH_YEAR_RE = new RegExp(`-${MONTH}-(20\\d{2})(?!\\d)`);
/** `mistral-small-2603` */
const YYMM_RE = new RegExp(`-(2[3-9])${MONTH}(?![\\dbk])`, "i");

export function dateInId(id: string): string | undefined {
  const full = id.match(FULL_DATE_RE);
  if (full) return `${full[1]}-${full[2]}-${full[3]}`;
  const monthYear = id.match(MONTH_YEAR_RE);
  if (monthYear) return `${monthYear[2]}-${monthYear[1]}`;
  const yymm = id.match(YYMM_RE);
  return yymm ? `20${yymm[1]}-${yymm[2]}` : undefined;
}

/** `openai/gpt-5.4:batch`, `gpt-5-4` and `gpt-5.4` name the same model. */
function modelKey(id: string): string {
  return id
    .toLowerCase()
    .replace(/^.*\//, "")
    .replace(/[:@].*$/, "")
    .replace(/[^a-z0-9]/g, "");
}

/**
 * Look up when a model came out, for ranking only.
 *
 * Most providers publish no dates. A model without one borrows it from its own
 * id or snapshots, then from the same model at its creator, then from any other
 * provider. The earliest date wins there, since resellers add models later.
 */
export function createReleaseDateLookup(
  models: Dated[],
): (model: Dated) => string | undefined {
  const own = (m: Dated): string | undefined =>
    m.release_date ??
    dateInId(m.id) ??
    m.snapshots
      ?.map(dateInId)
      .filter((d) => d !== undefined)
      .sort()[0];

  const atCreator = new Map<string, string>();
  const anywhere = new Map<string, string>();
  const keepEarliest = (map: Map<string, string>, key: string, d: string) => {
    const known = map.get(key);
    if (!known || d < known) map.set(key, d);
  };
  for (const m of models) {
    const date = own(m);
    if (!date) continue;
    const key = modelKey(m.id);
    keepEarliest(anywhere, key, date);
    if (m.provider === m.created_by) {
      keepEarliest(atCreator, `${m.provider}/${key}`, date);
    }
  }

  return (m) => {
    const key = modelKey(m.id);
    return (
      own(m) ?? atCreator.get(`${m.created_by}/${key}`) ?? anywhere.get(key)
    );
  };
}
