import { describe, expect, it } from "vitest";
import { DEFAULT_CARD_CONFIG, loadCardConfig, type CardConfig } from "./card-config";
import { CARD_SAMPLE_EXPECTED, CARD_SAMPLE_MONTH } from "./card-sample";
import {
  amazeFeeMinor, channelHintFromMerchant, classifyTxn, computeCardPeriod, mayPostNextPeriod, periodDaysLeft, periodKeyFor,
  periodRange, pointsToMiles, resolveChannel, stripAmaze, tapNext, type CardPeriodResult, type EngineTxn,
} from "./card-rules";
import defaultJson from "./card-config.v1.json";

const cfg = DEFAULT_CARD_CONFIG;
const KS = cfg.keyword_sets;
const card = (k: string): CardConfig => cfg.cards.find((c) => c.card_key === k)!;
let n = 0;
const tx = (amountSgd: number, channel: EngineTxn["channel"], extra: Partial<EngineTxn> = {}): EngineTxn => ({
  id: `t${String(++n).padStart(4, "0")}`,
  occurred_at: new Date(Date.UTC(2026, 11, 1, 2) + n * 60_000).toISOString(),
  amount_sgd_minor: Math.round(amountSgd * 100),
  currency: "SGD",
  merchant: "SOME SHOP",
  channel,
  ...extra,
});
const bucket = (r: CardPeriodResult, key: string) => r.buckets.find((b) => b.key === key)!;

describe("card config loader", () => {
  it("loads the shipped config with as_of and the four initial cards", () => {
    expect(cfg.as_of).toBe("2026-12-07");
    expect(cfg.cards.map((c) => c.card_key)).toEqual(["uob_vs", "uob_pv", "dbs_ww", "citi_rewards"]);
    expect(cfg.cards.every((c) => c.as_of === "2026-12-07")).toBe(true);
    expect(cfg.cards.every((c) => c.last4.length === 0)).toBe(true); // public repo: no real card digits
  });
  it("rejects bad configs with the path", () => {
    const bad = (mut: (j: any) => void) => { const j = structuredClone(defaultJson) as any; mut(j); return () => loadCardConfig(j); };
    expect(bad((j) => { j.cards[0].buckets[0].bonus_rounding = "nearest"; })).toThrow(/cards\[0\]\.buckets\[0\]\.bonus_rounding/);
    expect(bad((j) => { j.cards[0].last4 = ["12345"]; })).toThrow(/last4/);
    expect(bad((j) => { j.cards[0].exclusions = ["gambling"]; })).toThrow(/unknown keyword set/);
    expect(bad((j) => { j.cards[3].buckets[1].cap_sgd = 900; })).toThrow(/cap_group/);
    expect(bad((j) => { j.tap_next.online[0].bucket_key = "nope"; })).toThrow(/tap_next\.online\[0\]/);
    expect(bad((j) => { j.cards[1].card_key = "uob_vs"; })).toThrow(/duplicate card_key/);
  });
});

describe("periods", () => {
  const stmt = { type: "statement" as const, statement_day: 31 };
  it("statement day 31 = calendar month; SGT boundary", () => {
    expect(periodKeyFor(stmt, "2026-12-31T15:59:00Z")).toBe("2026-12"); // 23:59 SGT 31 Dec
    expect(periodKeyFor(stmt, "2026-12-31T16:00:00Z")).toBe("2027-01"); // 00:00 SGT 1 Jan
    expect(periodRange(stmt, "2027-02")).toMatchObject({ start: "2027-02-01", end: "2027-02-28" });
  });
  it("owner statement day 15: 16 Nov–15 Dec is the December period", () => {
    expect(periodKeyFor(stmt, "2026-12-15T10:00:00Z", 15)).toBe("2026-12");
    expect(periodKeyFor(stmt, "2026-12-16T10:00:00Z", 15)).toBe("2027-01");
    expect(periodRange(stmt, "2026-12", 15)).toMatchObject({ start: "2026-11-16", end: "2026-12-15", startUtc: "2026-11-15T16:00:00.000Z", endUtc: "2026-12-15T16:00:00.000Z" });
    expect(periodRange(stmt, "2027-03", 30)).toMatchObject({ start: "2027-03-01", end: "2027-03-30" }); // Feb clamps to 28
  });
  it("calendar period, days left, may-post-next-period badge", () => {
    const r = periodRange({ type: "calendar" }, "2026-12");
    expect(periodDaysLeft(r, "2026-12-27")).toBe(5);
    expect(periodDaysLeft(r, "2027-01-02")).toBe(0);
    expect(mayPostNextPeriod(r, "2026-12-29T04:00:00Z")).toBe(true);
    expect(mayPostNextPeriod(r, "2026-12-28T04:00:00Z")).toBe(false);
  });
});

