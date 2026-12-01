-- История ручных привязок и отвязок УПД, включая привязки при создании приёмки.
-- Идентификаторы приёмки и документа сохраняются при удалении исходных записей.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS delivery_source_link_events (
  id bigserial PRIMARY KEY,
  delivery_id uuid NOT NULL,
  source_document_id uuid NOT NULL,
  action text NOT NULL,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT delivery_source_link_events_action_check CHECK (action IN ('linked', 'unlinked'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS delivery_source_link_events_delivery_idx
  ON delivery_source_link_events (delivery_id, id);
