import { describe, expect, it } from "vitest";
import { reconcileEvent, reconMatches, type ReconCandidate, type ReconEvent } from "./card-recon";

const at = (hhmm: string) => `2026-12-12T${hhmm}:00.000Z`;
const ev = (o: Partial<ReconEvent>): ReconEvent => ({ source: "email", card_id: "c1", amount_minor: 550, currency: "SGD", event_time: at("04:01"), ...o });
const cand = (o: Partial<ReconCandidate>): ReconCandidate => ({ id: "t1", card_id: "c1", amount_minor: 550, currency: "SGD", occurred_at: at("04:00"), sources: ["wallet"], ...o });

describe("card dedup match rule", () => {
  it("same card, within S$0.05 and ±15 minutes, other source", () => {
    expect(reconMatches(ev({}), cand({}))).toBe(true);
    expect(reconMatches(ev({ amount_minor: 555 }), cand({}))).toBe(true);
    expect(reconMatches(ev({ amount_minor: 556 }), cand({}))).toBe(false);
    expect(reconMatches(ev({ event_time: at("04:15") }), cand({}))).toBe(true);
    expect(reconMatches(ev({ event_time: at("04:16") }), cand({}))).toBe(false);
    expect(reconMatches(ev({ card_id: "c2" }), cand({}))).toBe(false);
    expect(reconMatches(ev({ card_id: null }), cand({ card_id: null }))).toBe(false);
    expect(reconMatches(ev({}), cand({ sources: ["email"] }))).toBe(false); // already has an email event
  });
  it("foreign currency must match exactly", () => {
    expect(reconMatches(ev({ currency: "JPY", amount_minor: 1280 }), cand({ currency: "JPY", amount_minor: 1280 }))).toBe(true);
    expect(reconMatches(ev({ currency: "JPY", amount_minor: 1281 }), cand({ currency: "JPY", amount_minor: 1280 }))).toBe(false);
  });
  it("ambiguous: closest in time, flagged", () => {
    const r = reconcileEvent(ev({ event_time: at("04:04") }), [cand({ id: "a", occurred_at: at("04:00") }), cand({ id: "b", occurred_at: at("04:05") })]);
    expect(r).toMatchObject({ kind: "match", ambiguous: true, candidate: { id: "b" } });
  });
  it("no candidate: none", () => {
    expect(reconcileEvent(ev({}), [])).toEqual({ kind: "none" });
  });
});
