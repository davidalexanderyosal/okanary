import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import PostalMime from "postal-mime";
import { NON_TRANSACTION_SUBJECT, bankForSender, dkimPass, receiptKindForSender } from "../src/email-auth";
import { htmlToText, sgtWallToUtc, splitMerchantField, stripPans } from "../src/parsers/common";
import { parseAlert } from "../src/parsers";
import { parseAppleReceipt } from "../src/parsers/apple-receipt";
import { extractReceiptWithAi } from "../src/parsers/receipt-ai";

const fx = (name: string) => env.FIXTURES[name]!;
/** Anonymised real templates (tests/fixtures/<bank>/<case>.eml): parsed the way the email handler does. */
async function eml(name: string) {
  const bytes = Uint8Array.from(atob(env.BANK_FIXTURES[name]!), (ch) => ch.charCodeAt(0));
  const m = await PostalMime.parse(bytes);
  return { body: { text: m.text?.trim() || htmlToText(m.html ?? ""), html: m.html ?? null }, sentAt: new Date(m.date!).toISOString(), subject: m.subject ?? "" };
}
async function body(name: string) {
  const m = await PostalMime.parse(fx(name));
  return { text: m.text?.trim() || htmlToText(m.html ?? ""), sentAt: new Date(m.date!).toISOString() };
}
async function synthetic(name: string) {
  const m = await PostalMime.parse(fx(name));
  return { body: { text: m.text?.trim() || htmlToText(m.html ?? ""), html: m.html ?? null }, sentAt: new Date(m.date!).toISOString() };
}

describe("DBS parser (real template, anonymised fixtures)", () => {
  it("local in-store, SGD: fixed-width merchant split into name / city / country", async () => {
    const { body, sentAt } = await eml("dbs/local-instore");
    expect(parseAlert("dbs", body, sentAt)).toEqual({
      amount_minor: 840, currency: "SGD", merchant: "KOPI CORNER - TANJONG", card_last4: "1111",
      occurred_at: "2026-12-03T04:34:00.000Z", channel_hint: null, country: "SGP",
    });
  });
  it("online merchant gets an online channel hint", async () => {
    const { body, sentAt } = await eml("dbs/online-local");
    expect(parseAlert("dbs", body, sentAt)).toMatchObject({ amount_minor: 4290, merchant: "WWW.PLAZAMART.SG", channel_hint: "online", country: "SGP", occurred_at: "2026-12-05T13:05:00.000Z" });
  });
  it("overseas merchant charged in SGD keeps SGD and the country", async () => {
    const { body, sentAt } = await eml("dbs/overseas-merchant-sgd");
    expect(parseAlert("dbs", body, sentAt)).toMatchObject({ amount_minor: 18830, currency: "SGD", merchant: "TourHub Europe GmbH", country: "DEU", occurred_at: "2026-11-18T12:12:00.000Z" });
  });
  it("Dec 2024 template: foreign currency with .00 (JPY has no minor units), raw '&', <br />", async () => {
    const { body, sentAt } = await eml("dbs/foreign-currency-jpy");
    expect(parseAlert("dbs", body, sentAt)).toMatchObject({ amount_minor: 12800, currency: "JPY", merchant: "SAKURA RAMEN SHINJUKU", card_last4: "2222", country: "JPN", occurred_at: "2024-12-09T06:05:00.000Z" });
  });
  it("year inferred from the email date at a year end", async () => {
    const { body, sentAt } = await eml("dbs/month-end-online");
    expect(parseAlert("dbs", body, sentAt)).toMatchObject({ amount_minor: 6000, occurred_at: "2026-12-31T15:58:00.000Z" });
  });
  it("returns null for a layout it can't read (-> LLM fallback)", async () => {
    const { body, sentAt } = await synthetic("synthetic-dbs-garbled");
    expect(parseAlert("dbs", body, sentAt)).toBeNull();
  });
});

