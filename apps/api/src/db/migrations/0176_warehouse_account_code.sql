-- Тип материала в «Складах» (план temp/transfers-v2/plan-2026-12-23.md, выпуск 0).
-- Только ДОБАВЛЯЕТ колонку без значения по умолчанию: таблица не переписывается,
-- существующие строки не меняются.
--
-- warehouse_upload_items.account_code — счёт 1С строки остатков («10.08», «01.03»). Нужен
--   только внутри системы: тип («Строительные материалы», «МБП»…) вычисляется по нему
--   таблицей domain/warehouse/material-type.ts, поэтому поправка таблицы не требует новой
--   загрузки остатков. Сам счёт в ответы API, на экран и в Excel не попадает.
--   NULL — счёт неизвестен (ручная загрузка), тип «—».
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE warehouse_upload_items ADD COLUMN IF NOT EXISTS account_code varchar(16);
