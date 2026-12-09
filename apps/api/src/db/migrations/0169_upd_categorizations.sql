-- Автокатегоризация строк юридических УПД новых приёмок: очередь документов и
-- результаты по строкам (задача «Автокатегоризация УПД», этап Э1).
-- Миграция только ДОБАВЛЯЕТ две таблицы. Старый код их не видит и не читает;
-- функция выключена (настройка sorting.auto_upd_enabled), пока владелец не включит её,
-- поэтому на бою таблицы остаются пустыми. Откат — 0169_down.sql (таблицы с результатами
-- удаляются безвозвратно; сами документы, привязки и справочник категорий не затрагиваются).
--
-- upd_categorizations — одна строка на ДОКУМЕНТ в работе, не на привязку к приёмке:
--   одна УПД бывает привязана к нескольким приёмкам, а результат у неё общий.
--   doc_key — 'edo:<export_document_id>' или 'src:<source_document_id>' (как lineOwners
--   в domain/dispatcher/verified-body.ts), уникален; CHECK держит его в согласии со ссылкой.
--   status: pending — ждёт; running — взят исполнителем (аренда lease_until, токен
--   lease_token: запись результата без своего токена отклоняется); done — все строки с итогом;
--   failed — попытки кончились; skipped — строк нет (XML не разобран, не распознана).
--   revision растёт при каждой записи результатов — входит в отпечаток ② (этап Э3).
--   attempts / next_attempt_at — повторы; last_error_code — причина последней неудачи.
--   directory_version, decision_model, thresholds — с чем считалось.
--   lines_signature — только src:, подпись набора строк при последнем прогоне.
--   calls, input_tokens, cost_usd — учёт, сумма по прогонам.
--   Очередь — сама таблица: частичный индекс по next_attempt_at для pending / running.
--
-- upd_categorization_lines — итог по ключу строки документа. row_key — sha256 от
--   содержимого строки (наименование, единица, признак «услуга»), потому что у строки
--   УПД нет устойчивого id. Наименование не хранится: оно есть в самом документе.
--   Коды категорий без внешнего ключа: код записи справочника неизменяем и не удаляется,
--   а названия берутся из справочника при выдаче.
--   steps — оба захода сортировщика целиком (для разбора «почему так»), наружу не отдаётся.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS upd_categorizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doc_key text NOT NULL,
  export_document_id uuid REFERENCES edo_export_documents (id) ON DELETE CASCADE,
  source_document_id uuid REFERENCES source_documents (id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending',
  revision integer NOT NULL DEFAULT 0,
  enrolled_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  lease_until timestamptz,
  last_error_code text,
  finished_at timestamptz,
  directory_version text,
  decision_model text,
  thresholds jsonb,
  lines_signature text,
  calls integer NOT NULL DEFAULT 0,
  input_tokens integer NOT NULL DEFAULT 0,
  cost_usd numeric(12, 6) NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT upd_categorizations_doc_key_uq UNIQUE (doc_key),
  CONSTRAINT upd_categorizations_one_document_chk
    CHECK (num_nonnulls(export_document_id, source_document_id) = 1),
  CONSTRAINT upd_categorizations_doc_key_chk
    CHECK (doc_key = CASE WHEN export_document_id IS NOT NULL
                          THEN 'edo:' || export_document_id::text
                          ELSE 'src:' || source_document_id::text END),
  CONSTRAINT upd_categorizations_status_chk
    CHECK (status IN ('pending', 'running', 'done', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS upd_categorizations_queue_idx
  ON upd_categorizations (next_attempt_at)
  WHERE status IN ('pending', 'running');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS upd_categorizations_export_idx
  ON upd_categorizations (export_document_id)
  WHERE export_document_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS upd_categorizations_source_idx
  ON upd_categorizations (source_document_id)
  WHERE source_document_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS upd_categorization_lines (
  categorization_id uuid NOT NULL REFERENCES upd_categorizations (id) ON DELETE CASCADE,
  row_key text NOT NULL,
  status text NOT NULL,
  reason text,
  category_code text,
  category_confidence numeric(5, 4),
  subcategory_code text,
  subcategory_confidence numeric(5, 4),
  subcategory_skipped text,
  steps jsonb,
  directory_version text,
  revision integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT upd_categorization_lines_pk PRIMARY KEY (categorization_id, row_key),
  CONSTRAINT upd_categorization_lines_status_chk
    CHECK (status IN ('classified', 'low_confidence', 'unclassified', 'service', 'failed')),
  CONSTRAINT upd_categorization_lines_skipped_chk
    CHECK (subcategory_skipped IS NULL
           OR subcategory_skipped IN ('no_subcategories', 'category_not_assigned'))
);
