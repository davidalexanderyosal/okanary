import { sgtLocalToUtc, sgtParts } from "@okanary/core";
import { cleanMerchant, toMinor, type AlertBody, type ParsedAlert } from "./common";

/**
 * UOB card alerts (sender unialerts@uobgroup.com), plain text, one sentence:
 *
 *   The 1st transaction of SGD .75 was made with your UOB Card ending 1234 on 19/12/26 at SAMPLE SHOP.
 *   If unauthorised, call 24/7 Fraud Hotline now
 *
 * VERIFIED against a real "UOB - First transaction made on your card" alert (Dec 2026; anonymised copy in
 * tests/fixtures/uob/first-transaction.txt). The ordinary per-transaction alert (sent when a purchase is at or above
 * the threshold set in UOB PIB > Manage alerts) is assumed to be the same sentence starting "A transaction of", as in
 * UOB's SMS alerts: UNVERIFIED until a real one arrives (D-90).
 *
 * The alert gives a date (DD/MM/YY) but no time. The email goes out within seconds of the purchase, so when the date is
 * the day the email was sent (SGT) the send time is used, which keeps the ±15 min match with the Wallet tap working.
 * An alert about an earlier day gets 12:00 SGT of that day. Amounts may lack the leading zero ("SGD .75").
 */
const ALERT = /\b(?:The\s+1st|A)\s+transaction\s+of\s+([A-Z]{3})\s*([\d.,]+)\s+was\s+made\s+with\s+your\s+UOB\s+Card\s+ending\s+(\d{4})\s+on\s+(\d{1,2})\/(\d{1,2})\/(\d{2,4})\s+at\s+([\s\S]+?)\.\s*(?:If\s+unauthorised|$)/i;

const p2 = (n: number) => String(n).padStart(2, "0");

export function parseUob(body: AlertBody, receivedAt: string): ParsedAlert | null {
  const text = (body.text || (body.html ?? "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
  const m = ALERT.exec(text);
  if (!m) return null;
  const currency = m[1]!.toUpperCase();
  const num = m[2]!.startsWith(".") ? `0${m[2]}` : m[2]!;
  const minor = toMinor(currency, num);
  if (!minor) return null;
  const [day, month] = [+m[4]!, +m[5]!];
  const year = m[6]!.length === 2 ? 2000 + +m[6]! : +m[6]!;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = `${year}-${p2(month)}-${p2(day)}`;
  const sent = sgtParts(receivedAt);
  const sameDay = `${sent.year}-${p2(sent.month)}-${p2(sent.day)}` === date;
  const merchant = cleanMerchant(m[7]!);
  if (!merchant) return null;
  return {
    amount_minor: minor, currency, merchant, card_last4: m[3]!,
    occurred_at: sameDay ? new Date(Date.parse(receivedAt)).toISOString() : sgtLocalToUtc(date, "12:00"),
    channel_hint: null, country: null,
  };
}
