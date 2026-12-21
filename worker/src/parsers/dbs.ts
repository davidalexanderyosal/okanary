import { channelHintFromMerchant } from "@okanary/core";
import { decodeEntities, monthNum, sgtWallToUtc, splitMerchantField, toMinor, type AlertBody, type ParsedAlert } from "./common";

/**
 * DBS/POSB "Card Transaction Alert" (sender ibanking.alert@dbs.com).
 *
 * Written against the real template (anonymised copies in tests/fixtures/dbs/), an HTML-only mail:
 *   Date &amp; Time: 03 DEC 12:34 (SGT)  <br>
 *   Amount: SGD8.40  <br>
 *   From: DBS/POSB card ending 1111 <br>
 *        To: KOPI CORNER - TANJONG  Singapore     SGP  </p>
 * The Dec 2024 version differs only in "<br />", a raw "&" and its disclaimer. No year is given (inferred from the
 * received date). Overseas merchants are usually charged in SGD; older alerts show the foreign currency ("JPY12800.00").
 * Refund alerts have not been seen, so none are recognised here (they reach the AI fallback and the review queue).
 */
export function parseDbs(body: AlertBody, receivedAt: string): ParsedAlert | null {
  // Keep the HTML's own spacing so the fixed-width merchant field can be split into name / city / country.
  const src = (body.html ? decodeEntities(body.html.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n").replace(/<[^>]+>/g, "")) : body.text).replace(/\r\n?/g, "\n");
  const dt = /Date\s*(?:&|and)\s*Time\s*:\s*(\d{1,2})\s+([A-Za-z]{3,9})(?:\s+(\d{4}))?[,\s]+(\d{1,2}):(\d{2})/i.exec(src);
  const amt = /^\s*Amount\s*:\s*([A-Z]{3})\s*([\d][\d.,]*)/im.exec(src);
  const card = /card\s+ending\s+(\d{4})\b/i.exec(src);
  const to = /^[ \t]*To:[ ]?(.+?)[ \t]*$/m.exec(src);
  if (!dt || !amt || !to) return null;
  const month = monthNum(dt[2]!);
  const minor = toMinor(amt[1]!, amt[2]!);
  if (!month || !minor) return null;
  const m = splitMerchantField(to[1]!);
  if (!m.name) return null;
  return {
    amount_minor: minor, currency: amt[1]!, merchant: m.name, card_last4: card?.[1] ?? null,
    occurred_at: sgtWallToUtc(+dt[1]!, month, dt[3] ? +dt[3] : undefined, +dt[4]!, +dt[5]!, receivedAt),
    channel_hint: channelHintFromMerchant(m.name, m.city), country: m.country,
  };
}
