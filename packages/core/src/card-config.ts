import defaultConfigJson from "./card-config.v1.json";

/**
 * Card Maximiser config (docs/card-maximiser-spec.md, "Card rules engine"). Earning rules live in versioned JSON, not code:
 * `card-config.v1.json` is the shipped default and `loadCardConfig` validates any config (the stored per-card copy too).
 *
 * Departures from the spec's example schema (DECISIONS.md D-71): `period` is per card (every bucket of a card shares its
 * period); `last4` ships empty because the repo is public (the owner sets real last four digits in the app);
 * `also_match_keywords` / `exclude_keywords` name keyword sets, because alerts carry no MCC (`also_match_mcc` is kept for
 * reference only); buckets that share a cap name a `cap_group`.
 */

/** How a transaction was paid. Email-only in-store charges can't prove a phone tap, so they are `contactless_unverified`. */
export type Channel = "contactless" | "contactless_unverified" | "online" | "in_store" | "unknown";
export const CHANNELS: Channel[] = ["contactless", "contactless_unverified", "online", "in_store", "unknown"];

/** per_txn_floor: floor(amount / block) × points (whole S$5 blocks). per_txn_pro_rata_floor: floor(amount ÷ block × points). period_total_floor: bonus on the period's bucket total, once. */
export type Rounding = "per_txn_floor" | "per_txn_pro_rata_floor" | "period_total_floor";

export interface CardPeriod { type: "statement" | "calendar"; statement_day?: number }

export interface BucketConfig {
  key: string;
  label: string;
  match: { channel?: Channel[]; currency?: "SGD" | "FCY" | "ANY"; amaze?: boolean };
  also_match_mcc?: string[];
  also_match_keywords?: string[];
  exclude_keywords?: string[];
  /** For `contactless_unverified`: "earn" (a physical-card tap also earns) or "cap_only" (counts toward the cap, earns base only). */
  unverified?: "earn" | "cap_only";
  cap_group?: string;
  bonus_points_per_block: number;
  bonus_rounding: Rounding;
  min_spend_sgd: number | null;
  cap_sgd: number | null;
}

export interface CardConfig {
  card_key: string;
  display_name: string;
  bank: "uob" | "dbs" | "citi" | string;
  network: string;
  last4: string[];
  wallet_name: string | null;
  points_currency: string;
  miles_per_point: number;
  points_expiry_months?: number;
  /** false: Amaze-routed charges earn nothing on this card (DBS Woman's World). */
  earns_on_amaze?: boolean;
  base: { points_per_block: number; block_sgd: number; rounding: Exclude<Rounding, "period_total_floor"> };
  period: CardPeriod;
  buckets: BucketConfig[];
  exclusions: string[];
  /** Copied from the file when a card is stored on its own. */
  as_of?: string;
}

export interface TapNextStep { card_key: string; bucket_key: string; via?: string }

export interface CardConfigSet {
  version: number;
  as_of: string;
  sources: string[];
  keyword_sets: Record<string, string[]>;
  cards: CardConfig[];
  tap_next: Record<"in_store" | "online" | "overseas", TapNextStep[]>;
}

const ROUNDINGS: Rounding[] = ["per_txn_floor", "per_txn_pro_rata_floor", "period_total_floor"];

class ConfigError extends Error {}
const fail = (path: string, msg: string): never => { throw new ConfigError(`card config ${path}: ${msg}`); };
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, p: string): string => (typeof v === "string" && v.trim() ? v : fail(p, "must be a non-empty string"));
const num = (v: unknown, p: string, min = 0): number => (typeof v === "number" && Number.isFinite(v) && v >= min ? v : fail(p, `must be a number >= ${min}`));
const optSgd = (v: unknown, p: string): number | null => {
  if (v === null || v === undefined) return null;
  const n = num(v, p);
  if (!Number.isInteger(n * 100)) fail(p, "must have at most 2 decimal places");
  return n;
};
const strArr = (v: unknown, p: string): string[] => (Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : fail(p, "must be an array of strings"));

