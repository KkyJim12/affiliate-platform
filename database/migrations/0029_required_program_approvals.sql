-- Required reserve authorization is signed in the ordinary purchase batch.
-- Separate stage names preserve the existing per-operation outbox uniqueness.
ALTER TABLE referral_chain_transactions DROP CONSTRAINT referral_chain_transactions_stage_check;
ALTER TABLE referral_chain_transactions ADD CONSTRAINT referral_chain_transactions_stage_check
  CHECK(stage IN ('approval_reset','approval','reserve_approval_reset','reserve_approval','purchase','fee_update'));
