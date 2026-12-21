/**
 * Which currency a tap that arrived without an amount was probably in: the one last typed for such a tap, else the
 * phone's time zone (a phone in Tokyo means yen), else SGD. Only a default for the picker; the owner can change it.
 */
const ZONE_CURRENCY: Record<string, string> = {
  "Asia/Tokyo": "JPY", "Asia/Jakarta": "IDR", "Asia/Makassar": "IDR", "Asia/Jayapura": "IDR", "Asia/Kuala_Lumpur": "MYR",
  "Asia/Bangkok": "THB", "Asia/Seoul": "KRW", "Asia/Hong_Kong": "HKD", "Asia/Taipei": "TWD", "Asia/Manila": "PHP",
  "Asia/Ho_Chi_Minh": "VND", "Asia/Shanghai": "CNY", "Australia/Sydney": "AUD", "Australia/Melbourne": "AUD",
  "Europe/London": "GBP", "America/New_York": "USD", "America/Los_Angeles": "USD", "Asia/Singapore": "SGD",
};
export const TAP_CURRENCIES = ["SGD", "JPY", "IDR", "MYR", "THB", "KRW", "HKD", "TWD", "PHP", "VND", "CNY", "AUD", "USD", "EUR", "GBP"];
const KEY = "okanary.tapCurrency";

export function guessTapCurrency(): string {
  let zone = "";
  try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { /* old browser */ }
  const fromZone = ZONE_CURRENCY[zone];
  let last: string | null = null;
  try { last = localStorage.getItem(KEY); } catch { /* storage blocked */ }
  // abroad, the zone wins over a remembered currency from an earlier trip; at home, remember what was last typed
  if (fromZone && fromZone !== "SGD") return fromZone;
  return last && TAP_CURRENCIES.includes(last) ? last : fromZone ?? "SGD";
}
export function rememberTapCurrency(c: string) {
  try { localStorage.setItem(KEY, c); } catch { /* storage blocked */ }
}
