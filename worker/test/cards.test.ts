import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { CARD_SAMPLE_EXPECTED } from "@okanary/core";
import { createApp } from "../src/app";
import { checkCardMinimumAlerts, checkLlmFallbackShare, ensureCards, flagWalletOnlyTxns, matchAccountForCard } from "../src/cards";
import type { Deps } from "../src/deps";
import type { Env } from "../src/env";
import { handleEmail, type InboundEmail } from "../src/email";
import { _resetRateLimit, parseTappedAt } from "../src/routes/ingest";

const TOKEN = "tok";
const e = { ...env, INGEST_TOKEN: TOKEN } as unknown as Env;
let NOW = new Date("2026-12-03T04:40:00Z"); // 12:40 SGT
const deps = (o: Partial<Deps> = {}): Deps => ({ now: () => NOW, fetch: (async () => new Response("{}", { status: 404 })) as typeof fetch, ...o });
const app = () => createApp(deps());
const json = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const wallet = (body: unknown, token = TOKEN) =>
  app().request("/api/ingest/wallet", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) }, e);
const count = async (sql: string) => (await env.DB.prepare(sql).first<{ n: number }>())!.n;
const bank = (name: string) => atob(env.BANK_FIXTURES[name]!);
function inbound(raw: string): InboundEmail {
  const bytes = Uint8Array.from(raw, (ch) => ch.charCodeAt(0) & 0xff);
  return { rawSize: bytes.byteLength, raw: new Response(bytes).body!, forward: async () => undefined };
}
/** DBS local-instore alert (S$8.40, 12:34 SGT, card 1111), optionally at another minute with its own Message-ID. */
const dbsAlert = (hhmm = "12:34", tag = "a") =>
  bank("dbs/local-instore").replace("03 DEC 12:34", `03 DEC ${hhmm}`).replace("fixture-dbs-local-instore-000000", `fixture-dbs-local-instore-${tag}`);
const cardId = async (key: string) => { await ensureCards(env.DB); return (await env.DB.prepare("SELECT id FROM cards WHERE card_key = ?").bind(key).first<{ id: string }>())!.id; };
const sgt = (hhmm: string, date = "2026-12-03") => `${date}T${hhmm}:00+08:00`;

beforeEach(async () => {
  _resetRateLimit();
  NOW = new Date("2026-12-03T04:40:00Z");
  await env.DB.exec("DELETE FROM duplicate_candidates; DELETE FROM raw_ingest; DELETE FROM raw_events; DELETE FROM period_summaries; DELETE FROM transactions; DELETE FROM cards; DELETE FROM accounts; DELETE FROM alert_log; DELETE FROM push_outbox; DELETE FROM fx_rates;");
  await env.DB.exec("DELETE FROM settings WHERE key NOT IN ('base_currency','timezone')");
});

describe("cards table", () => {
  it("is created from the shipped config, each card linked to an account; a newer config keeps the owner's fields", async () => {
    await ensureCards(env.DB);
    const rows = (await env.DB.prepare("SELECT card_key, wallet_name, account_id, config_as_of, last4 FROM cards ORDER BY card_key").all<Record<string, string>>()).results;
    expect(rows.map((r) => r.card_key)).toEqual(["citi_rewards", "dbs_ww", "uob_pv", "uob_vs"]);
    expect(rows.every((r) => r.account_id && r.config_as_of === "2026-12-07" && r.last4 === "[]")).toBe(true);
    const id = await cardId("uob_vs");
    await app().request(`/api/cards/${id}`, json("PATCH", { last4: ["1234"], wallet_name: "My VS", statement_day: 15 }), e);
    await env.DB.prepare("UPDATE cards SET config_as_of = '2026-01-01', config_json = '{}' WHERE id = ?").bind(id).run();
    await ensureCards(env.DB);
    expect(await env.DB.prepare("SELECT last4, wallet_name, statement_day, config_as_of FROM cards WHERE id = ?").bind(id).first())
      .toEqual({ last4: '["1234"]', wallet_name: "My VS", statement_day: 15, config_as_of: "2026-12-07" });
    expect(await env.DB.prepare("SELECT last4, wallet_card_name, statement_day FROM accounts WHERE id = (SELECT account_id FROM cards WHERE id = ?)").bind(id).first())
      .toEqual({ last4: "1234", wallet_card_name: "My VS", statement_day: 15 });
  });
  it("rejects bad owner input (last four must be four digits)", async () => {
    const id = await cardId("uob_vs");
    expect((await app().request(`/api/cards/${id}`, json("PATCH", { last4: ["12345"] }), e)).status).toBe(400);
  });
});

