import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { ensureCards } from "../src/cards";
import { emailHealthAlerts, promoteStalePending, runScheduled } from "../src/cron";
import type { Deps } from "../src/deps";
import type { Env } from "../src/env";
import { handleEmail, type InboundEmail } from "../src/email";
import { _resetRateLimit } from "../src/routes/ingest";

// Bank alerts: anonymised copies of the real DBS / Citi templates (tests/fixtures/<bank>/*.eml, see its README).
// Other mail (Gmail verification, spoofed / garbled alerts) stays SYNTHETIC in worker/fixtures.
const fixture = (name: string) => env.FIXTURES[name]!;
/** Bank fixture as a byte-preserving (latin1) string, so tests can tweak headers without breaking ISO-8859-1 bodies. */
const bank = (name: string) => atob(env.BANK_FIXTURES[name]!);

const NOW = new Date("2026-12-03T04:40:00Z"); // 12:40 SGT, six minutes after the local-instore alert's purchase
const TOKEN = "tok";
const FORWARD_TO = "owner@example.com";

function inbound(raw: string): InboundEmail & { forwarded: string[] } {
  // latin1 strings (bank fixtures) map 1:1 to bytes; synthetic fixtures are ASCII
  const bytes = Uint8Array.from(raw, (ch) => ch.charCodeAt(0) & 0xff);
  const forwarded: string[] = [];
  return { rawSize: bytes.byteLength, raw: new Response(bytes).body!, forward: async (to) => { forwarded.push(to); }, forwarded };
}
const e = { ...env, INGEST_TOKEN: TOKEN, FORWARD_TO } as unknown as Env;
const deps = (o: Partial<Deps> = {}): Deps => ({ now: () => NOW, fetch: (async () => new Response("{}", { status: 404 })) as typeof fetch, ...o });
const app = (d: Deps) => createApp(d);
const json = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const applePay = (d: Deps, body: Record<string, unknown>) =>
  app(d).request("/api/ingest/applepay", { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) }, e);
const count = async (sql: string) => (await env.DB.prepare(sql).first<{ n: number }>())!.n;

/** Set a tracked card's last four digits (the owner does this once in the app). Returns the card id. */
async function setLast4(cardKey: string, last4: string): Promise<string> {
  await ensureCards(env.DB);
  const id = (await env.DB.prepare("SELECT id FROM cards WHERE card_key = ?").bind(cardKey).first<{ id: string }>())!.id;
  await app(deps()).request(`/api/cards/${id}`, json("PATCH", { last4: [last4] }), e);
  return id;
}
/** A plain (non-miles) account with last four 1111, for the legacy Apple Pay <-> email path. */
async function addLegacyAccount() {
  const r = await app(deps()).request("/api/accounts", json("POST", { name: "DBS Altitude", kind: "credit", bank: "DBS", last4: "1111", wallet_card_name: "DBS Altitude Visa" }), e);
  return (await r.json<{ id: string }>()).id;
}

beforeEach(async () => {
  _resetRateLimit();
  await env.DB.exec("DELETE FROM duplicate_candidates; DELETE FROM raw_ingest; DELETE FROM raw_events; DELETE FROM period_summaries; DELETE FROM transactions; DELETE FROM cards; DELETE FROM merchant_rules; DELETE FROM accounts; DELETE FROM alert_log; DELETE FROM push_subscriptions; DELETE FROM fx_rates;");
  await env.DB.exec("DELETE FROM settings WHERE key NOT IN ('base_currency','timezone')");
});