function validateCard(c: unknown, p: string, keywordSets: Record<string, string[]>): CardConfig {
  if (!isObj(c)) return fail(p, "must be an object");
  const base = isObj(c.base) ? c.base : fail(`${p}.base`, "missing");
  const baseRounding = base.rounding;
  if (baseRounding !== "per_txn_floor" && baseRounding !== "per_txn_pro_rata_floor") fail(`${p}.base.rounding`, "must be per_txn_floor or per_txn_pro_rata_floor");
  const period = isObj(c.period) ? c.period : fail(`${p}.period`, "missing");
  if (period.type !== "statement" && period.type !== "calendar") fail(`${p}.period.type`, "must be statement or calendar");
  if (period.type === "statement" && period.statement_day !== undefined) {
    const d = num(period.statement_day, `${p}.period.statement_day`, 1);
    if (!Number.isInteger(d) || d > 31) fail(`${p}.period.statement_day`, "must be 1..31");
  }
  const last4 = strArr(c.last4 ?? [], `${p}.last4`);
  if (!last4.every((x) => /^\d{4}$/.test(x))) fail(`${p}.last4`, "entries must be exactly four digits");
  if (!Array.isArray(c.buckets)) fail(`${p}.buckets`, "must be an array");
  const seen = new Set<string>();
  const groupCaps = new Map<string, number | null>();
  const buckets = (c.buckets as unknown[]).map((b, i): BucketConfig => {
    const bp = `${p}.buckets[${i}]`;
    if (!isObj(b)) return fail(bp, "must be an object");
    const key = str(b.key, `${bp}.key`);
    if (key.startsWith("_") || seen.has(key)) fail(`${bp}.key`, "must be unique and not start with _");
    seen.add(key);
    const m = isObj(b.match) ? b.match : fail(`${bp}.match`, "missing");
    const channel = m.channel === undefined ? undefined : strArr(m.channel, `${bp}.match.channel`);
    if (channel && !channel.every((x) => (CHANNELS as string[]).includes(x))) fail(`${bp}.match.channel`, `entries must be one of ${CHANNELS.join(", ")}`);
    if (m.currency !== undefined && !["SGD", "FCY", "ANY"].includes(m.currency as string)) fail(`${bp}.match.currency`, "must be SGD, FCY or ANY");
    if (m.amaze !== undefined && typeof m.amaze !== "boolean") fail(`${bp}.match.amaze`, "must be boolean");
    const rounding = b.bonus_rounding as Rounding;
    if (!ROUNDINGS.includes(rounding)) fail(`${bp}.bonus_rounding`, `must be one of ${ROUNDINGS.join(", ")}`);
    for (const f of ["also_match_keywords", "exclude_keywords"] as const) {
      if (b[f] !== undefined) for (const k of strArr(b[f], `${bp}.${f}`)) if (!keywordSets[k]) fail(`${bp}.${f}`, `unknown keyword set "${k}"`);
    }
    if (b.unverified !== undefined && b.unverified !== "earn" && b.unverified !== "cap_only") fail(`${bp}.unverified`, "must be earn or cap_only");
    const cap = optSgd(b.cap_sgd, `${bp}.cap_sgd`);
    const capGroup = b.cap_group === undefined ? undefined : str(b.cap_group, `${bp}.cap_group`);
    if (capGroup) {
      if (groupCaps.has(capGroup) && groupCaps.get(capGroup) !== cap) fail(`${bp}.cap_sgd`, `buckets in cap_group ${capGroup} must share one cap`);
      groupCaps.set(capGroup, cap);
    }
    return {
      key, label: typeof b.label === "string" ? b.label : key,
      match: { channel: channel as Channel[] | undefined, currency: m.currency as BucketConfig["match"]["currency"], amaze: m.amaze as boolean | undefined },
      also_match_mcc: b.also_match_mcc === undefined ? undefined : strArr(b.also_match_mcc, `${bp}.also_match_mcc`),
      also_match_keywords: b.also_match_keywords as string[] | undefined,
      exclude_keywords: b.exclude_keywords as string[] | undefined,
      unverified: b.unverified as BucketConfig["unverified"],
      cap_group: capGroup,
      bonus_points_per_block: num(b.bonus_points_per_block, `${bp}.bonus_points_per_block`),
      bonus_rounding: rounding,
      min_spend_sgd: optSgd(b.min_spend_sgd, `${bp}.min_spend_sgd`),
      cap_sgd: cap,
    };
  });
  const exclusions = strArr(c.exclusions ?? [], `${p}.exclusions`);
  for (const e of exclusions) if (!keywordSets[e]) fail(`${p}.exclusions`, `unknown keyword set "${e}"`);
  return {
    card_key: str(c.card_key, `${p}.card_key`),
    display_name: str(c.display_name, `${p}.display_name`),
    bank: str(c.bank, `${p}.bank`),
    network: typeof c.network === "string" ? c.network : "",
    last4,
    wallet_name: typeof c.wallet_name === "string" && c.wallet_name.trim() ? c.wallet_name : null,
    points_currency: str(c.points_currency, `${p}.points_currency`),
    miles_per_point: num(c.miles_per_point, `${p}.miles_per_point`),
    points_expiry_months: c.points_expiry_months === undefined ? undefined : num(c.points_expiry_months, `${p}.points_expiry_months`, 1),
    earns_on_amaze: c.earns_on_amaze === undefined ? true : !!c.earns_on_amaze,
    base: {
      points_per_block: num(base.points_per_block, `${p}.base.points_per_block`),
      block_sgd: num(base.block_sgd, `${p}.base.block_sgd`, 1),
      rounding: baseRounding as CardConfig["base"]["rounding"],
    },
    period: { type: period.type as CardPeriod["type"], statement_day: period.statement_day as number | undefined },
    buckets,
    exclusions,
    as_of: typeof c.as_of === "string" ? c.as_of : undefined,
  };
}

