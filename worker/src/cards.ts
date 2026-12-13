import {
  DEFAULT_CARD_CONFIG, computeCardPeriod, formatMoney, loadSingleCardConfig, periodDaysLeft, periodKeyFor, periodRange,
  resolveChannel, sgtDate, tapNext, type CardConfig, type TapContext, type CardConfigSet, type CardPeriodResult, type Channel, type EngineTxn,
} from "@okanary/core";
import type { Deps } from "./deps";
import type { Env } from "./env";
import { sendNudge } from "./nudge-gate";
import { nowIso, ulid } from "./util";

/**
 * Card Maximiser storage glue (docs/card-maximiser-spec.md). The maths lives in @okanary/core (card-rules.ts); this file
 * loads rows, calls it and writes period_summaries / per-transaction fields. Never throws into a capture: callers wrap.
 */

export interface CardRow {
  id: string; card_key: string; display_name: string; bank: string; network: string | null;
  last4: string; wallet_name: string | null; config_json: string; config_version: number; config_as_of: string;
  statement_day: number | null; active: number; account_id: string | null;
}
export interface LoadedCard extends Omit<CardRow, "last4"> { last4: string[]; config: CardConfig }

const parseLast4 = (s: string | null): string[] => { try { const v = JSON.parse(s ?? "[]"); return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; } catch { return []; } };

function hydrate(r: CardRow): LoadedCard {
  let config: CardConfig;
  try { config = loadSingleCardConfig(JSON.parse(r.config_json)); }
  catch (e) {
    // a hand-edited config that no longer validates: fall back to the shipped one for this card rather than breaking ingestion
    console.warn("card config invalid, using default", r.card_key, e instanceof Error ? e.message : String(e));
    config = DEFAULT_CARD_CONFIG.cards.find((c) => c.card_key === r.card_key) ?? loadSingleCardConfig(JSON.parse(r.config_json));
  }
  return { ...r, last4: parseLast4(r.last4), config: { ...config, as_of: r.config_as_of } };
}

/**
 * Make sure every card in the shipped config exists in `cards`, linked to an `accounts` row (the existing card identity used
 * by budgets, statements and the transaction list). A newer shipped config (as_of) replaces the stored rules but keeps the
 * owner's own fields: last four digits, Wallet name, statement day, active.
 */
export async function ensureCards(db: D1Database, config: CardConfigSet = DEFAULT_CARD_CONFIG): Promise<void> {
  const rows = (await db.prepare("SELECT card_key, config_as_of FROM cards").all<{ card_key: string; config_as_of: string }>()).results;
  const have = new Map(rows.map((r) => [r.card_key, r.config_as_of]));
  const now = nowIso();
  for (const c of config.cards) {
    const { last4: _l, wallet_name: _w, as_of: _a, ...rules } = c;
    const json = JSON.stringify({ ...rules, last4: [], wallet_name: c.wallet_name });
    const storedAsOf = have.get(c.card_key);
    if (storedAsOf === undefined) {
      const acct = await db
        .prepare("SELECT id FROM accounts WHERE archived = 0 AND (lower(wallet_card_name) = lower(?1) OR lower(name) = lower(?2)) LIMIT 1")
        .bind(c.wallet_name ?? "", c.display_name).first<{ id: string }>();
      const accountId = acct?.id ?? ulid();
      if (!acct) {
        await db.prepare("INSERT INTO accounts (id, name, kind, bank, wallet_card_name, currency) VALUES (?,?,?,?,?, 'SGD')")
          .bind(accountId, c.display_name, "credit", c.bank.toUpperCase(), c.wallet_name).run();
      }
      await db.prepare(
        `INSERT OR IGNORE INTO cards (id, card_key, display_name, bank, network, last4, wallet_name, config_json, config_version, config_as_of, statement_day, active, account_id, created_at, updated_at)
         VALUES (?,?,?,?,?, '[]', ?,?,?,?, NULL, 1, ?,?,?)`,
      ).bind(ulid(), c.card_key, c.display_name, c.bank, c.network, c.wallet_name, json, config.version, config.as_of, accountId, now, now).run();
    } else if (storedAsOf < config.as_of) {
      await db.prepare("UPDATE cards SET config_json = ?, config_version = ?, config_as_of = ?, display_name = ?, updated_at = ? WHERE card_key = ?")
        .bind(json, config.version, config.as_of, c.display_name, now, c.card_key).run();
    }
  }
}

