import { RECON_WINDOW_MS, bestCandidate, convertMinor, monthProgress, normalizeMerchant, purchaseNudgeBody, reconcileEvent, sgtMonth, summarizeMonth, type DedupTxn, type ReconCandidate, type ReconSource, type Transaction } from "@okanary/core";
import { afterCardWrite, channelFor, loadCard } from "./cards";
import { categorise, type Categorisation } from "./categorise";
import type { Deps } from "./deps";
import { loadSummaryRows } from "./db";
import type { Env } from "./env";
import { loadWeekAllowance } from "./allowance";
import { getSgdRate } from "./fx";
import { sendPushToAll } from "./push";
import { onChargeRecorded } from "./subscriptions";
import { getSetting } from "./settings";
import { tripCovering } from "./trips";
import { nowIso, ulid } from "./util";

export interface CaptureInput {
  source: "applepay" | "email" | "import";
  occurred_at: string;
  amount_minor: number;
  currency: string;
  /** If the bank stated the SGD amount, pass it (fx_source 'bank'). */
  amount_sgd_minor?: number;
  merchant_raw: string;
  account_id: string | null;
  status: Transaction["status"];
  raw_id?: string;
  is_refund?: boolean;
  /** Card Maximiser: the card this event belongs to (null = unknown card). */
  card_id?: string | null;
  /** Email alert's channel hint ('online' or null). */
  channel_hint?: string | null;
  /** raw_events row to link to the resulting transaction. */
  raw_event_id?: string;
  /** Put the transaction in the card review queue (unknown_card, llm, ...). */
  review_reason?: string | null;
}

export interface CaptureResult {
  txn: Transaction;
  /** True when this capture was folded into an existing Apple Pay / email record instead of creating a new one. */
  merged: boolean;
  /** Set when a *possible* (uncertain) duplicate was found: a Review card was created, nothing was merged. */
  duplicateCandidateId?: string;
  /** Card dedup found two or more candidates: attached to the closest in time and flagged for review. */
  ambiguous?: boolean;
}

interface Money { sgd: number; fxRate: number | null; fxSource: Transaction["fx_source"]; status: Transaction["status"]; note: string | null }

async function resolveMoney(env: Env, deps: Deps, input: CaptureInput): Promise<Money> {
  if (input.currency === "SGD") return { sgd: input.amount_minor, fxRate: null, fxSource: "same", status: input.status, note: null };
  if (input.amount_sgd_minor != null) {
    return { sgd: input.amount_sgd_minor, fxRate: input.amount_minor > 0 ? input.amount_sgd_minor / input.amount_minor : null, fxSource: "bank", status: input.status, note: null };
  }
  const r = await getSgdRate(env.DB, input.currency, input.occurred_at, deps.fetch);
  if (r) return { sgd: convertMinor(input.amount_minor, input.currency, "SGD", r.rate), fxRate: r.rate, fxSource: "ecb", status: input.status, note: null };
  // D-13: no rate obtainable -> keep the record, flag it for review, SGD amount unknown (0) until the user fixes it.
  return { sgd: 0, fxRate: null, fxSource: null, status: "needs_review", note: "FX rate unavailable: set the SGD amount" };
}

/** Existing Apple Pay / email records that could be the same purchase as `incoming` (not already linked to this source). */
async function findCandidates(db: D1Database, input: CaptureInput, merchant: string): Promise<(DedupTxn & { status: string })[]> {
  const t = Date.parse(input.occurred_at);
  const lo = new Date(t - 31 * 60_000).toISOString();
  const hi = new Date(t + 31 * 60_000).toISOString();
  const other = input.source === "applepay" ? "email" : "applepay";
  const { results } = await db
    .prepare(
      `SELECT t.id, t.source, t.account_id, t.currency, t.amount_minor, t.occurred_at, t.merchant, t.status
       FROM transactions t
       WHERE t.status != 'void' AND t.source = ?1 AND t.currency = ?2 AND t.occurred_at BETWEEN ?3 AND ?4
         AND NOT EXISTS (SELECT 1 FROM raw_ingest r WHERE r.transaction_id = t.id AND r.source LIKE ?5)`,
    )
    .bind(other, input.currency, lo, hi, `${input.source}%`)
    .all<DedupTxn & { status: string }>();
  void merchant;
  return results;
}

