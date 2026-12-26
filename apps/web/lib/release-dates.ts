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
/** `jamba-mini-2-2026-01` */
const YEAR_MONTH_RE = new RegExp(`-(20\\d{2})-${MONTH}$`);
/** `mistral-small-2603` */
const YYMM_RE = new RegExp(`-(2[3-9])${MONTH}(?![\\dbk])`, "i");

export function dateInId(id: string): string | undefined {
  const full = id.match(FULL_DATE_RE);
  if (full) return `${full[1]}-${full[2]}-${full[3]}`;
  const monthYear = id.match(MONTH_YEAR_RE);
  if (monthYear) return `${monthYear[2]}-${monthYear[1]}`;
  const yearMonth = id.match(YEAR_MONTH_RE);
  if (yearMonth) return `${yearMonth[1]}-${yearMonth[2]}`;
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
 * id or snapshots, then from the same model at its creator, then from another
 * provider that credits the same creator: names like `tts` are not unique. The
 * earliest date wins there, since resellers add models later.
 */
export function createReleaseDateLookup(
  models: Dated[],
): (model: Dated) => string | undefined {
  const published = new Map<string, string>();
  for (const m of models) {
    if (m.release_date) published.set(`${m.provider}/${m.id}`, m.release_date);
  }

  const own = (m: Dated): string | undefined =>
    m.release_date ??
    dateInId(m.id) ??
    m.snapshots
      ?.map((id) => published.get(`${m.provider}/${id}`) ?? dateInId(id))
      .filter((d) => d !== undefined)
      .sort()[0];

  const atCreator = new Map<string, string>();
  const elsewhere = new Map<string, string>();
  for (const m of models) {
    const date = own(m);
    if (!date) continue;
    const key = `${m.created_by}/${modelKey(m.id)}`;
    const map = m.provider === m.created_by ? atCreator : elsewhere;
    const known = map.get(key);
    if (!known || date < known) map.set(key, date);
  }

  return (m) => {
    const key = `${m.created_by}/${modelKey(m.id)}`;
    return own(m) ?? atCreator.get(key) ?? elsewhere.get(key);
  };
}
