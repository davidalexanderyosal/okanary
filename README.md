# Okanary

Single-user personal spend tracker (PWA). See `okanary-spec.md` for the full spec, `PROGRESS.md` for build status
and `DECISIONS.md` for every judgement call.

```
packages/core   money (integer minor units), SGT dates, THE spend definition, month summary  (Vitest)
worker          Hono API on a Cloudflare Worker + D1 migrations                               (Vitest, workerd)
web             React + Vite + Tailwind PWA (vite-plugin-pwa, Recharts)                       (Vitest)
wrangler.jsonc  one Worker serving /api/* and the built PWA (Workers Static Assets)
```

## Local development (no Cloudflare account needed)

```bash
npm install
npm test                       # all workspaces
npm run build                  # web, then worker (wrangler dry-run)
npm run db:migrate:local       # applies worker/migrations to the local D1 (.wrangler/state)
npm run dev                    # builds web, serves everything on http://localhost:8787
# or: npx wrangler dev   +   npm run dev -w web   (Vite on :5173 proxies /api to :8787)
```

Never run `db:migrate:remote` or `deploy` unless you mean to; see the end-of-build summary / PROGRESS.md for the exact first-deploy steps.

## First deploy (you run these; nothing here was run for you)

Prereqs: a Cloudflare account with a domain on it (e.g. `example.com`), Node 20+, and this repo checked out.

```bash
npm install
npx wrangler login

# 1. D1 database. Copy the printed database_id into wrangler.jsonc ("d1_databases"[0].database_id)
npx wrangler d1 create okanary

# 2. Apply all migrations to the REMOTE db (0001 schema+seed, 0002 duplicate cards, 0003 trips.currency + alert uniqueness;
#    v2: 0004 push outbox, 0005 net worth, 0006 goals, 0007 wants, 0008 recurring -> subscriptions, 0009 income & plan;
#    0010 Card Maximiser: cards, raw_events, period_summaries + card columns on transactions)
npm run db:migrate:remote

# 3. Secrets. Web Push (VAPID) keys: run `npm run vapid`, then paste each value when prompted
npm run vapid
npx wrangler secret put VAPID_PUBLIC_KEY
npx wrangler secret put VAPID_PRIVATE_KEY
npx wrangler secret put VAPID_SUBJECT          # e.g. mailto:you@example.com
npx wrangler secret put FORWARD_TO             # your Gmail (a verified Email Routing destination, see below)
# v2 net worth prices (free keys; a missing key just skips that source):
npx wrangler secret put FINNHUB_API_KEY        # finnhub.io
npx wrangler secret put ALPHAVANTAGE_API_KEY   # alphavantage.co (fallback for US tickers)
npx wrangler secret put COINGECKO_API_KEY      # coingecko.com, Demo plan
# INGEST_TOKEN: bearer token for /api/ingest/* (Wallet Shortcut). Generate a long random value, e.g. `openssl rand -base64 32`,
# and paste it when prompted. The Setup page can also generate/rotate one (stored in D1; it then wins over the secret).
npx wrangler secret put INGEST_TOKEN

# 4. Serve it on your domain: add to wrangler.jsonc, top level
#      "routes": [{ "pattern": "spend.example.com", "custom_domain": true }]
#    (or Workers & Pages -> okanary -> Settings -> Domains & Routes in the dashboard)

# 5. Build and deploy (builds the PWA, then `wrangler deploy`)
npm run deploy
```

### Deploying from GitHub (no terminal needed)
`.github/workflows/deploy.yml` runs the tests, applies D1 migrations remotely and deploys. It runs on pushes to the deploy
branch named in the file, or on demand (**Actions -> Deploy -> Run workflow**). One-time setup: GitHub repo ->
**Settings -> Secrets and variables -> Actions -> New repository secret**, name `CLOUDFLARE_API_TOKEN`, value a Cloudflare
API token made from the "Edit Cloudflare Workers" template plus **Account -> D1 -> Edit**.

