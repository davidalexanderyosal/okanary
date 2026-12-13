import type { CardBucketView, TapContext } from "./api";

/** Bucket bar colours (spec "UI and alerts"): amber until the minimum is met, green while earning, grey once capped. Never red. */
export const BUCKET_COLOR: Record<CardBucketView["state"], string> = { below_min: "var(--lifestyle)", earning: "var(--savings)", capped: "var(--edge)" };

export const BUCKET_STATE_TEXT: Record<CardBucketView["state"], string> = { below_min: "Below minimum", earning: "Earning bonus", capped: "Cap reached" };

export const TAP_CONTEXT_LABEL: Record<TapContext, string> = { in_store: "In store", online: "Online", overseas: "Overseas" };

/** Labels for the core CHANNELS list. */
export const CHANNEL_LABEL: Record<string, string> = {
  contactless: "Phone tap (Apple Pay)",
  contactless_unverified: "In store, tap not confirmed",
  online: "Online",
  in_store: "In store (card)",
  unknown: "Unknown",
};

export interface BarGeometry {
  /** Scale end in minor units: the cap, or the minimum plus headroom when there is no cap. */
  scale: number;
  fillPct: number;
  /** Charges in the last days of the period that may post next period: drawn as a hatched buffer at the end of the fill. */
  bufferPct: number;
  minPct: number | null;
  capPct: number | null;
}

const pct = (v: number, scale: number) => Math.max(0, Math.min(100, Math.round((v / scale) * 1000) / 10));

/** Where the fill, buffer and min/cap markers sit on a bucket bar. Uses cap_used (shared for cap groups) when there is a cap. */
export function bucketBar(b: Pick<CardBucketView, "spend_minor" | "cap_used_minor" | "min_spend_minor" | "cap_minor" | "near_period_end_minor">): BarGeometry {
  const used = b.cap_minor !== null ? b.cap_used_minor : Math.max(0, b.spend_minor);
  const scale = b.cap_minor ?? Math.max(b.min_spend_minor ? Math.round(b.min_spend_minor * 1.5) : 0, used, 1);
  const fillPct = pct(used, scale);
  const bufferPct = Math.min(fillPct, pct(Math.min(b.near_period_end_minor, used), scale));
  return {
    scale,
    fillPct,
    bufferPct,
    minPct: b.min_spend_minor !== null ? pct(b.min_spend_minor, scale) : null,
    capPct: b.cap_minor !== null ? 100 : null,
  };
}

/** One neutral sentence under a bucket bar: what's left to the minimum or the cap. */
export function bucketHint(b: CardBucketView, fmt: (minor: number) => string): string {
  if (b.state === "below_min" && b.min_spend_minor !== null) {
    const short = b.min_spend_minor - Math.max(0, b.spend_minor);
    const extra = b.bonus_points_if_min_met;
    return `${fmt(short)} more to reach the ${fmt(b.min_spend_minor)} minimum${extra > 0 ? ` (unlocks about ${extra.toLocaleString("en-SG")} bonus points)` : ""}`;
  }
  if (b.state === "capped") return "Bonus cap reached: further spend earns base points only";
  if (b.cap_room_minor !== null) return `${fmt(b.cap_room_minor)} of bonus room left`;
  return "No bonus cap";
}

/** "2027-06" → "Jun 2027". */
export function monthYear(key: string): string {
  const [y, m] = key.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-SG", { month: "short", year: "numeric", timeZone: "UTC" });
}
