-- Откат 0178: сначала убрать ONEC_TRANSFERS_FROM_NUMBER (очередь перемещений закроется) и
-- откатить API. Состояние выгрузки откат не переживёт: после повторного наката всё
-- подтверждённое снова придёт в 1С как new (дублей не будет — 1С ищет документ по ключу),
-- но удаления, о которых 1С ещё не узнала, потеряются. Исходные названия 1С
-- восстановит scripts/backfill-warehouse-accounts.ts --names тем же файлом.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE warehouse_upload_items DROP COLUMN IF EXISTS onec_name;
--> statement-breakpoint
DROP TABLE IF EXISTS transfer_onec_exports;
