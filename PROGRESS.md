# Progress

Branch: `claude/okanary-phases-0-5`. All work is local only (nothing deployed, no remote Cloudflare calls).

## Phase 0 — Skeleton: DONE
- Monorepo (npm workspaces): `packages/core`, `worker`, `web`; single `wrangler.jsonc` (Worker + static assets + D1 binding).
- Migration `0001_init.sql`: full spec §6 schema + seeded groups/categories.
- Hono `/api/health`; installable PWA shell (manifest, service worker, icons, iOS meta tags, safe-area CSS).
- Verified: `npm test`, `npm run build`, migrations apply to local D1, `wrangler dev` serves API + SPA + manifest.

## Phase 1 — Manual logging + basic dashboard: DONE
- API: accounts, categories/groups, transactions (create/list/search/filter/edit/delete), month summary.
- Web: Home (month total, delta vs same day last month, Lifestyle card, group bars, latest 5), Quick add (3 taps), Activity list + edit sheet, Reports (donut + category bars), Settings (accounts, categories, install hint).
- Verified: see transcript; headless-Chromium run at iPhone viewport (390×844) saved S$12.50 to Food & Drinks with +, amount, chip.

## Phase 2 — Apple Pay auto-capture + Review inbox + rules: DONE
- `POST /api/ingest/applepay` (bearer token, zod-validated, constant-time compare, rate limit, retry de-dupe): parses `S$12.50`, `Rp 45.000`, `¥1,200`, `$8.90`; maps Wallet card name → account; normalises merchant; FX for foreign currency (Frankfurter, cached in `fx_rates`); saves as `pending`; raw payload always stored (`raw_ingest`).
- Categorisation: merchant rule → history → Workers AI suggestion (optional) → uncategorised. "Always use X for MERCHANT?" prompt creates rules; rules list in Settings.
- Review inbox page (`/review`): one-tap chips, AI suggestion confirm, exclude (button + swipe), failed-parse cards with raw text, Home "N to categorise" badge.
- Web push (VAPID, own implementation on `@block65/webcrypto-web-push`): post-purchase nudge "S$14.50 · Ya Kun · Coffee — Lifestyle S$642 (day 14/31)", custom service worker, tap opens the item. Setup page (`/setup`): URL, token (show/copy/rotate), step-by-step Shortcut instructions, push enable/test/toggle.
- Verified: worker integration tests (27) cover auth, capture, dedupe, rules/history/AI order, FX, push (VAPID header, 410 prune, toggle); `wrangler dev` + curl showed 401 without token, pending txn with normalised merchant, review + summary counting it.
- Not verifiable here: a real push delivery to an iPhone, a real Shortcut run, live Frankfurter FX (sandbox blocks it; the no-rate path D-13 was exercised instead), live Workers AI (remote-only; a fake was injected).