describe("accounts set up before Card Maximiser (old Settings screen)", () => {
  const acct = (id: string, name: string, kind: string, bank: string | null, last4: string | null, wallet: string | null, day: number | null) =>
    env.DB.prepare("INSERT INTO accounts (id, name, kind, bank, last4, wallet_card_name, statement_day) VALUES (?,?,?,?,?,?,?)").bind(id, name, kind, bank, last4, wallet, day).run();
  const txn = (id: string, account: string, at: string, minor: number, source: string, merchant: string) =>
    env.DB.prepare("INSERT INTO transactions (id, occurred_at, amount_minor, currency, amount_sgd_minor, status, source, merchant, account_id, created_at, updated_at) VALUES (?,?,?,'SGD',?,'confirmed',?,?,?,'x','x')")
      .bind(id, at, minor, minor, source, merchant, account).run();
  const card = (key: string) => env.DB.prepare("SELECT id, account_id, last4, wallet_name, statement_day FROM cards WHERE card_key = ?").bind(key)
    .first<{ id: string; account_id: string; last4: string; wallet_name: string; statement_day: number | null }>();

  beforeEach(async () => {
    await acct("a-dbs", "DBS Woman's World Card", "credit", "DBS", "1111", "DBS WW Card", 20);
    await acct("a-dbs-debit", "DBS Multiplier", "debit", "DBS", null, null, null);
    await acct("a-citi", "Citi card", "credit", "Citibank", "3333", "Citi Card", 5);
    await txn("old-tap", "a-dbs", "2026-12-01T04:00:00Z", 2_500, "applepay", "KOPI CORNER");
    await txn("old-email", "a-citi", "2026-12-02T10:00:00Z", 8_650, "email", "AMAZE* HAWKER HUB");
  });

  it("each card takes over the owner's account with its last four, Wallet name and statement day, and adopts its history", async () => {
    await ensureCards(env.DB);
    const dbs = (await card("dbs_ww"))!;
    const citi = (await card("citi_rewards"))!;
    expect(dbs).toMatchObject({ account_id: "a-dbs", last4: '["1111"]', wallet_name: "DBS WW Card", statement_day: 20 });
    expect(citi).toMatchObject({ account_id: "a-citi", last4: '["3333"]', wallet_name: "Citi Card", statement_day: 5 });
    expect(await count("SELECT COUNT(*) AS n FROM accounts")).toBe(5); // only the two UOB cards needed new accounts
    expect(await env.DB.prepare("SELECT card_id, channel, period_key FROM transactions WHERE id = 'old-tap'").first())
      .toEqual({ card_id: dbs.id, channel: "contactless", period_key: "2026-12" }); // DBS statement day 20: 21 Nov – 20 Dec
    expect(await env.DB.prepare("SELECT card_id, channel FROM transactions WHERE id = 'old-email'").first()).toEqual({ card_id: citi.id, channel: null });
    expect(await count(`SELECT COUNT(*) AS n FROM period_summaries WHERE card_id = '${dbs.id}' AND bucket_key = '_card'`)).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM transactions WHERE needs_review = 1")).toBe(0);
    await ensureCards(env.DB); // idempotent
    expect(await count("SELECT COUNT(*) AS n FROM cards")).toBe(4);
  });

  it("taps and bank emails then land on those cards by Wallet name and last four", async () => {
    await wallet({ card: "DBS  WW Card", merchant: "Kopi Corner", amount: "S$8.40", tapped_at: sgt("12:34") });
    const dbs = (await card("dbs_ww"))!;
    expect(await env.DB.prepare("SELECT card_id, account_id FROM transactions WHERE merchant_raw LIKE '%Kopi%' OR merchant LIKE '%Kopi%' ORDER BY created_at DESC LIMIT 1").first())
      .toEqual({ card_id: dbs.id, account_id: "a-dbs" });
    NOW = new Date("2026-12-03T04:45:00Z");
    const out = await handleEmail(inbound(dbsAlert()), e, deps());
    expect(out).toMatchObject({ cardId: dbs.id });
  });

  it("later edits in the old Settings screen reach the card (statement day re-keys its periods)", async () => {
    await ensureCards(env.DB);
    const res = await app().request("/api/accounts/a-dbs", json("PATCH", { last4: "4444", wallet_card_name: "DBS New", statement_day: 30 }), e);
    expect(res.status).toBe(200);
    expect(await card("dbs_ww")).toMatchObject({ last4: '["1111","4444"]', wallet_name: "DBS New", statement_day: 30 });
    expect(await env.DB.prepare("SELECT period_key FROM transactions WHERE id = 'old-tap'").first()).toEqual({ period_key: "2026-12" });
    await app().request("/api/accounts/a-dbs", json("PATCH", { statement_day: 25 }), e);
    // 1 Dec is after the 25 Nov statement: still the period ending 25 Dec
    expect(await env.DB.prepare("SELECT period_key FROM transactions WHERE id = 'old-tap'").first()).toEqual({ period_key: "2026-12" });
    expect(await count("SELECT COUNT(*) AS n FROM accounts WHERE id = 'a-dbs-debit'")).toBe(1);
  });

  it("matching is conservative: ambiguous or taken accounts are not taken over", () => {
    const a = (id: string, name: string, bank: string, kind = "credit", wallet: string | null = null) => ({ id, name, kind, bank, last4: null, wallet_card_name: wallet, statement_day: null });
    const ww = { card_key: "dbs_ww", display_name: "DBS Woman's World", bank: "dbs", wallet_name: "DBS WW" };
    const vs = { card_key: "uob_vs", display_name: "UOB Visa Signature", bank: "uob", wallet_name: "UOB VS" };
    expect(matchAccountForCard(ww, [a("1", "DBS Altitude", "DBS"), a("2", "DBS Live Fresh", "DBS")], new Set(), 1)).toBeNull();
    expect(matchAccountForCard(ww, [a("1", "DBS card", "DBS")], new Set(), 1)?.id).toBe("1");
    expect(matchAccountForCard(ww, [a("1", "DBS Altitude", "DBS", "credit", "DBS Altitude Visa")], new Set(), 1)).toBeNull(); // another DBS product
    expect(matchAccountForCard(ww, [a("1", "DBS card", "DBS")], new Set(["1"]), 1)).toBeNull();
    expect(matchAccountForCard(ww, [a("1", "Altitude", "DBS"), a("2", "Womans World", "DBS")], new Set(), 1)?.id).toBe("2");
    expect(matchAccountForCard(ww, [a("1", "Anything", "OCBC", "credit", "dbs ww")], new Set(), 1)?.id).toBe("1");
    const citi = { card_key: "citi_rewards", display_name: "Citi Rewards", bank: "citi", wallet_name: "Citi Rewards" };
    expect(matchAccountForCard(ww, [a("1", "DBS Woman’s World Card", "DBS", "credit", "DBS Woman’s World Card")], new Set(), 1)?.id).toBe("1"); // curly apostrophe
    expect(matchAccountForCard(citi, [a("1", "Citi Rewards World Mastercard", "Citibnk")], new Set(), 1)?.id).toBe("1"); // bank typo
    expect(matchAccountForCard(vs, [a("1", "UOB card", "UOB")], new Set(), 2)).toBeNull(); // two UOB cards: which one is unclear
    expect(matchAccountForCard(vs, [a("1", "UOB Visa Signature", "UOB")], new Set(), 2)?.id).toBe("1");
  });
});

