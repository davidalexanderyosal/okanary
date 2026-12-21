import PostalMime from "postal-mime";
import type { Transaction } from "@okanary/core";
import { runAlertsInBackground } from "./alerts";
import { captureTransaction, pushPurchaseNudge } from "./capture";
import { cardForLast4 } from "./cards";
import type { Deps } from "./deps";
import { GMAIL_FORWARDING_SENDER, NON_TRANSACTION_SUBJECT, bankForSender, dkimPass, receiptKindForSender, type AlertBank, type ReceiptKind } from "./email-auth";
import type { Env } from "./env";
import { extractWithAi } from "./parsers/ai";
import { htmlToText, stripPans, type ParsedAlert } from "./parsers/common";
import { parseAlert } from "./parsers";
import { handleAppleReceipt, handleGenericReceipt, type ReceiptOutcome } from "./receipts";
import { ulid } from "./util";

/** The subset of Cloudflare's ForwardableEmailMessage we use (keeps tests simple). */
export interface InboundEmail {
  raw: ReadableStream<Uint8Array>;
  rawSize: number;
  forward(to: string, headers?: Headers): Promise<void>;
}

export type EmailOutcome =
  | { action: "forwarded"; reason: "gmail-verification" | "error" }
  | { action: "dropped"; reason: "not-allowlisted" | "untrusted" | "too-large" }
  | { action: "ignored"; reason: "not-a-purchase" }
  | { action: "duplicate" }
  | { action: "captured"; transactionId: string; merged: boolean; status: Transaction["status"]; via: "template" | "llm"; cardId: string | null }
  | ReceiptOutcome
  | { action: "failed"; error: string };

const MAX_BYTES = 2 * 1024 * 1024;

async function forwardToOwner(env: Env, message: InboundEmail): Promise<void> {
  if (!env.FORWARD_TO) return;
  try { await message.forward(env.FORWARD_TO); } catch { /* destination unverified etc.: nothing more we can do */ }
}