const reconSource = (s: string): ReconSource | null => (s === "applepay" || s === "wallet" ? "wallet" : s === "email" || s.startsWith("email:") ? "email" : null);

/** Card Maximiser dedup candidates: same card, ±15 min, with the sources already linked (raw_events, legacy raw_ingest, creator). */
async function findCardCandidates(db: D1Database, cardId: string, occurredAt: string): Promise<ReconCandidate[]> {
  const t = Date.parse(occurredAt);
  const rows = (await db.prepare(
    `SELECT t.id, t.card_id, t.amount_minor, t.currency, t.occurred_at, t.source,
       (SELECT group_concat(source) FROM raw_events r WHERE r.transaction_id = t.id) AS ev,
       (SELECT group_concat(source) FROM raw_ingest r WHERE r.transaction_id = t.id) AS legacy
     FROM transactions t WHERE t.card_id = ?1 AND t.status != 'void' AND t.occurred_at BETWEEN ?2 AND ?3`,
  ).bind(cardId, new Date(t - RECON_WINDOW_MS).toISOString(), new Date(t + RECON_WINDOW_MS).toISOString())
    .all<{ id: string; card_id: string; amount_minor: number; currency: string; occurred_at: string; source: string; ev: string | null; legacy: string | null }>()).results;
  return rows.map((r) => {
    const sources = new Set<ReconSource>();
    for (const s of [r.source, ...(r.ev ?? "").split(","), ...(r.legacy ?? "").split(",")]) { const x = reconSource(s); if (x) sources.add(x); }
    return { id: r.id, card_id: r.card_id, amount_minor: r.amount_minor, currency: r.currency, occurred_at: r.occurred_at, sources: [...sources] };
  });
}

/**
 * An email that created a new transaction may complete an earlier *incomplete* Wallet event (blank merchant / zero amount,
 * a known Shortcuts glitch): same card within ±15 minutes. It proves the payment was a phone tap.
 */
async function claimIncompleteWalletEvent(db: D1Database, cardId: string, occurredAt: string, txnId: string): Promise<boolean> {
  const t = Date.parse(occurredAt);
  const ev = await db.prepare(
    `SELECT id, event_time FROM raw_events WHERE source = 'wallet' AND status = 'incomplete' AND transaction_id IS NULL AND card_id = ?1
       AND event_time BETWEEN ?2 AND ?3 ORDER BY abs(julianday(event_time) - julianday(?4)) LIMIT 1`,
  ).bind(cardId, new Date(t - RECON_WINDOW_MS).toISOString(), new Date(t + RECON_WINDOW_MS).toISOString(), occurredAt).first<{ id: string; event_time: string }>();
  if (!ev) return false;
  await db.batch([
    db.prepare("UPDATE raw_events SET transaction_id = ? WHERE id = ?").bind(txnId, ev.id),
    db.prepare("UPDATE transactions SET channel = 'contactless', occurred_at = ?, updated_at = ? WHERE id = ?").bind(ev.event_time, nowIso(), txnId),
  ]);
  return true;
}

/**
 * Shared capture pipeline (spec §4): normalise merchant -> FX -> dedup/merge -> categorise -> save.
 *
 * Merge rule (spec §4.3): keep the EMAIL's amount (closer to the bank's record) and the APPLE PAY timestamp, status = confirmed,
 * both raw records linked to the one transaction. A merged capture creates no new row (and therefore no second notification).
 */
