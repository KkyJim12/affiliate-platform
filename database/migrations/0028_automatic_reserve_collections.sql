-- A separate reserve collects approved wallet tokens after confirmed last-row
-- commissions. No distributor state, past payment or existing reserve is changed.
CREATE TABLE referral_reserve_collections (
  id TEXT PRIMARY KEY,
  purchase_id TEXT NOT NULL REFERENCES referral_chain_purchases(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  member_address TEXT NOT NULL,
  source_level INTEGER NOT NULL CHECK(source_level BETWEEN 1 AND 14),
  target_level INTEGER NOT NULL CHECK(target_level=source_level+1),
  chain_id INTEGER NOT NULL CHECK(chain_id IN (137,80002)),
  contract_address TEXT NOT NULL,
  token_address TEXT NOT NULL,
  reserve_address TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','pending','confirmed','skipped')),
  payload JSONB,
  raw_transaction TEXT,
  transaction_hash TEXT,
  amount TEXT CHECK(amount ~ '^[0-9]{1,78}$'),
  last_error TEXT,
  last_attempt_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(purchase_id,reserve_address),
  CHECK(status<>'pending' OR (payload IS NOT NULL AND raw_transaction IS NOT NULL AND transaction_hash IS NOT NULL))
);
CREATE UNIQUE INDEX referral_reserve_one_pending ON referral_reserve_collections(status) WHERE status='pending';
CREATE INDEX referral_reserve_member ON referral_reserve_collections(user_id,target_level,status);