describe("POST /api/ingest/wallet", () => {
  it("bearer token required (constant-time compare); 60 requests a minute", async () => {
    expect((await wallet({ card: "UOB VS", amount: "S$1" }, "wrong")).status).toBe(401);
    expect((await app().request("/api/ingest/wallet", { method: "POST", body: "{}" }, e)).status).toBe(401);
    for (let i = 0; i < 59; i++) await wallet({ card: "UOB VS", amount: "", merchant: "", tapped_at: sgt(`12:${String(i).padStart(2, "0")}`) });
    expect((await wallet({ card: "UOB VS", amount: "" })).status).toBe(200);
    expect((await wallet({ card: "UOB VS", amount: "" })).status).toBe(429);
  });
  it("validates: bad JSON 400, negative or unreadable amount 422, oversized body 413", async () => {
    expect((await wallet("not json")).status).toBe(400);
    expect((await wallet({ card: "UOB VS", amount: "-5.00" })).status).toBe(422);
    expect((await wallet({ card: "UOB VS", amount: "lots" })).status).toBe(422);
    expect((await wallet({ card: "UOB VS", amount: "S$1", merchant: "x".repeat(5000) })).status).toBe(413);
    expect(await count("SELECT COUNT(*) AS n FROM raw_events")).toBe(0);
  });
  it("a tap lands on the right card and bucket, contactless, unconfirmed until the email; replays are no-ops", async () => {
    const id = await cardId("uob_vs");
    const body = { card: "UOB VS", merchant: "Toast Box", amount: "S$12.50", name: "Toast Box", tapped_at: sgt("12:36") };
    const r = await (await wallet(body)).json<{ ok: boolean; transaction_id: string; card_matched: boolean }>();
    expect(r).toMatchObject({ ok: true, card_matched: true });
    expect(await env.DB.prepare("SELECT card_id, channel, confirmed, status, bucket_key, period_key, occurred_at, amount_minor FROM transactions").first())
      .toEqual({ card_id: id, channel: "contactless", confirmed: 0, status: "pending", bucket_key: "local_contactless", period_key: "2026-12", occurred_at: "2026-12-03T04:36:00.000Z", amount_minor: 1250 });
    expect(await (await wallet(body)).json()).toMatchObject({ duplicate: true, transaction_id: r.transaction_id });
    expect(await count("SELECT COUNT(*) AS n FROM transactions")).toBe(1);
  });
  it("blank merchant + zero amount is stored as incomplete; the bank email fills the gap and proves the tap", async () => {
    const id = await cardId("dbs_ww");
    await app().request(`/api/cards/${id}`, json("PATCH", { last4: ["1111"] }), e);
    expect(await (await wallet({ card: "DBS WW", merchant: "", amount: "0.0", tapped_at: sgt("12:33") })).json()).toMatchObject({ status: "incomplete" });
    expect(await count("SELECT COUNT(*) AS n FROM transactions")).toBe(0);
    await handleEmail(inbound(dbsAlert()), e, deps());
    expect(await env.DB.prepare("SELECT amount_minor, channel, occurred_at FROM transactions").first()).toEqual({ amount_minor: 840, channel: "contactless", occurred_at: "2026-12-03T04:33:00.000Z" });
    expect(await count("SELECT COUNT(*) AS n FROM raw_events WHERE transaction_id IS NOT NULL")).toBe(2);
  });
  it("a yen tap with a merchant but no amount waits in the Review inbox; typing the amount creates the transaction", async () => {
    const id = await cardId("uob_vs");
    await app().request(`/api/cards/${id}`, json("PATCH", { wallet_name: "UOB Visa Signature" }), e);
    expect(await (await wallet({ card: "UOB Visa Signature", merchant: "Lawson", amount: "¥0", tapped_at: sgt("12:33") })).json()).toMatchObject({ status: "incomplete", card_matched: true });
    // also a fully blank glitch tap: hidden for 20 minutes (a bank email may still fill it)
    await wallet({ card: "", merchant: "", amount: "", tapped_at: sgt("12:35") });
    const r1 = (await (await app().request("/api/review", {}, e)).json()) as { no_amount: { id: string; merchant_raw: string; card_name: string }[] };
    expect(r1.no_amount).toHaveLength(1);
    expect(r1.no_amount[0]).toMatchObject({ merchant_raw: "Lawson", card_name: expect.any(String) });
    const summary = (await (await app().request("/api/summary?month=2026-12", {}, e)).json()) as { reviewCount: number };
    expect(summary.reviewCount).toBeGreaterThanOrEqual(1);
    expect(await (await app().request(`/api/wallet-events/${r1.no_amount[0]!.id}/amount`, json("POST", { amount: "abc", currency: "JPY" }), e)).status).toBe(422);
    const ok = await app().request(`/api/wallet-events/${r1.no_amount[0]!.id}/amount`, json("POST", { amount: "1,280", currency: "JPY" }), e);
    expect(ok.status).toBe(200);
    expect(await env.DB.prepare("SELECT amount_minor, currency, card_id, merchant_raw, occurred_at FROM transactions").first())
      .toEqual({ amount_minor: 1280, currency: "JPY", card_id: id, merchant_raw: "Lawson", occurred_at: "2026-12-03T04:33:00.000Z" });
    expect(await count("SELECT COUNT(*) AS n FROM raw_events WHERE status = 'ok' AND transaction_id IS NOT NULL")).toBe(1);
    // second submit is refused, and the item has left the inbox
    expect(await (await app().request(`/api/wallet-events/${r1.no_amount[0]!.id}/amount`, json("POST", { amount: "1280", currency: "JPY" }), e)).status).toBe(404);
    expect(((await (await app().request("/api/review", {}, e)).json()) as { no_amount: unknown[] }).no_amount).toHaveLength(0);
  });
  it("a yen tap with no amount is completed by the UOB alert email (no typing needed)", async () => {
    const id = await cardId("uob_vs");
    await app().request(`/api/cards/${id}`, json("PATCH", { last4: ["4444"], wallet_name: "UOB Visa Signature" }), e);
    expect(await (await wallet({ card: "UOB Visa Signature", merchant: "Lawson", amount: "¥0", tapped_at: sgt("12:33") })).json()).toMatchObject({ status: "incomplete" });
    const mail = [
      "Authentication-Results: mx.cloudflare.net; dkim=pass header.d=uobgroup.com header.s=fixtureselector header.b=AAAAAAAA; spf=pass smtp.mailfrom=uobgroup.com; dmarc=pass header.from=uobgroup.com",
      "Date: Thu, 03 Dec 2026 04:33:40 +0000", "From: unialerts@uobgroup.com", "To: CARDHOLDER@EXAMPLE.COM",
      "Message-ID: <fixture-uob-jpy@uobgroup.com>", "Subject: UOB - Transaction Alert", "Content-Type: text/plain; charset=UTF-8", "",
      "A transaction of JPY 1,280.00 was made with your UOB Card ending 4444 on 03/12/26 at LAWSON SAPPORO KITA 3. If unauthorised, call 24/7 Fraud Hotline now", "",
    ].join("\r\n");
    await handleEmail(inbound(mail), e, deps());
    expect(await count("SELECT COUNT(*) AS n FROM transactions")).toBe(1);
    expect(await env.DB.prepare("SELECT amount_minor, currency, card_id, channel, occurred_at FROM transactions").first())
      .toEqual({ amount_minor: 1280, currency: "JPY", card_id: id, channel: "contactless", occurred_at: "2026-12-03T04:33:00.000Z" });
    expect(((await (await app().request("/api/review", {}, e)).json()) as { no_amount: unknown[] }).no_amount).toHaveLength(0);
  });
  describe("bank alerts from Gmail (Apps Script -> POST /api/ingest/gmail)", () => {
    const gmailRaw = (topAuth: string, extraAuth = "", msgId = "gmail-uob-1") => [
      "Delivered-To: cardholder@example.com",
      "Received: by 2002:a05:0000:0000 with SMTP id x; Thu, 3 Dec 2026 04:33:41 -0800 (PST)",
      "ARC-Authentication-Results: i=1; mx.google.com; dkim=pass header.i=@uobgroup.com",
      `Authentication-Results: ${topAuth}`,
      ...(extraAuth ? [`Authentication-Results: ${extraAuth}`] : []),
      "Date: Thu, 03 Dec 2026 04:33:40 +0000", "From: unialerts@uobgroup.com", "To: cardholder@example.com",
      `Message-ID: <${msgId}@uobgroup.com>`, "Subject: UOB - Transaction Alert", "Content-Type: text/plain; charset=UTF-8", "",
      "A transaction of JPY 1,280.00 was made with your UOB Card ending 4444 on 03/12/26 at LAWSON SAPPORO KITA 3. If unauthorised, call 24/7 Fraud Hotline now", "",
    ].join("\r\n");
    const GOOGLE_PASS = "mx.google.com; dkim=pass header.i=@uobgroup.com header.s=s1 header.b=AAAA; spf=pass smtp.mailfrom=unialerts@uobgroup.com; dmarc=pass (p=REJECT) header.from=uobgroup.com";
    const post = (raw: string, token = TOKEN) =>
      app().request("/api/ingest/gmail", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "message/rfc822" }, body: raw }, e);

    it("needs the ingest token", async () => {
      expect((await post(gmailRaw(GOOGLE_PASS), "wrong")).status).toBe(401);
    });
    it("Google's DKIM pass + the UOB alert completes the yen tap; a resend is a duplicate", async () => {
      const id = await cardId("uob_vs");
      await app().request(`/api/cards/${id}`, json("PATCH", { last4: ["4444"], wallet_name: "UOB Visa Signature" }), e);
      await wallet({ card: "UOB Visa Signature", merchant: "Lawson", amount: "0", tapped_at: sgt("12:33") });
      const r = await post(gmailRaw(GOOGLE_PASS));
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ ok: true, outcome: { action: "captured" } });
      expect(await env.DB.prepare("SELECT amount_minor, currency, card_id, channel FROM transactions").first()).toEqual({ amount_minor: 1280, currency: "JPY", card_id: id, channel: "contactless" });
      expect(await (await post(gmailRaw(GOOGLE_PASS))).json()).toMatchObject({ outcome: { action: "duplicate" } });
      expect(await count("SELECT COUNT(*) AS n FROM transactions")).toBe(1);
    });
    it("only Google's topmost verdict counts: a forged pass lower down, or a non-Google top header, is dropped", async () => {
      await cardId("uob_vs");
      const forged = await post(gmailRaw("mx.google.com; dkim=fail header.i=@uobgroup.com; dmarc=fail header.from=uobgroup.com", GOOGLE_PASS, "forged-1"));
      expect(await forged.json()).toMatchObject({ outcome: { action: "dropped", reason: "untrusted" } });
      const notGoogle = await post(gmailRaw("mx.cloudflare.net; dkim=pass header.d=uobgroup.com", "", "forged-2"));
      expect(await notGoogle.json()).toMatchObject({ outcome: { action: "dropped", reason: "untrusted" } });
      expect(await count("SELECT COUNT(*) AS n FROM transactions")).toBe(0);
    });
  });
  it("a no-amount tap can be dismissed", async () => {
    await cardId("uob_vs");
    await wallet({ card: "Something", merchant: "Vending Machine", amount: "0" });
    const r = (await (await app().request("/api/review", {}, e)).json()) as { no_amount: { id: string }[] };
    expect((await app().request(`/api/wallet-events/${r.no_amount[0]!.id}/dismiss`, { method: "POST" }, e)).status).toBe(200);
    expect(((await (await app().request("/api/review", {}, e)).json()) as { no_amount: unknown[] }).no_amount).toHaveLength(0);
  });
  it("an unknown Wallet card name is kept and flagged for review", async () => {
    await wallet({ card: "Mystery Card", merchant: "Shop", amount: "S$5" });
    expect(await env.DB.prepare("SELECT card_id, needs_review, review_reason FROM transactions").first()).toEqual({ card_id: null, needs_review: 1, review_reason: "unknown_card" });
  });
  it("tapped_at: ISO or the phone's locale format (read as SGT); unreadable or far off -> received time", () => {
    expect(parseTappedAt("2026-12-03T12:36:10+08:00")).toBe("2026-12-03T04:36:10.000Z");
    expect(parseTappedAt("3 Dec 2026 at 12:36 PM")).toBe("2026-12-03T04:36:00.000Z");
    expect(parseTappedAt("Dec 3, 2026 at 00:05")).toBe("2026-12-02T16:05:00.000Z");
    expect(parseTappedAt("3 Dec 2026, 9:05 pm")).toBe("2026-12-03T13:05:00.000Z");
    expect(parseTappedAt("yesterday")).toBeNull();
  });
  it("a Shortcuts-only transaction with no email after 24 hours goes to review once, with one push", async () => {
    await cardId("uob_pv");
    await wallet({ card: "UOB PV", merchant: "Shop", amount: "S$20", tapped_at: sgt("12:00") });
    expect(await flagWalletOnlyTxns(e, deps())).toBe(0);
    NOW = new Date(NOW.getTime() + 25 * 3600_000);
    expect(await flagWalletOnlyTxns(e, deps())).toBe(1);
    expect(await flagWalletOnlyTxns(e, deps())).toBe(0);
    expect(await env.DB.prepare("SELECT needs_review, review_reason FROM transactions").first()).toEqual({ needs_review: 1, review_reason: "no_email_24h" });
    expect(await count("SELECT COUNT(*) AS n FROM alert_log WHERE kind = 'card_no_email'")).toBe(1);
  });
});