export async function captureTransaction(env: Env, deps: Deps, inputArg: CaptureInput): Promise<CaptureResult> {
  let input = inputArg;
  const card = input.card_id ? await loadCard(env.DB, input.card_id) : null;
  if (card && !input.account_id) input = { ...input, account_id: card.account_id };
  const merchant = normalizeMerchant(input.merchant_raw || "");
  const money = await resolveMoney(env, deps, input);
  const cat = await categorise(env.DB, deps.ai, merchant);
  const live = input.source === "applepay" || input.source === "email";

  // Card Maximiser dedup (spec): same card, S$0.05 / exact FX amount, ±15 min, other source. Unknown card: legacy rule below.
  let found: ReturnType<typeof bestCandidate<DedupTxn & { status: string }>> = null;
  if (card && live) {
    const rec = reconcileEvent(
      { source: input.source === "email" ? "email" : "wallet", card_id: card.id, amount_minor: input.amount_minor, currency: input.currency, event_time: input.occurred_at },
      await findCardCandidates(env.DB, card.id, input.occurred_at),
    );
    if (rec.kind === "match") {
      const before = await env.DB.prepare("SELECT card_id, COALESCE(period_override, period_key) AS period FROM transactions WHERE id = ?").bind(rec.candidate.id).first<{ card_id: string | null; period: string | null }>();
      const merged = await mergeIntoExisting(env.DB, rec.candidate.id, input, money, cat, merchant);
      if (rec.ambiguous) await env.DB.prepare("UPDATE transactions SET needs_review = 1, review_reason = 'ambiguous' WHERE id = ?").bind(merged.id).run();
      if (input.review_reason) await env.DB.prepare("UPDATE transactions SET needs_review = 1, review_reason = COALESCE(review_reason, ?) WHERE id = ?").bind(input.review_reason, merged.id).run();
      await afterCardWrite(env, deps, merged.id, before ?? undefined);
      return { txn: (await env.DB.prepare("SELECT * FROM transactions WHERE id = ?").bind(merged.id).first<Transaction>()) ?? merged, merged: true, ambiguous: rec.ambiguous };
    }
  } else if (live) {
    const incoming: DedupTxn = { id: "incoming", source: input.source === "email" ? "email" : "applepay", account_id: input.account_id, currency: input.currency, amount_minor: input.amount_minor, occurred_at: input.occurred_at, merchant };
    found = bestCandidate(incoming, await findCandidates(env.DB, input, merchant));
    if (found?.strength === "match") {
      const merged = await mergeIntoExisting(env.DB, found.candidate.id, input, money, cat, merchant);
      return { txn: merged, merged: true };
    }
  }

  const id = ulid();
  const now = nowIso();
  const tripId = (await tripCovering(env.DB, input.occurred_at))?.id ?? null;
  const walletOnly = input.source === "applepay";
  const reviewReason = input.review_reason ?? (input.card_id === null && live ? "unknown_card" : null);
  await env.DB.prepare(
    `INSERT INTO transactions (id, occurred_at, account_id, amount_minor, currency, amount_sgd_minor, fx_rate, fx_source,
       merchant_raw, merchant, category_id, category_source, status, source, is_refund, is_reimbursable, is_excluded, note, trip_id, created_at, updated_at,
       card_id, channel, channel_hint, confirmed, needs_review, review_reason)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,?,?,?)`,
  )
    .bind(id, input.occurred_at, input.account_id, input.amount_minor, input.currency, money.sgd, money.fxRate, money.fxSource,
      input.merchant_raw || null, merchant || null, cat.category_id, cat.source, money.status, input.source, input.is_refund ? 1 : 0, cat.set_excluded ? 1 : 0, money.note, tripId, now, now,
      card?.id ?? null, card ? channelFor(walletOnly, input.channel_hint) : null, input.channel_hint ?? null, card && walletOnly ? 0 : 1, reviewReason ? 1 : 0, reviewReason)
    .run();
  if (input.raw_id) await env.DB.prepare("UPDATE raw_ingest SET transaction_id = ?, parse_status = 'ok' WHERE id = ?").bind(id, input.raw_id).run();
  if (input.raw_event_id) await env.DB.prepare("UPDATE raw_events SET transaction_id = ? WHERE id = ?").bind(id, input.raw_event_id).run();
  if (card && input.source === "email") await claimIncompleteWalletEvent(env.DB, card.id, input.occurred_at, id);
  if (card) await afterCardWrite(env, deps, id);

  let duplicateCandidateId: string | undefined;
  if (found?.strength === "maybe") {
    duplicateCandidateId = ulid();
    await env.DB.prepare("INSERT INTO duplicate_candidates (id, txn_id, other_id, created_at) VALUES (?,?,?,?)").bind(duplicateCandidateId, id, found.candidate.id, now).run();
  }
  const txn = (await env.DB.prepare("SELECT * FROM transactions WHERE id = ?").bind(id).first<Transaction>())!;
  await onChargeRecorded(env, deps, txn); // v2 S: link to a subscription, price-change check (never throws)
  return { txn: (await env.DB.prepare("SELECT * FROM transactions WHERE id = ?").bind(id).first<Transaction>()) ?? txn, merged: false, duplicateCandidateId };
}

