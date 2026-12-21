import { Hono } from "hono";
import { z } from "zod";
import { parseShortcutAmount, sgtLocalToUtc } from "@okanary/core";
import { runAlertsInBackground } from "../alerts";
import { captureTransaction, pushPurchaseNudge } from "../capture";
import { sendPushToAll } from "../push";
import { cardForWalletName } from "../cards";
import { handleEmail } from "../email";
import type { AppEnv } from "../env";
import { getSetting, setSetting } from "../settings";
import { looksLikeJwt, verifyGoogleIdToken } from "../google-id";
import { ulid } from "../util";

export const ingest = new Hono<AppEnv>();

// ---- auth: bearer INGEST_TOKEN, constant-time, plus a best-effort per-isolate rate limit ----
async function sha256(s: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
}
async function safeEqual(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([sha256(a), sha256(b)]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i]! ^ y[i]!;
  return d === 0;
}

/** The token rotated from Settings (stored in D1) wins; the INGEST_TOKEN secret is the bootstrap value. */
export async function effectiveIngestToken(db: D1Database, envToken?: string): Promise<string | null> {
  return (await getSetting(db, "ingest_token")) ?? envToken ?? null;
}

const hits: number[] = [];
export const _resetRateLimit = () => { hits.length = 0; };
const RATE_LIMIT = 60; // per minute per isolate; add a Cloudflare WAF rate-limit rule for a hard cap (README)
function rateLimited(now: number): boolean {
  while (hits.length && now - hits[0]! > 60_000) hits.shift();
  if (hits.length >= RATE_LIMIT) return true;
  hits.push(now);
  return false;
}

/**
 * The Gmail intake also accepts the owner's Apps Script without a shared secret (D-92): a Google ID token
 * (ScriptApp.getIdentityToken()) for the email in setting gmail_owner_email, issued to the audience in setting
 * gmail_script_aud. A valid token for the owner with an audience not approved yet is refused, and its audience is
 * kept in gmail_script_aud_seen so the owner (or Claude, with their go-ahead) can approve that one script.
 */
async function googleScriptAllowed(c: { env: AppEnv["Bindings"]; var: AppEnv["Variables"] }, bearer: string): Promise<"ok" | "unapproved" | "no"> {
  if (!looksLikeJwt(bearer)) return "no";
  const owner = (await getSetting(c.env.DB, "gmail_owner_email"))?.trim().toLowerCase();
  if (!owner) return "no";
  const claims = await verifyGoogleIdToken(bearer, c.var.deps).catch(() => null);
  if (!claims || claims.email !== owner) return "no";
  const aud = await getSetting(c.env.DB, "gmail_script_aud");
  if (aud && aud === claims.aud) return "ok";
  await setSetting(c.env.DB, "gmail_script_aud_seen", claims.aud);
  return "unapproved";
}

ingest.use("*", async (c, next) => {
  const bearer = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "")?.[1]?.trim() ?? "";
  if (c.req.path.endsWith("/gmail") && looksLikeJwt(bearer)) {
    const g = await googleScriptAllowed(c, bearer);
    if (g === "unapproved") return c.json({ error: "this Google script isn't approved in Okanary yet" }, 403);
    if (g === "no") return c.json({ error: "unauthorized" }, 401);
    if (rateLimited(c.var.deps.now().getTime())) return c.json({ error: "rate limited" }, 429);
    return next();
  }
  const token = await effectiveIngestToken(c.env.DB, c.env.INGEST_TOKEN);
  if (!token) return c.json({ error: "ingest not configured" }, 503);
  const m = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
  if (!m || !(await safeEqual(m[1]!.trim(), token))) return c.json({ error: "unauthorized" }, 401);
  if (rateLimited(c.var.deps.now().getTime())) return c.json({ error: "rate limited" }, 429);
  await next();
});

const applePaySchema = z.object({
  amount: z.union([z.string(), z.number()]),
  merchant: z.string().max(300).default(""),
  card: z.string().max(200).default(""),
  ts: z.string().max(100).optional(),
});

