/**
 * Card Maximiser dedup (docs/card-maximiser-spec.md, "Deduplication and reconciliation"). A new raw event (bank email or
 * Wallet/Shortcuts tap) matches an existing transaction when ALL of these hold:
 *   - same card
 *   - |amount difference| <= S$0.05 (SGD), or the exact amount in a foreign currency
 *   - event times within ±15 minutes
 *   - the existing transaction has no event from the same source yet
 * Two or more candidates: attach to the closest in time and flag for review. Never drop an event.
 */

export type ReconSource = "email" | "wallet";

export interface ReconEvent {
  source: ReconSource;
  card_id: string | null;
  amount_minor: number;
  currency: string;
  event_time: string;
}

export interface ReconCandidate {
  id: string;
  card_id: string | null;
  amount_minor: number;
  currency: string;
  occurred_at: string;
  /** Sources already linked to this transaction. */
  sources: ReconSource[];
}

export const RECON_WINDOW_MS = 15 * 60_000;
export const RECON_SGD_TOLERANCE_MINOR = 5;

export function reconMatches(e: ReconEvent, c: ReconCandidate): boolean {
  if (!e.card_id || e.card_id !== c.card_id) return false;
  if (c.sources.includes(e.source)) return false;
  if (e.currency !== c.currency) return false;
  const amountOk = e.currency === "SGD" ? Math.abs(e.amount_minor - c.amount_minor) <= RECON_SGD_TOLERANCE_MINOR : e.amount_minor === c.amount_minor;
  if (!amountOk) return false;
  return Math.abs(Date.parse(e.event_time) - Date.parse(c.occurred_at)) <= RECON_WINDOW_MS;
}

export type ReconResult = { kind: "none" } | { kind: "match"; candidate: ReconCandidate; ambiguous: boolean };

/** Pick the transaction an event belongs to. Ties on time break on id so the result is deterministic. */
export function reconcileEvent(e: ReconEvent, candidates: ReconCandidate[]): ReconResult {
  const hits = candidates.filter((c) => reconMatches(e, c));
  if (!hits.length) return { kind: "none" };
  const t = Date.parse(e.event_time);
  hits.sort((a, b) => Math.abs(Date.parse(a.occurred_at) - t) - Math.abs(Date.parse(b.occurred_at) - t) || (a.id < b.id ? -1 : 1));
  return { kind: "match", candidate: hits[0]!, ambiguous: hits.length > 1 };
}
