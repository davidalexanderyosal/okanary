import { describe, expect, it } from "vitest";
import type { CardBucketView } from "./api";
import { bucketBar, bucketHint, monthYear } from "./cards";

const bucket = (p: Partial<CardBucketView>): CardBucketView => ({
  key: "b", label: "B", cap_group: null, spend_minor: 0, eligible_minor: 0, unverified_minor: 0, min_spend_minor: null, cap_minor: null,
  cap_used_minor: 0, cap_room_minor: null, min_met: true, cap_reached: false, state: "earning", bonus_points: 0, bonus_points_if_min_met: 0,
  txn_count: 0, near_period_end_minor: 0, ...p,
});
const fmt = (m: number) => `S$${(m / 100).toFixed(2)}`;

describe("bucketBar", () => {
  it("scales to the cap and places the minimum marker", () => {
    const g = bucketBar(bucket({ spend_minor: 50_000, cap_used_minor: 50_000, min_spend_minor: 100_000, cap_minor: 200_000 }));
    expect(g).toMatchObject({ scale: 200_000, fillPct: 25, minPct: 50, capPct: 100, bufferPct: 0 });
  });
  it("uses the shared cap_used for cap groups and clamps at 100%", () => {
    expect(bucketBar(bucket({ spend_minor: 10_000, cap_used_minor: 120_000, cap_minor: 100_000 })).fillPct).toBe(100);
  });
  it("without a cap, scales past the minimum", () => {
    const g = bucketBar(bucket({ spend_minor: 30_000, min_spend_minor: 50_000 }));
    expect(g.scale).toBe(75_000);
    expect(g.fillPct).toBe(40);
    expect(g.capPct).toBeNull();
  });
  it("the near-period-end buffer never exceeds the fill", () => {
    expect(bucketBar(bucket({ spend_minor: 10_000, cap_used_minor: 10_000, cap_minor: 100_000, near_period_end_minor: 40_000 })).bufferPct).toBe(10);
  });
  it("a net refund draws an empty bar", () => {
    expect(bucketBar(bucket({ spend_minor: -5_000, cap_used_minor: 0, cap_minor: 100_000 })).fillPct).toBe(0);
  });
});

describe("bucketHint", () => {
  it("below the minimum: what's left and what it unlocks", () => {
    expect(bucketHint(bucket({ state: "below_min", spend_minor: 99_999, min_spend_minor: 100_000, bonus_points_if_min_met: 1_800 }), fmt))
      .toBe("S$0.01 more to reach the S$1000.00 minimum (unlocks about 1,800 bonus points)");
  });
  it("capped, earning with room, no cap", () => {
    expect(bucketHint(bucket({ state: "capped" }), fmt)).toMatch(/base points only/);
    expect(bucketHint(bucket({ cap_room_minor: 25_000 }), fmt)).toBe("S$250.00 of bonus room left");
    expect(bucketHint(bucket({}), fmt)).toBe("No bonus cap");
  });
});

it("monthYear", () => expect(monthYear("2027-06")).toBe("Jun 2027"));
