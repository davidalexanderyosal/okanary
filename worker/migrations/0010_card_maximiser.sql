-- Card Maximiser (docs/card-maximiser-spec.md, "Data model"). Extends the existing transactions table instead of adding
-- a second one (DECISIONS.md D-72): amount_fx = existing amount_minor + currency, amount_sgd = amount_sgd_minor,
-- txn_time = occurred_at, merchant/category/note already exist. Reward exclusion is a NEW column (card_excluded) because
-- the existing is_excluded means "not spend", a different thing.

CREATE TABLE cards (
  id TEXT PRIMARY KEY,
  card_key TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  bank TEXT NOT NULL,
  network TEXT,
  last4 TEXT NOT NULL DEFAULT '[]',          -- JSON array of four-digit strings; never more than the last four
  wallet_name TEXT,
  config_json TEXT NOT NULL,
  config_version INTEGER NOT NULL DEFAULT 1,
  config_as_of TEXT NOT NULL,
  statement_day INTEGER CHECK (statement_day IS NULL OR statement_day BETWEEN 1 AND 31),
  active INTEGER NOT NULL DEFAULT 1,
  account_id TEXT REFERENCES accounts(id),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

-- One row per received event. Immutable once written, except the link to its transaction and the review status.
-- No raw email is stored: email events keep parsed fields plus a SHA-256 of the raw message (dedupe_key).
CREATE TABLE raw_events (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('email','wallet','notification')),
  dedupe_key TEXT NOT NULL UNIQUE,
  alt_key TEXT,                               -- email: SHA-256 of the Message-ID (same alert forwarded twice)
  card_id TEXT REFERENCES cards(id) ON DELETE SET NULL,
  card_hint TEXT,                             -- last four digits or Wallet card name as received (for unknown-card review)
  bank TEXT,
  amount_minor INTEGER,
  currency TEXT,
  amount_sgd_minor INTEGER,
  merchant_raw TEXT,
  event_time TEXT,
  channel_hint TEXT,
  is_refund INTEGER NOT NULL DEFAULT 0,
  parse_source TEXT CHECK (parse_source IN ('template','llm','shortcut')),
  status TEXT NOT NULL CHECK (status IN ('ok','incomplete','needs_review','ignored')),
  transaction_id TEXT REFERENCES transactions(id) ON DELETE SET NULL,
  received_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_raw_events_alt ON raw_events(alt_key) WHERE alt_key IS NOT NULL;
CREATE INDEX idx_raw_events_txn ON raw_events(transaction_id);
CREATE INDEX idx_raw_events_card_time ON raw_events(card_id, event_time);
CREATE INDEX idx_raw_events_received ON raw_events(source, received_at);

ALTER TABLE transactions ADD COLUMN card_id TEXT REFERENCES cards(id);
ALTER TABLE transactions ADD COLUMN channel TEXT;            -- contactless | contactless_unverified | online | in_store | unknown
ALTER TABLE transactions ADD COLUMN channel_hint TEXT;       -- from the email alert (online / null)
ALTER TABLE transactions ADD COLUMN channel_override TEXT;   -- owner's choice
ALTER TABLE transactions ADD COLUMN bucket_key TEXT;         -- set by the rules engine
ALTER TABLE transactions ADD COLUMN bucket_override TEXT;    -- owner's choice ('_base' = no bucket)
ALTER TABLE transactions ADD COLUMN period_key TEXT;         -- e.g. 2026-12 (with card_id: uob_vs:2026-12)
ALTER TABLE transactions ADD COLUMN period_override TEXT;    -- owner moved it to another period (posting date)
ALTER TABLE transactions ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 1;  -- 0 = Shortcuts-only, waiting for the bank email
ALTER TABLE transactions ADD COLUMN needs_review INTEGER NOT NULL DEFAULT 0;
ALTER TABLE transactions ADD COLUMN review_reason TEXT;      -- unknown_card | llm | ambiguous | no_email_24h | physical_tap
ALTER TABLE transactions ADD COLUMN card_excluded INTEGER;   -- NULL = automatic (keyword lists); 0/1 = owner override
ALTER TABLE transactions ADD COLUMN est_points INTEGER;
ALTER TABLE transactions ADD COLUMN amaze_fee_minor INTEGER;
CREATE INDEX idx_txn_card_period ON transactions(card_id, period_key);
CREATE INDEX idx_txn_card_review ON transactions(needs_review) WHERE needs_review = 1;

-- Materialised by the rules engine after every write. bucket_key '_card' holds the card's totals for the period.
CREATE TABLE period_summaries (
  card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  bucket_key TEXT NOT NULL,
  period_key TEXT NOT NULL,
  spend_sgd_minor INTEGER NOT NULL DEFAULT 0,
  eligible_sgd_minor INTEGER NOT NULL DEFAULT 0,
  unverified_sgd_minor INTEGER NOT NULL DEFAULT 0,
  min_spend_sgd_minor INTEGER,
  cap_sgd_minor INTEGER,
  cap_used_sgd_minor INTEGER NOT NULL DEFAULT 0,
  state TEXT,
  base_points INTEGER NOT NULL DEFAULT 0,
  est_points INTEGER NOT NULL DEFAULT 0,
  points_if_min_met INTEGER NOT NULL DEFAULT 0,
  est_miles INTEGER NOT NULL DEFAULT 0,
  txn_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (card_id, bucket_key, period_key)
);
