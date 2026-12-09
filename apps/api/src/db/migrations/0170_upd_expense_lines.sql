-- Доп. расходы в юридических УПД (план temp/upd-additional-expenses/plan.md), выпуск A:
-- фундамент без видимых изменений. Миграция только ДОБАВЛЯЕТ.
--
-- edo_export_document_lines — индекс строк УПД реестра ЭДО. Строки реестра в БД не
--   хранились: XML разбирается из S3 при каждом открытии. Лёгкому режиму ② и сверке
--   нужен состав документа (материалы / доп. расходы) без чтения S3. XML в реестре
--   неизменяем, поэтому индекс не устаревает: пишется один раз (при приёме в реестр,
--   лениво при чтении строк, скриптом edo-lines-backfill) и больше не меняется.
--   position — порядок строки в XML (ключ строки реестра), line_no — НомСтр из XML.
--   item_kind — ПрТовРаб (1 имущество, 2 работа, 3 услуга, 4 права, 5 иное).
--   Суммы — как в XML, без округления (numeric без масштаба).
-- edo_export_documents.lines_indexed_at — индекс записан; отличает «0 строк» от «не
--   индексирован» (тогда состав документа неизвестен).
-- source_document_items.item_kind — ПрТовРаб у позиций ручной XML-УПД (0165) и
--   карточки Диадока: раньше признак разбирался и терялся. У распознанных сканов NULL.
-- upd_line_expense_marks — ручная правка диспетчера «вид расхода / это материал» у строки
--   УПД. Свойство документа, не приёмки: общая УПД нескольких машин размечена одинаково.
--   line_key — position у строки реестра; у позиций source_document_items — отпечаток
--   содержимого (позиции пересоздаются при перераспознавании и правке карточки).
--   name_raw — сверка, что строка та же. В выпуске A таблица пустая: маршрута записи нет.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE edo_export_documents ADD COLUMN IF NOT EXISTS lines_indexed_at timestamptz;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS edo_export_document_lines (
  export_document_id uuid NOT NULL REFERENCES edo_export_documents (id) ON DELETE CASCADE,
  position integer NOT NULL,
  line_no integer,
  name_raw text NOT NULL,
  unit text,
  item_kind smallint,
  sum_ex_vat numeric,
  vat_sum numeric,
  sum numeric,
  PRIMARY KEY (export_document_id, position),
  CONSTRAINT edo_export_document_lines_position_chk CHECK (position >= 0),
  CONSTRAINT edo_export_document_lines_item_kind_chk CHECK (item_kind BETWEEN 1 AND 5)
);
--> statement-breakpoint
ALTER TABLE source_document_items ADD COLUMN IF NOT EXISTS item_kind smallint;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'source_document_items_item_kind_chk'
  ) THEN
    ALTER TABLE source_document_items
      ADD CONSTRAINT source_document_items_item_kind_chk CHECK (item_kind BETWEEN 1 AND 5) NOT VALID;
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS upd_line_expense_marks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  export_document_id uuid REFERENCES edo_export_documents (id) ON DELETE CASCADE,
  source_document_id uuid REFERENCES source_documents (id) ON DELETE CASCADE,
  line_key text NOT NULL,
  name_raw text NOT NULL,
  mark text NOT NULL,
  set_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  set_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT upd_line_expense_marks_one_document_chk
    CHECK ((export_document_id IS NULL) <> (source_document_id IS NULL)),
  CONSTRAINT upd_line_expense_marks_mark_chk
    CHECK (mark IN ('delivery', 'loading', 'painting', 'processing', 'packaging', 'other', 'material'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS upd_line_expense_marks_export_unique
  ON upd_line_expense_marks (export_document_id, line_key)
  WHERE export_document_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS upd_line_expense_marks_source_unique
  ON upd_line_expense_marks (source_document_id, line_key)
  WHERE source_document_id IS NOT NULL;
