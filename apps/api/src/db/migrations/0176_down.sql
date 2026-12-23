-- Откат 0176 (тип материала): сначала откатить API — новая версия читает account_code.
-- Счета строк остатков теряются; восстановить — scripts/backfill-warehouse-accounts.ts
-- тем же файлом 1С. Количества и сами загрузки откат не трогает.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE warehouse_upload_items DROP COLUMN IF EXISTS account_code;