async function sha256Hex(data: ArrayBuffer | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Legacy account (non-miles cards, e.g. a debit card) by last four digits. */
async function matchAccountByLast4(db: D1Database, last4: string | null, bank: string): Promise<string | null> {
  if (!last4) return null;
  const rows = (await db.prepare("SELECT id, bank FROM accounts WHERE last4 = ? AND archived = 0").bind(last4).all<{ id: string; bank: string | null }>()).results;
  return (rows.find((r) => r.bank?.toLowerCase().includes(bank)) ?? rows[0])?.id ?? null;
}

/**
 * Cloudflare Email Routing entry point (spec §4.2 and the Card Maximiser spec, "Worker behaviour").
 *
 * Bank alerts: allow-listed sender + aligned DKIM pass -> idempotency on SHA-256 of the raw message (and of its Message-ID)
 * -> PAN stripping -> bank template parser -> Workers AI fallback (flagged for review) -> raw_events + capture/dedup + rules
 * engine. The raw message is never stored and never forwarded; only parsed fields and the hash are kept.
 * Gmail's forwarding confirmation is passed through to the owner. Anything else that isn't a known receipt is dropped.
 * Unexpected errors forward the mail to the owner so nothing is silently lost.
 */
export interface EmailSource {
  /**
   * "routing" (default): Cloudflare Email Routing; any Authentication-Results header from Cloudflare may carry the DKIM pass.
   * "gmail": raw message sent by the owner's Apps Script (POST /api/ingest/gmail, bearer token). Only the TOPMOST
   * Authentication-Results header counts, and only when Google wrote it (authserv-id mx.google.com): headers lower down
   * were written by the sender and could be forged. Nothing is forwarded (the mail is already in Gmail).
   */
  via?: "routing" | "gmail";
}

/** The Authentication-Results values to trust for this source (see EmailSource). */
export function trustedAuthResults(headers: { key: string; value: string }[], via: EmailSource["via"]): string[] {
  const all = headers.filter((h) => h.key.toLowerCase() === "authentication-results").map((h) => h.value);
  if (via !== "gmail") return all;
  const top = all[0]?.trim() ?? "";
  return /^mx\.google\.com\s*;/i.test(top) ? [top] : [];
}

export async function handleEmail(message: InboundEmail, env: Env, deps: Deps, ctx?: { waitUntil(p: Promise<unknown>): void }, source: EmailSource = {}): Promise<EmailOutcome> {
  const forwardOrSkip = (m: InboundEmail) => (source.via === "gmail" ? Promise.resolve() : forwardToOwner(env, m));
  try {
    if (message.rawSize > MAX_BYTES) return { action: "dropped", reason: "too-large" };
    const buf = await new Response(message.raw).arrayBuffer();
    const mail = await PostalMime.parse(buf);
    const fromAddr = (mail.from?.address ?? "").toLowerCase();
    const fromDomain = fromAddr.split("@")[1] ?? "";

    if (fromAddr === GMAIL_FORWARDING_SENDER) {
      if (source.via === "gmail") return { action: "dropped", reason: "not-allowlisted" };
      await forwardToOwner(env, message);
      return { action: "forwarded", reason: "gmail-verification" };
    }
    const bank = bankForSender(fromAddr, env.ALERT_SENDERS, env.ALERT_SENDER_DOMAINS);
    // Receipt senders (Apple, Google Play, common services) are a separate category from bank alerts; banks win on a clash.
    const receiptKind: ReceiptKind | null = bank ? null : receiptKindForSender(fromAddr);
    if (!bank && !receiptKind) return { action: "dropped", reason: "not-allowlisted" };

    const auth = trustedAuthResults(mail.headers ?? [], source.via);
    if (!dkimPass(auth, fromDomain)) return { action: "dropped", reason: "untrusted" };

    const receivedAt = deps.now().toISOString();
    const sentAt = mail.date && !Number.isNaN(Date.parse(mail.date)) ? new Date(mail.date).toISOString() : receivedAt;
    const rawText = (mail.text?.trim() || htmlToText(mail.html ?? "")).slice(0, 20000);

    if (!bank) {
      // v2 S receipts keep their own raw_ingest flow (needed to re-match receipts later); bank alerts below store no body.
      const messageId = mail.messageId ?? "";
      const header = `${messageId ? `Message-ID: ${messageId}\n` : ""}Subject: ${mail.subject ?? ""}\n\n`;
      if (messageId) {
        const prefix = `Message-ID: ${messageId}\n`;
        const seen = await env.DB.prepare("SELECT 1 AS x FROM raw_ingest WHERE source LIKE 'email:%' AND substr(payload, 1, length(?1)) = ?1 LIMIT 1").bind(prefix).first();
        if (seen) return { action: "duplicate" };
      }
      const rawId = ulid();
      await env.DB.prepare("INSERT INTO raw_ingest (id, source, received_at, payload, parse_status) VALUES (?,?,?,?,?)")
        .bind(rawId, `email:${receiptKind}`, receivedAt, header + rawText, "received").run();
      return receiptKind === "apple" ? await handleAppleReceipt(env, deps, rawId, rawText) : await handleGenericReceipt(env, deps, rawId, header, rawText, sentAt);
    }

    return await handleBankAlert(env, deps, { bank, buf, mail, receivedAt, sentAt, rawText }, ctx);
  } catch (err) {
    console.error("email handler error", err instanceof Error ? err.message : String(err)); // message only: never bodies/headers
    await forwardOrSkip(message);
    return { action: "forwarded", reason: "error" };
  }
}

interface AlertInput {
  bank: AlertBank;
  buf: ArrayBuffer;
  mail: Awaited<ReturnType<typeof PostalMime.parse>>;
  receivedAt: string;
  sentAt: string;
  rawText: string;
}

async function handleBankAlert(env: Env, deps: Deps, a: AlertInput, ctx?: { waitUntil(p: Promise<unknown>): void }): Promise<EmailOutcome> {
  const db = env.DB;
  const dedupeKey = `email:${await sha256Hex(a.buf)}`;
  const altKey = a.mail.messageId ? `msgid:${await sha256Hex(a.mail.messageId.trim())}` : null;
  const seen = await db.prepare("SELECT 1 AS x FROM raw_events WHERE dedupe_key = ?1 OR (?2 IS NOT NULL AND alt_key = ?2) LIMIT 1").bind(dedupeKey, altKey).first();
  if (seen) return { action: "duplicate" }; // Gmail retried, or the same alert forwarded twice

  const subject = a.mail.subject ?? "";
  const eventId = ulid();
  const insertEvent = (status: string, p: ParsedAlert | null, extra: { card_id?: string | null; card_hint?: string | null; parse_source?: string | null } = {}) =>
    db.prepare(
      `INSERT OR IGNORE INTO raw_events (id, source, dedupe_key, alt_key, card_id, card_hint, bank, amount_minor, currency, amount_sgd_minor, merchant_raw,
         event_time, channel_hint, is_refund, parse_source, status, received_at) VALUES (?, 'email', ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(eventId, dedupeKey, altKey, extra.card_id ?? null, extra.card_hint ?? null, a.bank, p?.amount_minor ?? null, p?.currency ?? null, p?.sgd_minor ?? null,
      p?.merchant ?? null, p?.occurred_at ?? null, p?.channel_hint ?? null, p?.is_refund ? 1 : 0, extra.parse_source ?? null, status, a.receivedAt).run();

  if (NON_TRANSACTION_SUBJECT.test(subject)) {
    await insertEvent("ignored", null); // statement / payment-received / transfer notice: not a purchase, keep only the hash
    return { action: "ignored", reason: "not-a-purchase" };
  }

  // No card numbers, ever: strip anything PAN-like before parsing, the LLM or storage.
  const text = stripPans(a.rawText);
  const html = a.mail.html ? stripPans(a.mail.html) : null;
  if (text.stripped || html?.stripped) console.warn(`card alert (${a.bank}): stripped ${text.stripped + (html?.stripped ?? 0)} PAN-like number(s)`);
  if (env.DEV_LOG_RAW_EMAIL === "1") console.log(`[dev] ${a.bank} alert text:\n${text.text}`);

  let parsed = parseAlert(a.bank, { text: text.text, html: html?.text ?? null }, a.sentAt);
  let via: "template" | "llm" = "template";
  if (!parsed) {
    parsed = await extractWithAi(deps.ai, text.text, a.sentAt); // the alert body only, never other mail
    via = "llm";
  }
  if (!parsed) {
    await insertEvent("needs_review", null, { parse_source: "llm" }); // shown in the card review queue: "check this alert in Gmail"
    return { action: "failed", error: "unparseable" };
  }
  if (/\b(refund|reversal)\b/i.test(subject) || /\brefund(ed)?\b/i.test(text.text)) parsed = { ...parsed, is_refund: true };

  const card = await cardForLast4(db, parsed.card_last4, a.bank);
  const accountId = card?.account_id ?? (await matchAccountByLast4(db, parsed.card_last4, a.bank));
  const reviewReason = via === "llm" ? "llm" : parsed.is_refund ? "refund" : !card && !accountId ? "unknown_card" : null;
  const ins = await insertEvent(via === "llm" ? "needs_review" : "ok", parsed, { card_id: card?.id ?? null, card_hint: parsed.card_last4, parse_source: via });
  if (!ins.meta.changes) return { action: "duplicate" }; // a concurrent copy won the unique key

  const res = await captureTransaction(env, deps, {
    source: "email", occurred_at: parsed.occurred_at, amount_minor: parsed.amount_minor, currency: parsed.currency,
    amount_sgd_minor: parsed.sgd_minor, merchant_raw: parsed.merchant, account_id: accountId,
    status: via === "llm" ? "needs_review" : "confirmed", is_refund: parsed.is_refund,
    card_id: card?.id ?? (accountId ? undefined : null), channel_hint: parsed.channel_hint ?? null, raw_event_id: eventId, review_reason: reviewReason,
  });
  if (!res.merged) {
    const push = pushPurchaseNudge(env, deps, res.txn).catch(() => undefined);
    if (ctx) ctx.waitUntil(push); else await push;
  }
  await runAlertsInBackground(env, deps, ctx);
  return { action: "captured", transactionId: res.txn.id, merged: res.merged, status: res.txn.status, via, cardId: card?.id ?? null };
}
