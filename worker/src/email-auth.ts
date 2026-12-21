/**
 * Sender trust for bank alert emails (card spec, "Worker behaviour"): the From ADDRESS must be on the allowlist AND an
 * Authentication-Results header must show dkim=pass for a domain aligned with it. Anything else is dropped unparsed.
 *
 * The allowlist holds the senders seen in the owner's real mail (Dec 2026): DBS card alerts come from
 * ibanking.alert@dbs.com (DKIM d=dbs.com), Citi transaction alerts from alerts@citibank.com.sg (DKIM d=citibank.com.sg).
 * Other addresses at those banks send statements and promotions, not purchases, and are not listed.
 * UOB's sender is the one UOB documents; no UOB alert has been seen yet.
 */
export type AlertBank = "dbs" | "citi" | "uob";
export const BANK_ALERT_SENDERS: Record<string, AlertBank> = {
  "ibanking.alert@dbs.com": "dbs",
  "alerts@citibank.com.sg": "citi",
  "unialerts@uobgroup.com": "uob",
};
/** Gmail's forwarding-address confirmation: passed through to the owner's inbox so they can click the link. */
export const GMAIL_FORWARDING_SENDER = "forwarding-noreply@google.com";

const isBank = (b: string | undefined): b is AlertBank => b === "dbs" || b === "citi" || b === "uob";

/** Bank for an exact sender address (built-in list + ALERT_SENDERS), or a domain listed in ALERT_SENDER_DOMAINS. */
export function bankForSender(address: string, extraSenders?: string, extraDomains?: string): AlertBank | null {
  const a = address.trim().toLowerCase();
  if (!a.includes("@")) return null;
  const senders: Record<string, AlertBank> = { ...BANK_ALERT_SENDERS };
  for (const pair of (extraSenders ?? "").split(",")) {
    const [addr, bank] = pair.split(":").map((x) => x?.trim().toLowerCase());
    if (addr?.includes("@") && isBank(bank)) senders[addr] = bank;
  }
  if (senders[a]) return senders[a]!;
  const d = a.split("@")[1]!;
  for (const pair of (extraDomains ?? "").split(",")) {
    const [dom, bank] = pair.split(":").map((x) => x?.trim().toLowerCase());
    if (dom && isBank(bank) && (d === dom || d.endsWith("." + dom))) return bank;
  }
  return null;
}

/** Mail from an allow-listed bank sender that is not a purchase alert (statements, payments received, transfers...). */
export const NON_TRANSACTION_SUBJECT = /(payment received|statement|e-?documents?|transfer|bill payment|fee waiver|one[- ]time password|\bOTP\b|log ?in|password|profile|promotion|newsletter|wallet provision)/i;

const aligned = (a: string, b: string) => a === b || a.endsWith("." + b) || b.endsWith("." + a);

/** True if any Authentication-Results header has dkim=pass with header.d aligned to the From domain. */
export function dkimPass(authResults: string[], fromDomain: string): boolean {
  const from = fromDomain.toLowerCase();
  for (const h of authResults) {
    for (const part of h.split(";")) {
      const m = /dkim\s*=\s*pass\b[^;]*?header\.(?:d|i)\s*=\s*"?@?([^\s;"]+)/i.exec(part);
      if (m && aligned(m[1]!.toLowerCase().replace(/^.*@/, ""), from)) return true;
    }
  }
  return false;
}

/**
 * Receipt senders (v2 S): a separate category from bank alerts. Same trust rule (From domain allow-listed AND dkim=pass
 * aligned with it, checked by the caller), but the mail is a receipt to label/learn from, not a card transaction.
 *
 * UNVERIFIED against real traffic (needs a real forwarded Apple receipt from David): Apple receipts normally come from
 * no_reply@email.apple.com, so the whole apple.com family is accepted. google.com is also the sender of Gmail's own
 * forwarding-verification mail, so for google.com only the Google Play / Google payments receipt mailboxes count.
 */
export type ReceiptKind = "apple" | "receipt";

const APPLE_DOMAINS = ["apple.com", "email.apple.com", "itunes.com"];
const SERVICE_DOMAINS = ["netflix.com", "spotify.com", "openai.com", "anthropic.com", "youtube.com"];
const GOOGLE_RECEIPT_SENDERS = ["googleplay-noreply", "payments-noreply", "google-play-noreply"];

const domainIn = (d: string, list: string[]) => list.some((dom) => d === dom || d.endsWith("." + dom));

/** Which receipt category (if any) a From address belongs to. Bank domains are checked first by the caller. */
export function receiptKindForSender(address: string): ReceiptKind | null {
  const [local = "", domain = ""] = address.toLowerCase().split("@");
  if (!domain) return null;
  if (domainIn(domain, APPLE_DOMAINS)) return "apple";
  if (domainIn(domain, SERVICE_DOMAINS)) return "receipt";
  if (domain === "google.com" && GOOGLE_RECEIPT_SENDERS.includes(local)) return "receipt";
  return null;
}
