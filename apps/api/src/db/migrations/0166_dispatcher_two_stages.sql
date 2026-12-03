-- Два этапа диспетчера: ① «УПД есть» — прежние колонки dispatcher_checked_*
-- (0142, данные не переносятся), ② «Проверено» — новые колонки и снимок того,
-- что уйдёт в 1С (тело версии 3). Журнал этапов — кто и когда ставил и снимал.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS delivery_dispatcher_verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_id uuid NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  fingerprint text NOT NULL,
  snapshot jsonb NOT NULL,
  snapshot_hash text NOT NULL,
  body_version integer NOT NULL,
  revoked_at timestamptz,
  revoked_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS delivery_dispatcher_verifications_delivery_idx
  ON delivery_dispatcher_verifications (delivery_id, created_at);
--> statement-breakpoint
ALTER TABLE deliveries
  ADD COLUMN IF NOT EXISTS dispatcher_verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS dispatcher_verified_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS dispatcher_verification_id uuid
    REFERENCES delivery_dispatcher_verifications(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE deliveries
  ADD CONSTRAINT deliveries_dispatcher_verified_chk
  CHECK ((dispatcher_verified_at IS NULL) = (dispatcher_verification_id IS NULL));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS deliveries_dispatcher_verified_idx
  ON deliveries (dispatcher_verified_at)
  WHERE dispatcher_verified_at IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS delivery_dispatcher_events (
  id bigserial PRIMARY KEY,
  delivery_id uuid NOT NULL,
  stage text NOT NULL,
  action text NOT NULL,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT delivery_dispatcher_events_stage_check CHECK (stage IN ('upd_present', 'verified')),
  CONSTRAINT delivery_dispatcher_events_action_check CHECK (action IN ('set', 'unset'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS delivery_dispatcher_events_delivery_idx
  ON delivery_dispatcher_events (delivery_id, id);