/** Wallet card name -> account: wallet_card_name, then account name, then a last4 mentioned in the card text. */
async function matchAccount(db: D1Database, card: string): Promise<string | null> {
  if (!card.trim()) return null;
  const accts = (await db.prepare("SELECT id, name, last4, wallet_card_name FROM accounts WHERE archived = 0").all<{ id: string; name: string; last4: string | null; wallet_card_name: string | null }>()).results;
  const c = card.trim().toLowerCase();
  return (
    accts.find((a) => a.wallet_card_name && a.wallet_card_name.trim().toLowerCase() === c)?.id ??
    accts.find((a) => a.name.trim().toLowerCase() === c)?.id ??
    accts.find((a) => a.last4 && c.includes(a.last4))?.id ??
    null
  );
}

ingest.post("/applepay", async (c) => {
  const deps = c.var.deps;
  const rawText = await c.req.text();
  const rawId = ulid();
  const received = deps.now().toISOString();
  const logRaw = (status: string, error: string | null) =>
    c.env.DB.prepare("INSERT INTO raw_ingest (id, source, received_at, payload, parse_status, error) VALUES (?,?,?,?,?,?)").bind(rawId, "applepay", received, rawText, status, error).run();

  let body: z.infer<typeof applePaySchema>;
  try {
    body = applePaySchema.parse(JSON.parse(rawText));
  } catch {
    await logRaw("failed", "invalid JSON payload");
    return c.json({ error: "invalid payload" }, 400);
  }
  const amt = parseShortcutAmount(body.amount);
  if (!amt) {
    await logRaw("failed", "could not parse amount");
    return c.json({ error: "could not parse amount" }, 422);
  }

  // A retried POST carries the identical payload (incl. ts to the second): return the original instead of double counting.
  const dup = await c.env.DB.prepare("SELECT transaction_id FROM raw_ingest WHERE source = 'applepay' AND payload = ? AND transaction_id IS NOT NULL AND received_at > ? LIMIT 1")
    .bind(rawText, new Date(deps.now().getTime() - 5 * 60_000).toISOString()).first<{ transaction_id: string }>();
  if (dup) return c.json({ id: dup.transaction_id, duplicate: true }, 200);

  await logRaw("received", null);
  const now = deps.now();
  let occurred = now.toISOString();
  if (body.ts) {
    const ms = Date.parse(body.ts);
    if (!Number.isNaN(ms) && Math.abs(ms - now.getTime()) < 36 * 3600_000) occurred = new Date(ms).toISOString();
  }

  const card = await cardForWalletName(c.env.DB, body.card);
  const res = await captureTransaction(c.env, deps, {
    source: "applepay", occurred_at: occurred, amount_minor: amt.amount_minor, currency: amt.currency,
    merchant_raw: body.merchant, account_id: card?.account_id ?? (await matchAccount(c.env.DB, body.card)), status: "pending", raw_id: rawId,
    card_id: card?.id,
  });

  const t = res.txn;
  if (!res.merged) {
    // a merge into an existing (email) record was already notified when that one arrived
    const push = pushPurchaseNudge(c.env, deps, t).catch(() => undefined);
    try { c.executionCtx.waitUntil(push); } catch { await push; }
  }
  let ctx: { waitUntil(p: Promise<unknown>): void } | undefined;
  try { ctx = c.executionCtx; } catch { /* tests */ }
  await runAlertsInBackground(c.env, deps, ctx);
  return c.json({ id: t.id, status: t.status, category_id: t.category_id, category_source: t.category_source, merchant: t.merchant, merged: res.merged }, res.merged ? 200 : 201);
});

// ---- Card Maximiser: iOS Shortcuts Wallet trigger (docs/card-maximiser-spec.md, "Ingestion B") ----

const MAX_WALLET_BODY = 4096;
const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const p2 = (n: number) => String(n).padStart(2, "0");

/**
 * Shortcuts' "Current Date" arrives as ISO 8601 when the shortcut formats it (README), or in the phone's locale format
 * ("13 Dec 2026 at 2:05 PM", "Dec 13, 2026 at 14:05"); the latter carry no zone and are read as SGT. Null if unreadable.
 */
