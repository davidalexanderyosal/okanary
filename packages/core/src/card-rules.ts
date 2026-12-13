import { addDays } from "./cycle";
import { daysInMonth, sgtDate, sgtMidnightUtc } from "./dates";
import type { BucketConfig, CardConfig, CardConfigSet, CardPeriod, Channel } from "./card-config";

/**
 * Card Maximiser rules engine (docs/card-maximiser-spec.md, "Card rules engine"). Pure: no I/O, integer SGD minor units.
 * Points are integers; miles are derived from points at the end. All figures are estimates (the UI says so).
 */

const p2 = (n: number) => String(n).padStart(2, "0");

// ---------------------------------------------------------------------------------------------------------------- periods

function shiftMonthKey(key: string, delta: number): string {
  const [y, m] = key.split("-").map(Number) as [number, number];
  const idx = y * 12 + (m - 1) + delta;
  return `${Math.floor(idx / 12)}-${p2((idx % 12) + 1)}`;
}
/** statement_day clamped to the month (31 -> 30 Apr, 28/29 Feb). */
function statementDate(monthKey: string, day: number): string {
  return `${monthKey}-${p2(Math.min(day, daysInMonth(monthKey)))}`;
}
/** The statement day in force: the owner's `cards.statement_day` wins over the config default; 31 = month end. */
export function effectiveStatementDay(period: CardPeriod, ownerStatementDay?: number | null): number {
  return ownerStatementDay ?? period.statement_day ?? 31;
}

/**
 * Period key for a transaction, e.g. "2026-12". Calendar periods use the SGT calendar month of the transaction.
 * Statement periods are keyed by the month of the statement date that closes them (statement day 15: 16 Nov–15 Dec = "2026-12").
 */
export function periodKeyFor(period: CardPeriod, occurredAtUtc: string, ownerStatementDay?: number | null): string {
  const date = sgtDate(occurredAtUtc);
  const month = date.slice(0, 7);
  if (period.type === "calendar") return month;
  const close = statementDate(month, effectiveStatementDay(period, ownerStatementDay));
  return date <= close ? month : shiftMonthKey(month, 1);
}

/** Inclusive SGT date range of a period, plus the UTC instants that bound it (start inclusive, end exclusive). */
export function periodRange(period: CardPeriod, periodKey: string, ownerStatementDay?: number | null): { start: string; end: string; startUtc: string; endUtc: string } {
  let start: string, end: string;
  if (period.type === "calendar") {
    start = `${periodKey}-01`;
    end = `${periodKey}-${p2(daysInMonth(periodKey))}`;
  } else {
    const day = effectiveStatementDay(period, ownerStatementDay);
    end = statementDate(periodKey, day);
    start = addDays(statementDate(shiftMonthKey(periodKey, -1), day), 1);
  }
  const utc = (d: string) => { const [y, m, dd] = d.split("-").map(Number) as [number, number, number]; return sgtMidnightUtc(y, m, dd).toISOString(); };
  return { start, end, startUtc: utc(start), endUtc: utc(addDays(end, 1)) };
}