describe("dedup and merge (spec's four cases)", () => {
  let dbsWw: string;
  beforeEach(async () => {
    dbsWw = await cardId("dbs_ww");
    await app().request(`/api/cards/${dbsWw}`, json("PATCH", { last4: ["1111"] }), e);
  });
  const tap = (hhmm: string, amount = "S$8.40") => wallet({ card: "DBS WW", merchant: "Kopi Corner", amount, tapped_at: sgt(hhmm) });

  it("email first, then wallet: one transaction, email amount, wallet time + merchant + contactless", async () => {
    await handleEmail(inbound(dbsAlert()), e, deps());
    const r = await (await tap("12:35", "S$8.43")).json<{ merged: boolean }>(); // within S$0.05
    expect(r.merged).toBe(true);
    expect(await env.DB.prepare("SELECT amount_minor, occurred_at, merchant, merchant_raw, channel, confirmed, status FROM transactions").all().then((x) => x.results)).toEqual([
      { amount_minor: 840, occurred_at: "2026-12-03T04:35:00.000Z", merchant: "KOPI CORNER", merchant_raw: "KOPI CORNER - TANJONG", channel: "contactless", confirmed: 1, status: "confirmed" },
    ]);
    expect(await count("SELECT COUNT(*) AS n FROM raw_events WHERE transaction_id IS NOT NULL")).toBe(2);
  });
  it("wallet first, then email: one transaction, confirmed when the email arrives", async () => {
    await tap("12:33");
    expect(await env.DB.prepare("SELECT confirmed FROM transactions").first()).toEqual({ confirmed: 0 });
    const out = await handleEmail(inbound(dbsAlert()), e, deps());
    expect(out).toMatchObject({ action: "captured", merged: true });
    expect(await env.DB.prepare("SELECT amount_minor, occurred_at, confirmed, status, channel, needs_review FROM transactions").all().then((x) => x.results)).toEqual([
      { amount_minor: 840, occurred_at: "2026-12-03T04:33:00.000Z", confirmed: 1, status: "confirmed", channel: "contactless", needs_review: 0 },
    ]);
  });
  it("two same-amount taps 5 minutes apart stay two purchases; each email attaches to its own tap", async () => {
    await tap("12:30");
    await tap("12:35");
    expect(await count("SELECT COUNT(*) AS n FROM transactions")).toBe(2); // same source never merges
    await handleEmail(inbound(dbsAlert("12:35", "late")), e, deps());
    await handleEmail(inbound(dbsAlert("12:30", "early")), e, deps());
    const rows = (await env.DB.prepare("SELECT occurred_at, confirmed, (SELECT COUNT(*) FROM raw_events r WHERE r.transaction_id = t.id AND r.source = 'email') AS emails FROM transactions t ORDER BY occurred_at").all()).results;
    expect(rows).toEqual([
      { occurred_at: "2026-12-03T04:30:00.000Z", confirmed: 1, emails: 1 },
      { occurred_at: "2026-12-03T04:35:00.000Z", confirmed: 1, emails: 1 },
    ]);
  });
  it("ambiguous: two candidates -> attach to the closest in time and flag for review; nothing dropped", async () => {
    await tap("12:31");
    await tap("12:36");
    const out = await handleEmail(inbound(dbsAlert("12:34")), e, deps());
    expect(out).toMatchObject({ merged: true });
    expect(await env.DB.prepare("SELECT occurred_at, needs_review, review_reason, confirmed FROM transactions ORDER BY occurred_at").all().then((x) => x.results)).toEqual([
      { occurred_at: "2026-12-03T04:31:00.000Z", needs_review: 0, review_reason: null, confirmed: 0 },
      { occurred_at: "2026-12-03T04:36:00.000Z", needs_review: 1, review_reason: "ambiguous", confirmed: 1 },
    ]);
    expect(await count("SELECT COUNT(*) AS n FROM raw_events")).toBe(3);
  });
  it("a different card, a bigger amount difference or more than 15 minutes is a separate purchase", async () => {
    await tap("12:34", "S$8.50");
    await tap("12:18");
    await wallet({ card: "UOB VS", merchant: "Kopi Corner", amount: "S$8.40", tapped_at: sgt("12:34") });
    expect(await handleEmail(inbound(dbsAlert()), e, deps())).toMatchObject({ merged: false });
    expect(await count("SELECT COUNT(*) AS n FROM transactions")).toBe(4);
  });
});

