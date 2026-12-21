# UOB alert samples

Sender `unialerts@uobgroup.com`, plain-text body, one sentence per alert. Anonymised per ../README.md
(card ending `4444`, merchant made up; wording, spacing and the "SGD .75" amount format kept).

| File | Real? | Notes |
|---|---|---|
| `first-transaction.txt` | yes (Dec 2026 alert, text part only) | "UOB - First transaction made on your card". The body text as Gmail shows it; the raw MIME was not available. |
| `transaction-jpy.txt` | yes (Dec 2026, Japan, text part only) | "UOB - Transaction Alert": the per-transaction alert, foreign currency, no thousands separator. |

The per-transaction alert (purchases at or above the threshold set in UOB PIB > Manage alerts) uses the same sentence
starting "A transaction of": VERIFIED on a real alert (D-90). Non-purchase UOB mail ("UOB-Card Wallet Provision") is skipped
by subject.
