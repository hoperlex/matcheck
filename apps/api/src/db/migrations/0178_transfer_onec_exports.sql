-- Перемещения уходят в 1С (план temp/transfers-1c/plan-2026-12-28.md). Только ДОБАВЛЯЕТ:
-- новая таблица и колонка без значения по умолчанию, прежний API их не читает.
--
-- transfer_onec_exports — что лежит в 1С по каждому перемещению, по образцу
--   delivery_onec_exports (0147). transfer_id БЕЗ FK: строка обязана пережить удаление.
--   content_hash NULL — успешного подтверждения ещё не было; 'deleted' — 1С применила
--   удаление; queue_reason/queue_since — сохранённая причина повторной выдачи.
--   served_hash/served_at — версия тела, которую 1С получила последней и ещё не
--   подтвердила: 1С могла её загрузить. Поэтому отменённое после чтения перемещение
--   приходит как deleted и без подтверждения (у приёмок такого нет).
-- warehouse_upload_items.onec_name — название позиции в 1С как в файле остатков
--   («Анкер (шт)»), до вырезания единицы и инвентарного номера. По нему 1С находит
--   номенклатуру. NULL — ручная загрузка.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS transfer_onec_exports (
  transfer_id uuid PRIMARY KEY,
  display_id bigint,
  content_hash varchar(64),
  hash_version integer,
  exported_at timestamptz,
  first_exported_at timestamptz,
  last_ack_at timestamptz,
  ack_count integer NOT NULL DEFAULT 0,
  served_hash varchar(64),
  served_at timestamptz,
  queue_reason text,
  queue_since timestamptz,
  pending_hash varchar(64),
  last_error text,
  last_error_at timestamptz,
  service_account_id uuid REFERENCES service_accounts (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT transfer_onec_exports_hash_format
    CHECK (content_hash IS NULL OR content_hash = 'deleted' OR content_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT transfer_onec_exports_pending_format
    CHECK (pending_hash IS NULL OR pending_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT transfer_onec_exports_served_format
    CHECK (served_hash IS NULL OR served_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT transfer_onec_exports_reason_check
    CHECK (queue_reason IS NULL OR queue_reason IN ('changed', 'deleted', 'restored')),
  -- Без подтверждения хранится только удаление, и только если тело уже отдавали:
  -- остальное неподтверждённое — это new, оно вычисляется.
  CONSTRAINT transfer_onec_exports_reason_needs_hash
    CHECK (content_hash IS NOT NULL OR queue_reason IS NULL
      OR (queue_reason = 'deleted' AND served_hash IS NOT NULL)),
  CONSTRAINT transfer_onec_exports_reason_since
    CHECK ((queue_reason IS NULL) = (queue_since IS NULL)),
  CONSTRAINT transfer_onec_exports_hash_exported_at
    CHECK ((content_hash IS NULL) = (exported_at IS NULL)),
  CONSTRAINT transfer_onec_exports_hash_version
    CHECK (content_hash IS NULL OR content_hash = 'deleted' OR hash_version IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS transfer_onec_exports_queue_idx
  ON transfer_onec_exports (queue_since, transfer_id)
  WHERE queue_reason IS NOT NULL;
--> statement-breakpoint
ALTER TABLE warehouse_upload_items ADD COLUMN IF NOT EXISTS onec_name text;