describe("Citi parser (real template, anonymised fixtures)", () => {
  it("online, foreign currency (USD), dd/mm/yy + HH:MM:SS in SGT", async () => {
    const { body, sentAt } = await eml("citi/online-fcy-usd");
    expect(parseAlert("citi", body, sentAt)).toEqual({
      amount_minor: 12900, currency: "USD", merchant: "NIMBUSCRM", card_last4: "3333",
      occurred_at: "2026-10-21T08:20:00.000Z", channel_hint: null, country: "USA",
    });
  });
  it("Amaze-routed SGD charge keeps the AMAZE* prefix (the rules engine strips it)", async () => {
    const { body, sentAt } = await eml("citi/amaze-local");
    expect(parseAlert("citi", body, sentAt)).toMatchObject({ amount_minor: 8650, currency: "SGD", merchant: "AMAZE* HAWKER HUB", country: "SGP", occurred_at: "2026-11-04T04:48:00.000Z" });
  });
  it("2025 text-only layout; a phone number in the city column means card-not-present (online)", async () => {
    const { body, sentAt } = await eml("citi/legacy-text-only");
    expect(parseAlert("citi", body, sentAt)).toMatchObject({ amount_minor: 124900, merchant: "AMAZE* GADGET STORE", channel_hint: "online", occurred_at: "2025-06-17T12:15:00.000Z" });
  });
  it("a payment-received alert is not a purchase", async () => {
    const { body, sentAt, subject } = await eml("citi/payment-received");
    expect(parseAlert("citi", body, sentAt)).toBeNull();
    expect(NON_TRANSACTION_SUBJECT.test(subject)).toBe(true);
  });
});

describe("UOB parser (real first-transaction and per-transaction alerts, D-90)", () => {
  const sample = atob(env.BANK_FIXTURES["uob/first-transaction"]!).split("\n\n").slice(1).join("\n\n");
  it("reads the real first-transaction alert; same SGT day -> the email's send time", () => {
    expect(parseAlert("uob", { text: sample }, "2026-12-19T11:54:22Z")).toEqual({
      amount_minor: 75, currency: "SGD", merchant: "SAMPLE JEWEL", card_last4: "4444", occurred_at: "2026-12-19T11:54:22.000Z", channel_hint: null, country: null,
    });
  });
  it("reads the per-transaction wording, foreign currency and thousands", () => {
    const t = "A transaction of JPY 1,280.00 was made with your UOB Card ending 4444 on 20/12/26 at LAWSON SAPPORO KITA 3. If unauthorised, call 24/7 Fraud Hotline now";
    expect(parseAlert("uob", { text: t }, "2026-12-20T01:23:30Z")).toMatchObject({ amount_minor: 1280, currency: "JPY", merchant: "LAWSON SAPPORO KITA 3", card_last4: "4444", occurred_at: "2026-12-20T01:23:30.000Z" });
  });
  it("reads the real per-transaction yen alert", () => {
    const t = atob(env.BANK_FIXTURES["uob/transaction-jpy"]!).split("\n\n").slice(1).join("\n\n");
    expect(parseAlert("uob", { text: t }, "2026-12-21T05:42:12Z")).toMatchObject({ amount_minor: 10534, currency: "JPY", merchant: "SAMPLE GARDEN SHOP", card_last4: "4444", occurred_at: "2026-12-21T05:42:12.000Z" });
  });
  it("an alert about an earlier day gets noon SGT of that day", () => {
    const t = "A transaction of SGD 12.50 was made with your UOB Card ending 4444 on 18/12/26 at SHOP. If unauthorised, call 24/7 Fraud Hotline now";
    expect(parseAlert("uob", { text: t }, "2026-12-20T01:00:00Z")!.occurred_at).toBe("2026-12-18T04:00:00.000Z");
  });
  it("anything else returns null (AI fallback / review)", () => {
    expect(parseAlert("uob", { text: "Your UOB card ending with 4444 has been added to your Apple Pay at 1:39PM SGT, 18 Dec 2026." }, "2026-12-01T00:00:00Z")).toBeNull();
    expect(NON_TRANSACTION_SUBJECT.test("UOB-Card Wallet Provision")).toBe(true);
    expect(NON_TRANSACTION_SUBJECT.test("UOB - First transaction made on your card")).toBe(false);
  });
});

