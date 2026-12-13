import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { formatMoney, sgtDate } from "@okanary/core";
import { api, type CardBucketView, type CardReviewAction, type CardReviewItem, type CardReviewResponse, type CardView, type TapContext, type TapPick } from "../lib/api";
import { BUCKET_COLOR, BUCKET_STATE_TEXT, CHANNEL_LABEL, TAP_CONTEXT_LABEL, bucketBar, bucketHint, monthYear } from "../lib/cards";
import { invalidateAll, useResource } from "../lib/data";
import { dayLabel, prettyMerchant, sgd, shortDate, timeLabel } from "../lib/format";
import { Sheet } from "../components/Sheet";
import { useToast } from "../components/Toast";

const money = (m: number) => sgd(m, false);
const panel = "rounded-3xl bg-card p-4 shadow-sm";

function TapNext({ picks }: { picks: Record<TapContext, TapPick | null> }) {
  return (
    <section className={panel}>
      <h2 className="pb-2 text-sm font-semibold text-muted">Tap next</h2>
      <div className="grid grid-cols-3 gap-2">
        {(Object.keys(TAP_CONTEXT_LABEL) as TapContext[]).map((ctx) => {
          const p = picks[ctx];
          return (
            <div key={ctx} className="rounded-2xl bg-bg p-2.5">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">{TAP_CONTEXT_LABEL[ctx]}</p>
              {p ? (
                <>
                  <p className="pt-0.5 text-sm font-bold leading-tight">{p.wallet_name || p.display_name}</p>
                  <p className="text-xs text-muted">{p.via === "amaze" ? "via Amaze · " : ""}{p.bucket_label}</p>
                  {p.cap_room_minor !== null && <p className="num pt-0.5 text-xs">{money(p.cap_room_minor)} room</p>}
                </>
              ) : <p className="pt-0.5 text-xs text-muted">Every bonus cap is used: any card earns base only</p>}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function BucketBar({ b }: { b: CardBucketView }) {
  const g = bucketBar(b);
  const label = `${b.label}: ${money(b.cap_minor !== null ? b.cap_used_minor : b.spend_minor)}${b.cap_minor !== null ? ` of ${money(b.cap_minor)} cap` : ""}, ${BUCKET_STATE_TEXT[b.state]}`;
  return (
    <div className="pt-3">
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <span className="font-semibold">{b.label}</span>
        <span className="num text-xs text-muted">
          {money(Math.max(0, b.spend_minor))}{b.cap_minor !== null && ` / ${money(b.cap_minor)}`}{b.cap_group && b.cap_used_minor !== b.spend_minor ? " (shared cap)" : ""}
        </span>
      </div>
      <div className="relative mt-1.5" role="progressbar" aria-valuenow={g.fillPct} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
        <div className="h-3 overflow-hidden rounded-full bg-line">
          <div className="relative h-full rounded-full transition-[width]" style={{ width: `${g.fillPct}%`, background: BUCKET_COLOR[b.state] }}>
            {g.bufferPct > 0 && (
              <div className="absolute inset-y-0 right-0 rounded-r-full" title="May post next period"
                style={{ width: `${(g.bufferPct / g.fillPct) * 100}%`, background: "repeating-linear-gradient(135deg, transparent 0 3px, rgb(255 255 255 / 0.7) 3px 6px)" }} />
            )}
          </div>
        </div>
        {g.minPct !== null && g.minPct < 100 && <div className="absolute -top-1 h-5 w-0.5 rounded bg-fg" style={{ left: `calc(${g.minPct}% - 1px)` }} title={`Minimum ${money(b.min_spend_minor!)}`} />}
      </div>
      <p className="pt-1 text-xs text-muted">
        {b.state === "capped" ? "" : `${BUCKET_STATE_TEXT[b.state]} · `}{bucketHint(b, money)}
        {b.near_period_end_minor > 0 && ` · ${money(b.near_period_end_minor)} may post next period`}
        {b.unverified_minor > 0 && ` · ${money(b.unverified_minor)} tap not confirmed (base only)`}
      </p>
    </div>
  );
}

function CardPanel({ card, onSettings }: { card: CardView; onSettings: () => void }) {
  const [open, setOpen] = useState(false);
  const today = sgtDate(new Date());
  const t = card.totals;
  const projected = t.projected_miles_if_min_met > t.est_miles;
  return (
    <section className={`${panel} ${card.active ? "" : "opacity-60"}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="truncate text-base font-extrabold">{card.display_name}</h2>
          <p className="text-xs text-muted">
            {shortDate(card.period.start)} – {shortDate(card.period.end)} · {card.period.days_left} day{card.period.days_left === 1 ? "" : "s"} left
            {card.last4.length > 0 && ` · ••${card.last4.join(", ••")}`}{!card.active && " · inactive"}
          </p>
        </div>
        <button className="tap shrink-0 rounded-xl border border-line px-3 text-sm" onClick={onSettings}>Settings</button>
      </div>

      <div className="mt-3 grid grid-cols-3 gap-2 text-center">
        <div className="rounded-2xl bg-bg p-2"><p className="num text-lg font-bold">{t.est_miles.toLocaleString("en-SG")}</p><p className="text-[11px] text-muted">est. miles this period</p></div>
        <div className="rounded-2xl bg-bg p-2"><p className="num text-lg font-bold">{t.est_points.toLocaleString("en-SG")}</p><p className="text-[11px] text-muted">est. {card.points_currency}</p></div>
        <div className="rounded-2xl bg-bg p-2"><p className="num text-lg font-bold">{t.ytd_miles.toLocaleString("en-SG")}</p><p className="text-[11px] text-muted">est. miles this year</p></div>
      </div>
      {projected && <p className="pt-2 text-xs text-lifestyle-ink">About {t.projected_miles_if_min_met.toLocaleString("en-SG")} miles if the minimum spend is met.</p>}

      {card.buckets.map((b) => <BucketBar key={b.key} b={b} />)}

      <p className="pt-3 text-xs text-muted">
        {t.amaze_fees_minor > 0 && `Amaze FX fees ${money(t.amaze_fees_minor)} · `}
        {t.excluded_minor > 0 && `${money(t.excluded_minor)} not eligible for points · `}
        {card.points_expiry_month && `Points from this period expire around ${monthYear(card.points_expiry_month)} · `}
        Rules as of {card.as_of}
      </p>

      {card.transactions.length > 0 && (
        <button className="tap mt-1 text-sm font-medium text-accent" onClick={() => setOpen((o) => !o)}>
          {open ? "Hide" : "Show"} {card.transactions.length} transaction{card.transactions.length === 1 ? "" : "s"}
        </button>
      )}
      {open && (
        <ul className="mt-2 divide-y divide-line">
          {card.transactions.map((x) => (
            <li key={x.id} className="flex items-start justify-between gap-3 py-2 text-sm">
              <div className="min-w-0">
                <p className="truncate font-medium">{prettyMerchant(x.merchant) || "Unknown merchant"}{x.is_refund ? " (refund)" : ""}</p>
                <p className="text-xs text-muted">
                  {dayLabel(x.occurred_at, today)} {timeLabel(x.occurred_at)} · {CHANNEL_LABEL[x.channel_override ?? x.channel ?? "unknown"] ?? x.channel}
                  {x.amaze && " · via Amaze"}{x.excluded && ` · no points${x.exclusion_reason ? ` (${x.exclusion_reason})` : ""}`}
                  {x.cap_only && " · base only"}{x.may_post_next_period && " · may post next period"}{x.needs_review ? " · to review" : ""}
                </p>
              </div>
              <div className="shrink-0 text-right">
                <p className="num font-semibold">{formatMoney(x.amount_minor, x.currency)}</p>
                <p className="num text-xs text-muted">{x.est_points ?? 0} pts</p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function CardSettings({ card, onClose }: { card: CardView; onClose: () => void }) {
  const toast = useToast();
  const [last4, setLast4] = useState(card.last4.join(", "));
  const [wallet, setWallet] = useState(card.wallet_name ?? "");
  const [day, setDay] = useState(card.statement_day ? String(card.statement_day) : "");
  const [active, setActive] = useState(card.active);
  const [confirmText, setConfirmText] = useState("");
  const field = "mt-1 w-full rounded-xl border border-line bg-bg px-3 py-2";
  const digits = last4.split(/[\s,]+/).filter(Boolean);
  const valid = digits.every((d) => /^\d{4}$/.test(d)) && (day === "" || (/^\d+$/.test(day) && +day >= 1 && +day <= 31));

  async function save() {
    try {
      await api.patchCard(card.id, { last4: digits, wallet_name: wallet.trim() || null, statement_day: day ? Number(day) : null, active });
      invalidateAll();
      toast({ msg: "Card saved" });
      onClose();
    } catch (e) { toast({ msg: `Couldn't save: ${(e as Error).message}` }); }
  }
  async function wipe() {
    const r = await api.deleteCardData(card.id, confirmText.trim());
    invalidateAll();
    toast({ msg: `Deleted ${r.deleted_transactions} transaction${r.deleted_transactions === 1 ? "" : "s"} for ${card.display_name}` });
    onClose();
  }

  return (
    <div className="space-y-4 p-5 text-sm">
      <label className="block">Last four digits <span className="text-muted">(comma-separated if you have a replacement card)</span>
        <input className={field} inputMode="numeric" value={last4} onChange={(e) => setLast4(e.target.value)} placeholder="1234" />
      </label>
      <label className="block">Apple Wallet card name <span className="text-muted">(exactly as renamed in Wallet)</span>
        <input className={field} value={wallet} onChange={(e) => setWallet(e.target.value)} placeholder={card.display_name} />
      </label>
      {card.period.type === "statement" && (
        <label className="block">Statement day <span className="text-muted">(day of month the statement is cut)</span>
          <input className={field} inputMode="numeric" value={day} onChange={(e) => setDay(e.target.value)} placeholder="e.g. 15" />
        </label>
      )}
      <label className="flex items-center gap-2"><input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> Active (used for Tap next)</label>
      <button className="tap w-full rounded-xl bg-accent font-semibold text-accent-fg disabled:opacity-50" disabled={!valid} onClick={() => void save()}>Save</button>

      <div className="rounded-2xl border border-line p-3">
        <p className="font-semibold">Delete this card's data</p>
        <p className="pt-1 text-xs text-muted">Removes its transactions, raw events and period summaries. Type <code>{card.card_key}</code> to confirm.</p>
        <input className={field} value={confirmText} onChange={(e) => setConfirmText(e.target.value)} aria-label="Card key to confirm" />
        <button className="tap mt-2 w-full rounded-xl border border-line text-danger disabled:opacity-40" disabled={confirmText.trim() !== card.card_key} onClick={() => void wipe()}>Delete card data</button>
      </div>
    </div>
  );
}

function ReviewItem({ t, review, act }: { t: CardReviewItem; review: CardReviewResponse; act: (a: CardReviewAction, msg: string) => void }) {
  const today = sgtDate(new Date());
  const [cardId, setCardId] = useState(t.card_id ?? "");
  const card = review.cards.find((c) => c.id === (t.card_id ?? cardId));
  const chip = "tap rounded-full border border-line bg-bg px-3 text-sm active:scale-95";
  return (
    <article className="rounded-3xl border border-lifestyle/60 bg-card p-4 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-semibold text-lifestyle-ink">{t.reason_text}</p>
          <p className="truncate font-semibold">{prettyMerchant(t.merchant) || "Unknown merchant"}</p>
          <p className="text-xs text-muted">{t.card_name ?? (t.card_hint ? `Card ending ${t.card_hint}` : "No card")} · {dayLabel(t.occurred_at, today)} {timeLabel(t.occurred_at)}</p>
        </div>
        <p className="num shrink-0 text-lg font-bold">{formatMoney(t.amount_minor, t.currency)}</p>
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <button className="tap rounded-full bg-accent px-3 text-sm font-semibold text-accent-fg" onClick={() => act({ action: "confirm" }, "Confirmed")}>Looks right</button>
        {t.review_reason === "physical_tap" && <button className={chip} onClick={() => act({ action: "channel", channel: "contactless" }, "Marked as a phone tap")}>It was a phone tap</button>}
        {t.review_reason === "refund" && <button className={chip} onClick={() => act({ action: "refund", is_refund: false }, "Marked as a purchase")}>Not a refund</button>}
        <button className={chip} onClick={() => act({ action: "exclude", excluded: true }, "Excluded from points")}>No points</button>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
        <select className="rounded-xl border border-line bg-bg px-2 py-1.5" value={cardId} onChange={(e) => setCardId(e.target.value)} aria-label="Card">
          <option value="">Choose card…</option>
          {review.cards.map((c) => <option key={c.id} value={c.id}>{c.display_name}</option>)}
        </select>
        <button className={chip} disabled={!cardId || cardId === t.card_id} onClick={() => act({ action: "reassign", card_id: cardId, remember_last4: t.review_reason === "unknown_card" && !!t.card_hint }, "Moved to card")}>
          {t.review_reason === "unknown_card" && t.card_hint ? `Use, and remember ••${t.card_hint}` : "Move"}
        </button>
        {card && card.buckets.length > 1 && (
          <select className="rounded-xl border border-line bg-bg px-2 py-1.5" value="" aria-label="Bucket"
            onChange={(e) => e.target.value && act({ action: "bucket", bucket_key: e.target.value }, "Bucket changed")}>
            <option value="">Bucket…</option>
            {card.buckets.map((b) => <option key={b.key} value={b.key}>{b.label}</option>)}
          </select>
        )}
      </div>
    </article>
  );
}

function ReviewQueue() {
  const toast = useToast();
  const data = useResource("card-review", api.cardReview);
  const r = data.data;
  const act = (id: string) => (a: CardReviewAction, msg: string) => void api.cardReviewAction(id, a).then(() => { invalidateAll(); toast({ msg }); }, (e: Error) => toast({ msg: e.message }));
  if (!r) return null;
  if (r.items.length === 0 && r.unreadable.length === 0) return <p className="py-3 text-center text-sm text-muted">Nothing to review ✓</p>;
  return (
    <div className="space-y-3">
      {r.unreadable.map((e) => (
        <article key={e.id} className="rounded-3xl border border-lifestyle/60 bg-card p-4">
          <p className="text-sm font-semibold text-lifestyle-ink">Couldn't read a {(e.bank ?? e.source).toUpperCase()} alert</p>
          <p className="text-xs text-muted">{e.received_at.slice(0, 16).replace("T", " ")} UTC{e.card_hint ? ` · card ••${e.card_hint}` : ""}. The email isn't stored: check it in Gmail and add the purchase by hand if needed.</p>
          <div className="mt-2 flex gap-3">
            <button className="tap text-sm font-medium text-accent" onClick={() => window.dispatchEvent(new Event("okanary:quickadd"))}>Add manually</button>
            <button className="tap text-sm text-muted" onClick={() => void api.dismissCardEvent(e.id).then(invalidateAll)}>Dismiss</button>
          </div>
        </article>
      ))}
      {r.items.map((t) => <ReviewItem key={t.id} t={t} review={r} act={act(t.id)} />)}
    </div>
  );
}

export function Cards() {
  const toast = useToast();
  const { hash } = useLocation();
  const data = useResource("cards", api.cards);
  const [editing, setEditing] = useState<CardView | null>(null);
  const [showReview, setShowReview] = useState(hash === "#review");
  useEffect(() => { if (hash === "#review") setShowReview(true); }, [hash]);
  const d = data.data;

  return (
    <div className="space-y-4 px-4 pb-8 pt-safe">
      <div>
        <Link to="/settings" className="tap inline-flex items-center pt-3 text-sm text-accent">‹ Settings</Link>
        <h1 className="text-2xl font-bold">Card Maximiser</h1>
        <p className="text-sm text-muted">Which card to tap, and how close each bonus bucket is to its minimum and cap.</p>
      </div>

      {data.error && <p className={`${panel} text-sm text-muted`}>Couldn't load cards: {data.error}</p>}
      {d && d.cards.length === 0 && <p className={`${panel} text-sm text-muted`}>No cards configured yet.</p>}
      {d && d.cards.length > 0 && <TapNext picks={d.tap_next} />}

      {d && (
        <section id="review" className={panel}>
          <button className="tap flex w-full items-center justify-between" onClick={() => setShowReview((s) => !s)} aria-expanded={showReview}>
            <span className="text-sm font-semibold text-muted">To review</span>
            <span className={`rounded-full px-2.5 py-0.5 text-sm font-bold ${d.review_count > 0 ? "bg-pill text-lifestyle-ink" : "text-muted"}`}>{d.review_count}</span>
          </button>
          {showReview && <div className="pt-3"><ReviewQueue /></div>}
        </section>
      )}

      {d?.cards.map((c) => <CardPanel key={c.id} card={c} onSettings={() => setEditing(c)} />)}

      {d && d.cards.length > 0 && (
        <div className="space-y-2 px-1 text-xs text-muted">
          <p>Estimates, not financial advice. Points and miles follow the published rules as of {d.as_of}; the bank's statement is final. Category matching uses merchant names, not the bank's merchant codes.</p>
          {d.sources.length > 0 && <p>Sources: {d.sources.join(" · ")}</p>}
          <button className="tap text-accent underline" onClick={() => void api.recomputeCards().then((r) => { invalidateAll(); toast({ msg: `Recalculated ${r.periods} period${r.periods === 1 ? "" : "s"}` }); })}>Recalculate all periods</button>
        </div>
      )}

      <Sheet open={!!editing} onClose={() => setEditing(null)} title={editing ? `${editing.display_name} settings` : undefined}>
        {editing && <CardSettings card={editing} onClose={() => setEditing(null)} />}
      </Sheet>
    </div>
  );
}