describe("email handler: routing and trust", () => {
  it("passes Gmail's forwarding confirmation through to the owner and stores nothing", async () => {
    const m = inbound(fixture("synthetic-gmail-forwarding-verification"));
    expect(await handleEmail(m, e, deps())).toEqual({ action: "forwarded", reason: "gmail-verification" });
    expect(m.forwarded).toEqual([FORWARD_TO]);
    expect(await count("SELECT COUNT(*) AS n FROM raw_events")).toBe(0);
  });
  it("a forged DBS alert (DKIM fails) is dropped silently: not parsed, stored or forwarded", async () => {
    const m = inbound(fixture("synthetic-spoofed-dbs"));
    expect(await handleEmail(m, e, deps())).toEqual({ action: "dropped", reason: "untrusted" });
    expect(m.forwarded).toEqual([]);
    expect(await count("SELECT COUNT(*) AS n FROM transactions")).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM raw_events")).toBe(0);
  });
  it("a sender that is not on the allowlist is dropped, even from a bank domain", async () => {
    const promo = bank("dbs/local-instore").replace('From: "ibanking.alert@dbs.com" <ibanking.alert@dbs.com>', "From: DBS <promotions@dbs.com>");
    const m = inbound(promo);
    expect(await handleEmail(m, e, deps())).toEqual({ action: "dropped", reason: "not-allowlisted" });
    expect(m.forwarded).toEqual([]);
    expect(await count("SELECT COUNT(*) AS n FROM raw_events")).toBe(0);
  });
  it("a statement / payment-received notice from an allow-listed sender is recorded as ignored, never a purchase, no AI", async () => {
    let aiCalls = 0;
    const out = await handleEmail(inbound(bank("citi/payment-received")), e, deps({ ai: { run: async () => { aiCalls++; return {}; } } }));
    expect(out).toEqual({ action: "ignored", reason: "not-a-purchase" });
    expect(aiCalls).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM transactions")).toBe(0);
    expect(await env.DB.prepare("SELECT status, bank, amount_minor, merchant_raw FROM raw_events").first()).toEqual({ status: "ignored", bank: "citi", amount_minor: null, merchant_raw: null });
  });
  it("an unexpected error forwards the mail so nothing is lost", async () => {
    const m = inbound(bank("dbs/local-instore"));
    const broken = { ...e, DB: undefined } as unknown as Env;
    expect(await handleEmail(m, broken, deps())).toEqual({ action: "forwarded", reason: "error" });
    expect(m.forwarded).toEqual([FORWARD_TO]);
  });
});