/** Days left in the period including today (0 once it has ended). */
export function periodDaysLeft(range: { start: string; end: string }, today: string): number {
  if (today > range.end) return 0;
  const from = today < range.start ? range.start : today;
  return Math.round((Date.parse(`${range.end}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400_000) + 1;
}

/** Banks count caps by posting date: a charge in the last 3 days of a period may post in the next one. */
export function mayPostNextPeriod(range: { end: string }, occurredAtUtc: string): boolean {
  const d = sgtDate(occurredAtUtc);
  return d <= range.end && d > addDays(range.end, -3);
}

// ------------------------------------------------------------------------------------------------------- merchant text

const AMAZE_RE = /^\s*AMAZE\s*\*\s*/i;
/** Amaze-routed charges carry an "AMAZE*" prefix; strip it to recover the merchant. */
export function stripAmaze(merchant: string | null | undefined): { merchant: string; amaze: boolean } {
  const m = merchant ?? "";
  return AMAZE_RE.test(m) ? { merchant: m.replace(AMAZE_RE, "").trim(), amaze: true } : { merchant: m.trim(), amaze: false };
}

/** Amaze's fee on an SGD charge: 1% (half up), minimum S$0.50. Logged as a cost, not spend. */
export function amazeFeeMinor(amountSgdMinor: number): number {
  if (amountSgdMinor <= 0) return 0;
  return Math.max(50, Math.floor((amountSgdMinor + 50) / 100));
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Whole-word, case-insensitive keyword match ("SPC" matches "SPC TAMPINES", not "SPCA"). */
export function matchesKeyword(text: string, keyword: string): boolean {
  const k = keyword.trim().toUpperCase();
  if (!k) return false;
  return new RegExp(`(^|[^A-Z0-9])${escapeRe(k)}($|[^A-Z0-9])`).test(text.toUpperCase());
}
export function firstKeywordSet(text: string, setNames: string[], keywordSets: Record<string, string[]>): string | null {
  for (const name of setNames) if ((keywordSets[name] ?? []).some((k) => matchesKeyword(text, k))) return name;
  return null;
}

const ONLINE_RE = /(WWW\.|\.COM\b|\.SG\b|\.IO\b|\.NET\b|\bONLINE\b|3DS\b|\bAPP\b|\bECOM|\bSHOPEE\b|\bLAZADA\b|\bAMAZON\b|\bAMZN\b|\bNETFLIX\b|\bSPOTIFY\b|\bGOOGLE\b|\bPAYPAL\b|\bSTRIPE\b|\bAPPLE\.COM|\bSTEAM\b|\bTAOBAO\b|\bQOO10\b|\bFOODPANDA\b|\bDELIVEROO\b)/i;
/**
 * Channel hint from an alert's merchant field. Alerts never state the channel, so this is a heuristic: web-shop names,
 * or a phone number where the city should be (card-not-present descriptors), mean online. Anything else is unknown.
 */
export function channelHintFromMerchant(merchant: string, city?: string | null): "online" | null {
  if (city && /^\+?\d[\d\s-]{5,}$/.test(city.trim())) return "online";
  return ONLINE_RE.test(merchant) || (city ? ONLINE_RE.test(city) : false) ? "online" : null;
}

/** Channel the engine should use: a Wallet (Shortcuts) event proves a phone tap; an email alone can't, so in-store email-only charges are unverified. */
export function resolveChannel(opts: { walletSeen: boolean; emailHint?: string | null; override?: Channel | null }): Channel {
  if (opts.override) return opts.override;
  if (opts.walletSeen) return "contactless";
  if (opts.emailHint === "online") return "online";
  return "contactless_unverified";
}

// ---------------------------------------------------------------------------------------------------------------- engine

export interface EngineTxn {
  id: string;
  occurred_at: string;
  /** Positive SGD minor amount; refunds are flagged with is_refund and reduce totals. */
  amount_sgd_minor: number;
  currency: string;
  merchant: string | null;
  channel: Channel | null;
  is_refund?: boolean | number;
  /** Owner overrides: true/false force reward exclusion; null = automatic. */
  excluded_override?: boolean | number | null;
  bucket_override?: string | null;
}

export interface TxnEarn {
  id: string;
  bucket_key: string | null;
  excluded: boolean;
  exclusion_reason: string | null;
  amaze: boolean;
  /** Counted toward the bucket's cap but earned base only (Preferred Visa possible physical tap). */
  cap_only: boolean;
  base_points: number;
  /** Per-transaction bonus. For period_total_floor buckets this is a provisional share; the bucket total is authoritative. */
  bonus_points: number;
  est_points: number;
  amaze_fee_minor: number;
}

export type BucketState = "below_min" | "earning" | "capped";
export interface BucketResult {
  key: string;
  label: string;
  cap_group: string | null;
  /** Signed bucket total (refunds reduce it). */
  spend_minor: number;
  /** Part of the spend that used cap room (the group's, for shared caps). */
  eligible_minor: number;
  /** Of which counted toward the cap without earning bonus (cap_only). */
  unverified_minor: number;
  min_spend_minor: number | null;
  cap_minor: number | null;
  /** Cap used by the whole cap group. */
  cap_used_minor: number;
  cap_room_minor: number | null;
  min_met: boolean;
  cap_reached: boolean;
  state: BucketState;
  bonus_points: number;
  /** What the bucket would earn if the minimum spend were met (equals bonus_points once it is). */
  bonus_points_if_min_met: number;
  txn_count: number;
}

export interface CardPeriodResult {
  card_key: string;
  base_points: number;
  bonus_points: number;
  est_points: number;
  est_miles: number;
  projected_points_if_min_met: number;
  projected_miles_if_min_met: number;
  buckets: BucketResult[];
  txns: TxnEarn[];
  amaze_fees_minor: number;
  excluded_minor: number;
}

const toMinor = (sgd: number) => Math.round(sgd * 100);
const truthy = (v: boolean | number | null | undefined) => v === true || v === 1;

/** Points for `amountMinor` (positive) with the given rounding. */
function blockPoints(amountMinor: number, ppb: number, blockMinor: number, rounding: "per_txn_floor" | "per_txn_pro_rata_floor"): number {
  return rounding === "per_txn_floor" ? Math.floor(amountMinor / blockMinor) * ppb : Math.floor((amountMinor * ppb) / blockMinor);
}

/** Miles from points, without float drift (0.4 miles per point etc.). */
export function pointsToMiles(points: number, milesPerPoint: number): number {
  const v = Math.round(points * milesPerPoint * 1000) / 1000;
  return v < 0 ? -Math.floor(-v) : Math.floor(v);
}

function bucketMatches(b: BucketConfig, t: EngineTxn, merchant: string, amaze: boolean, keywordSets: Record<string, string[]>): boolean {
  const cur = b.match.currency ?? "ANY";
  if (cur === "SGD" && t.currency !== "SGD") return false;
  if (cur === "FCY" && t.currency === "SGD") return false;
  if (b.match.amaze === true && !amaze) return false;
  if (b.match.amaze === false && amaze) return false;
  if (b.exclude_keywords && firstKeywordSet(merchant, b.exclude_keywords, keywordSets)) return false;
  const channelOk = !b.match.channel || (t.channel != null && b.match.channel.includes(t.channel));
  const keywordOk = !!b.also_match_keywords && !!firstKeywordSet(merchant, b.also_match_keywords, keywordSets);
  return channelOk || keywordOk;
}

/** Which bucket (if any) a transaction falls into, and whether it is excluded from rewards. */
export function classifyTxn(card: CardConfig, t: EngineTxn, keywordSets: Record<string, string[]>): { bucket: BucketConfig | null; excluded: boolean; reason: string | null; amaze: boolean; merchant: string } {
  const { merchant, amaze } = stripAmaze(t.merchant);
  let excluded = false;
  let reason: string | null = null;
  if (t.excluded_override === true || t.excluded_override === 1) { excluded = true; reason = "owner"; }
  else if (t.excluded_override == null) {
    if (amaze && card.earns_on_amaze === false) { excluded = true; reason = "amaze_not_eligible"; }
    else {
      const hit = firstKeywordSet(merchant, card.exclusions, keywordSets);
      if (hit) { excluded = true; reason = hit; }
    }
  }
  if (excluded) return { bucket: null, excluded, reason, amaze, merchant };
  if (t.bucket_override) {
    if (t.bucket_override === "_base") return { bucket: null, excluded, reason, amaze, merchant };
    const forced = card.buckets.find((b) => b.key === t.bucket_override);
    if (forced) return { bucket: forced, excluded, reason, amaze, merchant };
  }
  return { bucket: card.buckets.find((b) => bucketMatches(b, t, merchant, amaze, keywordSets)) ?? null, excluded, reason, amaze, merchant };
}

/**
 * Apply one card's rules to the transactions of one period.
 *
 * - Base points per transaction on the full amount (floored per txn).
 * - Buckets checked in order; a transaction lands in the first match, else earns base only.
 * - Caps are consumed in time order; buckets with a `cap_group` share one cap (Citi Rewards online + Amaze).
 * - period_total_floor (UOB Visa Signature): bonus = floor(min(total, cap) / block) × points, once per period, and only
 *   if the bucket total reaches the minimum (all-or-nothing).
 * - per_txn_floor / per_txn_pro_rata_floor: bonus per transaction on the part that fits under the cap.
 * - cap_only (unverified tap on a card that rewards only mobile contactless): uses cap room, earns base only.
 * - Refunds reduce the bucket total and the cap used, and give back the points they had earned.
 */
export function computeCardPeriod(card: CardConfig, txns: EngineTxn[], keywordSets: Record<string, string[]>): CardPeriodResult {
  const blockMinor = toMinor(card.base.block_sgd);
  const sorted = [...txns].sort((a, b) => (a.occurred_at < b.occurred_at ? -1 : a.occurred_at > b.occurred_at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const capUsed = new Map<string, number>(); // cap group (or bucket key) -> minor used
  const capOf = (b: BucketConfig) => (b.cap_sgd == null ? null : toMinor(b.cap_sgd));
  const groupOf = (b: BucketConfig) => b.cap_group ?? b.key;
  const acc = new Map<string, { spend: number; eligible: number; bonusEligible: number; unverified: number; bonus: number; count: number }>();
  for (const b of card.buckets) acc.set(b.key, { spend: 0, eligible: 0, bonusEligible: 0, unverified: 0, bonus: 0, count: 0 });

  const out: TxnEarn[] = [];
  let basePoints = 0;
  let amazeFees = 0;
  let excludedMinor = 0;

  for (const t of sorted) {
    const amt = Math.abs(t.amount_sgd_minor);
    const sign = truthy(t.is_refund) ? -1 : 1;
    const cls = classifyTxn(card, t, keywordSets);
    const fee = cls.amaze && t.currency === "SGD" && sign > 0 ? amazeFeeMinor(amt) : 0;
    amazeFees += fee;
    if (cls.excluded) {
      excludedMinor += sign * amt;
      out.push({ id: t.id, bucket_key: null, excluded: true, exclusion_reason: cls.reason, amaze: cls.amaze, cap_only: false, base_points: 0, bonus_points: 0, est_points: 0, amaze_fee_minor: fee });
      continue;
    }
    const base = sign * blockPoints(amt, card.base.points_per_block, blockMinor, card.base.rounding);
    basePoints += base;
    let bonus = 0;
    let capOnly = false;
    const b = cls.bucket;
    if (b) {
      const a = acc.get(b.key)!;
      a.count++;
      a.spend += sign * amt;
      capOnly = t.channel === "contactless_unverified" && b.unverified === "cap_only";
      const cap = capOf(b);
      const g = groupOf(b);
      const used = capUsed.get(g) ?? 0;
      let elig: number;
      if (sign > 0) {
        elig = cap == null ? amt : Math.max(0, Math.min(amt, cap - used));
        capUsed.set(g, used + elig);
      } else {
        elig = Math.min(amt, used); // a refund frees the cap room it had used
        capUsed.set(g, used - elig);
      }
      a.eligible += sign * elig;
      if (capOnly) a.unverified += sign * elig;
      else a.bonusEligible += sign * elig;
      if (!capOnly && elig > 0) {
        if (b.bonus_rounding === "per_txn_floor") bonus = sign * Math.floor(elig / blockMinor) * b.bonus_points_per_block;
        else if (b.bonus_rounding === "per_txn_pro_rata_floor") {
          const total = Math.floor((amt * card.base.points_per_block + elig * b.bonus_points_per_block) / blockMinor);
          bonus = sign * (total - blockPoints(amt, card.base.points_per_block, blockMinor, "per_txn_pro_rata_floor"));
        } else bonus = sign * Math.floor((elig * b.bonus_points_per_block) / blockMinor); // provisional share; period total decides
      }
      if (b.bonus_rounding !== "period_total_floor") a.bonus += bonus;
    }
    out.push({ id: t.id, bucket_key: b?.key ?? null, excluded: false, exclusion_reason: null, amaze: cls.amaze, cap_only: capOnly, base_points: base, bonus_points: bonus, est_points: base + bonus, amaze_fee_minor: fee });
  }

  const buckets: BucketResult[] = card.buckets.map((b) => {
    const a = acc.get(b.key)!;
    const cap = capOf(b);
    const min = b.min_spend_sgd == null ? null : toMinor(b.min_spend_sgd);
    const used = capUsed.get(groupOf(b)) ?? 0;
    const minMet = min == null || a.spend >= min;
    let bonusIfMet = a.bonus;
    if (b.bonus_rounding === "period_total_floor") {
      const counted = Math.max(0, cap == null ? a.bonusEligible : Math.min(a.bonusEligible, cap));
      bonusIfMet = Math.floor(counted / blockMinor) * b.bonus_points_per_block;
    }
    const bonusPts = minMet ? bonusIfMet : 0;
    const capReached = cap != null && used >= cap;
    return {
      key: b.key, label: b.label, cap_group: b.cap_group ?? null,
      spend_minor: a.spend, eligible_minor: a.eligible, unverified_minor: a.unverified,
      min_spend_minor: min, cap_minor: cap, cap_used_minor: used, cap_room_minor: cap == null ? null : Math.max(0, cap - used),
      min_met: minMet, cap_reached: capReached,
      state: capReached ? "capped" : !minMet ? "below_min" : "earning",
      bonus_points: bonusPts, bonus_points_if_min_met: bonusIfMet, txn_count: a.count,
    };
  });

  // per-transaction bonus shares are only "real" once the bucket's minimum is met
  for (const t of out) {
    const br = t.bucket_key ? buckets.find((x) => x.key === t.bucket_key) : null;
    if (br && !br.min_met) { t.bonus_points = 0; t.est_points = t.base_points; }
  }

  const bonusPoints = buckets.reduce((s, b) => s + b.bonus_points, 0);
  const projectedBonus = buckets.reduce((s, b) => s + b.bonus_points_if_min_met, 0);
  const est = basePoints + bonusPoints;
  const projected = basePoints + projectedBonus;
  return {
    card_key: card.card_key,
    base_points: basePoints, bonus_points: bonusPoints, est_points: est, est_miles: pointsToMiles(est, card.miles_per_point),
    projected_points_if_min_met: projected, projected_miles_if_min_met: pointsToMiles(projected, card.miles_per_point),
    buckets, txns: out, amaze_fees_minor: amazeFees, excluded_minor: excludedMinor,
  };
}

// --------------------------------------------------------------------------------------------------------------- tap next

export type TapContext = "in_store" | "online" | "overseas";
export interface TapNextPick { card_key: string; bucket_key: string; via?: string; cap_room_minor: number | null; display_name: string }

/**
 * "Tap next" (spec, Card Maximiser screen): walk the configured order for the context and pick the first card whose bucket
 * still has cap room. Every listed bucket earns 4 mpd, so the order already ranks them by marginal earn rate. Null when all
 * bonus caps are used (any card earns base only).
 */
export function tapNext(config: CardConfigSet, results: Record<string, CardPeriodResult | undefined>, ctx: TapContext, activeCardKeys?: Set<string>): TapNextPick | null {
  for (const step of config.tap_next[ctx]) {
    if (activeCardKeys && !activeCardKeys.has(step.card_key)) continue;
    const card = config.cards.find((c) => c.card_key === step.card_key);
    if (!card) continue;
    const r = results[step.card_key];
    const bucket = r?.buckets.find((b) => b.key === step.bucket_key);
    const capMinor = card.buckets.find((b) => b.key === step.bucket_key)?.cap_sgd;
    const room = bucket ? bucket.cap_room_minor : capMinor == null ? null : toMinor(capMinor);
    if (room === null || room > 0) return { card_key: card.card_key, bucket_key: step.bucket_key, via: step.via, cap_room_minor: room, display_name: card.display_name };
  }
  return null;
}