### Cloudflare Access (login) in front of the app
Zero Trust dashboard -> **Access -> Applications -> Add an application -> Self-hosted**
1. **App 1: the API (your data).** Domain `spend.example.com`, path `api`. The static PWA shell (public code, no data) stays outside Access so the installed Home Screen app can always load and update; when an API call is redirected to the Access login, the app opens `/api/auth/login`, which shows the sign-in page and returns to the app. Identity provider: **One-time PIN**. Policy: *Allow*, Include -> **Emails** -> your email. Session duration: 1 month (so the Home Screen app rarely re-asks).
2. **App 2: the ingest endpoints.** Domain `spend.example.com`, path `/api/ingest/`. Policy: action **Bypass**, Include -> **Everyone**. The more specific path wins; `/api/ingest/wallet` (Card Maximiser) and the older `/api/ingest/applepay` are protected by the bearer token instead (Okanary Setup page / `INGEST_TOKEN`). Everything else, including `/api/cards*`, stays behind App 1.
3. Optional hard rate limit: **Security -> WAF -> Rate limiting rules**, match URI path starts with `/api/ingest/`, e.g. 30 requests / 1 minute -> Block. (The Worker also has a soft per-isolate limit of 60/min.)
4. The Email Worker is not an HTTP route, so Access doesn't apply to it: it accepts mail only from the sender allowlist below, with DKIM passing.

Nothing in this repo changes Access or account settings; do the steps above in the dashboard.

### Email capture (bank alerts and receipts)
**Easiest: Gmail Apps Script (no domain needed, D-91).** Okanary → Settings → Auto-capture → Bank alert emails → **Copy script**, paste it into a new project at script.google.com, run `setup` once and approve. It sends alerts from the allow-listed bank senders to `POST /api/ingest/gmail` every minute (covered by the `/api/ingest/` Access bypass). Use the Email Routing steps below only if your domain is on Cloudflare.

1. Dashboard -> your domain -> **Email -> Email Routing -> Enable** (this replaces the domain's MX records, so use a domain or subdomain that doesn't receive mail elsewhere).
2. **Destination addresses** -> add your Gmail and click the verification link. Use that address for `FORWARD_TO`.
3. **Routing rules -> Custom address** `txn@example.com` -> **Send to a Worker** -> `okanary`.
4. In Gmail: **Settings -> Forwarding and POP/IMAP -> Add a forwarding address** -> `txn@example.com`. Google's confirmation mail (from `forwarding-noreply@google.com`) is passed straight back to your Gmail by Okanary: open it and click the link.
5. Gmail filters (one per sender, or one with `from:(a OR b OR c)`), action **Forward it to** `txn@example.com`:
   - `ibanking.alert@dbs.com` (DBS "Card Transaction Alert")
   - `alerts@citibank.com.sg` (Citi "Credit Card/Ready Credit Transaction")
   - `unialerts@uobgroup.com` (UOB; parser is a TODO until a real alert arrives, so these go to the AI fallback / review queue)
   - optionally Apple / service receipts (see PROGRESS.md)
6. Check Okanary -> Settings -> Auto-capture -> "Bank alert emails": the first real email must show up there.

How the Email Worker treats mail (see `worker/src/email.ts`, `worker/src/email-auth.ts`):
- Only the exact senders above (plus `ALERT_SENDERS`, e.g. `cardalerts@dbs.com:dbs`) are read, and only with DKIM passing for the bank's domain. Anything else is dropped silently (not forwarded, not stored).
- Card numbers are masked before any processing; the raw email is **never stored**. A SHA-256 of the message (and of its Message-ID) makes re-forwarded copies no-ops.
- Template parsers (DBS, Citi) run first; Workers AI is the fallback, and anything it reads goes to the review queue. Statements, payments received and promos from the same senders are ignored.
- `DEV_LOG_RAW_EMAIL=1` (local dev only, never in production) logs the masked alert text to the console.

### Card Maximiser
Screen: **Settings -> Card Maximiser** (`/cards`). Shows "Tap next" for in-store, online and overseas, each card's bonus buckets (amber below the minimum, green while earning, grey once capped, a hatched buffer for charges that may post next period), estimated miles this period and this year, and a review queue (`/cards#review`). Card rules live in `packages/core/src/card-config.v1.json` (versioned, with `as_of`); edit that file and bump `as_of` when a bank changes its terms, then **Recalculate all periods** on the screen.

