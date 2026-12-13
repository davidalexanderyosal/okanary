# Okanary Card Maximiser — Technical Spec

Dec 7, 2026 · @David

## Overview

Okanary will log every credit card transaction automatically and track each miles card's bonus caps and minimum spends, like HeyMax Card Maximiser, but for all card networks. It gets transactions from two sources the owner already controls: bank email alerts and the iPhone Wallet automation in Shortcuts.

**Goals**

- Auto-log every card transaction (Visa, Mastercard, AMEX) with no manual entry; the owner only confirms categories.
- Show, per card, spend so far against each bonus cap and minimum spend for the current period.
- Alert before a cap is hit and when a minimum spend is at risk near period end.

**Non-goals**

- Card-network linking (Visa Offers Platform, Fidel) or bank APIs.
- Exact miles reconciliation against bank statements; estimates are fine, labelled as such.
- Multi-user support. Okanary is a single-user app.

**Success criteria**

- At least 95% of card transactions appear in Okanary within 5 minutes of the bank alert.
- Cap and minimum-spend figures match a manual tally of the statement to within S$20 per card per period.
- No duplicate transactions when both sources report the same payment.

## Background: why not copy HeyMax's approach

HeyMax gets transactions through a Visa partnership that a personal app cannot join, so Okanary uses sources the owner controls instead.

