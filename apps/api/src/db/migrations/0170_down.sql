-- Откат 0170: сначала откатить API (запись индекса строк реестра и item_kind позиций).
-- Индекс строк реестра восстанавливается скриптом edo-lines-backfill после повторного
-- наката; item_kind позиций ручных XML-УПД теряется (на 08.12.2026 таких привязок 0).
-- Правки диспетчера в выпуске A не пишутся — таблица пустая.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DROP TABLE IF EXISTS upd_line_expense_marks;
--> statement-breakpoint
ALTER TABLE source_document_items DROP CONSTRAINT IF EXISTS source_document_items_item_kind_chk;
--> statement-breakpoint
ALTER TABLE source_document_items DROP COLUMN IF EXISTS item_kind;
--> statement-breakpoint
DROP TABLE IF EXISTS edo_export_document_lines;
--> statement-breakpoint
ALTER TABLE edo_export_documents DROP COLUMN IF EXISTS lines_indexed_at;
