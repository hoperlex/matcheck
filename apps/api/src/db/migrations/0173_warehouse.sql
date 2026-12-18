-- Склады (план temp/warehouse/plan-2026-12-17.md, этап Э1): остатки держателей (МОЛ или
-- подрядчик) на дату. Только ДОБАВЛЯЕТ таблицы и колонки, существующие данные не трогает.
--
-- warehouse_uploads — загрузка остатков одному держателю «на начало дня» (as_of).
--   Загрузка заменяет остаток держателя целиком; пустая загрузка (без строк) — явный
--   ноль. На одну дату действует последняя по created_at; отменённая (cancelled_at) не
--   учитывается. Держатель — ровно один из mol_id / contractor_customer_id.
-- warehouse_upload_items — строки загрузки (объект обязателен). id загрузки создаёт клиент:
--   повтор сохранения (обрыв связи, двойной клик) возвращает ту же загрузку.
-- transfer_items.source_key — ключ складской позиции, из которой строка заявки выбрана
--   («Переместить выбранное»): обе стороны перемещения считаются по нему, поэтому у
--   отправителя убывает ровно эта позиция. NULL — строка введена вручную или из Excel.
-- transfer_items.purpose — признак позиции (давальческий, реализация…), переносится на
--   сторону получателя.
-- Начало учёта хранится в settings (ключ warehouse.start_at), не здесь.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS warehouse_uploads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mol_id uuid REFERENCES responsible_persons (id) ON DELETE RESTRICT,
  contractor_customer_id uuid REFERENCES customer_counterparties (id) ON DELETE RESTRICT,
  as_of timestamptz NOT NULL,
  file_name text,
  sha256 varchar(64),
  -- Хеш тела запроса сохранения: повтор с тем же id и тем же телом — та же загрузка.
  request_hash varchar(64) NOT NULL,
  rows_count integer NOT NULL DEFAULT 0,
  comment text,
  uploaded_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  cancelled_at timestamptz,
  cancelled_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT warehouse_uploads_holder_chk CHECK ((mol_id IS NOT NULL) <> (contractor_customer_id IS NOT NULL)),
  CONSTRAINT warehouse_uploads_cancel_chk CHECK (cancelled_at IS NOT NULL OR cancelled_by_user_id IS NULL)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS warehouse_uploads_mol_idx
  ON warehouse_uploads (mol_id, as_of, created_at) WHERE mol_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS warehouse_uploads_contractor_idx
  ON warehouse_uploads (contractor_customer_id, as_of, created_at) WHERE contractor_customer_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS warehouse_upload_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  upload_id uuid NOT NULL REFERENCES warehouse_uploads (id) ON DELETE CASCADE,
  row_no integer NOT NULL,
  site_id uuid NOT NULL REFERENCES sites (id) ON DELETE RESTRICT,
  item_kind item_kind NOT NULL DEFAULT 'material',
  name_raw text NOT NULL,
  unit varchar(16) NOT NULL,
  qty numeric(18, 4) NOT NULL,
  inventory_number text,
  serial_number text,
  purpose varchar(24),
  CONSTRAINT warehouse_upload_items_qty_chk CHECK (qty > 0),
  CONSTRAINT warehouse_upload_items_name_chk CHECK (btrim(name_raw) <> ''),
  CONSTRAINT warehouse_upload_items_purpose_chk CHECK (
    purpose IS NULL
    OR purpose IN ('own_forces', 'realization', 'tolling_act', 'contractor_materials', 'realization_tolling')
  )
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS warehouse_upload_items_upload_idx ON warehouse_upload_items (upload_id);
--> statement-breakpoint
ALTER TABLE transfer_items ADD COLUMN IF NOT EXISTS source_key text;
--> statement-breakpoint
ALTER TABLE transfer_items ADD COLUMN IF NOT EXISTS purpose varchar(24);
--> statement-breakpoint
ALTER TABLE transfer_items DROP CONSTRAINT IF EXISTS transfer_items_purpose_chk;
--> statement-breakpoint
ALTER TABLE transfer_items ADD CONSTRAINT transfer_items_purpose_chk CHECK (
  purpose IS NULL
  OR purpose IN ('own_forces', 'realization', 'tolling_act', 'contractor_materials', 'realization_tolling')
);