describe("email handler: capture (real templates)", () => {
  it("DBS alert -> confirmed transaction on the right card; only parsed fields + a SHA-256 are stored", async () => {
    const cardId = await setLast4("dbs_ww", "1111");
    const out = await handleEmail(inbound(bank("dbs/local-instore")), e, deps());
    expect(out).toMatchObject({ action: "captured", merged: false, status: "confirmed", via: "template", cardId });
    const t = await env.DB.prepare("SELECT * FROM transactions").first<Record<string, unknown>>();
    const acct = (await env.DB.prepare("SELECT account_id FROM cards WHERE id = ?").bind(cardId).first<{ account_id: string }>())!.account_id;
    expect(t).toMatchObject({
      amount_minor: 840, currency: "SGD", amount_sgd_minor: 840, merchant_raw: "KOPI CORNER - TANJONG", source: "email", status: "confirmed",
      card_id: cardId, account_id: acct, occurred_at: "2026-12-03T04:34:00.000Z", channel: "contactless_unverified", confirmed: 1, needs_review: 0, period_key: "2026-12",
    });
    const ev = await env.DB.prepare("SELECT * FROM raw_events").first<Record<string, unknown>>();
    expect(ev).toMatchObject({ source: "email", bank: "dbs", card_id: cardId, card_hint: "1111", amount_minor: 840, parse_source: "template", status: "ok", transaction_id: t!.id });
    expect(String(ev!.dedupe_key)).toMatch(/^email:[0-9a-f]{64}$/);
    expect(String(ev!.alt_key)).toMatch(/^msgid:[0-9a-f]{64}$/);
    expect(JSON.stringify(ev)).not.toMatch(/Dear Sir|Transaction Ref|SP13/); // no body text anywhere
    expect(await count("SELECT COUNT(*) AS n FROM raw_ingest")).toBe(0); // bank alerts are never stored raw
    expect(await env.DB.prepare("SELECT spend_sgd_minor, txn_count FROM period_summaries WHERE bucket_key = '_card'").first()).toEqual({ spend_sgd_minor: 840, txn_count: 1 });
  });
  it("is idempotent on the raw message hash, and on the Message-ID when a copy differs in its headers", async () => {
    await handleEmail(inbound(bank("dbs/local-instore")), e, deps());
    expect(await handleEmail(inbound(bank("dbs/local-instore")), e, deps())).toEqual({ action: "duplicate" });
    const reforwarded = "X-Forwarded-For: someone\r\n" + bank("dbs/local-instore");
    expect(await handleEmail(inbound(reforwarded), e, deps())).toEqual({ action: "duplicate" });
    expect(await count("SELECT COUNT(*) AS n FROM transactions")).toBe(1);
  });
  it("Citi USD charge: converted at the ECB rate, online hint absent, Citi card by last four", async () => {
    const cardId = await setLast4("citi_rewards", "3333");
    const d = deps({ fetch: (async () => Response.json({ rates: { SGD: 1.35 } })) as typeof fetch });
    expect(await handleEmail(inbound(bank("citi/online-fcy-usd")), e, d)).toMatchObject({ action: "captured", cardId });
    expect(await env.DB.prepare("SELECT currency, amount_minor, amount_sgd_minor, fx_source, period_key FROM transactions").first())
      .toEqual({ currency: "USD", amount_minor: 12900, amount_sgd_minor: 17415, fx_source: "ecb", period_key: "2026-10" });
  });
  it("Amaze on Citi: Amaze bucket, 1% fee (min S$0.50) logged as a cost", async () => {
    await setLast4("citi_rewards", "3333");
    await handleEmail(inbound(bank("citi/amaze-local")), e, deps());
    expect(await env.DB.prepare("SELECT bucket_key, amaze_fee_minor, est_points FROM transactions").first()).toEqual({ bucket_key: "amaze", amaze_fee_minor: 87, est_points: 86 + 86 * 9 });
  });
  it("unknown last four (no card, no account) -> stored with card_id null and flagged for review", async () => {
    await handleEmail(inbound(bank("dbs/local-instore")), e, deps());
    expect(await env.DB.prepare("SELECT card_id, needs_review, review_reason FROM transactions").first()).toEqual({ card_id: null, needs_review: 1, review_reason: "unknown_card" });
    const rv = await (await app(deps()).request("/api/cards/review", undefined, e)).json<{ items: { review_reason: string; card_hint: string }[] }>();
    expect(rv.items).toMatchObject([{ review_reason: "unknown_card", card_hint: "1111" }]);
  });
  it("a full card number in an alert is stripped before parsing, the LLM or storage", async () => {
    const withPan = bank("citi/legacy-text-only").replace("XXXX-XXXX-XXXX-3333", "4111 1111 1111 3333");
    const out = await handleEmail(inbound(withPan), e, deps());
    expect(out).toMatchObject({ action: "captured" });
    const dump = JSON.stringify([
      (await env.DB.prepare("SELECT * FROM raw_events").all()).results,
      (await env.DB.prepare("SELECT * FROM transactions").all()).results,
    ]);
    expect(dump).not.toContain("4111");
  });
  it("categorises through the same pipeline (rule wins)", async () => {
    await app(deps()).request("/api/rules", json("POST", { pattern: "KOPI CORNER", match_type: "prefix", category_id: "coffee" }), e);
    await handleEmail(inbound(bank("dbs/local-instore")), e, deps());
    expect(await env.DB.prepare("SELECT category_id, category_source FROM transactions").first()).toEqual({ category_id: "coffee", category_source: "rule" });
  });
});