describe("UOB Visa Signature (all-or-nothing minimum, bonus on period total)", () => {
  const vs = card("uob_vs");
  it("S$999.99 in the bucket: below the minimum, base only; projection shows the bonus if met", () => {
    const r = computeCardPeriod(vs, [tx(500, "contactless"), tx(499.99, "contactless")], KS);
    const b = bucket(r, "local_contactless");
    expect(b.spend_minor).toBe(99999);
    expect(b.min_met).toBe(false);
    expect(b.state).toBe("below_min");
    expect(r.base_points).toBe(100 + 99);
    expect(r.bonus_points).toBe(0);
    expect(b.bonus_points_if_min_met).toBe(Math.floor(99999 / 500) * 9); // 199 blocks
    expect(r.projected_points_if_min_met).toBe(199 + 1791);
    expect(r.txns.every((t) => t.bonus_points === 0)).toBe(true);
  });
  it("S$1,000 exactly: minimum met, 200 blocks × 9 bonus", () => {
    const r = computeCardPeriod(vs, [tx(600, "contactless"), tx(400, "contactless")], KS);
    expect(bucket(r, "local_contactless").min_met).toBe(true);
    expect(r.bonus_points).toBe(1800);
    expect(r.base_points).toBe(200);
    expect(r.est_miles).toBe(4000); // 2,000 UNI$ × 2 = 4 mpd
  });
  it("S$1,250: bonus capped at S$1,200, base on everything", () => {
    const r = computeCardPeriod(vs, [tx(700, "contactless"), tx(550, "contactless")], KS);
    const b = bucket(r, "local_contactless");
    expect(b.cap_reached).toBe(true);
    expect(b.state).toBe("capped");
    expect(b.eligible_minor).toBe(120000);
    expect(r.bonus_points).toBe(240 * 9);
    expect(r.base_points).toBe(140 + 110);
  });
  it("bonus rounds on the period total, base per transaction", () => {
    // 997 + 3 × S$1: per-txn bonus blocks would be 199; the period total of S$1,000 gives 200
    const r = computeCardPeriod(vs, [tx(997, "contactless"), tx(1, "contactless"), tx(1, "contactless"), tx(1, "contactless")], KS);
    expect(r.bonus_points).toBe(200 * 9);
    expect(r.base_points).toBe(199); // floor(997/5) + 0 + 0 + 0
  });
  it("FCY counts only toward the foreign bucket; physical tap counts; petrol keyword matches", () => {
    const r = computeCardPeriod(vs, [
      tx(800, "contactless", { currency: "JPY" }),
      tx(300, "contactless_unverified"),
      tx(50, "in_store", { merchant: "ESSO BUKIT TIMAH" }),
    ], KS);
    expect(bucket(r, "fcy").spend_minor).toBe(80000);
    expect(bucket(r, "local_contactless").spend_minor).toBe(35000);
  });
  it("refund reduces the bucket total and can drop it below the minimum", () => {
    const buy = tx(1000, "contactless", { merchant: "HARVEY NORMAN" });
    const r = computeCardPeriod(vs, [buy, tx(100, "contactless", { merchant: "HARVEY NORMAN", is_refund: true })], KS);
    expect(bucket(r, "local_contactless").spend_minor).toBe(90000);
    expect(r.bonus_points).toBe(0);
    expect(r.base_points).toBe(200 - 20);
  });
  it("exclusions earn nothing; owner override wins", () => {
    const r = computeCardPeriod(vs, [tx(100, "contactless", { merchant: "GRABPAY TOP UP" }), tx(100, "contactless", { merchant: "IRAS", excluded_override: false })], KS);
    expect(r.txns[0]).toMatchObject({ excluded: true, exclusion_reason: "wallet_topup", est_points: 0 });
    expect(r.txns[1]).toMatchObject({ excluded: false, bucket_key: "local_contactless" });
  });
});

