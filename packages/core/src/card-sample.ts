import type { Channel } from "./card-config";

/**
 * A month of made-up transactions across the four initial cards (December 2026, statement day 31 so statement and calendar
 * periods coincide). Used by the core engine test, the worker seed test and `worker/seed/card-sample-month.sql`.
 * Expected results are worked out by hand in card-rules.test.ts.
 */
export interface SampleTxn {
  id: string;
  card_key: string;
  occurred_at: string;
  amount_minor: number;
  currency: string;
  amount_sgd_minor: number;
  merchant: string;
  channel: Channel;
  is_refund?: boolean;
}

const sgt = (date: string, time: string) => new Date(`${date}T${time}:00+08:00`).toISOString();

export const CARD_SAMPLE_MONTH: SampleTxn[] = [
  // UOB Visa Signature
  { id: "smp_vs_01", card_key: "uob_vs", occurred_at: sgt("2026-12-02", "08:15"), amount_minor: 640, currency: "SGD", amount_sgd_minor: 640, merchant: "KOPI CORNER", channel: "contactless" },
  { id: "smp_vs_02", card_key: "uob_vs", occurred_at: sgt("2026-12-05", "18:40"), amount_minor: 18675, currency: "SGD", amount_sgd_minor: 18675, merchant: "FAIRPRICE XTRA", channel: "contactless" },
  { id: "smp_vs_03", card_key: "uob_vs", occurred_at: sgt("2026-12-08", "07:55"), amount_minor: 8000, currency: "SGD", amount_sgd_minor: 8000, merchant: "SHELL TAMPINES", channel: "contactless_unverified" },
  { id: "smp_vs_04", card_key: "uob_vs", occurred_at: sgt("2026-12-12", "13:05"), amount_minor: 41230, currency: "SGD", amount_sgd_minor: 41230, merchant: "COLD STORAGE", channel: "contactless" },
  { id: "smp_vs_05", card_key: "uob_vs", occurred_at: sgt("2026-12-15", "16:20"), amount_minor: 52000, currency: "SGD", amount_sgd_minor: 52000, merchant: "HARVEY NORMAN", channel: "contactless" },
  { id: "smp_vs_06", card_key: "uob_vs", occurred_at: sgt("2026-12-18", "21:10"), amount_minor: 4500, currency: "SGD", amount_sgd_minor: 4500, merchant: "WWW.PLAZAMART.SG", channel: "online" },
  { id: "smp_vs_07", card_key: "uob_vs", occurred_at: sgt("2026-12-22", "12:30"), amount_minor: 3900, currency: "JPY", amount_sgd_minor: 3450, merchant: "SAKURA RAMEN", channel: "contactless" },
  { id: "smp_vs_08", card_key: "uob_vs", occurred_at: sgt("2026-12-28", "10:00"), amount_minor: 12000, currency: "SGD", amount_sgd_minor: 12000, merchant: "AXS STATION", channel: "contactless" },
  // UOB Preferred Visa
  { id: "smp_pv_01", card_key: "uob_pv", occurred_at: sgt("2026-12-03", "08:05"), amount_minor: 999, currency: "SGD", amount_sgd_minor: 999, merchant: "TOAST BOX", channel: "contactless" },
  { id: "smp_pv_02", card_key: "uob_pv", occurred_at: sgt("2026-12-10", "20:45"), amount_minor: 25000, currency: "SGD", amount_sgd_minor: 25000, merchant: "DON DON DONKI", channel: "contactless" },
  { id: "smp_pv_03", card_key: "uob_pv", occurred_at: sgt("2026-12-14", "15:00"), amount_minor: 10000, currency: "SGD", amount_sgd_minor: 10000, merchant: "UNIQLO", channel: "contactless_unverified" },
  { id: "smp_pv_04", card_key: "uob_pv", occurred_at: sgt("2026-12-19", "11:30"), amount_minor: 30000, currency: "SGD", amount_sgd_minor: 30000, merchant: "IKEA TAMPINES", channel: "contactless" },
  { id: "smp_pv_05", card_key: "uob_pv", occurred_at: sgt("2026-12-21", "22:15"), amount_minor: 6320, currency: "SGD", amount_sgd_minor: 6320, merchant: "WWW.FOODMART.SG", channel: "online" },
  { id: "smp_pv_06", card_key: "uob_pv", occurred_at: sgt("2026-12-23", "09:00"), amount_minor: 48000, currency: "SGD", amount_sgd_minor: 48000, merchant: "SCOOT AIRLINES", channel: "online" },
  // DBS Woman's World
  { id: "smp_ww_01", card_key: "dbs_ww", occurred_at: sgt("2026-12-04", "23:10"), amount_minor: 1234, currency: "SGD", amount_sgd_minor: 1234, merchant: "WWW.PLAZAMART.SG", channel: "online" },
  { id: "smp_ww_02", card_key: "dbs_ww", occurred_at: sgt("2026-12-09", "19:00"), amount_minor: 6000, currency: "SGD", amount_sgd_minor: 6000, merchant: "STREAMBOX DIGITAL", channel: "online" },
  { id: "smp_ww_03", card_key: "dbs_ww", occurred_at: sgt("2026-12-16", "10:25"), amount_minor: 12900, currency: "USD", amount_sgd_minor: 17350, merchant: "NIMBUSCRM", channel: "online" },
  { id: "smp_ww_04", card_key: "dbs_ww", occurred_at: sgt("2026-12-20", "08:30"), amount_minor: 780, currency: "SGD", amount_sgd_minor: 780, merchant: "KOPI CORNER", channel: "contactless" },
  { id: "smp_ww_05", card_key: "dbs_ww", occurred_at: sgt("2026-12-24", "19:45"), amount_minor: 2800, currency: "JPY", amount_sgd_minor: 2500, merchant: "SAKURA RAMEN SHINJUKU", channel: "contactless_unverified" },
  { id: "smp_ww_06", card_key: "dbs_ww", occurred_at: sgt("2026-12-30", "12:00"), amount_minor: 2000, currency: "SGD", amount_sgd_minor: 2000, merchant: "AMAZE* HAWKER HUB", channel: "online" },
  // Citi Rewards
  { id: "smp_ci_01", card_key: "citi_rewards", occurred_at: sgt("2026-12-01", "16:20"), amount_minor: 47600, currency: "USD", amount_sgd_minor: 64000, merchant: "NIMBUSCRM", channel: "online" },
  { id: "smp_ci_02", card_key: "citi_rewards", occurred_at: sgt("2026-12-06", "12:48"), amount_minor: 8650, currency: "SGD", amount_sgd_minor: 8650, merchant: "AMAZE* HAWKER HUB", channel: "contactless_unverified" },
  { id: "smp_ci_03", card_key: "citi_rewards", occurred_at: sgt("2026-12-11", "20:15"), amount_minor: 40000, currency: "SGD", amount_sgd_minor: 40000, merchant: "AMAZE* GADGET STORE", channel: "contactless_unverified" },
  { id: "smp_ci_04", card_key: "citi_rewards", occurred_at: sgt("2026-12-17", "21:30"), amount_minor: 5500, currency: "SGD", amount_sgd_minor: 5500, merchant: "WWW.PLAZAMART.SG", channel: "online" },
  { id: "smp_ci_05", card_key: "citi_rewards", occurred_at: sgt("2026-12-26", "18:00"), amount_minor: 3025, currency: "SGD", amount_sgd_minor: 3025, merchant: "FAIRPRICE", channel: "contactless_unverified" },
];

/** Hand-checked expectations for CARD_SAMPLE_MONTH (see card-rules.test.ts for the working). */
export const CARD_SAMPLE_EXPECTED = {
  period_key: "2026-12",
  uob_vs: { base: 255, bonus: 2160, points: 2415, miles: 4830, buckets: { local_contactless: 120545, fcy: 3450 } },
  uob_pv: { base: 239, bonus: 999, points: 1238, miles: 2476, buckets: { mobile_contactless: 65999, online_mcc: 6320 } },
  dbs_ww: { base: 54, bonus: 453, points: 507, miles: 1014, buckets: { online: 24584, offline_fcy: 2500 } },
  citi_rewards: { base: 1211, bonus: 8991, points: 10202, miles: 4080, buckets: { amaze: 48650, online: 69500 } },
} as const;
