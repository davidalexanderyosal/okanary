# Bank alert fixtures (anonymised templates)

These `.eml` files are **anonymised templates** of real card-alert emails. This repository is public, so
no file here contains real personal data:

- the bank's wording, labels, line breaks, MIME structure and date/amount formats are kept exactly;
- cardholder name → `CARDHOLDER NAME` / `CARDHOLDER@EXAMPLE.COM`;
- card numbers → fake last four, consistent per card (DBS `1111` current card, DBS `2222` older card,
  Citi Rewards `3333`);
- merchants, amounts, dates and times → made up, in the same formats and fixed-width padding;
- transaction references, Message-IDs, DKIM signatures and phone numbers → placeholders;
- tracking links and unsubscribe tokens → stripped (the bank templates kept here have none left; only
  static image URLs remain);
- `Authentication-Results` is the Cloudflare Email Routing form, so the DKIM-alignment check runs in tests.

| Bank | Sender (allow-listed) | Case files |
|---|---|---|
| DBS | `ibanking.alert@dbs.com`, subject "Card Transaction Alert" | `local-instore`, `online-local`, `overseas-merchant-sgd`, `month-end-online`, `foreign-currency-jpy` (Dec 2024 template wording) |
| Citi | `alerts@citibank.com.sg`, subject "Citi Alerts - Credit Card/Ready Credit Transaction" | `online-fcy-usd`, `amaze-local`, `legacy-text-only` (2025 text-only layout), `payment-received` (not a purchase) |
| UOB | `unialerts@uobgroup.com` | none yet: see `uob/README.md` |

Not found in the mailbox when these were made: DBS or Citi **refund** alerts (refund handling is tested with
synthetic rows, not a fixture), and any DBS alert charged in a foreign currency after 2024 (DBS alerts for
overseas merchants now arrive in SGD). The `payment-received` layout comes from a plain-text rendering, so its
spacing may differ from the bank's raw message.

Never add an unredacted email here. When a new template appears, copy its structure and replace every
personal value as above.