export function parseTappedAt(s: string): string | null {
  const t = s.trim();
  if (!t) return null;
  if (/^\d{4}-\d{2}-\d{2}T/.test(t)) { const ms = Date.parse(t); return Number.isNaN(ms) ? null : new Date(ms).toISOString(); }
  const m = /^(?:(\d{1,2})\s+([A-Za-z]{3,9})|([A-Za-z]{3,9})\s+(\d{1,2}),?)\s+(\d{4})(?:,|\s+at)?\s+(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp][Mm])?$/.exec(t);
  if (!m) return null;
  const day = +(m[1] ?? m[4])!;
  const month = MONTHS[(m[2] ?? m[3])!.slice(0, 3).toLowerCase()];
  let hh = +m[6]!;
  if (!month || day < 1 || day > 31 || hh > 23) return null;
  if (m[8]) { const pm = m[8].toLowerCase() === "pm"; if (hh === 12) hh = pm ? 12 : 0; else if (pm) hh += 12; }
  return sgtLocalToUtc(`${m[5]}-${p2(month)}-${p2(day)}`, `${p2(hh)}:${m[7]}`);
}

const walletSchema = z.object({
  card: z.string().max(200).default(""),
  merchant: z.string().max(300).default(""),
  name: z.string().max(300).default(""),
  amount: z.union([z.string().max(64), z.number()]).optional(),
  tapped_at: z.string().max(100).optional(),
});

/**
 * POST /api/ingest/wallet  {card, merchant, amount, name, tapped_at}
 *
 * Bearer auth + rate limit come from the middleware above. The event is recorded in raw_events (idempotent on
 * card + amount + tapped_at) and the response goes out straight away; dedup, categorisation and the rules engine run in
 * waitUntil. Blank merchant + zero amount (a known Shortcuts glitch) is stored as 'incomplete'; the email alert fills the gap.
 */
