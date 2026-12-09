-- Откат 0171: сначала откатить API (запись и чтение invoice_meta). Реквизиты
-- счёта-фактуры ручных XML-УПД и карточек Диадока теряются (у УПД реестра ЭДО они
-- берутся из XML и не пропадают).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE source_documents DROP COLUMN IF EXISTS invoice_meta;