describe("merchant field and PAN stripping", () => {
  it("splits fixed-width fields, falls back on double spaces", () => {
    expect(splitMerchantField("KOPI CORNER - TANJONG  Singapore     SGP")).toEqual({ name: "KOPI CORNER - TANJONG", city: "Singapore", country: "SGP" });
    expect(splitMerchantField("SHOP  CITY  JPN")).toEqual({ name: "SHOP", city: "CITY", country: "JPN" });
    expect(splitMerchantField("SOMETHING ODD")).toEqual({ name: "SOMETHING ODD", city: null, country: null });
  });
  it("removes anything that looks like a full card number, keeps masked numbers, refs and phones", () => {
    const r = stripPans("Card 4111 1111 1111 1111 and 5500-0000-0000-0004 and 4111111111111111");
    expect(r).toEqual({ text: "Card [card number removed] and [card number removed] and [card number removed]", stripped: 3 });
    const keep = "Account Number : XXXX-XXXX-XXXX-3333 Ref SP1300000000000000000001 tel +6560000000 date 21/10/26";
    expect(stripPans(keep)).toEqual({ text: keep, stripped: 0 });
  });
});

describe("year inference", () => {
  it("uses the received year", () => expect(sgtWallToUtc(14, 10, undefined, 12, 10, "2026-10-14T05:00:00Z")).toBe("2026-10-14T04:10:00.000Z"));
  it("a 31 Dec purchase read on 1 Jan belongs to the previous year", () => expect(sgtWallToUtc(31, 12, undefined, 23, 30, "2027-01-01T00:00:00Z")).toBe("2026-12-31T15:30:00.000Z"));
  it("explicit year wins", () => expect(sgtWallToUtc(1, 3, 2025, 9, 0, "2026-10-14T05:00:00Z")).toBe("2025-03-01T01:00:00.000Z"));
});

describe("sender trust", () => {
  it("bank by exact sender address (real senders), extra senders/domains from env, rejects everything else", () => {
    expect(bankForSender("ibanking.alert@dbs.com")).toBe("dbs");
    expect(bankForSender("IBanking.Alert@DBS.com")).toBe("dbs");
    expect(bankForSender("alerts@citibank.com.sg")).toBe("citi");
    expect(bankForSender("unialerts@uobgroup.com")).toBe("uob");
    expect(bankForSender("statements@citibank.com.sg")).toBeNull(); // statements, not purchases
    expect(bankForSender("DBSAlert@dbs.com")).toBeNull();
    expect(bankForSender("ibanking.alert@dbs.com.evil.example")).toBeNull();
    expect(bankForSender("cards@bank.example", "cards@bank.example:citi")).toBe("citi");
    expect(bankForSender("x@mail.bank.example", undefined, "bank.example:uob")).toBe("uob");
  });
  it("dkim must pass AND align with the From domain", () => {
    expect(dkimPass(["mx.cloudflare.net; dkim=pass header.d=dbs.com header.s=x; spf=fail"], "dbs.com")).toBe(true);
    expect(dkimPass(["mx.cloudflare.net; dkim=pass header.d=mail.dbs.com"], "dbs.com")).toBe(true);
    expect(dkimPass(["mx.cloudflare.net; dkim=fail header.d=dbs.com"], "dbs.com")).toBe(false);
    expect(dkimPass(["mx.cloudflare.net; dkim=pass header.d=evil.example"], "dbs.com")).toBe(false);
    expect(dkimPass(["mx.cloudflare.net; spf=pass"], "dbs.com")).toBe(false);
    expect(dkimPass([], "dbs.com")).toBe(false);
  });
});

describe("receipt sender trust", () => {
  it("Apple family, Google Play receipts and common services; not Gmail's own mail or look-alikes", () => {
    expect(receiptKindForSender("no_reply@email.apple.com")).toBe("apple");
    expect(receiptKindForSender("do_not_reply@itunes.com")).toBe("apple");
    expect(receiptKindForSender("noreply@apple.com")).toBe("apple");
    expect(receiptKindForSender("googleplay-noreply@google.com")).toBe("receipt");
    expect(receiptKindForSender("info@mail.netflix.com")).toBe("receipt");
    expect(receiptKindForSender("x@email.openai.com")).toBe("receipt");
    expect(receiptKindForSender("receipts@spotify.com")).toBe("receipt");
    expect(receiptKindForSender("x@mail.anthropic.com")).toBe("receipt");
    expect(receiptKindForSender("noreply@youtube.com")).toBe("receipt");
    expect(receiptKindForSender("forwarding-noreply@google.com")).toBeNull();
    expect(receiptKindForSender("no_reply@apple.com.evil.example")).toBeNull();
    expect(receiptKindForSender("x@notapple.com")).toBeNull();
    expect(receiptKindForSender("")).toBeNull();
  });
});