ingest.post("/wallet", async (c) => {
  const deps = c.var.deps;
  const db = c.env.DB;
  const raw = await c.req.text();
  if (raw.length > MAX_WALLET_BODY) return c.json({ error: "payload too large" }, 413);
  let body: z.infer<typeof walletSchema>;
  try { body = walletSchema.parse(JSON.parse(raw)); } catch { return c.json({ error: "invalid payload: expected JSON {card, merchant, amount, name, tapped_at}" }, 400); }

  const now = deps.now();
  const received = now.toISOString();
  let tappedAt = received;
  if (body.tapped_at) {
    const t = parseTappedAt(body.tapped_at);
    if (t && Math.abs(Date.parse(t) - now.getTime()) < 36 * 3600_000) tappedAt = t; // a wrong phone clock can't move it days away
  }
  const merchant = (body.merchant.trim() || body.name.trim()).slice(0, 300);
  const amountText = body.amount === undefined ? "" : String(body.amount).trim();
  if (/^[-−(]/.test(amountText)) return c.json({ error: "amount must be positive" }, 422);
  const amt = amountText ? parseShortcutAmount(body.amount!) : null;
  const zeroish = !amountText || /^[^\d]*[0.,\s]+[^\d]*$/.test(amountText); // "", "0", "0.0", "S$0.00"
  if (!amt && !zeroish) return c.json({ error: "could not parse amount" }, 422);

  const card = await cardForWalletName(db, body.card);
  const cardKey = card?.id ?? `name:${body.card.trim().toLowerCase()}`;
  const incomplete = !amt;
  const dedupeKey = incomplete ? `wallet:incomplete:${cardKey}:${tappedAt}` : `wallet:${cardKey}:${amt!.currency}${amt!.amount_minor}:${tappedAt}`;
  const eventId = ulid();
  const ins = await db.prepare(
    `INSERT OR IGNORE INTO raw_events (id, source, dedupe_key, card_id, card_hint, amount_minor, currency, merchant_raw, event_time, channel_hint, parse_source, status, received_at)
     VALUES (?, 'wallet', ?,?,?,?,?,?,?, 'contactless', 'shortcut', ?, ?)`,
  ).bind(eventId, dedupeKey, card?.id ?? null, body.card.trim() || null, amt?.amount_minor ?? null, amt?.currency ?? null, merchant || null, tappedAt,
    incomplete ? "incomplete" : card ? "ok" : "needs_review", received).run();
  if (!ins.meta.changes) {
    const prev = await db.prepare("SELECT id, transaction_id FROM raw_events WHERE dedupe_key = ?").bind(dedupeKey).first<{ id: string; transaction_id: string | null }>();
    return c.json({ ok: true, duplicate: true, event_id: prev?.id ?? null, transaction_id: prev?.transaction_id ?? null }, 200);
  }
  if (incomplete) {
    // A tap with a merchant but no amount is the foreign-currency case (Wallet sends 0 for yen etc.): no bank email will
    // fill it in reliably, so ask for the amount now, while the receipt is in hand. Blank-merchant glitches stay quiet.
    if (merchant && (await getSetting(db, "push_post_purchase")) !== "0") {
      const push = sendPushToAll(c.env, deps, {
        title: "Okanary", body: `Tap at ${merchant}${card ? ` (${card.display_name})` : ""} came without an amount. Add it?`, url: "/review", tag: `amount-${eventId}`,
      }).catch(() => undefined);
      try { c.executionCtx.waitUntil(push); } catch { await push; }
    }
    return c.json({ ok: true, event_id: eventId, status: "incomplete", card_matched: !!card }, 200);
  }

  const work = (async () => {
    const accountId = card?.account_id ?? (await matchAccount(db, body.card));
    const res = await captureTransaction(c.env, deps, {
      source: "applepay", occurred_at: tappedAt, amount_minor: amt!.amount_minor, currency: amt!.currency, merchant_raw: merchant,
      account_id: accountId, status: "pending",
      // a known non-miles card (legacy account) is fine; a card name nobody recognises goes to the review queue
      card_id: card ? card.id : accountId ? undefined : null, raw_event_id: eventId,
    });
    if (!res.merged) await pushPurchaseNudge(c.env, deps, res.txn).catch(() => undefined);
    return res;
  })();
  let ctx: { waitUntil(p: Promise<unknown>): void } | undefined;
  try { ctx = c.executionCtx; } catch { /* tests: no execution context, run inline */ }
  if (ctx) {
    ctx.waitUntil(work.then(() => runAlertsInBackground(c.env, deps, ctx)).catch((e) => console.error("wallet capture failed", (e as Error).message)));
    return c.json({ ok: true, event_id: eventId, status: "accepted", card_matched: !!card }, 200);
  }
  const res = await work;
  await runAlertsInBackground(c.env, deps, undefined);
  return c.json({ ok: true, event_id: eventId, status: "accepted", card_matched: !!card, transaction_id: res.txn.id, merged: res.merged }, 200);
});

// ---- Bank alerts from Gmail (owner's Apps Script, see web/src/lib/gmailScript.ts and DECISIONS D-91) ----
const MAX_GMAIL_BODY = 2 * 1024 * 1024;

/**
 * POST /api/ingest/gmail  body: the raw RFC 822 message (Apps Script GmailMessage.getRawContent()).
 * Bearer auth + rate limit come from the middleware above. Goes through the same handler as Email Routing, but only
 * Google's own (topmost) Authentication-Results header is trusted. Idempotent: re-sending a message is a no-op.
 * Always 200 with the outcome once the message was read, so the script marks it done; 400/413 for a bad body.
 */
ingest.post("/gmail", async (c) => {
  const raw = await c.req.arrayBuffer();
  if (raw.byteLength === 0) return c.json({ error: "empty body: expected the raw email" }, 400);
  if (raw.byteLength > MAX_GMAIL_BODY) return c.json({ error: "payload too large" }, 413);
  let ctx: { waitUntil(p: Promise<unknown>): void } | undefined;
  try { ctx = c.executionCtx; } catch { /* tests */ }
  const outcome = await handleEmail(
    { raw: new Response(raw).body!, rawSize: raw.byteLength, forward: async () => undefined },
    c.env, c.var.deps, ctx, { via: "gmail" },
  );
  return c.json({ ok: true, outcome }, 200);
});
