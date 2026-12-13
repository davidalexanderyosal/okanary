import { channelHintFromMerchant } from "@okanary/core";
import { sgtWallToUtc, splitMerchantField, toMinor, type AlertBody, type ParsedAlert } from "./common";

/**
 * Citi Singapore "Citi Alerts - Credit Card/Ready Credit Transaction" (sender alerts@citibank.com.sg).
 *
 * Written against the real template (anonymised copies in tests/fixtures/citi/). The text/plain part, which every
 * version carries, reads:
 *   Account Number           : XXXX-XXXX-XXXX-3333
 *   Transaction date         : 21/10/26          (dd/mm/yy, SGT)
 *   Transaction time         : 16:20:14
 *   Transaction amount       : USD129.00
 *   Transaction  details     : NIMBUSCRM              BOSTON        USA
 * ("Transaction  details" really has two spaces.) Amaze-routed charges show "AMAZE* <merchant>", often with a phone
 * number in the city column. "Payment Received" alerts from the same sender use another layout and are not purchases.
 */
export function parseCiti(body: AlertBody, receivedAt: string): ParsedAlert | null {
  const t = body.text.replace(/\r\n?/g, "\n");
  if (!/charge made on your/i.test(t)) return null;
  const card = /^\s*Account\s+Number\s*:\s*[X*\d -]*?(\d{4})\s*$/im.exec(t);
  const date = /^\s*Transaction\s+date\s*:\s*(\d{1,2})\/(\d{1,2})\/(\d{2,4})\s*$/im.exec(t);
  const time = /^\s*Transaction\s+time\s*:\s*(\d{1,2}):(\d{2})(?::\d{2})?\s*$/im.exec(t);
  const amt = /^\s*Transaction\s+amount\s*:\s*([A-Z]{3})\s*([\d][\d.,]*)\s*$/im.exec(t);
  const det = /^\s*Transaction\s+details\s*:[ ]?(.+?)\s*$/im.exec(t);
  if (!date || !amt || !det) return null;
  const minor = toMinor(amt[1]!, amt[2]!);
  if (!minor) return null;
  const year = date[3]!.length === 2 ? 2000 + +date[3]! : +date[3]!;
  const m = splitMerchantField(det[1]!);
  if (!m.name) return null;
  return {
    amount_minor: minor, currency: amt[1]!, merchant: m.name, card_last4: card?.[1] ?? null,
    occurred_at: sgtWallToUtc(+date[1]!, +date[2]!, year, time ? +time[1]! : 0, time ? +time[2]! : 0, receivedAt),
    channel_hint: channelHintFromMerchant(m.name, m.city), country: m.country,
  };
}