Owner setup:
1. In the Wallet app, rename each card to a short unique name (tap the card -> ••• -> Card Details -> name), e.g. `UOB VS`, `UOB PV`, `DBS WW`, `Citi RW`.
2. On the Card Maximiser screen, open each card's **Settings** and enter its last four digits (several if you have a replacement), the same Wallet name, and the statement day for statement-cycle cards (DBS WW, Citi Rewards).
3. Set up the Wallet Shortcut (below) and the email forwarding (above).

Sample data for local development: `npm run db:migrate:local && npm run db:seed:cards:local` loads the four cards and a sample month (December 2026).

#### iOS Shortcuts: Wallet transaction automation -> `POST /api/ingest/wallet`
Needs the `INGEST_TOKEN` (or the token shown on Okanary's Setup page).
1. **Shortcuts -> Automation -> + (New) -> Wallet** (called **Transaction** before iOS 26).
2. **Cards:** choose all four cards. **Categories/Merchants:** leave as Any. Choose **Run Immediately**, and turn **Notify When Run** off.
3. **Next -> New Blank Automation**, then add the action **Format Date**: Date = *Current Date*, Format = **ISO 8601**, Include ISO 8601 Time = on.
4. Add the action **Get Contents of URL**:
   - URL: `https://spend.example.com/api/ingest/wallet`
   - Method: **POST**
   - Headers: `Authorization` = `Bearer <token>` and `Content-Type` = `application/json`
   - Request Body: **JSON**, five **Text** fields:

     | JSON key | Value (Shortcut variable) | Notes |
     |---|---|---|
     | `card` | Shortcut Input › **Card or Pass** | the Wallet name you set; matched to the card's Wallet name |
     | `merchant` | Shortcut Input › **Merchant** | display name, kept in preference to the bank's text |
     | `amount` | Shortcut Input › **Amount** | e.g. `S$12.30`, `¥1,200`, `Rp 45.000`; the currency is read from the symbol/code |
     | `name` | Shortcut Input › **Name** | optional, the transaction name Wallet shows |
     | `tapped_at` | **Formatted Date** (step 3) | ISO 8601 with offset. Plain *Current Date* text also works (read as SGT); ignored if more than 36 h from the server clock |

5. Done. Tap a card once to test: the purchase shows on Activity, and the bank email (when it arrives) merges into the same row.

Responses: `200` with `status` `accepted` / `incomplete` (or `duplicate: true` for a repeat), `400` bad JSON, `401` wrong token, `413` body over 4 KB, `422` negative or unreadable amount, `429` rate limited. A zero or blank amount is kept as an *incomplete* event and completed by the matching bank email.

### iPhone: add to Home Screen
1. Open `https://spend.example.com` in **Safari** (not Chrome) and sign in with the Access one-time PIN.
2. Tap **Share** -> **Add to Home Screen** -> **Add**. Open Okanary from the new icon (it runs full screen, "standalone").
3. Sign in once more inside the app (Home Screen apps keep their own cookies).
4. **Settings -> Auto-capture & notifications -> Enable on this device** (needs iOS 16.4+ and the Home Screen app) and follow the on-screen Wallet Shortcut steps (also in the Card Maximiser section above).

### Operational notes
- Workers **Free** plan allows ~50 D1 queries per request: a statement import of more than a few dozen lines may need the Paid plan, or split the file.
- `wrangler dev` / `npm run dev` use `wrangler.dev.jsonc` (no Workers AI binding, since that always talks to Cloudflare remotely); AI categorisation and the email AI fallback only work once deployed.

## Rules the code follows
- Money is an integer count of ISO 4217 minor units. Never floats (`packages/core/src/money.ts`).
- Timestamps are UTC ISO strings; every day/month boundary is computed in Asia/Singapore (`dates.ts`).
- Every total goes through the spend definition in `packages/core/src/spend.ts`.
- Cloudflare Access protects the app; there is no login code.
