DROP TABLE IF EXISTS delivery_dispatcher_events;
DROP INDEX IF EXISTS deliveries_dispatcher_verified_idx;
ALTER TABLE deliveries DROP CONSTRAINT IF EXISTS deliveries_dispatcher_verified_chk;
ALTER TABLE deliveries
  DROP COLUMN IF EXISTS dispatcher_verification_id,
  DROP COLUMN IF EXISTS dispatcher_verified_by_user_id,
  DROP COLUMN IF EXISTS dispatcher_verified_at;
DROP TABLE IF EXISTS delivery_dispatcher_verifications;