describe("email handler: LLM fallback and failures", () => {
  const ai = { run: async () => ({ response: '{"amount":"14.50","currency":"SGD","merchant":"Ya Kun","card_last4":"1111","datetime":"2026-10-18T12:00:00+08:00"}' }) };
  it("template miss -> Workers AI extraction, parse_source llm, flagged for review", async () => {
    const cardId = await setLast4("dbs_ww", "1111");
    const out = await handleEmail(inbound(fixture("synthetic-dbs-garbled")), e, deps({ ai }));
    expect(out).toMatchObject({ action: "captured", via: "llm", status: "needs_review", cardId });
    expect(await env.DB.prepare("SELECT parse_source, status FROM raw_events").first()).toEqual({ parse_source: "llm", status: "needs_review" });
    expect(await env.DB.prepare("SELECT needs_review, review_reason FROM transactions").first()).toEqual({ needs_review: 1, review_reason: "llm" });
    const rv = await (await app(deps()).request("/api/review", undefined, e)).json<{ items: { merchant: string }[] }>();
    expect(rv.items.map((i) => i.merchant)).toEqual(["YA KUN"]);
  });
  it("rejects nonsense from the model; no AI at all -> an unreadable alert in the card review queue (nothing else kept)", async () => {
    const bad = { run: async () => ({ response: '{"amount":"lots","currency":"SGD","merchant":"X"}' }) };
    expect((await handleEmail(inbound(fixture("synthetic-dbs-garbled")), e, deps({ ai: bad }))).action).toBe("failed");
    expect(await count("SELECT COUNT(*) AS n FROM transactions")).toBe(0);
    const rv = await (await app(deps()).request("/api/cards/review", undefined, e)).json<{ unreadable: { id: string; bank: string }[] }>();
    expect(rv.unreadable).toMatchObject([{ bank: "dbs" }]);
    expect((await app(deps()).request(`/api/cards/review/events/${rv.unreadable[0]!.id}/dismiss`, { method: "POST" }, e)).status).toBe(200);
    expect((await (await app(deps()).request("/api/cards/review", undefined, e)).json<{ unreadable: unknown[] }>()).unreadable).toHaveLength(0);
  });
});

describe("Apple Pay <-> email dedup for cards that are not tracked miles cards (legacy rule, spec §4.3)", () => {
  const tap = { amount: "S$8.40", merchant: "KOPI CORNER", card: "DBS Altitude Visa", ts: "2026-12-03T12:36:00+08:00" };

  it("Apple Pay first, then the email: ONE transaction, email amount + Apple Pay timestamp, confirmed", async () => {
    await addLegacyAccount();
    const a = await (await applePay(deps(), { ...tap, amount: "S$8.39" })).json<{ id: string }>();
    const out = await handleEmail(inbound(bank("dbs/local-instore")), e, deps());
    expect(out).toMatchObject({ action: "captured", merged: true, transactionId: a.id });
    expect(await env.DB.prepare("SELECT amount_minor, status, occurred_at, source, card_id FROM transactions").first())
      .toEqual({ amount_minor: 840, status: "confirmed", occurred_at: "2026-12-03T04:36:00.000Z", source: "applepay", card_id: null });
  });
  it("an Apple Pay user category survives the merge", async () => {
    await addLegacyAccount();
    const a = await (await applePay(deps(), tap)).json<{ id: string }>();
    await app(deps()).request(`/api/transactions/${a.id}`, json("PATCH", { category_id: "coffee" }), e);
    await handleEmail(inbound(bank("dbs/local-instore")), e, deps());
    expect(await env.DB.prepare("SELECT category_id, category_source FROM transactions").first()).toEqual({ category_id: "coffee", category_source: "user" });
  });
  it("two real purchases from the SAME source are never merged", async () => {
    await addLegacyAccount();
    await applePay(deps(), tap);
    await applePay(deps(), { ...tap, ts: "2026-12-03T12:38:00+08:00" });
    expect(await count("SELECT COUNT(*) AS n FROM transactions")).toBe(2);
  });
  it("uncertain match (card unknown on the Apple Pay side) -> 'Possible duplicate' card; merge keeps the Apple Pay row", async () => {
    await addLegacyAccount();
    const a = await (await applePay(deps(), { ...tap, card: "" })).json<{ id: string }>();
    expect(await handleEmail(inbound(bank("dbs/local-instore")), e, deps())).toMatchObject({ merged: false });
    const rv = await (await app(deps()).request("/api/review", undefined, e)).json<{ duplicates: { id: string; other: { id: string } }[] }>();
    expect(rv.duplicates).toHaveLength(1);
    expect(rv.duplicates[0]!.other.id).toBe(a.id);
    expect((await app(deps()).request(`/api/duplicates/${rv.duplicates[0]!.id}/merge`, { method: "POST" }, e)).status).toBe(200);
    expect(await env.DB.prepare("SELECT id, status, amount_minor FROM transactions").all().then((r) => r.results)).toEqual([{ id: a.id, status: "confirmed", amount_minor: 840 }]);
  });
  it("'not a duplicate' dismisses the card and keeps both rows; totals never double count a merge", async () => {
    await addLegacyAccount();
    await applePay(deps(), { ...tap, card: "" });
    await handleEmail(inbound(bank("dbs/local-instore")), e, deps());
    const rv = await (await app(deps()).request("/api/review", undefined, e)).json<{ duplicates: { id: string }[] }>();
    expect((await app(deps()).request(`/api/duplicates/${rv.duplicates[0]!.id}/dismiss`, { method: "POST" }, e)).status).toBe(200);
    expect(await count("SELECT COUNT(*) AS n FROM transactions")).toBe(2);
  });
});