describe("UOB Preferred Visa (per-transaction rounding, mobile contactless only)", () => {
  const pv = card("uob_pv");
  it("rounds each transaction down to S$5 blocks", () => {
    const r = computeCardPeriod(pv, [tx(9.99, "contactless"), tx(9.99, "contactless")], KS);
    expect(r.base_points).toBe(2);
    expect(r.bonus_points).toBe(18); // not floor(19.98/5)×9 = 27
  });
  it("possible physical tap: counts toward the S$600 cap, earns base only, and later taps get less room", () => {
    const r = computeCardPeriod(pv, [tx(550, "contactless_unverified"), tx(100, "contactless")], KS);
    const b = bucket(r, "mobile_contactless");
    expect(r.txns[0]).toMatchObject({ cap_only: true, base_points: 110, bonus_points: 0 });
    expect(r.txns[1]).toMatchObject({ cap_only: false, base_points: 20, bonus_points: 10 * 9 }); // only S$50 of room left
    expect(b.unverified_minor).toBe(55000);
    expect(b.cap_reached).toBe(true);
  });
  it("online bucket skips travel merchants", () => {
    const r = computeCardPeriod(pv, [tx(100, "online", { merchant: "AGODA.COM" }), tx(100, "online", { merchant: "WWW.SHOP.SG" })], KS);
    expect(r.txns.map((t) => t.bucket_key)).toEqual([null, "online_mcc"]);
  });
});

describe("DBS Woman's World (pro-rata, no S$5 blocks)", () => {
  const ww = card("dbs_ww");
  it("amount ÷ 5 × points, floored per transaction", () => {
    const r = computeCardPeriod(ww, [tx(12.34, "online")], KS);
    expect(r.txns[0]).toMatchObject({ base_points: 2, bonus_points: 22, est_points: 24 }); // 12.34/5×10 = 24.68
  });
  it("online cap S$1,000 per calendar month; overflow earns base", () => {
    const r = computeCardPeriod(ww, [tx(900, "online"), tx(200, "online")], KS);
    expect(r.txns[1]).toMatchObject({ base_points: 40, bonus_points: Math.floor((20000 + 10000 * 9) / 500) - 40 });
    expect(bucket(r, "online").cap_reached).toBe(true);
  });
  it("offline FCY earns 1.2 mpd; Amaze-routed spend earns nothing", () => {
    const r = computeCardPeriod(ww, [tx(25, "contactless", { currency: "JPY" }), tx(20, "online", { merchant: "AMAZE* HAWKER HUB" })], KS);
    expect(r.txns[0]).toMatchObject({ bucket_key: "offline_fcy", est_points: 15 });
    expect(r.txns[1]).toMatchObject({ excluded: true, exclusion_reason: "amaze_not_eligible", est_points: 0 });
  });
});

describe("Citi Rewards (online + Amaze share one S$1,000 cap)", () => {
  const ci = card("citi_rewards");
  it("combined cap across online and Amaze, consumed in time order", () => {
    const r = computeCardPeriod(ci, [tx(700, "online"), tx(500, "contactless_unverified", { merchant: "AMAZE* HAWKER HUB" }), tx(50, "online")], KS);
    expect(bucket(r, "online").spend_minor).toBe(75000);
    expect(bucket(r, "amaze").spend_minor).toBe(50000);
    expect(bucket(r, "online").cap_used_minor).toBe(100000);
    expect(bucket(r, "amaze").eligible_minor).toBe(30000);
    expect(r.txns.map((t) => t.bonus_points)).toEqual([700 * 9, 300 * 9, 0]);
    expect(r.est_miles).toBe(pointsToMiles(1250 + 9000, 0.4));
  });
  it("Amaze SGD fee is 1% with a S$0.50 minimum", () => {
    expect(amazeFeeMinor(2000)).toBe(50);
    expect(amazeFeeMinor(8650)).toBe(87);
    expect(stripAmaze("AMAZE* GADGET STORE")).toEqual({ merchant: "GADGET STORE", amaze: true });
    const r = computeCardPeriod(ci, [tx(86.5, "contactless_unverified", { merchant: "AMAZE* HAWKER HUB" })], KS);
    expect(r.amaze_fees_minor).toBe(87);
  });
});