describe("rules engine wiring: seeded sample month", () => {
  it("the seed SQL reproduces the hand-checked bucket totals and miles", async () => {
    await ensureCards(env.DB);
    await env.DB.exec("DELETE FROM cards; DELETE FROM accounts;"); // the seed must also work before the app has created cards
    for (const stmt of env.CARD_SEED_SQL.replace(/^--.*$/gm, "").split(/;\s*\n/).map((s) => s.trim()).filter(Boolean)) await env.DB.prepare(stmt).run();
    NOW = new Date("2026-12-29T04:00:00Z");
    expect((await app().request("/api/cards/recompute", { method: "POST" }, e)).status).toBe(200);
    const sums = (await env.DB.prepare("SELECT c.card_key, s.bucket_key, s.spend_sgd_minor, s.est_points, s.est_miles FROM period_summaries s JOIN cards c ON c.id = s.card_id WHERE s.period_key = '2026-12'").all<{ card_key: string; bucket_key: string; spend_sgd_minor: number; est_points: number; est_miles: number }>()).results;
    for (const key of ["uob_vs", "uob_pv", "dbs_ww", "citi_rewards"] as const) {
      const exp = CARD_SAMPLE_EXPECTED[key];
      expect(sums.find((s) => s.card_key === key && s.bucket_key === "_card")).toMatchObject({ est_points: exp.points, est_miles: exp.miles });
      for (const [b, spend] of Object.entries(exp.buckets)) expect(sums.find((s) => s.card_key === key && s.bucket_key === b)?.spend_sgd_minor).toBe(spend);
    }
    const view = await (await app().request("/api/cards", undefined, e)).json<{ as_of: string; tap_next: Record<string, { card_key: string } | null>; cards: { card_key: string; totals: { est_miles: number; ytd_miles: number }; period: { days_left: number }; buckets: { key: string; state: string; near_period_end_minor: number }[] }[] }>();
    expect(view.as_of).toBe("2026-12-07");
    expect(view.tap_next.in_store).toBeNull(); // VS, PV and Citi (shared with Amaze) are all capped in the sample
    expect(view.tap_next.online?.card_key).toBe("dbs_ww");
    const vs = view.cards.find((c) => c.card_key === "uob_vs")!;
    expect(vs.totals).toMatchObject({ est_miles: 4830, ytd_miles: 4830 });
    expect(vs.period.days_left).toBe(3);
    expect(vs.buckets.find((b) => b.key === "local_contactless")!.state).toBe("capped");
    expect(view.cards.find((c) => c.card_key === "dbs_ww")!.buckets.find((b) => b.key === "online")!.state).toBe("earning");
  });
});