## Phase 3 — Email capture (DBS, Citi) + dedup: DONE, parsers UNVERIFIED
- Email Worker (`email()` export): sender allow-list + DKIM-aligned check, forward-through for everything else (incl. Gmail's forwarding verification), `postal-mime` parsing (text or HTML), Message-ID idempotency, raw always stored in `raw_ingest`.
- Parsers `worker/src/parsers/{dbs,citi}.ts` + Workers AI fallback (`needs_review`) + failed-parse cards. **UNVERIFIED: no real bank emails were available; tests use invented `worker/fixtures/synthetic-*.txt`.** Citi may not send per-transaction email at all (spec §2).
- Dedup/merge Apple Pay ↔ email (core `dedup.ts`, 30 min / 1% / same card / merchant similarity), auto-merge or "Possible duplicate — merge?" review card (migration 0002); raw capture log page (`/raw`); email status on Setup page.
- Hourly cron: pending → confirmed after 24 h; "no DBS email in 3 days" alert.
- Verified: 63 worker tests (parsers per fixture, handler routing/trust, merge in both arrival orders, no double counting, cron), 84 core tests; `wrangler dev` local email endpoint: Apple Pay tap S$14.49 + DBS email S$14.50 → ONE confirmed transaction (S$14.50, Apple Pay time), forged email ignored, month total not double counted.
- Bug found by tests and fixed: D1 `LIKE` pattern >50 bytes (D-27).

## Phase 4 — Budgets, pace and alerts: DONE
- Budgets screen (per spend group and per category, copy last month, progress bars with pace marker); `budgets` API with `effective_from` inheritance.
- Home: Lifestyle `spent / budget`, pace bar + marker, "Ahead of / On / Under pace", "Safe to spend today: S$x" (core `pace.ts`).
- Threshold pushes at 50/80/100% (configurable) via `alert_log` (migration 0003 unique index → once per budget/month/threshold, race-free); post-purchase push now shows `Lifestyle S$x / S$budget (day d/n)`.
- Card-cycle view per card (since last statement, next statement, due date, last statement total; bill estimate vs spend); full Reports: Overview donut + category bars, Daily bars + cumulative vs pace line, Top merchants, 6-month Lifestyle trend, Cards.
- Multi-currency: currency picker in Quick add (keypad follows the currency's decimals, live SGD estimate, trip currency suggestion), automatic ECB conversion + `fx_rates` cache + hourly FX refresh, trips (CRUD in Settings, auto-tagging by date).
- Verified: core 97 tests (pace/safe-to-spend/thresholds/cycle dates/bill), worker 84 tests (budgets, alerts incl. once-per-period + race + spend-definition + jump-over-thresholds, FX, trips, cycles, trend); `wrangler dev` demo: Lifestyle crossing 50% then 80% of a S$900 budget wrote exactly one `alert_log` row each and nothing on further small spends.
- Not verifiable here: real push delivery, live Frankfurter rates (sandbox blocks them), iPhone rendering of charts.

## Phase 5 — Insight and accuracy: DONE
- Subscriptions: daily detection (≥3 monthly charges, similar amount), Subscriptions screen with monthly/yearly totals, confirm / "Not one" / scan now.
- Trends: per-group and per-category 6-month chart, month-over-month table (total, groups, categories with ▲▼ %).
- Weekly digest push (Sunday 20:00 SGT): week total, Lifestyle vs pace, biggest 3 purchases; toggle in Setup.
- Statement import & reconcile (CSV or pasted PDF text): preview, then apply; corrects billed SGD, adds missing, ignores payments, idempotent.
- Trips with exclude-from-monthly (hidden from totals/budgets/alerts, still in trip total and card bill), trip totals, trip filter in Activity; CSV export of all transactions.
- Verified: core 124 tests, worker 100 tests (detection/dismissal/cron, digest content + once-per-week, CSV, import preview/commit/idempotency/trip tagging/FX-guess correction, trip exclusion vs bill); `wrangler dev` with `--test-scheduled`: daily cron detected Netflix, weekly cron wrote the digest `alert_log` row, trip excluded from the month total, import commit then re-import added nothing, CSV served with BOM + download headers.
- Bugs found and fixed by tests/demo during Phase 5: statement text parser read "12 SEP 13 SEP" as year 2013; import didn't trip-tag; SGD-typed guesses of foreign purchases were duplicated instead of corrected.

## Status summary (end of build)
All of Phases 0–5 are implemented, tested locally and committed on `claude/okanary-phases-0-5`. Nothing was deployed and no remote Cloudflare resource was touched.
Totals at the end: 124 core + 100 worker + 10 web unit/integration tests passing; web and worker builds exit 0.

## Needs you (cumulative)
- Decide your monthly budgets in the app (spec §10.7: last month's actual minus 10–15% is a good first Lifestyle value).
- Set each credit card's statement day and due day (Settings → Accounts) to light up the card-cycle view.
- **Real emails (spec §10.1):** save 3–5 redacted DBS alert emails (incl. one foreign-currency) and any Citi ones into `worker/fixtures/` as `dbs-*.txt`/`citi-*.txt`; the parsers must be checked/adjusted against them. Until then treat DBS/Citi parsing as unproven (the AI fallback and Review inbox are the safety net).
- **First real forwarded email:** confirm Cloudflare reports `dkim=pass header.d=dbs.com` in Authentication-Results (else every alert is forwarded as "untrusted"); adjust `email-auth.ts` if not.
- DBS digibank: lower the alert threshold and enable email delivery; check Citi Mobile alert preferences (spec §10.2–3).
- Cloudflare: enable Email Routing on a domain/subdomain, route `spend@<domain>` to this Worker, verify your Gmail as a destination, set `FORWARD_TO` to it; then create the Gmail forwarding filter (spec §10.5).
- iPhone test of Home-Screen install + Quick add feel (safe areas, keyboard).
- Secrets for Phase 2: `INGEST_TOKEN` (or generate in the app's Setup page), VAPID keys via `npm run vapid` → `wrangler secret put VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY/VAPID_SUBJECT`.
- Cloudflare Access: add a Bypass policy for path `/api/ingest/applepay` so the Shortcut can reach it (token-protected). Optional WAF rate-limit rule on that path.
- iPhone: build the Shortcuts Wallet automation using the in-app Setup page; Wallet card names must match Settings → account → Apple Wallet card name.
- **Deploy, Access, Email Routing, iPhone install: follow README "First deploy"** (exact commands there).
- Cloudflare: create D1, put real `database_id` in `wrangler.jsonc`, deploy, set up Access (commands will be in the final summary).

## Known limitations / things I could not verify offline
- DBS and Citi email parsers are UNVERIFIED (invented fixtures only); DKIM trust check unverified against real forwarded mail.
- Real push delivery to an iPhone, a real Shortcuts Wallet run, live Frankfurter/ECB rates and live Workers AI could not be exercised in this sandbox (fakes/injection used; code paths for outages are tested).
- PDF statements must be pasted as text (no in-app PDF parsing).
- No Playwright/iPhone end-to-end suite; the UI was checked with headless Chromium at 390×844 only.
- A foreign purchase recorded in SGD and billed >6% away still imports as a new line (shows up in the preview before you apply).

---

# v2 (docs/feature-brief-v2.md): A → U → N → G → W → S → P

Branch: `claude/cool-goldberg-e9ec40`. Plan: `docs/plan-v2.md`. Nothing deployed.

| Feature | Status |
|---|---|
| Plan (step 1) | DONE |
| A — Weekly Lifestyle allowance | DONE |
| U — "Vs your usual" | DONE |
| N — Net worth | DONE |
| G — Goals | DONE |
| W — Want list | DONE |
| S — Subscriptions hub | DONE |
| P — Income & plan | DONE |

## A — Weekly Lifestyle allowance: DONE
- Core: `allowance.ts` (proration per month with exact month sums D-47, override, carry chain D-48, week safe-to-spend), configurable weeks in `dates.ts` (`sgtWeek`, `isoWeekLabel`), `nudge-gate.ts` (limit + quiet hours), push text "— S$96 left this week".
- Worker: `GET /api/allowance`, settings (`week_start`, `allowance_override_minor`, `allowance_carry`, `nudge_daily_limit`, `quiet_start`, `quiet_end`), weekly 80/100% alerts (`alert_log` period `YYYY-Www`), nudge gate + `push_outbox` (migration 0004) flushed hourly; budget alerts/digest/email-health now go through the gate (D-49).
- Web: Home Lifestyle card leads with the week (D-51); Settings → Weekly allowance + Notification limit.
- Tests: core `allowance.test.ts` (proration 31/30/28 days, month and year crossings, Sunday 23:59 SGT, sum check, override, carry on/off, safe-to-spend, push text, gate); worker `allowance.test.ts` (API, settings, weekly alert dedupe, gate limit/quiet/flush/coalesce/expiry, post-purchase exempt); web `allowance.test.ts`.

## U — "Vs your usual": DONE
- Core `baseline.ts`: `monthVsUsual` (last 3 complete months with data, days 1..min(d, len)), `weekVsUsual` (last 4 complete weeks, first k days), `compareToUsual` (±5% band), `categoriesVsUsual`, `weekUsualLine`, `monthlyAverage` (used by G/P) (D-52).
- Worker `GET /api/usual` (month: total, Lifestyle, categories; week: total, Lifestyle); weekly digest gains "Lifestyle this week S$210 · usual S$185".
- Web: Home line under the month total (neutral, amber when above), Lifestyle card "Week: about usual", Reports "Vs your usual" per-category card (current month).
- Tests: core `baseline.test.ts` (0/1/2/3+ months, day 31 vs shorter months, trip exclusion, ±5% band, week baseline), worker `usual.test.ts`, web `usual.test.ts`, digest line in `phase5.test.ts`.

## N — Net worth: DONE
- Migration 0005 (nw_accounts, nw_balances + flow_minor, holdings, price_quotes, networth_snapshots, card_statement_paid).
- Core: `decimal.ts` (BigInt decimal strings, quantity × price), `networth.ts` (valuation, card liability, snapshot breakdown, flows vs market D-54, ranges, stale quotes).
- Worker: `prices.ts` (Finnhub → Alpha Vantage fallback, CoinGecko demo key), `networth-job.ts` (06:30 SGT cron + hourly retries to 12:00 then stale carry-forward, idempotent per day), `/api/networth`, `/history`, `/refresh` (≤1 per 5 min), CRUD for accounts/balances/holdings, card statement paid; monthly summary push (1st, 09:00 SGT) with saved vs market.
- Web: Money hub (Net worth / Goals / Plan / Budgets, D-57), Net worth tab (total, 1-month/YTD saved vs market, daily one tap away, stacked area chart, accounts with "update?" chip, cards, holdings, sheets, Refresh now, "Crypto prices by CoinGecko"); Home line "Net worth S$xx,xxx · +S$X this month".
- Tests: core `networth.test.ts` (decimal × price, FX, flows vs market worked example, card liability, stale), worker `networth.test.ts` (mocked Finnhub/Alpha Vantage/CoinGecko/Frankfurter: idempotency, fallback, stale, cards, cron dispatch, summary, API), web `networth.test.ts`.

## G — Goals: DONE
- Migration 0006 (goals incl. planned_monthly_minor, goal_funding, goal_snapshots, goal_contributions; one underspend receiver, one underspend pledge per week). No earlier goals table existed, so nothing to migrate (tested).
- Core `goals.ts`: targets (inflation, 4% rule, emergency = 6 × Essentials), PMT required, projection, completion date, status (D-58), range ±2 pp, funding value (D-59) and warnings, pace excluding market (D-60), horizon + "safer funding" prompt, underspend amount/receiver (D-61), waterfall, Home summary line.
- Worker: `/api/goals*` (CRUD, reorder, underspend receiver, funding links, contributions transfer/skip, emergency suggestion), daily goal snapshots + horizon refresh + one-time safer-funding nudge from the net worth job, Monday 00:00 SGT underspend pledges (idempotent) with Transferred/Skip push actions, goals line in the monthly summary.
- Web: Goals tab (Short/Mid/Long cards, pledges, warnings, reorder, emergency suggestion), editor, detail with projection chart (+cone for long goals), assumptions + "Estimates, not financial advice.", Home line, service-worker actions.
- Tests: core `goals.test.ts`, worker `goals.test.ts`, web `goals.test.ts`.

## W — Want list: DONE
- Migration 0007 (`wants` + `bought_early`). Core `wants.ts` (default wait, decide_after in SGT, transitions incl. early-buy confirmation, batched ready push text, skipped total, transaction match ±10%/14 days, countdown) (D-62).
- Worker: `/api/wants*` (add with FX, buy/skip/pledge/link/matches), hourly ready job with one batched push via the nudge gate, wait threshold setting.
- Web: Want list (Waiting / Ready / Decided, countdowns, quick add), "Want, not buy" in Quick add and on Home, "Not bought this year" on Home and Reports.
- Tests: core `wants.test.ts`, worker `wants.test.ts`, web `wants.test.ts`.

## S — Subscriptions hub: DONE
- Migration 0008: `recurring` renamed in place to the one `subscriptions` table (+ `subscription_events`), data backfilled, FK follows (D-63). Detection needs 2 consecutive monthly charges (D-64).
- Core `subscriptions.ts`: monthly/yearly equivalents, totals (Essentials vs Lifestyle), plan fixed costs + annual set-aside (D-65), price-change threshold incl. FX tolerance, missing charge, trial/renewal reminder timing, quarter, matching (pattern, candidate merge, Apple receipt), goal impact, catalogue.
- Worker: `/api/subscriptions*` (manual add from catalogue with merge, confirm/dismiss, accept/review price, cancel intent, keep, remind later), charge hook on capture/manual/statement import (link, last charged, next renewal, price-change nudge), daily trial/renewal/missing/quarterly usage jobs (D-66), Apple receipt parser (UNVERIFIED) + daily re-match, AI receipt fallback to the Review inbox (D-67), `loadSubscriptionFixedCosts` for P.
- Web: Subscriptions hub (totals, to-confirm, needs-a-look flags, cost in goal terms, add/edit from catalogue incl. trials, cancel intent opens the service page, "Still using?" check), links from Budgets and Reports.
- Tests: core `subscriptions.test.ts` (+ updated detection in `phase5.test.ts`), worker `subscriptions.test.ts`, `receipts.test.ts`, `parsers.test.ts`, web `subscriptions.test.ts`.

## P — Income & personalised plan: DONE
- Migration 0009 (income_settings, income_events, plans, lifestyle_bonus).
- Core `plan.ts`: `buildPlan` (fixed costs with overrides, goals waterfall, floor/cap, overflow, computed trade-offs, largest-remainder percentages, reference splits) (D-68, D-69), `commissionSplit` (D-70), `planVsActual`.
- Worker: `/api/income*` (base take-home, commission/bonus events with proposed split → confirm creates pledges + a guilt-free `lifestyle_bonus` on this week's allowance), `/api/plan*` (inputs from S fixed costs, U-style baselines, G goals; accept writes the Lifestyle budget → A's allowance and goals' planned monthly; settings), monthly check-in lines in the 1st-of-month summary.
- Web: Plan tab (income card, commission splits to confirm, split bar, fixed lines with overrides, per-goal contributions, trade-off cards, assumptions + "Estimates, not financial advice."), onboarding wizard, Home plan line, Settings income row.
- Tests: core `plan.test.ts`, worker `plan.test.ts`, web `plan.test.ts`.

## Needs David (v2)
- **After deploying P:** open Money → Plan and run the onboarding wizard (base take-home after CPF, confirm subscriptions and fixed costs, goals incl. the suggested emergency fund, accept the plan).
- **Apple receipt sample (before relying on S's Apple labelling):** forward one Apple subscription receipt to yourself, redact it, save it as `worker/fixtures/apple-receipt-1.txt` (and add Google Play / Netflix / Spotify receipts if you get them); the Apple parser is UNVERIFIED until checked against it.
- Gmail: extend the forwarding filter to send Apple receipts (`no_reply@email.apple.com`) and service receipts (Netflix, Spotify, …) to `spend@<domain>`.
- **Price API keys (before deploying N):** create free keys at Finnhub (finnhub.io), Alpha Vantage (alphavantage.co) and CoinGecko (Demo plan), then `npx wrangler secret put FINNHUB_API_KEY`, `ALPHAVANTAGE_API_KEY`, `COINGECKO_API_KEY`. Without a key that source is skipped (stocks fall back to Alpha Vantage; crypto has no fallback).
- Apply migrations 0004+ remotely (`npm run db:migrate:remote`) and deploy; the new 06:30 SGT cron is in `wrangler.jsonc`.
- Enter net-worth accounts, balances and holdings (Money → Net worth).
- Nothing new for A. Optional: Settings → Weekly allowance (week start, fixed amount, carry-over) and Notification limit.

## v2 status summary
All seven features (A, U, N, G, W, S, P) are implemented, tested locally and committed one per feature on `claude/cool-goldberg-e9ec40`. Nothing was deployed and no remote Cloudflare resource or external API was called (all price/FX/AI calls are mocked in tests).
Totals: 225 core + 265 worker + 140 web tests passing; web and worker builds exit 0; migrations 0004–0009 apply to the local D1.

### Known limitations (v2)
- The new screens (Net worth, Goals, Plan + wizard, Want list, Subscriptions hub, Home lines) were type-checked, unit-tested and built but not opened in a browser or on the iPhone.
- The Apple receipt parser is UNVERIFIED (synthetic fixtures only); generic receipts depend on Workers AI (remote-only, faked in tests).
- Push actions (Transferred / Skip on pledge notifications) call the API from the service worker with the Access cookie; check on the phone that Cloudflare Access lets those requests through.
- Price APIs were never called for real: verify the Finnhub / Alpha Vantage / CoinGecko responses once the keys exist ("Refresh now" on the Net worth tab).

# Card Maximiser (docs/card-maximiser-spec.md), branch `feature/card-maximiser`
Decisions D-71 – D-88. Nothing deployed; no remote Cloudflare resource touched.

## Milestone 1 — Data model, card config, rules engine: DONE
- Migration 0010: `cards`, `raw_events`, `period_summaries`; card columns added to `transactions` (no second table).
- `packages/core/src/card-config.v1.json` (as_of 2026-12-07) + `loadCardConfig` validator; four cards (UOB Visa Signature, UOB Preferred Visa, DBS Woman's World, Citi Rewards) and Tap-next order.
- `card-rules.ts`: pure engine (`classifyTxn`, `computeCardPeriod`, `tapNext`, periods, Amaze). Spec tests: VS S$999.99 / S$1,000 / S$1,250, bonus on period total, PV per-txn rounding + physical-tap case, Citi combined cap, DBS WW, refunds, exclusions.
- Sample month (`card-sample.ts`, `worker/seed/card-sample-month.sql`, `npm run db:seed:cards:local`).

## Milestone 2 — Wallet ingest: DONE
- `POST /api/ingest/wallet`: bearer token (constant-time), 4 KB limit, zod validation, per-isolate rate limit, currency from symbol/code, negative → 422, zero/blank → incomplete event completed by the email, idempotent per card+amount+time. README has the Shortcuts steps and field mapping; the Setup page matches.

## Milestone 3 — Email Worker, parsers, dedup: DONE
- Exact sender allowlist, DKIM required, Gmail forwarding confirmation passed through, postal-mime parsing, PAN masking, SHA-256 idempotency, no raw email stored, non-transaction mail ignored.
- DBS and Citi parsers built on anonymised real templates (`tests/fixtures/dbs`, `tests/fixtures/citi`); UOB parser built on a real first-transaction alert (per-transaction wording UNVERIFIED, D-90). Workers AI fallback → review.
- Dedup/merge per spec with the four spec tests (+ no-match case).

## Milestone 4 — Card Maximiser screen: DONE
- `/cards` (Settings → Card Maximiser): Tap next (in store / online / overseas), per-card bucket bars (amber/green/grey, min marker, near-period-end buffer), est. miles this period and YTD, points expiry hint, review queue with one-tap actions (`/cards#review`), card settings and delete-card-data.
- Push alerts use the existing web push via the nudge gate (cap 90% / reached, minimum at risk, Wallet-only after 24 h, AI-fallback share).
- Cloudflare Access setup documented in the README (no account settings changed).

## Needs David (Card Maximiser)
- **Wallet:** rename each card (e.g. `UOB VS`, `UOB PV`, `DBS WW`, `Citi RW`) and create the Wallet automation (README → Card Maximiser → iOS Shortcuts).
- **Card settings in the app:** last four digits, Wallet name and statement day (DBS WW, Citi Rewards) for each card.
- **Email:** easiest is the Gmail Apps Script (Setup page → Copy script, run `setup`, D-91); or Email Routing `txn@<domain>` → Worker + Gmail forwarding/filters if the domain is on Cloudflare.
- **Ingest token:** `npx wrangler secret put INGEST_TOKEN` (or generate on the Setup page) and put it in the Shortcut; add the Access bypass for `/api/ingest/`.
- **Bank alert thresholds:** set each bank's card alert threshold to S$0.01 (or the lowest allowed) so every charge sends an email.
- **UOB:** set card transaction alerts to Email with the lowest threshold (UOB PIB → Manage alerts), then forward one real per-transaction alert to confirm the parser (D-90).
- Apply migration 0010 remotely and deploy when ready (`npm run db:migrate:remote`, `npm run deploy`).

## Known limitations (Card Maximiser)
- No refund alert samples: refunds are detected by keyword and always reviewed.
- Pre-authorisation matching (7-day, same merchant) not implemented; a changed final amount shows as a second charge.
- Card rules are as of 2026-12-07 from the sources in the config; banks change terms, so update the JSON and bump `as_of`.
- The screen was checked in desktop Chromium with mocked data, not on the iPhone.

## Card Maximiser deploy (2026-12-13)
- Migration 0010 applied to the live D1 (restore point taken first); new version deployed by the GitHub Actions workflow (`.github/workflows/deploy.yml`, secret `CLOUDFLARE_API_TOKEN`).
- Cloudflare Access switched on: one-time PIN login for the owner's email on `/api` of the workers.dev app (1-month session; the static PWA shell is public so the installed app can load and update, and it hops through `/api/auth/login` to sign in), bypass for `/api/ingest/` (bearer token). Worker preview URLs disabled (`preview_urls: false`).
- Still to do: buy the Okanary domain in Cloudflare, then Email Routing `txn@<domain>` → Worker, Gmail forwarding + filters, and move Access to the new hostname.