describe("channel helpers", () => {
  it("online hint from web names or a phone number in the city slot", () => {
    expect(channelHintFromMerchant("WWW.PLAZAMART.SG")).toBe("online");
    expect(channelHintFromMerchant("AMAZE* GADGET STORE", "+6560000000")).toBe("online");
    expect(channelHintFromMerchant("KOPI CORNER - TANJONG", "Singapore")).toBeNull();
  });
  it("Wallet tap proves contactless; email-only in-store is unverified", () => {
    expect(resolveChannel({ walletSeen: true, emailHint: "online" })).toBe("contactless");
    expect(resolveChannel({ walletSeen: false, emailHint: "online" })).toBe("online");
    expect(resolveChannel({ walletSeen: false, emailHint: null })).toBe("contactless_unverified");
    expect(resolveChannel({ walletSeen: false, override: "in_store" })).toBe("in_store");
  });
  it("bucket override", () => {
    const vs = card("uob_vs");
    expect(classifyTxn(vs, tx(10, "online", { bucket_override: "fcy" }), KS).bucket?.key).toBe("fcy");
    expect(classifyTxn(vs, tx(10, "contactless", { bucket_override: "_base" }), KS).bucket).toBeNull();
  });
});

describe("tap next", () => {
  it("in store: UOB VS until its cap, then Preferred Visa, then Amaze + Citi", () => {
    const vs = computeCardPeriod(card("uob_vs"), [tx(1200, "contactless")], KS);
    const pv = computeCardPeriod(card("uob_pv"), [tx(100, "contactless")], KS);
    expect(tapNext(cfg, {}, "in_store")?.card_key).toBe("uob_vs");
    expect(tapNext(cfg, { uob_vs: vs, uob_pv: pv }, "in_store")).toMatchObject({ card_key: "uob_pv", cap_room_minor: 50000 });
    const pvFull = computeCardPeriod(card("uob_pv"), [tx(600, "contactless")], KS);
    expect(tapNext(cfg, { uob_vs: vs, uob_pv: pvFull }, "in_store")).toMatchObject({ card_key: "citi_rewards", via: "Amaze" });
  });
  it("online: DBS Woman's World, then Citi Rewards; null when every cap is used", () => {
    const ww = computeCardPeriod(card("dbs_ww"), [tx(1000, "online")], KS);
    const ci = computeCardPeriod(card("citi_rewards"), [tx(1000, "online")], KS);
    expect(tapNext(cfg, { dbs_ww: ww }, "online")?.card_key).toBe("citi_rewards");
    expect(tapNext(cfg, { dbs_ww: ww, citi_rewards: ci }, "online")).toBeNull();
    expect(tapNext(cfg, {}, "online", new Set(["citi_rewards"]))?.card_key).toBe("citi_rewards");
  });
});

describe("seeded sample month", () => {
  for (const key of ["uob_vs", "uob_pv", "dbs_ww", "citi_rewards"] as const) {
    it(`${key}: bucket totals and miles`, () => {
      const c = card(key);
      const txns: EngineTxn[] = CARD_SAMPLE_MONTH.filter((t) => t.card_key === key).map((t) => ({ ...t }));
      expect(new Set(txns.map((t) => periodKeyFor(c.period, t.occurred_at)))).toEqual(new Set([CARD_SAMPLE_EXPECTED.period_key]));
      const r = computeCardPeriod(c, txns, KS);
      const exp = CARD_SAMPLE_EXPECTED[key];
      expect({ base: r.base_points, bonus: r.bonus_points, points: r.est_points, miles: r.est_miles }).toEqual({ base: exp.base, bonus: exp.bonus, points: exp.points, miles: exp.miles });
      for (const [b, spend] of Object.entries(exp.buckets)) expect(bucket(r, b).spend_minor).toBe(spend);
    });
  }
});