export async function loadCards(db: D1Database, opts: { activeOnly?: boolean } = {}): Promise<LoadedCard[]> {
  await ensureCards(db);
  const rows = (await db.prepare(`SELECT * FROM cards ${opts.activeOnly ? "WHERE active = 1" : ""} ORDER BY created_at, card_key`).all<CardRow>()).results;
  return rows.map(hydrate);
}

export async function loadCard(db: D1Database, id: string): Promise<LoadedCard | null> {
  const r = await db.prepare("SELECT * FROM cards WHERE id = ?").bind(id).first<CardRow>();
  return r ? hydrate(r) : null;
}

/** The config set the engine and "Tap next" use: stored per-card rules (owner edits survive) + shipped keyword sets and order. */
export function configSetFor(cards: LoadedCard[]): CardConfigSet {
  return { ...DEFAULT_CARD_CONFIG, cards: cards.map((c) => c.config) };
}

/** Email alert: last four digits (prefer a card of the same bank). */
export async function cardForLast4(db: D1Database, last4: string | null, bank?: string): Promise<LoadedCard | null> {
  if (!last4) return null;
  const cards = (await loadCards(db)).filter((c) => c.last4.includes(last4));
  return cards.find((c) => c.bank === bank) ?? cards[0] ?? null;
}

/** Shortcuts: the Wallet card name (owner renames cards in Wallet to match wallet_name). */
export async function cardForWalletName(db: D1Database, name: string): Promise<LoadedCard | null> {
  const n = name.trim().toLowerCase();
  if (!n) return null;
  const cards = await loadCards(db);
  return cards.find((c) => (c.wallet_name ?? "").trim().toLowerCase() === n) ?? cards.find((c) => c.display_name.toLowerCase() === n) ?? cards.find((c) => c.last4.some((l) => n.includes(l))) ?? null;
}

interface TxnCardRow {
  id: string; card_id: string | null; occurred_at: string; amount_sgd_minor: number; currency: string; merchant: string | null; merchant_raw: string | null;
  channel: string | null; channel_override: string | null; is_refund: number; card_excluded: number | null; bucket_override: string | null;
  period_key: string | null; period_override: string | null; status: string;
}

/** Period a transaction counts in: the owner's override, else the one the card's period rules give. */
export function periodOf(card: LoadedCard, occurredAt: string): string {
  return periodKeyFor(card.config.period, occurredAt, card.statement_day);
}

/** Run the rules engine for one card and period without writing anything. */
export async function evaluateCardPeriod(db: D1Database, card: LoadedCard, periodKey: string): Promise<{ res: CardPeriodResult; spend: number; count: number }> {
  const rows = (await db.prepare(
    `SELECT id, card_id, occurred_at, amount_sgd_minor, currency, merchant, merchant_raw, channel, channel_override, is_refund, card_excluded,
            bucket_override, period_key, period_override, status
     FROM transactions WHERE card_id = ?1 AND status != 'void' AND COALESCE(period_override, period_key) = ?2`,
  ).bind(card.id, periodKey).all<TxnCardRow>()).results;
  const txns: EngineTxn[] = rows.map((r) => ({
    id: r.id, occurred_at: r.occurred_at, amount_sgd_minor: r.amount_sgd_minor, currency: r.currency,
    merchant: r.merchant_raw || r.merchant, channel: (r.channel_override ?? r.channel ?? "unknown") as Channel,
    is_refund: r.is_refund, excluded_override: r.card_excluded, bucket_override: r.bucket_override,
  }));
  const res = computeCardPeriod(card.config, txns, DEFAULT_CARD_CONFIG.keyword_sets);
  const spend = rows.reduce((s, r) => s + (r.is_refund ? -r.amount_sgd_minor : r.amount_sgd_minor), 0);
  return { res, spend, count: rows.length };
}

/**
 * Re-run the rules engine for one card and period and materialise the results (spec: "after every write").
 * Writes bucket_key / est_points / amaze_fee_minor on each transaction and replaces that period's summary rows.
 */
