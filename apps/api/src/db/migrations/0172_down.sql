-- Откат 0172 (перемещения): сначала откатить API и веб (маршруты /transfers, связь
-- операций с заявками). Заявки, их позиции, история и вложения теряются; связанные
-- отгрузки и приёмки остаются обычными операциями (теряют transfer_id). Возврат
-- прежнего CHECK упадёт, если есть отгрузки kind='transfer' без получателя или с
-- подрядчиком — их сначала нужно исправить или удалить. Файлы вложений в S3 не
-- удаляются этим откатом.
SET LOCAL lock_timeout = '5s';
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
    AND ((receiver_counterparty_id IS NOT NULL) <> (receiver_mol_id IS NOT NULL)))
  OR (kind = 'writeoff'
    AND receiver_counterparty_id IS NULL
    AND receiver_mol_id IS NULL
    AND dest_site_id IS NULL)
);
--> statement-breakpoint
ALTER TABLE delivery_items DROP COLUMN IF EXISTS transfer_item_id;
--> statement-breakpoint
ALTER TABLE shipment_items DROP COLUMN IF EXISTS transfer_item_id;
--> statement-breakpoint
ALTER TABLE deliveries DROP CONSTRAINT IF EXISTS deliveries_transfer_duplicate_chk;
--> statement-breakpoint
ALTER TABLE deliveries DROP COLUMN IF EXISTS transfer_duplicate, DROP COLUMN IF EXISTS transfer_id;
--> statement-breakpoint
ALTER TABLE shipments DROP CONSTRAINT IF EXISTS shipments_auto_transfer_chk;
--> statement-breakpoint
ALTER TABLE shipments DROP CONSTRAINT IF EXISTS shipments_transfer_duplicate_chk;
--> statement-breakpoint
ALTER TABLE shipments DROP COLUMN IF EXISTS auto_from_delivery_id,
  DROP COLUMN IF EXISTS transfer_duplicate, DROP COLUMN IF EXISTS transfer_id;
--> statement-breakpoint
DROP TABLE IF EXISTS transfer_attachments;
--> statement-breakpoint
DROP TABLE IF EXISTS transfer_events;
--> statement-breakpoint
DROP TABLE IF EXISTS transfer_items;
--> statement-breakpoint
DROP TABLE IF EXISTS transfers;
--> statement-breakpoint
DROP SEQUENCE IF EXISTS transfers_display_id_seq;