describe("review queue actions", () => {
  it("reassign an unknown card and remember its new last four (replacement card)", async () => {
    const ww = await cardId("dbs_ww");
    await handleEmail(inbound(dbsAlert()), e, deps());
    const rv = await (await app().request("/api/cards/review", undefined, e)).json<{ items: { id: string; review_reason: string }[] }>();
    expect(rv.items).toMatchObject([{ review_reason: "unknown_card" }]);
    expect((await app().request(`/api/cards/review/${rv.items[0]!.id}`, json("POST", { action: "reassign", card_id: ww, remember_last4: true }), e)).status).toBe(200);
    expect(await env.DB.prepare("SELECT card_id, needs_review, period_key FROM transactions").first()).toEqual({ card_id: ww, needs_review: 0, period_key: "2026-12" });
    expect(await env.DB.prepare("SELECT last4 FROM cards WHERE id = ?").bind(ww).first()).toEqual({ last4: '["1111"]' });
    expect(await count("SELECT COUNT(*) AS n FROM period_summaries WHERE bucket_key = '_card'")).toBe(1);
  });
  it("bucket, channel, exclusion and period overrides re-run the engine", async () => {
    const pv = await cardId("uob_pv");
    const r = await (await wallet({ card: "UOB PV", merchant: "Shop", amount: "S$100", tapped_at: sgt("12:00") })).json<{ transaction_id: string }>();
    const id = r.transaction_id;
    const post = (body: unknown) => app().request(`/api/cards/review/${id}`, json("POST", body), e);
    const row = () => env.DB.prepare("SELECT bucket_key, est_points, period_key, period_override FROM transactions").first();
    expect(await row()).toMatchObject({ bucket_key: "mobile_contactless", est_points: 200 });
    await post({ action: "channel", channel: "contactless_unverified" });
    expect(await row()).toMatchObject({ est_points: 20 });
    expect(await env.DB.prepare("SELECT needs_review, review_reason FROM transactions").first()).toEqual({ needs_review: 0, review_reason: null });
    await post({ action: "exclude", excluded: true });
    expect(await row()).toMatchObject({ bucket_key: null, est_points: 0 });
    await post({ action: "exclude", excluded: null });
    await post({ action: "bucket", bucket_key: "online_mcc" });
    expect(await row()).toMatchObject({ bucket_key: "online_mcc" });
    await post({ action: "period", period: "2027-01" });
    expect(await count(`SELECT COUNT(*) AS n FROM period_summaries WHERE card_id = '${pv}' AND period_key = '2027-01' AND bucket_key = 'online_mcc' AND spend_sgd_minor = 10000`)).toBe(1);
    expect(await count(`SELECT COUNT(*) AS n FROM period_summaries WHERE card_id = '${pv}' AND period_key = '2026-12' AND bucket_key = '_card' AND txn_count = 0`)).toBe(1);
  });
  it("an email-only contactless charge on the Preferred Visa is flagged as a possible physical tap", async () => {
    const pv = await cardId("uob_pv");
    await app().request(`/api/cards/${pv}`, json("PATCH", { last4: ["1111"] }), e);
    await handleEmail(inbound(dbsAlert()), e, deps()); // (a DBS template, but it's the card mapping that matters here)
    expect(await env.DB.prepare("SELECT channel, needs_review, review_reason, est_points FROM transactions").first()).toEqual({ channel: "contactless_unverified", needs_review: 1, review_reason: "physical_tap", est_points: 1 });
  });
});