describe("cron", () => {
  it("promotes Apple Pay items still pending after 24h to confirmed (and not before)", async () => {
    await addLegacyAccount();
    await applePay(deps(), { amount: "S$5.00", merchant: "Kopi", card: "DBS Altitude Visa" });
    const created = (await env.DB.prepare("SELECT created_at FROM transactions").first<{ created_at: string }>())!.created_at;
    const t0 = Date.parse(created);
    expect(await promoteStalePending(e, deps({ now: () => new Date(t0 + 23 * 3600_000) }))).toBe(0);
    expect(await promoteStalePending(e, deps({ now: () => new Date(t0 + 25 * 3600_000) }))).toBe(1);
  });
  it("warns once when DBS alerts go silent for 3+ days (read from raw_events), never before the first one", async () => {
    expect(await emailHealthAlerts(e, deps())).toEqual([]);
    await handleEmail(inbound(bank("dbs/local-instore")), e, deps()); // received_at = NOW
    expect(await emailHealthAlerts(e, deps({ now: () => new Date(NOW.getTime() + 2 * 86400_000) }))).toEqual([]);
    const later = deps({ now: () => new Date(NOW.getTime() + 4 * 86400_000) });
    expect(await emailHealthAlerts(e, later)).toEqual(["dbs"]);
    expect(await emailHealthAlerts(e, later)).toEqual([]);
  });
  it("runScheduled runs the hourly and daily jobs", async () => {
    await expect(runScheduled(e, deps(), "0 * * * *")).resolves.toBeUndefined();
    await expect(runScheduled(e, deps(), "0 18 * * *")).resolves.toBeUndefined();
  });
});

describe("setup status", () => {
  it("shows the last alert per bank and how many could not be read", async () => {
    await handleEmail(inbound(bank("dbs/local-instore")), e, deps());
    await handleEmail(inbound(fixture("synthetic-dbs-garbled")), e, deps());
    const setup = await (await app(deps()).request("/api/setup", undefined, e)).json<{ ingest_path: string; email: { forward_configured: boolean; banks: Record<string, { last_at: string; failed: number }> } }>();
    expect(setup.ingest_path).toBe("/api/ingest/wallet");
    expect(setup.email.banks.dbs).toMatchObject({ last_at: NOW.toISOString(), failed: 1 });
  });
});