| Route | How it works | Why it is ruled out |
| --- | --- | --- |
| [Visa Offers Platform (VOP)](https://developer.visa.com/capabilities/vop) | Powers [HeyMax Card Maximiser](https://intercom.help/heymax/en/articles/9502814-card-maximiser-singapore-users): cards are linked on a Visa-hosted page and Visa streams transactions of consenting cardholders | Restricted product: access is requested from Visa with company details, and Visa support describes it as for issuer banks. Visa cards only |
| [Fidel API](https://apis.io/providers/fidel/) | Developer card-linking API for Visa, Mastercard and AMEX | Operates in the US, UK, Ireland, Canada, Sweden and the UAE, not Singapore. Current product reports transactions at participating merchants |
| [Apple FinanceKit](https://developer.apple.com/financekit) | iOS API for Wallet account balances and transactions | Covers Apple Card, Apple Cash and Savings, US only |
| Bank email alerts + Shortcuts Wallet trigger | Banks email every transaction above a threshold the owner sets; iOS runs a shortcut on each Apple Pay tap | **Chosen.** Free, works for all networks, owner-controlled |

## Architecture

Everything runs on Okanary's existing Cloudflare deployment: one Email Worker, one HTTP endpoint, the existing database, and a rules engine that recomputes card summaries after every write.

&#91;embedded content: Okanary Card Maximiser architecture · 2 sources, 1 pipeline\]

Shortcuts events arrive within seconds but cover only Apple Pay taps; email alerts arrive slightly later but cover every transaction. Both land as raw events, merge into one transaction per payment, and the rules engine applies each card's config to update the Card Maximiser screen.

## Ingestion A: bank email alerts → Cloudflare Email Worker

Email alerts are the source of truth: they cover taps, online, physical-card and overseas spend on every network. A Cloudflare Email Worker on the owner's domain receives them, parses them and writes transactions.

### 1. Bank alert settings (owner, one-off)

| Bank | Where to change it | Lowest threshold | Default |
| --- | --- | --- | --- |
| [DBS](https://www.dbs.com.sg/ibanking/help/manage-alerts.html) | digibank online → Manage Alerts → DBS/POSB Cards; set local, overseas and online card alerts, channel Email | S$0.01 | S$500 |
| [UOB](https://www.uob.com.sg/personal/cards/services/card-alerts.page) | Personal Internet Banking, or UOB TMRW → Services → Notification settings; channel Email | S$1 (per UOB's threshold form) | S$500 |
| [Citi](https://citibank.com.sg/gcb/otherservices/citialerts.htm) | Citibank Online → My Profile → Citi Alerts → Manage Alerts; Credit Card Transaction Alert | Not published; set the lowest the form accepts | S$1,000 |

UOB sends all email alerts from `unialerts@uobgroup.com`. Record the DBS and Citi sender addresses from the first real alerts.

### 2. Mail routing

1. Enable Cloudflare Email Routing on the Okanary domain and create the address `txn@<domain>`, routed to the Email Worker.
2. In Gmail, add `txn@<domain>` as a forwarding address. Gmail sends a confirmation email first, so the Worker must pass any message from `forwarding-noreply@google.com` through to the owner's inbox (`message.forward`).
3. Add a Gmail filter per bank sender: forward to `txn@<domain>` and keep a copy in the inbox.

### 3. Worker behaviour

1. Reject mail whose `From` is not on an allowlist of bank senders and Google's forwarding address.
2. Parse MIME with `postal-mime`; prefer the text part, fall back to stripped HTML.
3. Run the bank's parser (one module per bank: `parsers/dbs.ts`, `parsers/uob.ts`, `parsers/citi.ts`). Each returns `{ cardLast4, amount, currency, merchantRaw, txnTime, channelHint }` or `null`.
4. If the bank parser returns `null`, call Workers AI with a strict JSON schema prompt as a fallback. Mark the record `parse_source = 'llm'` and flag it for review.
5. Map `cardLast4` to a card in the `cards` table. Unknown last four digits → store with `card_id = null` and flag for review.
6. Insert into `raw_events`, then run dedup (Deduplication section) and the rules engine.
7. Never forward bank alerts onward; drop after processing. Store only the parsed fields plus a SHA-256 hash of the raw message for idempotency.

### 4. Parser test fixtures

The owner saves 3–5 real alert emails per bank (local tap, online, overseas, refund if available) as `.eml` files, with names and full card numbers redacted. Each parser ships with tests against these fixtures.

## Ingestion B: iOS Shortcuts Wallet trigger → Okanary API

The Shortcuts trigger logs each in-person Apple Pay tap within seconds, with a clean merchant name, and marks it as contactless for certain. It is a fast path, not the source of truth, because it misses online and physical-card spend and can fail.

### 1. Shortcut setup (owner, one-off)

1. Shortcuts → Automation → New → **Wallet** (named Transaction before iOS 26) → select every miles card → Run Immediately.
2. Actions: *Get Contents of URL* → `POST https://<domain>/api/ingest/wallet`, JSON body built from Shortcut Input fields: `card`, `merchant`, `amount`, `name`, plus *Current Date* as `tapped_at`.
3. Header `Authorization: Bearer <OKANARY_INGEST_TOKEN>`.

Available trigger fields are Transaction, Card, Merchant, Amount and Name ([Apple Community](https://discussions.apple.com/thread/256252606)). The Card field is the card's name in Wallet, so the owner renames each card in Wallet to match its `wallet_name` in Okanary (e.g. `UOB VS`).

### 2. Endpoint `POST /api/ingest/wallet`

- Auth: constant-time compare of the bearer token, stored as a Worker secret.
- Parse `amount`: strip currency symbols and thousands separators; detect currency from the symbol or code if present, else assume SGD. Reject `amount <= 0`.
- Developers report the trigger sometimes sends a blank merchant and an amount of 0.0 ([Apple Developer Forums](https://developer.apple.com/forums/thread/797233)). Store those as `status = 'incomplete'`; the email alert fills the gap.
- Map `card` to `cards.wallet_name`. Set `channel = 'contactless'`.
- Insert into `raw_events`, then run dedup and the rules engine. Respond `200` quickly; no heavy work in the request.

### 3. Reliability

The trigger is known to time out and fail on some taps ([Apple Developer Forums](https://developer.apple.com/forums/thread/765516)). Okanary therefore never relies on it alone: an email alert with no matching Shortcuts event still creates the transaction.

### 4. Optional later: iOS 27 Notification trigger

One developer guide reports an iOS 27 Notification trigger that passes a notification's title, subtitle and body to a shortcut ([source](https://walletpalapp.github.io/apple-shortcuts-notification-trigger.html)). If confirmed on the owner's phone, a second shortcut could post bank-app push alerts to `/api/ingest/notification`, reusing the email parsers. Not in scope for the first build.

## Deduplication and reconciliation

Each real payment becomes exactly one row in `transactions`, linked to one or two `raw_events`. The email event supplies amount and currency; the Shortcuts event supplies merchant name and the contactless channel.

**Match rule.** A new raw event matches an existing transaction when all of these hold:

- same `card_id`
- `|amount difference| <= S$0.05`, or exact match on foreign-currency amount
- event times within ±15 minutes (email alerts can lag the tap)
- the existing transaction has no event from the same source yet

**On match:** attach the event to the transaction and merge fields by precedence:

| Field | Preferred source | Fallback |
| --- | --- | --- |
| Amount, currency | Email | Shortcuts |
| Merchant display name | Shortcuts | Email (cleaned) |
| Channel | Shortcuts (`contactless`) | Email channel hint, then rules |
| Transaction time | Shortcuts | Email |

**No match:** create a new transaction. If it came only from Shortcuts, set `confirmed = false`; it becomes confirmed when the email arrives. A Shortcuts-only transaction with no email after 24 hours is flagged for review (alert threshold set too high, or the payment was declined).

**Ambiguity:** two or more candidates → attach to the closest in time and flag for review. Never silently drop an event.

**Idempotency:** `raw_events` has a unique key: the hash of the raw email for email events, and `(card, amount, tapped_at)` for Shortcuts events. Replays are no-ops.

## Card rules engine

Each card's earning rules live in a versioned JSON config, not in code. The engine classifies every transaction into a bonus bucket, then computes spend, estimated miles, and remaining cap and minimum spend for the current period.

### Config schema

```json
{
  "card_key": "uob_vs",
  "display_name": "UOB Visa Signature",
  "last4": ["1234"],
  "wallet_name": "UOB VS",
  "points_currency": "UNI$",
  "miles_per_point": 2,
  "base": { "points_per_block": 1, "block_sgd": 5, "rounding": "per_txn_floor" },
  "buckets": [
    {
      "key": "local_contactless",
      "match": { "channel": ["contactless"], "currency": "SGD" },
      "also_match_mcc": ["5541", "5542"],
      "bonus_points_per_block": 9,
      "bonus_rounding": "period_total_floor",
      "min_spend_sgd": 1000,
      "cap_sgd": 1200,
      "period": { "type": "statement", "statement_day": 31 }
    }
  ],
  "exclusions": ["education", "charity", "government", "insurance", "utilities", "wallet_topup", "real_estate"]
}
```

`statement_day: 31` means the last day of the month. Buckets are checked in order and a transaction lands in the first match; otherwise it earns base only.

### Initial cards

| Card | Bucket | Earn | Min spend | Cap | Period | Rounding |
| --- | --- | --- | --- | --- | --- | --- |
| UOB Visa Signature | Local contactless + petrol, SGD (physical tap counts) | 4 mpd | S$1,000 | S$1,200 | Statement month | Base per txn to S$5; bonus on period total to S$5 |
| UOB Visa Signature | Foreign currency (gateway overseas) | 4 mpd | S$1,000 | S$1,200 | Statement month | Same |
| UOB Preferred Visa | Mobile contactless (Apple, Google, Samsung Pay only) | 4 mpd | None | S$600 | Calendar month | Per txn to S$5 |
| UOB Preferred Visa | Selected online MCCs (retail, dining, groceries, entertainment) | 4 mpd | None | S$600 | Calendar month | Per txn to S$5 |
| DBS Woman's World (Mastercard) | All online, SGD or FCY | 4 mpd | None | S$1,000 | Calendar month, by transaction date | No S$5 blocks: amount ÷ 5 × points, floored per txn |
| Citi Rewards | Online (excl. travel) and Amaze-routed spend | 4 mpd | None | S$1,000 combined | Statement month | Confirm from statement |
| All cards | Everything else | Base: 0.4 mpd; DBS Woman's World 1.2 mpd offline FCY | — | — | — | Per card |

Sources for the rules: [The MileLion: UOB Visa Signature review](https://milelion.com/2026/08/10/review-uob-visa-signature-card/), [UOB Preferred Visa rebrand](https://milelion.com/2026/03/10/goodbye-uob-preferred-platinum-visa-hello-uob-preferred-visa/), [card guide](https://milelion.com/credit-cards/guide/). Card rules change often; the config carries an `as_of` date and the UI shows it.

### Rules that need care

- **UOB Visa Signature all-or-nothing minimum:** if the bucket total is below S$1,000 at period end, the whole bucket earns base only. Show projected miles both ways until the minimum is met.
- **Separate buckets:** foreign-currency contactless counts only toward the foreign bucket, never toward the local contactless minimum.
- **Preferred Visa physical tap:** a contactless email alert with no Shortcuts event may be a physical-card tap, which earns base only. Classify as `contactless_unverified` and count it toward the cap conservatively.
- **UOB rounding:** base points are floor(amount / 5) per transaction. For the Visa Signature, bonus = floor(bucket total / 5) × 9, applied once per period, capped.
- **Amaze on Citi:** merchant text contains the Amaze prefix; strip it to recover the merchant. An Amaze charge in SGD also carries a 1% fee (min S$0.50); log the fee as a cost.
- **Merchant category codes:** alerts do not include them. Classify exclusions from merchant-name keyword lists (e.g. `GRABPAY`, `YOUTRIP`, `IRAS`, `SP SERVICES`), editable by the owner, and let the owner override any classification.

* **DBS Woman's World** ([review](https://milelion.com/2026/08/11/review-dbs-womans-world-card/)): the only Mastercard here, so card-network linking would never have covered it; email alerts do. Its cap counts by transaction date, but DBS can date a charge by the payment gateway's time zone, so online charges on the 1st or last day of a month may land in the neighbouring month. Amaze-routed spend earns nothing on this card. DBS Points expire after 12–15 months, so the UI shows the next expiry.
* **Online spend order:** two online buckets now exist. Fill DBS Woman's World first (broader, no Amaze sharing), then Citi Rewards, whose cap is shared with Amaze.

## Data model

Four new tables sit beside Okanary's existing ones. If Okanary already has a transactions table, extend it with the new columns rather than adding a second one.

| Table | Key columns | Notes |
| --- | --- | --- |
| `cards` | `id`, `card_key`, `display_name`, `bank`, `network`, `last4[]`, `wallet_name`, `config_json`, `config_as_of`, `statement_day`, `active` | One row per physical card; config as in the rules engine |
| `raw_events` | `id`, `source` (`email` \| `wallet` \| `notification`), `dedupe_key` (unique), `card_id`, `amount`, `currency`, `merchant_raw`, `event_time`, `channel_hint`, `parse_source` (`template` \| `llm`), `status`, `transaction_id`, `received_at` | Immutable once written |
| `transactions` | `id`, `card_id`, `amount_sgd`, `amount_fx`, `currency`, `merchant`, `txn_time`, `channel`, `bucket_key`, `period_key`, `category`, `confirmed`, `needs_review`, `excluded`, `est_points`, `note` | One row per real payment; `period_key` like `uob_vs:2026-12` |
| `period_summaries` | `card_id`, `bucket_key`, `period_key`, `spend_sgd`, `min_spend_sgd`, `cap_sgd`, `est_points`, `updated_at` | Materialised by the rules engine after every write |

Foreign-currency amounts are stored as charged. `amount_sgd` comes from the bank alert when it shows the SGD equivalent, otherwise from a daily FX rate, and is replaced when the statement posts if the owner imports it later.

## UI and alerts

The main new screen answers one question at the till: which card should I tap right now?

### Card Maximiser screen

- One panel per card, one progress bar per bucket: spend this period, minimum-spend marker, cap marker, days left in the period.
- Bar states: below minimum (amber), in the earning range (green), cap reached (grey).
- A top line “Tap next: \<card>”, chosen by the highest marginal earn rate with cap room left. In store: UOB Visa Signature until S$1,200, then Preferred Visa until S$600, then Amaze + Citi Rewards. Online: DBS Woman's World until S$1,000, then Citi Rewards.
- Estimated miles per period and year to date, labelled “estimate” with the config's as-of date.

### Review queue

Transactions with `needs_review = true`: unknown card, LLM-parsed, ambiguous match, Shortcuts-only after 24 hours, possible physical tap on the Preferred Visa. One tap to confirm, reassign card, change bucket or mark excluded.

### Push alerts

Use the existing notification channel if Okanary has one; otherwise web push from the PWA.

| Trigger | Message example |
| --- | --- |
| Bucket reaches 90% of cap | UOB VS contactless: S$1,085 of S$1,200. Switch after S$115. |
| Cap reached | UOB VS contactless cap reached. Tap Preferred Visa next. |
| 5 days before period end, below minimum | UOB VS contactless: S$870 of the S$1,000 minimum, 5 days left. |
| Shortcuts tap with no email after 24 hours | Check alert threshold for \<card>. |

## Security and privacy

Okanary stores spending data about one person, so every entry point is locked to that person and the stored data is kept to the minimum.

- **No card numbers, ever.** Store last four digits only. Parsers must drop anything that looks like a full PAN (13–19 digits) before storage and log a warning.
- **Email Worker allowlist:** process only mail from listed bank senders plus Google's forwarding confirmation. Check SPF/DKIM pass results where Cloudflare exposes them; drop the rest silently.
- **No raw email storage.** Keep parsed fields and a SHA-256 hash for idempotency. Raw bodies may be logged in development only, behind a flag that is off in production.
- **Ingest endpoint:** bearer token as a Worker secret, constant-time compare, rate limit of 60 requests per minute. Rotate the token by updating the secret and the shortcut.
- **App access:** protect the Okanary UI and read APIs with Cloudflare Access (one-time PIN or Google login for the owner's email). The two ingest routes stay outside Access but require their own auth.
- **LLM fallback:** Workers AI runs inside Cloudflare, so alert text does not leave the account. Send it only the alert body, never other inbox mail.
- **Deletion:** a “delete all card data” action that wipes `raw_events`, `transactions` and `period_summaries` for a card.

## Edge cases and known gaps

The biggest accuracy risk is the period boundary: banks count bonus caps by posting date, while alerts arrive at transaction time.

| Case | Handling |
| --- | --- |
| Posting date vs transaction date | Transactions in the last 3 days of a period get a “may post next period” badge; the cap bar shows a buffer zone. Owner can move a transaction to the next period by hand |
| Refunds and reversals | Parse refund alerts where banks send them; otherwise the owner marks a transaction as refunded. Refunds reduce the bucket total in the period they post |
| Pre-authorisations (hotels, petrol pumps, rides) | The final amount can differ. Match a later alert on the same card and merchant within 7 days, and keep the latest amount |
| Foreign currency | Store original amount and currency. UOB counts an online foreign-currency charge as overseas only if the merchant's payment gateway is outside Singapore; the owner can override the bucket |
| Physical card tap vs phone tap | An email-only contactless charge may be a physical tap: fine for the Visa Signature, base only for the Preferred Visa (rules engine) |
| Bank changes its email template | Template parser returns `null`, the LLM fallback runs and the item is flagged. A daily check alerts if more than 20% of a bank's events used the fallback |
| Alert threshold too high | Shortcuts-only transactions with no email after 24 hours trigger a prompt to lower the threshold |
| Card replaced or renewed | New last four digits arrive as an unknown card; the review queue offers to attach them to an existing card |
| Supplementary cards | Out of scope for the first build |
| Merchant categories | No merchant category codes in alerts; exclusion keywords and manual override only, so miles are estimates |

## Build plan for the Claude Code session

Build in four milestones, each shippable on its own. Start by reading the existing Okanary repo: reuse its database, auth, transaction model and UI components rather than creating parallel ones.

**Milestone 1: data model and rules engine**

- [ ] Add `cards`, `raw_events`, `period_summaries`; extend `transactions` (Data model).
- [ ] Card config loader with the three initial cards (Card rules engine).
- [ ] Rules engine as a pure function with unit tests: Visa Signature at S$999.99 and S$1,000 (minimum boundary), S$1,250 (over cap), bonus rounding on period total; Preferred Visa per-transaction rounding and physical-tap case; Citi combined cap.

Done when: tests pass and a seeded month of sample transactions produces the expected bucket totals and miles.

**Milestone 2: Shortcuts ingestion**

- [ ] `POST /api/ingest/wallet` with bearer auth, validation and rate limit.
- [ ] Write-up in the README of the exact shortcut steps, with the field mapping.

Done when: an Apple Pay tap appears in Okanary within 10 seconds, assigned to the right card and bucket.

**Milestone 3: email ingestion**

- [ ] Email Worker bound to `txn@<domain>`, sender allowlist, Gmail forwarding-confirmation pass-through.
- [ ] DBS, UOB and Citi template parsers with fixture tests; Workers AI fallback.
- [ ] Dedup and merge (Deduplication section) with tests for: email first then wallet, wallet first then email, two same-amount taps 5 minutes apart, ambiguous match.

Done when: one week of real alerts produces no duplicates and fewer than 5% of events need review.

**Milestone 4: Card Maximiser UI and alerts**

- [ ] Card Maximiser screen, “Tap next” logic, review queue.
- [ ] Push alerts for the four triggers (UI and alerts).
- [ ] Cloudflare Access on the UI and read APIs.

Done when: the screen's figures match a manual tally of one statement to within S$20 per card.

**Owner tasks (not code)**

- [ ] Lower card alert thresholds at DBS, UOB and Citi to the minimum and switch on email alerts.
- [ ] Save 3–5 redacted alert emails per bank as `.eml` fixtures.
- [ ] Rename cards in Apple Wallet to their `wallet_name`.
- [ ] Set each statement date in Okanary (or ask banks to move statements to month-end).