/**
 * Merge precedence (card spec, "Deduplication"): amount and currency from the email; merchant display name, transaction
 * time and the contactless channel from the Wallet (Shortcuts) event. The bank's descriptor stays in merchant_raw.
 */
async function mergeIntoExisting(db: D1Database, existingId: string, input: CaptureInput, money: Money, cat: Categorisation, merchant: string): Promise<Transaction> {
  const now = nowIso();
  if (input.source === "email") {
    // existing = Apple Pay / Wallet record: take the bank's amount and descriptor, keep the tap's timestamp/category/merchant.
    await db.prepare(
      `UPDATE transactions SET amount_minor=?, currency=?, amount_sgd_minor=?, fx_rate=?, fx_source=?, account_id=COALESCE(account_id, ?), status='confirmed',
         merchant_raw=COALESCE(NULLIF(?, ''), merchant_raw), channel_hint=COALESCE(?, channel_hint), card_id=COALESCE(card_id, ?), confirmed=1, updated_at=? WHERE id=?`,
    ).bind(input.amount_minor, input.currency, money.sgd, money.fxRate, money.fxSource, input.account_id, input.merchant_raw ?? "", input.channel_hint ?? null, input.card_id ?? null, now, existingId).run();
  } else {
    // existing = email record: keep the bank's amount, take the tap's timestamp, display name and channel; fill gaps from this capture.
    await db.prepare(
      `UPDATE transactions SET occurred_at=?, account_id=COALESCE(account_id, ?), merchant=COALESCE(NULLIF(?, ''), merchant),
         category_id=COALESCE(category_id, ?), category_source=CASE WHEN category_id IS NULL THEN ? ELSE category_source END,
         status='confirmed', channel=CASE WHEN card_id IS NULL THEN channel ELSE 'contactless' END, confirmed=1, updated_at=? WHERE id=?`,
    ).bind(input.occurred_at, input.account_id, input.card_id ? merchant : "", cat.category_id, cat.source, now, existingId).run();
  }
  if (input.raw_id) await db.prepare("UPDATE raw_ingest SET transaction_id = ?, parse_status = 'ok' WHERE id = ?").bind(existingId, input.raw_id).run();
  if (input.raw_event_id) await db.prepare("UPDATE raw_events SET transaction_id = ? WHERE id = ?").bind(existingId, input.raw_event_id).run();
  return (await db.prepare("SELECT * FROM transactions WHERE id = ?").bind(existingId).first<Transaction>())!;
}

/**
 * User-confirmed merge of a "Possible duplicate" pair. The Apple Pay record survives (keeps its id, category and edits);
 * it takes the email's amount, and the email row is removed after its raw records are re-pointed.
 */