describe("card alerts", () => {
  it("90% of a cap, then cap reached with the next card to tap, once per period each", async () => {
    await cardId("uob_pv");
    await wallet({ card: "UOB PV", merchant: "A", amount: "S$550", tapped_at: sgt("10:00") });
    expect((await env.DB.prepare("SELECT period FROM alert_log WHERE kind = 'card_cap' ORDER BY period").all()).results).toEqual([{ period: "2026-12:90" }]);
    await wallet({ card: "UOB PV", merchant: "B", amount: "S$60", tapped_at: sgt("11:00") });
    await wallet({ card: "UOB PV", merchant: "C", amount: "S$5", tapped_at: sgt("11:30") });
    expect((await env.DB.prepare("SELECT ref, period FROM alert_log WHERE kind = 'card_cap' ORDER BY period").all()).results).toEqual([
      { ref: "uob_pv:mobile_contactless", period: "2026-12:100" },
      { ref: "uob_pv:mobile_contactless", period: "2026-12:90" },
    ]);
    const body = (await env.DB.prepare("SELECT payload_json AS p FROM push_outbox WHERE kind = 'card_cap' ORDER BY rowid DESC LIMIT 1").first<{ p: string }>())?.p ?? "";
    expect(body).toContain("cap reached");
  });
  it("5 days before period end and below a minimum: one push per bucket per period", async () => {
    await cardId("uob_vs");
    NOW = new Date("2026-12-26T04:00:00Z");
    await wallet({ card: "UOB VS", merchant: "A", amount: "S$870", tapped_at: "2026-12-26T10:00:00+08:00" });
    NOW = new Date("2026-12-26T18:00:00Z"); // 02:00 SGT 27 Dec: 5 days left
    expect(await checkCardMinimumAlerts(e, deps())).toEqual(["uob_vs:local_contactless"]);
    expect(await checkCardMinimumAlerts(e, deps())).toEqual([]);
  });
  it("more than 20% of a bank's alerts via the LLM in a day -> one template-change warning", async () => {
    const ins = (i: number, src: string) => env.DB.prepare("INSERT INTO raw_events (id, source, dedupe_key, bank, parse_source, status, received_at) VALUES (?, 'email', ?, 'dbs', ?, 'ok', ?)").bind(`r${i}`, `k${i}`, src, NOW.toISOString()).run();
    for (let i = 0; i < 4; i++) await ins(i, "template");
    await ins(9, "llm");
    expect(await checkLlmFallbackShare(e, deps())).toEqual([]); // exactly 20%
    await ins(10, "llm");
    expect(await checkLlmFallbackShare(e, deps())).toEqual(["dbs"]);
    expect(await checkLlmFallbackShare(e, deps())).toEqual([]);
  });
});

describe("delete all card data", () => {
  it("needs the card key, then wipes that card's raw_events, transactions and summaries only", async () => {
    const vs = await cardId("uob_vs");
    await cardId("uob_pv");
    await wallet({ card: "UOB VS", merchant: "A", amount: "S$10", tapped_at: sgt("10:00") });
    await wallet({ card: "UOB PV", merchant: "B", amount: "S$10", tapped_at: sgt("10:05") });
    expect((await app().request(`/api/cards/${vs}/delete-data`, json("POST", { confirm: "nope" }), e)).status).toBe(400);
    expect((await app().request(`/api/cards/${vs}/delete-data`, json("POST", { confirm: "uob_vs" }), e)).status).toBe(200);
    expect(await count(`SELECT COUNT(*) AS n FROM transactions WHERE card_id = '${vs}'`)).toBe(0);
    expect(await count(`SELECT COUNT(*) AS n FROM raw_events WHERE card_id = '${vs}'`)).toBe(0);
    expect(await count(`SELECT COUNT(*) AS n FROM period_summaries WHERE card_id = '${vs}'`)).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM transactions")).toBe(1);
  });
});
