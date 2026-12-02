-- Existing distributor, member levels and commission records remain unchanged.
ALTER TABLE external_wallet_operations DROP CONSTRAINT external_wallet_operations_kind_check;
ALTER TABLE external_wallet_operations ADD CONSTRAINT external_wallet_operations_kind_check
  CHECK (kind IN ('send','fee','reserve_deposit','reserve_refund'));
