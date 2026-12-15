-- Перемещения между объектами (план temp/transfers/plan-2026-12-15.md): заявка →
-- согласование → отгрузка → приёмка. Только ДОБАВЛЯЕТ таблицы и колонки; единственное
-- изменение существующего — ослабление shipments_kind_links_chk для kind='transfer'
-- (получатель на новом объекте может быть ещё не известен отправителю). Строк
-- kind='transfer' на бою 0, поэтому пересоздание CHECK ничего не отклоняет.
--
-- transfers — заявка-документ. Состояние (state) — кэш функции фактов
--   (domain/transfers/state.ts), пересчитывается в каждой транзакции, которая трогает
--   заявку или её действующие отгрузку/приёмку. Решения (согласовано/отклонено/
--   отменено) хранятся отдельно от фактов.
-- transfer_items — позиции заявки с устойчивым id: строки отгрузки и приёмки ссылаются
--   на них (transfer_item_id) и сверяются по ссылке, а не по номеру строки.
-- transfer_events — история по фактам, только добавление; без FK на заявку, чтобы
--   переживать удаление. (transfer_id, event_key) уникален: повтор того же запроса
--   события не плодит.
-- transfer_attachments — файлы заявки (накладная, ОС-2, ведомость) в S3.
-- shipments/deliveries.transfer_id — связь факта с заявкой. Основная действующая
--   запись на заявку одна (частичный UNIQUE); повторное оформление с планшета
--   (transfer_duplicate) и помеченные на удаление в него не входят.
-- shipments.auto_from_delivery_id — отгрузка оформлена системой по факту этой приёмки.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE SEQUENCE IF NOT EXISTS transfers_display_id_seq;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  display_id bigint NOT NULL DEFAULT nextval('transfers_display_id_seq'),
  owner_kind varchar(16) NOT NULL DEFAULT 'mol',
  from_site_id uuid NOT NULL REFERENCES sites (id) ON DELETE RESTRICT,
  to_site_id uuid NOT NULL REFERENCES sites (id) ON DELETE RESTRICT,
  from_mol_id uuid REFERENCES responsible_persons (id) ON DELETE RESTRICT,
  to_mol_id uuid REFERENCES responsible_persons (id) ON DELETE RESTRICT,
  contractor_customer_id uuid REFERENCES customer_counterparties (id) ON DELETE RESTRICT,
  comment text,
  created_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  create_request_hash varchar(64) NOT NULL,
  approved_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  approved_at timestamptz,
  rejected_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  rejected_at timestamptz,
  rejected_reason text,
  cancelled_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  cancelled_at timestamptz,
  cancelled_reason text,
  without_prior_approval boolean NOT NULL DEFAULT false,
  state varchar(16) NOT NULL DEFAULT 'requested',
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT transfers_sites_differ_chk CHECK (from_site_id <> to_site_id),
  CONSTRAINT transfers_owner_kind_chk CHECK (owner_kind IN ('mol', 'contractor')),
  CONSTRAINT transfers_owner_chk CHECK (
    (owner_kind = 'mol' AND from_mol_id IS NOT NULL AND to_mol_id IS NOT NULL
      AND contractor_customer_id IS NULL)
    OR (owner_kind = 'contractor' AND contractor_customer_id IS NOT NULL)
  ),
  CONSTRAINT transfers_state_chk CHECK (
    state IN ('requested', 'approved', 'shipped', 'arrived', 'received', 'rejected', 'cancelled')
  ),
  -- Отклонение окончательно: после него нет ни согласования, ни отмены. Отмена после
  -- согласования допустима (пока нет фактов).
  CONSTRAINT transfers_rejected_chk CHECK (
    rejected_at IS NULL OR (approved_at IS NULL AND cancelled_at IS NULL AND rejected_reason IS NOT NULL)
  )
);
--> statement-breakpoint
ALTER SEQUENCE transfers_display_id_seq OWNED BY transfers.display_id;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS transfers_display_id_unique ON transfers (display_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS transfers_from_site_idx ON transfers (from_site_id, updated_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS transfers_to_site_idx ON transfers (to_site_id, updated_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS transfers_state_idx ON transfers (state, updated_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS transfers_contractor_idx ON transfers (contractor_customer_id)
  WHERE contractor_customer_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS transfer_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id uuid NOT NULL REFERENCES transfers (id) ON DELETE CASCADE,
  line_no integer NOT NULL,
  item_kind item_kind NOT NULL DEFAULT 'material',
  material_id uuid REFERENCES materials (id) ON DELETE SET NULL,
  asset_id uuid REFERENCES assets (id) ON DELETE SET NULL,
  inventory_number text,
  serial_number text,
  name_raw text NOT NULL,
  unit varchar(16) NOT NULL DEFAULT 'шт',
  qty numeric(18, 4) NOT NULL,
  comment text,
  CONSTRAINT transfer_items_qty_chk CHECK (qty > 0),
  -- ОС — строка на экземпляр.
  CONSTRAINT transfer_items_asset_qty_chk CHECK (item_kind <> 'asset' OR qty = 1),
  CONSTRAINT transfer_items_name_chk CHECK (btrim(name_raw) <> '')
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS transfer_items_line_unique ON transfer_items (transfer_id, line_no);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS transfer_events (
  id bigserial PRIMARY KEY,
  transfer_id uuid NOT NULL,
  event_key text NOT NULL,
  event varchar(32) NOT NULL,
  source varchar(8) NOT NULL,
  actor_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  mol_id uuid REFERENCES responsible_persons (id) ON DELETE SET NULL,
  shipment_id uuid,
  delivery_id uuid,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT transfer_events_source_chk CHECK (source IN ('portal', 'tablet', 'system'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS transfer_events_key_unique ON transfer_events (transfer_id, event_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS transfer_events_transfer_idx ON transfer_events (transfer_id, id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS transfer_attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id uuid NOT NULL REFERENCES transfers (id) ON DELETE CASCADE,
  s3_key text NOT NULL,
  file_name text NOT NULL,
  mime varchar(128) NOT NULL,
  size_bytes integer NOT NULL,
  content_hash varchar(64) NOT NULL,
  uploaded_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  uploaded_at timestamptz,
  deleted_at timestamptz,
  deleted_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT transfer_attachments_size_chk CHECK (size_bytes > 0 AND size_bytes <= 20971520)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS transfer_attachments_s3_key_unique ON transfer_attachments (s3_key);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS transfer_attachments_hash_unique
  ON transfer_attachments (transfer_id, content_hash) WHERE deleted_at IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS transfer_attachments_orphan_idx ON transfer_attachments (created_at)
  WHERE uploaded_at IS NULL;
--> statement-breakpoint
ALTER TABLE shipments
  ADD COLUMN IF NOT EXISTS transfer_id uuid REFERENCES transfers (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS transfer_duplicate boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS auto_from_delivery_id uuid REFERENCES deliveries (id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE shipments ADD CONSTRAINT shipments_transfer_duplicate_chk
  CHECK (NOT transfer_duplicate OR transfer_id IS NOT NULL);
--> statement-breakpoint
ALTER TABLE shipments ADD CONSTRAINT shipments_auto_transfer_chk
  CHECK (auto_from_delivery_id IS NULL OR transfer_id IS NOT NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS shipments_transfer_primary_unique ON shipments (transfer_id)
  WHERE transfer_id IS NOT NULL AND pending_deletion_at IS NULL AND NOT transfer_duplicate;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS shipments_transfer_idx ON shipments (transfer_id) WHERE transfer_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE deliveries
  ADD COLUMN IF NOT EXISTS transfer_id uuid REFERENCES transfers (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS transfer_duplicate boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE deliveries ADD CONSTRAINT deliveries_transfer_duplicate_chk
  CHECK (NOT transfer_duplicate OR transfer_id IS NOT NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS deliveries_transfer_primary_unique ON deliveries (transfer_id)
  WHERE transfer_id IS NOT NULL AND pending_deletion_at IS NULL AND NOT transfer_duplicate;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS deliveries_transfer_idx ON deliveries (transfer_id) WHERE transfer_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE shipment_items
  ADD COLUMN IF NOT EXISTS transfer_item_id uuid REFERENCES transfer_items (id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE delivery_items
  ADD COLUMN IF NOT EXISTS transfer_item_id uuid REFERENCES transfer_items (id) ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS shipment_items_transfer_item_idx ON shipment_items (transfer_item_id)
  WHERE transfer_item_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS delivery_items_transfer_item_idx ON delivery_items (transfer_item_id)
  WHERE transfer_item_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE shipments DROP CONSTRAINT IF EXISTS shipments_kind_links_chk;
--> statement-breakpoint
ALTER TABLE shipments ADD CONSTRAINT shipments_kind_links_chk CHECK (
  (kind = 'contractor'
    AND NOT (receiver_counterparty_id IS NOT NULL AND receiver_mol_id IS NOT NULL)
    AND dest_site_id IS NULL)
  OR (kind = 'return'
    AND receiver_counterparty_id IS NOT NULL
    AND receiver_mol_id IS NULL
    AND dest_site_id IS NULL)
  OR (kind = 'transfer'
    AND dest_site_id IS NOT NULL
    AND dest_site_id <> site_id
    AND NOT (receiver_counterparty_id IS NOT NULL AND receiver_mol_id IS NOT NULL))
  OR (kind = 'writeoff'
    AND receiver_counterparty_id IS NULL
    AND receiver_mol_id IS NULL
    AND dest_site_id IS NULL)
);
