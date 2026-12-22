-- Откат 0173 (склады): сначала откатить API и веб (маршруты /warehouses, поля sourceKey и
-- purpose строк заявки). Загрузки остатков теряются; признак и связь строк заявок со
-- складом теряются, сами заявки и их строки остаются. Ключ warehouse.start_at в settings
-- откат не трогает (без таблиц он ни на что не влияет).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE transfer_items DROP CONSTRAINT IF EXISTS transfer_items_purpose_chk;
--> statement-breakpoint
ALTER TABLE transfer_items DROP COLUMN IF EXISTS purpose;
--> statement-breakpoint
ALTER TABLE transfer_items DROP COLUMN IF EXISTS source_key;
--> statement-breakpoint
DROP TABLE IF EXISTS warehouse_upload_items;
--> statement-breakpoint
DROP TABLE IF EXISTS warehouse_uploads;
