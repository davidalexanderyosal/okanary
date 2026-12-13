import { Hono } from "hono";
import { z } from "zod";
import { CHANNELS, mayPostNextPeriod, periodDaysLeft, periodRange, sgtDate, tapNext, type CardPeriodResult, type TapContext } from "@okanary/core";
import { configSetFor, evaluateCardPeriod, loadCard, loadCards, periodOf, recomputeCardPeriod, refreshTxnCard, type LoadedCard } from "../cards";
import type { AppEnv } from "../env";
import { nowIso } from "../util";

/** Card Maximiser API (docs/card-maximiser-spec.md, "UI and alerts"). Behind Cloudflare Access with the rest of /api. */
export const cards = new Hono<AppEnv>();

const shiftMonth = (key: string, delta: number) => {
  const [y, m] = key.split("-").map(Number) as [number, number];
  const i = y * 12 + (m - 1) + delta;
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`;
};

async function cardView(db: D1Database, card: LoadedCard, periodKey: string, today: string, res: CardPeriodResult) {
  const range = periodRange(card.config.period, periodKey, card.statement_day);
  const txns = (await db.prepare(
    `SELECT id, occurred_at, amount_minor, currency, amount_sgd_minor, merchant, merchant_raw, channel, channel_override, bucket_key, bucket_override,
            est_points, amaze_fee_minor, is_refund, card_excluded, needs_review, review_reason, confirmed, period_override
     FROM transactions WHERE card_id = ?1 AND status != 'void' AND COALESCE(period_override, period_key) = ?2 ORDER BY occurred_at DESC`,
  ).bind(card.id, periodKey).all<Record<string, unknown> & { id: string; occurred_at: string; amount_sgd_minor: number; is_refund: number; bucket_key: string | null }>()).results;
  const earn = new Map(res.txns.map((t) => [t.id, t]));
  // charges in the last 3 days of the period may post in the next one: shown as a buffer on the cap bar
  const nearEnd = new Map<string, number>();
  const rows = txns.map((t) => {
    const late = mayPostNextPeriod(range, t.occurred_at);
    if (late && t.bucket_key && !t.is_refund) nearEnd.set(t.bucket_key, (nearEnd.get(t.bucket_key) ?? 0) + t.amount_sgd_minor);
    const e = earn.get(t.id);
    return { ...t, may_post_next_period: late, excluded: e?.excluded ?? false, exclusion_reason: e?.exclusion_reason ?? null, cap_only: e?.cap_only ?? false, amaze: e?.amaze ?? false };
  });
  const year = periodKey.slice(0, 4);
  const ytd = await db.prepare("SELECT COALESCE(SUM(est_miles), 0) AS m FROM period_summaries WHERE card_id = ? AND bucket_key = '_card' AND period_key LIKE ? AND period_key != ?")
    .bind(card.id, `${year}-%`, periodKey).first<{ m: number }>();
  let expiry: string | null = null;
  if (card.config.points_expiry_months) {
    const first = await db.prepare("SELECT MIN(period_key) AS p FROM period_summaries WHERE card_id = ? AND bucket_key = '_card' AND est_points > 0 AND period_key >= ?")
      .bind(card.id, shiftMonth(periodKey, -card.config.points_expiry_months)).first<{ p: string | null }>();
    const from = first?.p ?? (res.est_points > 0 ? periodKey : null);
    expiry = from ? shiftMonth(from, card.config.points_expiry_months) : null;
  }
  return {
    id: card.id, card_key: card.card_key, display_name: card.display_name, bank: card.bank, network: card.network,
    last4: card.last4, wallet_name: card.wallet_name, statement_day: card.statement_day, active: !!card.active,
    points_currency: card.config.points_currency, miles_per_point: card.config.miles_per_point, as_of: card.config_as_of,
    period: { key: periodKey, type: card.config.period.type, start: range.start, end: range.end, days_left: periodDaysLeft(range, today) },
    totals: {
      base_points: res.base_points, bonus_points: res.bonus_points, est_points: res.est_points, est_miles: res.est_miles,
      projected_points_if_min_met: res.projected_points_if_min_met, projected_miles_if_min_met: res.projected_miles_if_min_met,
      amaze_fees_minor: res.amaze_fees_minor, excluded_minor: res.excluded_minor, ytd_miles: (ytd?.m ?? 0) + res.est_miles,
    },
    points_expiry_month: expiry,
    buckets: res.buckets.map((b) => ({ ...b, near_period_end_minor: nearEnd.get(b.key) ?? 0 })),
    transactions: rows,
  };
}

cards.get("/cards", async (c) => {
  const db = c.env.DB;
  const now = c.var.deps.now();
  const today = sgtDate(now);
  const all = await loadCards(db);
  const active = all.filter((x) => x.active);
  const results: Record<string, CardPeriodResult> = {};
  const views = [];
  for (const card of all) {
    const pk = c.req.query("period") && c.req.query("card") === card.id ? c.req.query("period")! : periodOf(card, now.toISOString());
    const res = (await evaluateCardPeriod(db, card, pk)).res;
    if (card.active && pk === periodOf(card, now.toISOString())) results[card.card_key] = res;
    views.push(await cardView(db, card, pk, today, res));
  }
  const set = configSetFor(active);
  const keys = new Set(active.map((x) => x.card_key));
  const pick = (ctx: TapContext) => {
    const p = tapNext(set, results, ctx, keys);
    if (!p) return null;
    const card = active.find((x) => x.card_key === p.card_key)!;
    return { ...p, card_id: card.id, wallet_name: card.wallet_name, bucket_label: card.config.buckets.find((b) => b.key === p.bucket_key)?.label ?? p.bucket_key };
  };
  const review = await db.prepare(
    "SELECT (SELECT COUNT(*) FROM transactions WHERE needs_review = 1 AND status != 'void') + (SELECT COUNT(*) FROM raw_events WHERE status = 'needs_review' AND transaction_id IS NULL) AS n",
  ).first<{ n: number }>();
  return c.json({
    as_of: set.as_of, sources: set.sources,
    tap_next: { in_store: pick("in_store"), online: pick("online"), overseas: pick("overseas") },
    review_count: review?.n ?? 0,
    cards: views,
  });
});

const cardPatch = z.object({
  last4: z.array(z.string().regex(/^\d{4}$/)).max(6).optional(),
  wallet_name: z.string().trim().max(60).nullable().optional(),
  statement_day: z.number().int().min(1).max(31).nullable().optional(),
  active: z.boolean().optional(),
});

/** Owner fields: last four digits (several after a replacement card), Wallet name, statement day, active. */
cards.patch("/cards/:id", async (c) => {
  const db = c.env.DB;
  const card = await loadCard(db, c.req.param("id"));
  if (!card) return c.json({ error: "not found" }, 404);
  const p = cardPatch.safeParse(await c.req.json().catch(() => null));
  if (!p.success) return c.json({ error: p.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") }, 400);
  const v = p.data;
  const now = nowIso();
  await db.prepare(
    `UPDATE cards SET last4 = COALESCE(?1, last4), wallet_name = CASE WHEN ?2 THEN ?3 ELSE wallet_name END,
       statement_day = CASE WHEN ?4 THEN ?5 ELSE statement_day END, active = COALESCE(?6, active), updated_at = ?7 WHERE id = ?8`,
  ).bind(v.last4 ? JSON.stringify([...new Set(v.last4)]) : null, v.wallet_name !== undefined ? 1 : 0, v.wallet_name ?? null,
    v.statement_day !== undefined ? 1 : 0, v.statement_day ?? null, v.active === undefined ? null : v.active ? 1 : 0, now, card.id).run();
  // keep the linked account (budgets, statements, legacy matching) in step
  if (card.account_id) {
    await db.prepare("UPDATE accounts SET last4 = COALESCE(?, last4), wallet_card_name = CASE WHEN ? THEN ? ELSE wallet_card_name END, statement_day = CASE WHEN ? THEN ? ELSE statement_day END WHERE id = ?")
      .bind(v.last4?.[0] ?? null, v.wallet_name !== undefined ? 1 : 0, v.wallet_name ?? null, v.statement_day !== undefined ? 1 : 0, v.statement_day ?? null, card.account_id).run();
  }
  if (v.statement_day !== undefined) await rekeyCard(db, card.id); // period boundaries moved
  return c.json({ ok: true });
});

/** Re-derive every period key of a card (statement day changed) and recompute the periods involved. */
async function rekeyCard(db: D1Database, cardId: string): Promise<void> {
  const card = (await loadCard(db, cardId))!;
  const rows = (await db.prepare("SELECT id, occurred_at, period_key FROM transactions WHERE card_id = ?").bind(cardId).all<{ id: string; occurred_at: string; period_key: string | null }>()).results;
  const periods = new Set<string>();
  const stmts: D1PreparedStatement[] = [];
  for (const r of rows) {
    const pk = periodOf(card, r.occurred_at);
    if (r.period_key) periods.add(r.period_key);
    periods.add(pk);
    if (pk !== r.period_key) stmts.push(db.prepare("UPDATE transactions SET period_key = ? WHERE id = ?").bind(pk, r.id));
  }
  if (stmts.length) await db.batch(stmts);
  await db.prepare("DELETE FROM period_summaries WHERE card_id = ?").bind(cardId).run();
  for (const p of periods) await recomputeCardPeriod(db, card, p);
}

/** Rebuild every card's period summaries (after a seed, a config change, or to repair). */
cards.post("/cards/recompute", async (c) => {
  const db = c.env.DB;
  let n = 0;
  for (const card of await loadCards(db)) {
    const rows = (await db.prepare("SELECT id, occurred_at, period_key FROM transactions WHERE card_id = ?").bind(card.id).all<{ id: string; occurred_at: string; period_key: string | null }>()).results;
    const stmts = rows.filter((r) => r.period_key !== periodOf(card, r.occurred_at)).map((r) => db.prepare("UPDATE transactions SET period_key = ? WHERE id = ?").bind(periodOf(card, r.occurred_at), r.id));
    if (stmts.length) await db.batch(stmts);
    const periods = (await db.prepare("SELECT DISTINCT COALESCE(period_override, period_key) AS p FROM transactions WHERE card_id = ? AND period_key IS NOT NULL").bind(card.id).all<{ p: string }>()).results;
    for (const { p } of periods) { await recomputeCardPeriod(db, card, p); n++; }
  }
  return c.json({ ok: true, periods: n });
});

/** "Delete all card data": wipes this card's raw_events, transactions and period_summaries. Body must name the card_key. */
cards.post("/cards/:id/delete-data", async (c) => {
  const db = c.env.DB;
  const card = await loadCard(db, c.req.param("id"));
  if (!card) return c.json({ error: "not found" }, 404);
  const body = await c.req.json<{ confirm?: string }>().catch(() => ({} as { confirm?: string }));
  if (body.confirm !== card.card_key) return c.json({ error: `send {"confirm":"${card.card_key}"} to delete` }, 400);
  const ids = (await db.prepare("SELECT id FROM transactions WHERE card_id = ?").bind(card.id).all<{ id: string }>()).results.map((r) => r.id);
  const stmts: D1PreparedStatement[] = [
    db.prepare("DELETE FROM raw_events WHERE card_id = ? OR transaction_id IN (SELECT id FROM transactions WHERE card_id = ?)").bind(card.id, card.id),
    db.prepare("DELETE FROM period_summaries WHERE card_id = ?").bind(card.id),
  ];
  // rows that point at these transactions are unlinked first (FKs), then the transactions go
  for (const t of ["raw_ingest", "wants", "income_events"]) stmts.push(db.prepare(`UPDATE ${t} SET transaction_id = NULL WHERE transaction_id IN (SELECT id FROM transactions WHERE card_id = ?)`).bind(card.id));
  stmts.push(db.prepare("DELETE FROM duplicate_candidates WHERE txn_id IN (SELECT id FROM transactions WHERE card_id = ?1) OR other_id IN (SELECT id FROM transactions WHERE card_id = ?1)").bind(card.id));
  stmts.push(db.prepare("DELETE FROM transactions WHERE card_id = ?").bind(card.id));
  await db.batch(stmts);
  return c.json({ ok: true, deleted_transactions: ids.length });
});

// ---- review queue ----

const REASON_TEXT: Record<string, string> = {
  unknown_card: "Card not recognised",
  llm: "Read by the AI fallback",
  ambiguous: "Matched one of several similar taps",
  no_email_24h: "No bank email after 24 hours",
  physical_tap: "Possible physical-card tap (base miles only)",
  refund: "Refund: check it",
};

cards.get("/cards/review", async (c) => {
  const db = c.env.DB;
  const txns = (await db.prepare(
    `SELECT t.id, t.occurred_at, t.amount_minor, t.currency, t.amount_sgd_minor, t.merchant, t.merchant_raw, t.card_id, t.channel, t.channel_override,
            t.bucket_key, t.bucket_override, t.review_reason, t.confirmed, t.is_refund, t.card_excluded, t.period_key, t.period_override,
            c.display_name AS card_name, (SELECT card_hint FROM raw_events r WHERE r.transaction_id = t.id AND r.card_hint IS NOT NULL LIMIT 1) AS card_hint
     FROM transactions t LEFT JOIN cards c ON c.id = t.card_id WHERE t.needs_review = 1 AND t.status != 'void' ORDER BY t.occurred_at DESC LIMIT 100`,
  ).all<Record<string, unknown> & { review_reason: string | null }>()).results;
  const events = (await db.prepare(
    "SELECT id, source, bank, received_at, card_hint, parse_source FROM raw_events WHERE status = 'needs_review' AND transaction_id IS NULL ORDER BY received_at DESC LIMIT 50",
  ).all()).results;
  return c.json({
    items: txns.map((t) => ({ ...t, reason_text: REASON_TEXT[t.review_reason ?? ""] ?? "Check this transaction" })),
    unreadable: events,
    cards: (await loadCards(db)).map((x) => ({ id: x.id, display_name: x.display_name, buckets: x.config.buckets.map((b) => ({ key: b.key, label: b.label })) })),
  });
});

const reviewAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("confirm") }),
  z.object({ action: z.literal("reassign"), card_id: z.string().min(1), remember_last4: z.boolean().optional() }),
  z.object({ action: z.literal("bucket"), bucket_key: z.string().min(1).nullable() }),
  z.object({ action: z.literal("exclude"), excluded: z.boolean().nullable() }),
  z.object({ action: z.literal("channel"), channel: z.enum(CHANNELS as [string, ...string[]]).nullable() }),
  z.object({ action: z.literal("period"), period: z.string().regex(/^\d{4}-\d{2}$/).nullable() }),
  z.object({ action: z.literal("refund"), is_refund: z.boolean() }),
]);

/** One-tap fixes: confirm, reassign card (optionally remembering a new last four), change bucket/channel/period, exclude. */
cards.post("/cards/review/:id", async (c) => {
  const db = c.env.DB;
  const id = c.req.param("id");
  const t = await db.prepare("SELECT id, card_id, COALESCE(period_override, period_key) AS period, needs_review FROM transactions WHERE id = ?").bind(id)
    .first<{ id: string; card_id: string | null; period: string | null; needs_review: number }>();
  if (!t) return c.json({ error: "not found" }, 404);
  const p = reviewAction.safeParse(await c.req.json().catch(() => null));
  if (!p.success) return c.json({ error: "invalid action" }, 400);
  const a = p.data;
  const now = nowIso();
  const before = { card_id: t.card_id, period: t.period };
  switch (a.action) {
    case "confirm":
      await db.prepare("UPDATE transactions SET needs_review = 0, confirmed = 1, status = CASE WHEN status = 'needs_review' THEN 'confirmed' ELSE status END, updated_at = ? WHERE id = ?").bind(now, id).run();
      break;
    case "reassign": {
      const card = await loadCard(db, a.card_id);
      if (!card) return c.json({ error: "unknown card" }, 400);
      await db.prepare("UPDATE transactions SET card_id = ?, account_id = COALESCE(?, account_id), period_override = NULL, needs_review = 0, updated_at = ? WHERE id = ?").bind(card.id, card.account_id, now, id).run();
      if (a.remember_last4) {
        // card replaced or renewed: the new last four digits arrive as an unknown card; remember them for next time
        const hint = await db.prepare("SELECT card_hint FROM raw_events WHERE transaction_id = ? AND source = 'email' AND card_hint GLOB '[0-9][0-9][0-9][0-9]' LIMIT 1").bind(id).first<{ card_hint: string }>();
        if (hint && !card.last4.includes(hint.card_hint)) await db.prepare("UPDATE cards SET last4 = ?, updated_at = ? WHERE id = ?").bind(JSON.stringify([...card.last4, hint.card_hint]), now, card.id).run();
      }
      await db.prepare("UPDATE raw_events SET card_id = ? WHERE transaction_id = ?").bind(card.id, id).run();
      break;
    }
    case "bucket":
      await db.prepare("UPDATE transactions SET bucket_override = ?, needs_review = 0, updated_at = ? WHERE id = ?").bind(a.bucket_key, now, id).run();
      break;
    case "exclude":
      await db.prepare("UPDATE transactions SET card_excluded = ?, needs_review = 0, updated_at = ? WHERE id = ?").bind(a.excluded === null ? null : a.excluded ? 1 : 0, now, id).run();
      break;
    case "channel":
      await db.prepare("UPDATE transactions SET channel_override = ?, needs_review = 0, updated_at = ? WHERE id = ?").bind(a.channel, now, id).run();
      break;
    case "period":
      await db.prepare("UPDATE transactions SET period_override = ?, updated_at = ? WHERE id = ?").bind(a.period, now, id).run();
      break;
    case "refund":
      await db.prepare("UPDATE transactions SET is_refund = ?, needs_review = 0, updated_at = ? WHERE id = ?").bind(a.is_refund ? 1 : 0, now, id).run();
      break;
  }
  await refreshTxnCard(db, id, before);
  return c.json({ ok: true });
});

/** An alert that couldn't be read (checked in Gmail by hand): dismiss it from the queue. */
cards.post("/cards/review/events/:id/dismiss", async (c) => {
  const r = await c.env.DB.prepare("UPDATE raw_events SET status = 'ignored' WHERE id = ? AND status = 'needs_review' AND transaction_id IS NULL").bind(c.req.param("id")).run();
  return r.meta.changes ? c.json({ ok: true }) : c.json({ error: "not found" }, 404);
});
