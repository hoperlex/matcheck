-- Откат 0177: сначала откатить веб и API. Возможен, пока нет перемещений нового вида
-- (склад, подрядчик ↔ МОЛ, разные подрядчики, один объект, «через склад»): прежняя схема
-- их не хранит, поэтому откат останавливается с ошибкой, а не теряет данные.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$
DECLARE n bigint;
BEGIN
  -- Повторный откат: колонок уже нет — проверять нечего.
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'transfers' AND column_name = 'from_kind') THEN
    RETURN;
  END IF;
  SELECT count(*) INTO n FROM transfers t
   WHERE t.from_kind IS NOT NULL AND (
     t.from_site_id = t.to_site_id OR t.via_central OR t.from_kind <> t.to_kind
     OR t.from_kind = 'central'
     OR (t.from_kind = 'contractor' AND t.from_contractor_id IS DISTINCT FROM t.to_contractor_id));
  IF n > 0 THEN
    RAISE EXCEPTION 'Откат 0177 невозможен: перемещений нового вида — %', n;
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE transfer_items DROP CONSTRAINT IF EXISTS transfer_items_holder_chk;
--> statement-breakpoint
ALTER TABLE transfers DROP CONSTRAINT IF EXISTS transfers_custody_chk;
--> statement-breakpoint
ALTER TABLE transfers DROP CONSTRAINT IF EXISTS transfers_via_chk;
--> statement-breakpoint
ALTER TABLE transfers DROP CONSTRAINT IF EXISTS transfers_sides_chk;
--> statement-breakpoint
ALTER TABLE transfers DROP CONSTRAINT IF EXISTS transfers_owner_chk;
--> statement-breakpoint
ALTER TABLE transfers DROP CONSTRAINT IF EXISTS transfers_sites_differ_chk;
--> statement-breakpoint
ALTER TABLE transfer_items
  DROP COLUMN IF EXISTS holder_mol_id,
  DROP COLUMN IF EXISTS holder_contractor_id,
  DROP COLUMN IF EXISTS from_storage,
  DROP COLUMN IF EXISTS type_codes;
--> statement-breakpoint
ALTER TABLE transfers
  DROP COLUMN IF EXISTS from_kind,
  DROP COLUMN IF EXISTS to_kind,
  DROP COLUMN IF EXISTS from_contractor_id,
  DROP COLUMN IF EXISTS to_contractor_id,
  DROP COLUMN IF EXISTS via_central,
  DROP COLUMN IF EXISTS via_site_id,
  DROP COLUMN IF EXISTS via_mol_id,
  DROP COLUMN IF EXISTS central_custody;
--> statement-breakpoint
ALTER TABLE transfers ADD CONSTRAINT transfers_sites_differ_chk CHECK (from_site_id <> to_site_id);
--> statement-breakpoint
ALTER TABLE transfers ADD CONSTRAINT transfers_owner_chk CHECK (
  (owner_kind = 'mol' AND from_mol_id IS NOT NULL AND to_mol_id IS NOT NULL
    AND contractor_customer_id IS NULL)
  OR (owner_kind = 'contractor' AND contractor_customer_id IS NOT NULL)
);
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