describe("Apple receipt parser (UNVERIFIED, synthetic fixtures)", () => {
  it("single iCloud+ monthly subscription, renewing next month", async () => {
    const { text } = await body("synthetic-apple-receipt");
    expect(parseAppleReceipt(text)).toEqual({
      date: "2026-10-05T04:00:00.000Z", currency: "SGD", total_minor: 398,
      items: [{ name: "iCloud+ with 200 GB storage", amount_minor: 398, renews: "2026-11-05", cycle: "monthly" }],
    });
  });
  it("two items: a yearly app subscription and a one-off in-app purchase; bare $ is SGD", async () => {
    const { text } = await body("synthetic-apple-receipt-multi");
    expect(parseAppleReceipt(text)).toEqual({
      date: "2026-10-05T04:00:00.000Z", currency: "SGD", total_minor: 3696,
      items: [
        { name: "Pocket Budget Pro", amount_minor: 2998, renews: "2027-10-05", cycle: "yearly" },
        { name: "Gem Quest - 500 Gems", amount_minor: 698, renews: null, cycle: null },
      ],
    });
  });
  it("reads a one-line item, a foreign currency total and a cycle implied by the renewal date", () => {
    const t = "Date: 12 Jan 2027\nOrder ID: X\nYouTube Premium (Monthly) US$13.99\nRenews 12 Feb 2027\nStreamly   US$4.00\nRenews 12 Feb 2027\nTotal: US$17.99\n";
    expect(parseAppleReceipt(t)).toEqual({
      date: "2027-01-12T04:00:00.000Z", currency: "USD", total_minor: 1799,
      items: [
        { name: "YouTube Premium (Monthly)", amount_minor: 1399, renews: "2027-02-12", cycle: "monthly" },
        { name: "Streamly", amount_minor: 400, renews: "2027-02-12", cycle: "monthly" },
      ],
    });
  });
  it("returns null for a layout it can't read, and for a missing total or date", async () => {
    expect(parseAppleReceipt((await body("synthetic-apple-receipt-garbled")).text)).toBeNull();
    expect(parseAppleReceipt("Date: 5 Oct 2026\nOrder ID: X\nSomething S$3.98\n")).toBeNull();
    expect(parseAppleReceipt("Order ID: X\nSomething S$3.98\nTotal S$3.98\n")).toBeNull();
    expect(parseAppleReceipt("Date: 31 Feb 2026\nOrder ID: X\nSomething S$3.98\nTotal S$3.98\n")).toBeNull();
  });
});

describe("receipt AI extraction (mocked)", () => {
  const ai = (response: string) => ({ run: async () => ({ response }) });
  const arrived = "2026-10-05T00:00:00.000Z";
  it("validates and normalises the model's JSON", async () => {
    const r = await extractReceiptWithAi(ai('{"service":" Netflix ","amount":"19.98","currency":"sgd","date":"2026-10-05","renews":"2026-11-05"}'), "text", arrived);
    expect(r).toEqual({ service: "Netflix", amount_minor: 1998, currency: "SGD", date: "2026-10-05", renews: "2026-11-05", cycle: "monthly" });
  });
  it("falls back to the arrival day for an implausible date, drops an implausible renewal", async () => {
    const r = await extractReceiptWithAi(ai('{"service":"Spotify","amount":11.98,"currency":"SGD","date":"2019-01-01","renews":"2030-01-01"}'), "text", arrived);
    expect(r).toMatchObject({ service: "Spotify", amount_minor: 1198, date: "2026-10-05", renews: null, cycle: null });
  });
  it("rejects nonsense, missing fields, no JSON, a throwing model and no AI binding", async () => {
    expect(await extractReceiptWithAi(ai('{"service":"X","amount":"lots","currency":"SGD"}'), "t", arrived)).toBeNull();
    expect(await extractReceiptWithAi(ai('{"service":"","amount":"5","currency":"SGD"}'), "t", arrived)).toBeNull();
    expect(await extractReceiptWithAi(ai('{"service":"X","amount":"5","currency":"DOLLARS"}'), "t", arrived)).toBeNull();
    expect(await extractReceiptWithAi(ai("sorry, no idea"), "t", arrived)).toBeNull();
    expect(await extractReceiptWithAi({ run: async () => { throw new Error("boom"); } }, "t", arrived)).toBeNull();
    expect(await extractReceiptWithAi(undefined, "t", arrived)).toBeNull();
  });
});