export async function mergeDuplicatePair(db: D1Database, candidateId: string): Promise<Transaction | null> {
  const c = await db.prepare("SELECT * FROM duplicate_candidates WHERE id = ? AND resolved = 0").bind(candidateId).first<{ txn_id: string; other_id: string }>();
  if (!c) return null;
  const rows = (await db.prepare("SELECT * FROM transactions WHERE id IN (?, ?)").bind(c.txn_id, c.other_id).all<Transaction>()).results;
  const apple = rows.find((r) => r.source === "applepay");
  const mail = rows.find((r) => r.source === "email");
  if (!apple || !mail) return null;
  const now = nowIso();
  await db.batch([
    db.prepare(
      `UPDATE transactions SET amount_minor=?, currency=?, amount_sgd_minor=?, fx_rate=?, fx_source=?, account_id=COALESCE(account_id, ?),
         category_id=COALESCE(category_id, ?), category_source=CASE WHEN category_id IS NULL THEN ? ELSE category_source END, status='confirmed', updated_at=? WHERE id=?`,
    ).bind(mail.amount_minor, mail.currency, mail.amount_sgd_minor, mail.fx_rate, mail.fx_source, mail.account_id, mail.category_id, mail.category_source, now, apple.id),
    db.prepare("UPDATE raw_ingest SET transaction_id = ? WHERE transaction_id = ?").bind(apple.id, mail.id),
    db.prepare("UPDATE duplicate_candidates SET resolved = 1 WHERE id = ?").bind(candidateId),
    db.prepare("DELETE FROM transactions WHERE id = ?").bind(mail.id),
  ]);
  return (await db.prepare("SELECT * FROM transactions WHERE id = ?").bind(apple.id).first<Transaction>()) ?? null;
}

/** Text of the post-purchase push: "S$14.50 · Ya Kun · Coffee — S$96 left this week" (v2 A), or the month form when there is no allowance. */
export async function buildPurchaseNudgeBody(env: Env, deps: Deps, t: Transaction): Promise<string> {
  const month = sgtMonth(t.occurred_at);
  const rows = await loadSummaryRows(env.DB, month);
  const s = summarizeMonth(rows, month, deps.now());
  const prog = monthProgress(deps.now());
  const lifestyle = s.byGroup.find((g) => g.id === "lifestyle")?.spent ?? 0;
  const cat = t.category_id ? (await env.DB.prepare("SELECT name FROM categories WHERE id = ?").bind(t.category_id).first<{ name: string }>())?.name ?? null : null;
  const wk = await loadWeekAllowance(env.DB, deps.now());
  return purchaseNudgeBody({
    amountMinor: t.amount_minor, currency: t.currency, merchant: t.merchant, categoryName: cat,
    lifestyleSpentSgd: lifestyle, lifestyleBudgetSgd: await lifestyleBudget(env.DB, month),
    day: prog.day, daysInMonth: prog.daysInMonth,
    weekLeftSgd: wk.allowance.hasAllowance ? wk.allowance.total - wk.spent : null,
  });
}

/** Post-purchase push after a newly auto-captured transaction (spec §7). Exempt from the nudge gate (limit, quiet hours). */
export async function pushPurchaseNudge(env: Env, deps: Deps, t: Transaction): Promise<void> {
  if ((await getSetting(env.DB, "push_post_purchase")) === "0") return;
  const body = await buildPurchaseNudgeBody(env, deps, t);
  await sendPushToAll(env, deps, { title: "Okanary", body, url: `/transactions?edit=${t.id}`, tag: "purchase" });
}

/** Lifestyle group budget for the month if one exists (budgets UI arrives in Phase 4). */
export async function lifestyleBudget(db: D1Database, month: string): Promise<number | null> {
  const r = await db
    .prepare("SELECT monthly_amount_sgd_minor AS v FROM budgets WHERE scope = 'group' AND ref_id = 'lifestyle' AND effective_from <= ? ORDER BY effective_from DESC LIMIT 1")
    .bind(month)
    .first<{ v: number }>();
  return r?.v ?? null;
}
