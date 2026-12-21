import { Hono } from "hono";
import { z } from "zod";
import { normalizeMerchant, parseShortcutAmount } from "@okanary/core";
import type { AppEnv } from "../env";
import { captureTransaction, mergeDuplicatePair } from "../capture";
import { loadCard } from "../cards";
import { missingAmountWhere, RAW_REVIEW_WHERE, REVIEW_WHERE, TXN_WITH_GROUP_SQL } from "../db";
import { ulid } from "../util";

export const review = new Hono<AppEnv>();

review.get("/review", async (c) => {
  const items = (await c.env.DB.prepare(`${TXN_WITH_GROUP_SQL} WHERE ${REVIEW_WHERE} ORDER BY t.occurred_at DESC LIMIT 200`).all()).results;
  const failed = (
    await c.env.DB.prepare(`SELECT id, source, received_at, payload, error FROM raw_ingest WHERE ${RAW_REVIEW_WHERE} ORDER BY received_at DESC LIMIT 50`).all()
  ).results;
  const cands = (await c.env.DB.prepare("SELECT id, txn_id, other_id, created_at FROM duplicate_candidates WHERE resolved = 0 ORDER BY created_at DESC LIMIT 50").all<{ id: string; txn_id: string; other_id: string }>()).results;
  const duplicates = [];
  for (const d of cands) {
    const [txn, other] = await Promise.all([d.txn_id, d.other_id].map((id) => c.env.DB.prepare(`${TXN_WITH_GROUP_SQL} WHERE t.id = ?`).bind(id).first()));
    if (txn && other) duplicates.push({ id: d.id, txn, other });
  }
  const no_amount = (await c.env.DB.prepare(
    `SELECT id, event_time, received_at, card_id, card_hint, merchant_raw, (SELECT display_name FROM cards WHERE cards.id = raw_events.card_id) AS card_name
     FROM raw_events WHERE ${missingAmountWhere(c.var.deps.now())} ORDER BY event_time DESC LIMIT 50`,
  ).all()).results;
  return c.json({ items, failed, duplicates, no_amount });
});

// ---- Wallet taps that arrived with no amount (yen and other foreign-currency taps): the owner types it in ----
const amountBody = z.object({ amount: z.string().trim().min(1).max(40), currency: z.string().trim().regex(/^[A-Za-z]{3}$/) });

review.post("/wallet-events/:id/amount", async (c) => {
  const db = c.env.DB;
  const p = amountBody.safeParse(await c.req.json().catch(() => null));
  if (!p.success) return c.json({ error: "amount and a 3-letter currency are required" }, 400);
  const amt = parseShortcutAmount(p.data.amount, p.data.currency.toUpperCase());
  if (!amt) return c.json({ error: "couldn't read that amount" }, 422);
  const ev = await db.prepare("SELECT id, card_id, card_hint, merchant_raw, event_time FROM raw_events WHERE id = ? AND source = 'wallet' AND status = 'incomplete' AND transaction_id IS NULL")
    .bind(c.req.param("id")).first<{ id: string; card_id: string | null; card_hint: string | null; merchant_raw: string | null; event_time: string }>();
  if (!ev) return c.json({ error: "not found or already added" }, 404);
  const card = ev.card_id ? await loadCard(db, ev.card_id) : null;
  const res = await captureTransaction(c.env, c.var.deps, {
    source: "applepay", occurred_at: ev.event_time, amount_minor: amt.amount_minor, currency: amt.currency, merchant_raw: ev.merchant_raw ?? "",
    account_id: card?.account_id ?? null, status: "pending", card_id: card ? card.id : null, raw_event_id: ev.id,
  });
  await db.prepare("UPDATE raw_events SET status = 'ok', amount_minor = ?, currency = ? WHERE id = ?").bind(amt.amount_minor, amt.currency, ev.id).run();
  return c.json({ ok: true, transaction_id: res.txn.id, merged: res.merged });
});

review.post("/wallet-events/:id/dismiss", async (c) => {
  const r = await c.env.DB.prepare("UPDATE raw_events SET status = 'ignored' WHERE id = ? AND source = 'wallet' AND status = 'incomplete' AND transaction_id IS NULL").bind(c.req.param("id")).run();
  return r.meta.changes ? c.json({ ok: true }) : c.json({ error: "not found" }, 404);
});

