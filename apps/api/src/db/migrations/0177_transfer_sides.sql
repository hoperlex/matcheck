-- Перемещения v2 (план temp/transfers-v2/plan-2026-12-23.md): стороны перемещения —
-- Центральный склад, МОЛ или подрядчик, в любом сочетании, в том числе на одном объекте.
-- Только ДОБАВЛЯЕТ колонки и ослабляет проверки.
--
-- from_kind/to_kind NULL — запись прежнего вида: стороны выводятся из owner_kind
--   (mol → МОЛ/МОЛ, contractor → тот же подрядчик на двух объектах). Умолчаний и
--   заполнения старых строк здесь нет: миграция применяется до перезапуска API, и
--   прежний API ещё пишет заявки. Для NULL действуют прежние правила. Заполнение и
--   NOT NULL — отдельная миграция после выпуска.
-- МОЛ сторон — прежние from_mol_id/to_mol_id. Отправитель «склад» держателя не имеет:
--   он у каждой строки (transfer_items.holder_*). Получатель «склад»: to_mol_id —
--   принимающий МОЛ, NULL — до согласования или когда всё остаётся за подрядчиком.
-- central_custody — за кем числится материал подрядчика, сданный на склад: owner —
--   остаётся за подрядчиком (хранение), su10 — передаётся СУ-10; NULL — не применимо.
-- transfer_items.from_storage — строка берётся из части «на хранении».
-- transfer_items.type_codes — типы материала у отправителя (пишет сервер), едут с грузом.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE transfers
  ADD COLUMN IF NOT EXISTS from_kind varchar(16),
  ADD COLUMN IF NOT EXISTS to_kind varchar(16),
  ADD COLUMN IF NOT EXISTS from_contractor_id uuid REFERENCES customer_counterparties (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS to_contractor_id uuid REFERENCES customer_counterparties (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS via_central boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS via_site_id uuid REFERENCES sites (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS via_mol_id uuid REFERENCES responsible_persons (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS central_custody varchar(8);
--> statement-breakpoint
ALTER TABLE transfer_items
  ADD COLUMN IF NOT EXISTS holder_mol_id uuid REFERENCES responsible_persons (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS holder_contractor_id uuid REFERENCES customer_counterparties (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS from_storage boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS type_codes text[];
--> statement-breakpoint
ALTER TABLE transfers DROP CONSTRAINT IF EXISTS transfers_sites_differ_chk;
--> statement-breakpoint
-- Грубая страховка: одна и та же сторона на одном объекте. Полная проверка держателей
-- (по строкам) — в domain/transfers/sides.ts.
ALTER TABLE transfers ADD CONSTRAINT transfers_sites_differ_chk CHECK (
  from_site_id <> to_site_id
  OR (from_kind IS NOT NULL AND to_kind IS NOT NULL
    AND NOT (from_kind = 'central' AND to_kind = 'central')
    AND NOT (from_kind = 'mol' AND to_kind = 'mol' AND from_mol_id = to_mol_id)
    AND NOT (from_kind = 'contractor' AND to_kind = 'contractor' AND from_contractor_id = to_contractor_id))
);
--> statement-breakpoint
ALTER TABLE transfers DROP CONSTRAINT IF EXISTS transfers_owner_chk;
--> statement-breakpoint
ALTER TABLE transfers ADD CONSTRAINT transfers_owner_chk CHECK (
  from_kind IS NOT NULL
  OR (owner_kind = 'mol' AND from_mol_id IS NOT NULL AND to_mol_id IS NOT NULL
    AND contractor_customer_id IS NULL)
  OR (owner_kind = 'contractor' AND contractor_customer_id IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE transfers DROP CONSTRAINT IF EXISTS transfers_sides_chk;
--> statement-breakpoint
ALTER TABLE transfers ADD CONSTRAINT transfers_sides_chk CHECK (
  (from_kind IS NULL AND to_kind IS NULL AND from_contractor_id IS NULL AND to_contractor_id IS NULL
    AND NOT via_central AND central_custody IS NULL)
  OR (from_kind IS NOT NULL AND to_kind IS NOT NULL
    AND from_kind IN ('central', 'mol', 'contractor') AND to_kind IN ('central', 'mol', 'contractor')
    AND (from_kind <> 'central' OR (from_mol_id IS NULL AND from_contractor_id IS NULL))
    AND (from_kind <> 'mol' OR (from_mol_id IS NOT NULL AND from_contractor_id IS NULL))
    AND (from_kind <> 'contractor' OR from_contractor_id IS NOT NULL)
    AND (to_kind <> 'central' OR to_contractor_id IS NULL)
    AND (to_kind <> 'mol' OR (to_mol_id IS NOT NULL AND to_contractor_id IS NULL))
    AND (to_kind <> 'contractor' OR to_contractor_id IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE transfers DROP CONSTRAINT IF EXISTS transfers_via_chk;
--> statement-breakpoint
ALTER TABLE transfers ADD CONSTRAINT transfers_via_chk CHECK (
  (NOT via_central AND via_site_id IS NULL AND via_mol_id IS NULL)
  OR (via_central AND from_kind <> 'central' AND to_kind <> 'central'
    AND via_site_id IS NOT NULL AND via_site_id IN (from_site_id, to_site_id))
);
--> statement-breakpoint
ALTER TABLE transfers DROP CONSTRAINT IF EXISTS transfers_custody_chk;
--> statement-breakpoint
ALTER TABLE transfers ADD CONSTRAINT transfers_custody_chk CHECK (
  central_custody IS NULL
  OR (central_custody IN ('owner', 'su10') AND (to_kind = 'central' OR via_central)
    AND (central_custody <> 'su10' OR approved_at IS NULL
      OR (to_kind = 'central' AND to_mol_id IS NOT NULL)
      OR (via_central AND via_mol_id IS NOT NULL)))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS transfers_from_contractor_idx ON transfers (from_contractor_id)
  WHERE from_contractor_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS transfers_to_contractor_idx ON transfers (to_contractor_id)
  WHERE to_contractor_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS transfers_via_mol_idx ON transfers (via_mol_id)
  WHERE via_mol_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE transfer_items DROP CONSTRAINT IF EXISTS transfer_items_holder_chk;
--> statement-breakpoint
ALTER TABLE transfer_items ADD CONSTRAINT transfer_items_holder_chk CHECK (
  NOT (holder_mol_id IS NOT NULL AND holder_contractor_id IS NOT NULL)
  AND (NOT from_storage OR holder_contractor_id IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS transfer_items_holder_mol_idx ON transfer_items (holder_mol_id)
  WHERE holder_mol_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS transfer_items_holder_contractor_idx ON transfer_items (holder_contractor_id)
  WHERE holder_contractor_id IS NOT NULL;
--> statement-breakpoint
-- Автоотгрузка перехода на одном объекте: «Куда» = свой объект допустимо только у
-- операции по заявке.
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
    AND (dest_site_id <> site_id OR transfer_id IS NOT NULL)
    AND NOT (receiver_counterparty_id IS NOT NULL AND receiver_mol_id IS NOT NULL))
  OR (kind = 'writeoff'
    AND receiver_counterparty_id IS NULL
    AND receiver_mol_id IS NULL
    AND dest_site_id IS NULL)
);