export async function recomputeCardPeriod(db: D1Database, card: LoadedCard, periodKey: string): Promise<CardPeriodResult> {
  const { res, spend, count } = await evaluateCardPeriod(db, card, periodKey);
  const now = nowIso();
  const stmts: D1PreparedStatement[] = res.txns.map((t) =>
    db.prepare("UPDATE transactions SET bucket_key = ?, est_points = ?, amaze_fee_minor = ? WHERE id = ?").bind(t.bucket_key, t.est_points, t.amaze_fee_minor || null, t.id));
  stmts.push(db.prepare("DELETE FROM period_summaries WHERE card_id = ? AND period_key = ?").bind(card.id, periodKey));
  const ins = `INSERT INTO period_summaries (card_id, bucket_key, period_key, spend_sgd_minor, eligible_sgd_minor, unverified_sgd_minor, min_spend_sgd_minor, cap_sgd_minor,
     cap_used_sgd_minor, state, base_points, est_points, points_if_min_met, est_miles, txn_count, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;
  for (const b of res.buckets) {
    stmts.push(db.prepare(ins).bind(card.id, b.key, periodKey, b.spend_minor, b.eligible_minor, b.unverified_minor, b.min_spend_minor, b.cap_minor,
      b.cap_used_minor, b.state, 0, b.bonus_points, b.bonus_points_if_min_met, 0, b.txn_count, now));
  }
  stmts.push(db.prepare(ins).bind(card.id, "_card", periodKey, spend, 0, 0, null, null, 0, null, res.base_points, res.est_points,
    res.projected_points_if_min_met, res.est_miles, count, now));
  await db.batch(stmts);
  return res;
}

/**
 * After a transaction changed: (re)derive its card fields (period, channel) and recompute every period it touched.
 * `before` is the period it counted in before the change, if any.
 */
export async function refreshTxnCard(db: D1Database, txnId: string, before?: { card_id: string | null; period: string | null }): Promise<{ card: LoadedCard; periodKey: string; result: CardPeriodResult } | null> {
  const t = await db.prepare("SELECT id, card_id, occurred_at, period_key, period_override FROM transactions WHERE id = ?").bind(txnId)
    .first<{ id: string; card_id: string | null; occurred_at: string; period_key: string | null; period_override: string | null }>();
  const touched: { card: LoadedCard; period: string }[] = [];
  if (before?.card_id && before.period && (!t || before.card_id !== t.card_id || before.period !== (t.period_override ?? t.period_key))) {
    const old = await loadCard(db, before.card_id);
    if (old) touched.push({ card: old, period: before.period });
  }
  let target: { card: LoadedCard; periodKey: string } | null = null;
  if (t?.card_id) {
    const card = await loadCard(db, t.card_id);
    if (card) {
      const pk = periodOf(card, t.occurred_at);
      if (pk !== t.period_key) await db.prepare("UPDATE transactions SET period_key = ? WHERE id = ?").bind(pk, t.id).run();
      const effective = t.period_override ?? pk;
      touched.push({ card, period: effective });
      target = { card, periodKey: effective };
    }
  }
  const done = new Set<string>();
  let result: CardPeriodResult | null = null;
  for (const x of touched) {
    const k = `${x.card.id}:${x.period}`;
    if (done.has(k)) continue;
    done.add(k);
    const r = await recomputeCardPeriod(db, x.card, x.period);
    if (target && x.card.id === target.card.id && x.period === target.periodKey) result = r;
  }
  return target && result ? { ...target, result } : null;
}

/** Current-period engine results for every active card (read-only), keyed by card_key, for "Tap next". */
export async function currentCardResults(db: D1Database, now: Date, cards?: LoadedCard[]): Promise<Record<string, CardPeriodResult>> {
  const out: Record<string, CardPeriodResult> = {};
  for (const c of cards ?? (await loadCards(db, { activeOnly: true }))) out[c.card_key] = (await evaluateCardPeriod(db, c, periodOf(c, now.toISOString()))).res;
  return out;
}

/** "Tap next" context a bucket belongs to (for the cap-reached push). */
function contextOfBucket(cardKey: string, bucketKey: string): TapContext | null {
  for (const ctx of ["in_store", "online", "overseas"] as const) if (DEFAULT_CARD_CONFIG.tap_next[ctx].some((s) => s.card_key === cardKey && s.bucket_key === bucketKey)) return ctx;
  return null;
}

/**
 * Everything that follows a write to a card transaction: re-derive its period, recompute the period(s), flag a possible
 * physical tap for review, and send cap alerts. Never throws (ingestion must not fail because of the rules engine).
 */
export async function afterCardWrite(env: Env, deps: Deps, txnId: string, before?: { card_id: string | null; period: string | null }): Promise<void> {
  try {
    const r = await refreshTxnCard(env.DB, txnId, before);
    if (!r) return;
    const earn = r.result.txns.find((t) => t.id === txnId);
    if (earn?.cap_only) {
      await env.DB.prepare("UPDATE transactions SET needs_review = 1, review_reason = 'physical_tap' WHERE id = ? AND review_reason IS NULL").bind(txnId).run();
    }
    const capped = r.result.buckets.find((b) => b.key === earn?.bucket_key && b.cap_reached);
    let next: string | null = null;
    if (capped) {
      const ctx = contextOfBucket(r.card.card_key, capped.key);
      const cards = await loadCards(env.DB, { activeOnly: true });
      if (ctx) {
        const pick = tapNext(configSetFor(cards), await currentCardResults(env.DB, deps.now(), cards), ctx, new Set(cards.map((c) => c.card_key)));
        if (pick && pick.card_key !== r.card.card_key) {
          const c = cards.find((x) => x.card_key === pick.card_key);
          next = c ? `${c.wallet_name || c.display_name}${pick.via ? ` via ${pick.via}` : ""}` : null;
        }
      }
    }
    await checkCardCapAlerts(env, deps, r.card, r.periodKey, r.result, next);
  } catch (e) {
    console.warn("card rules engine failed", e instanceof Error ? e.message : String(e));
  }
}

/** Stored channel for a transaction given what has been seen so far. */
export function channelFor(walletSeen: boolean, emailHint: string | null | undefined): Channel {
  return resolveChannel({ walletSeen, emailHint });
}

// ----------------------------------------------------------------------------------------------------------- push alerts

const fmt = (m: number) => formatMoney(m, "SGD", { compact: true });

/** Insert-or-ignore into alert_log; true only the first time (once per bucket per period). */
async function once(db: D1Database, kind: string, ref: string, period: string): Promise<boolean> {
  const r = await db.prepare("INSERT OR IGNORE INTO alert_log (id, kind, ref, period, sent_at) VALUES (?,?,?,?,?)").bind(ulid(), kind, ref, period, nowIso()).run();
  return !!r.meta.changes;
}

function shortName(card: LoadedCard): string {
  return card.wallet_name || card.display_name;
}

/**
 * Cap alerts after a write (spec "Push alerts"): 90% of cap and cap reached, once per bucket per period, current period only.
 * Goes through the nudge gate (daily limit, quiet hours).
 */
export async function checkCardCapAlerts(env: Env, deps: Deps, card: LoadedCard, periodKey: string, res: CardPeriodResult, next?: string | null): Promise<string[]> {
  if (periodKey !== periodOf(card, deps.now().toISOString())) return [];
  const sent: string[] = [];
  for (const b of res.buckets) {
    if (b.cap_minor == null || b.cap_minor <= 0) continue;
    const ref = `${card.card_key}:${b.cap_group ?? b.key}`;
    const label = b.label.split(" (")[0]!.toLowerCase();
    if (b.cap_reached) {
      if (await once(env.DB, "card_cap", ref, `${periodKey}:100`)) {
        await once(env.DB, "card_cap", ref, `${periodKey}:90`); // don't send the 90% one afterwards
        const tail = next ? ` Tap ${next} next.` : "";
        await sendNudge(env, deps, { title: "Card Maximiser", body: `${shortName(card)} ${label} cap reached.${tail}`, url: "/cards", tag: `card-cap-${ref}` }, "card_cap");
        sent.push(`${ref}:100`);
      }
    } else if (b.cap_used_minor * 10 >= b.cap_minor * 9) {
      if (await once(env.DB, "card_cap", ref, `${periodKey}:90`)) {
        await sendNudge(env, deps, {
          title: "Card Maximiser",
          body: `${shortName(card)} ${label}: ${fmt(b.cap_used_minor)} of ${fmt(b.cap_minor)}. Switch after ${fmt(b.cap_minor - b.cap_used_minor)}.`,
          url: "/cards", tag: `card-cap-${ref}`,
        }, "card_cap");
        sent.push(`${ref}:90`);
      }
    }
  }
  return sent;
}

/** Daily: 5 days (or fewer) before period end and below a bucket's minimum spend (once per bucket per period). */
export async function checkCardMinimumAlerts(env: Env, deps: Deps): Promise<string[]> {
  const sent: string[] = [];
  const today = sgtDate(deps.now());
  for (const card of await loadCards(env.DB, { activeOnly: true })) {
    if (!card.config.buckets.some((b) => b.min_spend_sgd != null)) continue;
    const pk = periodOf(card, deps.now().toISOString());
    const left = periodDaysLeft(periodRange(card.config.period, pk, card.statement_day), today);
    if (left > 5 || left <= 0) continue;
    const res = await recomputeCardPeriod(env.DB, card, pk);
    for (const b of res.buckets) {
      if (b.min_spend_minor == null || b.min_met || b.spend_minor <= 0) continue; // nothing spent: the owner isn't using this bucket
      if (!(await once(env.DB, "card_min", `${card.card_key}:${b.key}`, pk))) continue;
      const label = b.label.split(" (")[0]!.toLowerCase();
      await sendNudge(env, deps, {
        title: "Card Maximiser",
        body: `${shortName(card)} ${label}: ${fmt(b.spend_minor)} of the ${fmt(b.min_spend_minor)} minimum, ${left} day${left === 1 ? "" : "s"} left.`,
        url: "/cards", tag: `card-min-${card.card_key}-${b.key}`,
      }, "card_min");
      sent.push(`${card.card_key}:${b.key}`);
    }
  }
  return sent;
}

const NO_EMAIL_MS = 24 * 3600_000;

/**
 * Hourly: a Shortcuts-only transaction with no bank email after 24 hours goes to the review queue (alert threshold too high,
 * or the payment was declined), with one gated push per transaction.
 */
export async function flagWalletOnlyTxns(env: Env, deps: Deps): Promise<number> {
  const cutoff = new Date(deps.now().getTime() - NO_EMAIL_MS).toISOString();
  const rows = (await env.DB.prepare(
    `SELECT t.id, c.display_name, c.wallet_name FROM transactions t JOIN cards c ON c.id = t.card_id
     WHERE t.confirmed = 0 AND t.needs_review = 0 AND t.status != 'void' AND t.occurred_at < ? LIMIT 50`,
  ).bind(cutoff).all<{ id: string; display_name: string; wallet_name: string | null }>()).results;
  for (const r of rows) {
    await env.DB.prepare("UPDATE transactions SET needs_review = 1, review_reason = 'no_email_24h' WHERE id = ?").bind(r.id).run();
    if (await once(env.DB, "card_no_email", r.id, "once")) {
      await sendNudge(env, deps, { title: "Card Maximiser", body: `Check alert threshold for ${r.wallet_name || r.display_name}.`, url: "/cards#review", tag: `card-noemail-${r.id}` }, "card_no_email");
    }
  }
  return rows.length;
}

/** Daily: if more than 20% of a bank's alerts in the last day needed the LLM fallback, its template probably changed. */
export async function checkLlmFallbackShare(env: Env, deps: Deps): Promise<string[]> {
  const since = new Date(deps.now().getTime() - 24 * 3600_000).toISOString();
  const rows = (await env.DB.prepare(
    `SELECT bank, COUNT(*) AS n, SUM(parse_source = 'llm') AS llm FROM raw_events
     WHERE source = 'email' AND received_at >= ? AND bank IS NOT NULL AND status != 'ignored' GROUP BY bank`,
  ).bind(since).all<{ bank: string; n: number; llm: number }>()).results;
  const out: string[] = [];
  for (const r of rows) {
    if (r.n < 3 || r.llm * 5 <= r.n) continue; // > 20%, with a small floor so one odd email doesn't alert
    if (!(await once(env.DB, "card_llm_share", r.bank, sgtDate(deps.now())))) continue;
    await sendNudge(env, deps, { title: "Okanary", body: `${r.llm} of ${r.n} ${r.bank.toUpperCase()} alerts today needed the AI fallback. The bank may have changed its email layout.`, url: "/cards#review", tag: `card-llm-${r.bank}` }, "card_llm_share");
    out.push(r.bank);
  }
  return out;
}