// ---- "Possible duplicate: merge?" (spec §4.3) ----
review.post("/duplicates/:id/merge", async (c) => {
  const t = await mergeDuplicatePair(c.env.DB, c.req.param("id"));
  return t ? c.json(t) : c.json({ error: "not found or not mergeable" }, 404);
});
review.post("/duplicates/:id/dismiss", async (c) => {
  const r = await c.env.DB.prepare("UPDATE duplicate_candidates SET resolved = 1 WHERE id = ? AND resolved = 0").bind(c.req.param("id")).run();
  return r.meta.changes ? c.json({ ok: true }) : c.json({ error: "not found" }, 404);
});

// ---- raw_ingest viewer (spec Phase 3) ----
review.get("/raw-ingest", async (c) => {
  const limit = Math.min(Number(c.req.query("limit")) || 50, 200);
  const rows = (await c.env.DB.prepare("SELECT id, source, received_at, parse_status, error, transaction_id, substr(payload, 1, 160) AS preview FROM raw_ingest ORDER BY received_at DESC LIMIT ?").bind(limit).all()).results;
  return c.json(rows);
});
review.get("/raw-ingest/:id", async (c) => {
  const r = await c.env.DB.prepare("SELECT * FROM raw_ingest WHERE id = ?").bind(c.req.param("id")).first();
  return r ? c.json(r) : c.json({ error: "not found" }, 404);
});

review.post("/raw-ingest/:id/dismiss", async (c) => {
  const r = await c.env.DB.prepare("UPDATE raw_ingest SET parse_status = 'dismissed' WHERE id = ? AND parse_status IN ('failed','review')").bind(c.req.param("id")).run();
  return r.meta.changes ? c.json({ ok: true }) : c.json({ error: "not found" }, 404);
});

// ---- merchant rules ("Always use Transport for GRAB?") ----
const ruleSchema = z.object({
  match_type: z.enum(["exact", "prefix", "contains", "regex"]).default("exact"),
  pattern: z.string().min(1).max(200),
  category_id: z.string().nullable(),
  set_excluded: z.union([z.literal(0), z.literal(1), z.boolean()]).transform((v) => (v ? 1 : 0)).default(0),
  priority: z.number().int().min(0).max(1000).default(0),
});

review.get("/rules", async (c) =>
  c.json((await c.env.DB.prepare("SELECT r.*, c.name AS category_name FROM merchant_rules r LEFT JOIN categories c ON c.id = r.category_id ORDER BY r.priority DESC, r.pattern").all()).results),
);

review.post("/rules", async (c) => {
  const p = ruleSchema.safeParse(await c.req.json().catch(() => null));
  if (!p.success) return c.json({ error: p.error.flatten() }, 400);
  const d = p.data;
  if (d.match_type === "regex") {
    try { new RegExp(d.pattern); } catch { return c.json({ error: "invalid regex" }, 400); }
  }
  if (!d.category_id && !d.set_excluded) return c.json({ error: "rule needs a category or set_excluded" }, 400);
  const pattern = d.match_type === "regex" ? d.pattern : normalizeMerchant(d.pattern);
  // one rule per (type, pattern): updating the category is what "Always use X" means when changing your mind
  const existing = await c.env.DB.prepare("SELECT id FROM merchant_rules WHERE match_type = ? AND pattern = ?").bind(d.match_type, pattern).first<{ id: string }>();
  const id = existing?.id ?? ulid();
  if (existing) await c.env.DB.prepare("UPDATE merchant_rules SET category_id = ?, set_excluded = ?, priority = ? WHERE id = ?").bind(d.category_id, d.set_excluded, d.priority, id).run();
  else await c.env.DB.prepare("INSERT INTO merchant_rules (id, match_type, pattern, category_id, set_excluded, priority) VALUES (?,?,?,?,?,?)").bind(id, d.match_type, pattern, d.category_id, d.set_excluded, d.priority).run();
  return c.json(await c.env.DB.prepare("SELECT * FROM merchant_rules WHERE id = ?").bind(id).first(), existing ? 200 : 201);
});

review.delete("/rules/:id", async (c) => {
  const r = await c.env.DB.prepare("DELETE FROM merchant_rules WHERE id = ?").bind(c.req.param("id")).run();
  return r.meta.changes ? c.json({ ok: true }) : c.json({ error: "not found" }, 404);
});