/** Validate a whole config file. Throws an Error naming the bad path. */
export function loadCardConfig(raw: unknown): CardConfigSet {
  if (!isObj(raw)) return fail("", "must be an object");
  const version = num(raw.version, "version", 1);
  const asOf = str(raw.as_of, "as_of");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) fail("as_of", "must be YYYY-MM-DD");
  const ks = isObj(raw.keyword_sets) ? raw.keyword_sets : fail("keyword_sets", "missing");
  const keywordSets: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(ks)) keywordSets[k] = strArr(v, `keyword_sets.${k}`).map((s) => s.toUpperCase());
  if (!Array.isArray(raw.cards)) fail("cards", "must be an array");
  const cards = (raw.cards as unknown[]).map((c, i) => ({ ...validateCard(c, `cards[${i}]`, keywordSets), as_of: asOf }));
  const keys = new Set<string>();
  for (const c of cards) {
    if (keys.has(c.card_key)) fail("cards", `duplicate card_key ${c.card_key}`);
    keys.add(c.card_key);
  }
  const tn = isObj(raw.tap_next) ? raw.tap_next : fail("tap_next", "missing");
  const tapNext = {} as CardConfigSet["tap_next"];
  for (const ctx of ["in_store", "online", "overseas"] as const) {
    const steps = Array.isArray(tn[ctx]) ? (tn[ctx] as unknown[]) : [];
    tapNext[ctx] = steps.map((s, i) => {
      const sp = `tap_next.${ctx}[${i}]`;
      if (!isObj(s)) return fail(sp, "must be an object");
      const card = cards.find((c) => c.card_key === s.card_key) ?? fail(`${sp}.card_key`, "unknown card");
      if (!card.buckets.some((b) => b.key === s.bucket_key)) fail(`${sp}.bucket_key`, "unknown bucket");
      return { card_key: s.card_key as string, bucket_key: s.bucket_key as string, via: typeof s.via === "string" ? s.via : undefined };
    });
  }
  return { version, as_of: asOf, sources: Array.isArray(raw.sources) ? strArr(raw.sources, "sources") : [], keyword_sets: keywordSets, cards, tap_next: tapNext };
}

/** Validate one stored card config (cards.config_json) against the shipped keyword sets. */
export function loadSingleCardConfig(raw: unknown, keywordSets: Record<string, string[]> = DEFAULT_CARD_CONFIG.keyword_sets): CardConfig {
  return validateCard(raw, "card", keywordSets);
}

export const DEFAULT_CARD_CONFIG: CardConfigSet = loadCardConfig(defaultConfigJson);
