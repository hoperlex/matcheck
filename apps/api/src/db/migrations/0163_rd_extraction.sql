-- Служебное окно «Распознать в RD» (только admin) и справочник категорий
-- сортировки. Боевой конвейер распознавания эти таблицы не читает и не пишет.
--
-- rd_extraction_requests — прогон документа через RD (внешний сервис
--   распознавания). Один незавершённый прогон на документ (частичный уникальный
--   индекс). id без DEFAULT: его выдаёт код — он входит в external_request_id
--   (matcheck:sd:<документ>:<прогон>), уникальный ключ идемпотентности у RD.
--   phase: draft — превью собрано, не отправлено; submitted — заявка в RD, идёт
--   опрос; finished — результат получен или прогон закрыт с ошибкой.
--   request_body — замороженное тело POST /requests (строка, без секретов):
--   «превью = отправленному». files — состав файлов (без S3-ключей наружу).
--   Ответ RD с адресом загрузки здесь НЕ хранится.
-- rd_extraction_files — байты вырезанных листов PDF, только у черновиков;
--   удаляются в транзакции перехода в submitted. Каскадом уходят с прогоном.
--   STORAGE EXTERNAL: PDF уже сжат, повторное сжатие TOAST только тратит CPU.
-- sort_categories — справочник категорий сортировки: два уровня
--   (parent_id NULL — категория, иначе подкатегория). Глубину и родителя
--   проверяет код под advisory-замком справочника; здесь — только то, что
--   выразимо без триггера. code не меняется после создания.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS rd_extraction_requests (
  id uuid PRIMARY KEY,
  source_document_id uuid NOT NULL REFERENCES source_documents (id) ON DELETE CASCADE,
  phase text NOT NULL,
  external_request_id text NOT NULL,
  rd_request_id text,
  request_body text NOT NULL,
  prompt_hint text,
  files jsonb NOT NULL,
  checks jsonb NOT NULL DEFAULT '[]'::jsonb,
  send_lease_until timestamptz,
  cancel_requested_at timestamptz,
  rd_state text,
  last_status jsonb,
  next_poll_at timestamptz,
  error_code text,
  error_message text,
  last_x_request_id text,
  result_raw text,
  result_etag text,
  -- Подряд неудачных попыток забрать готовый результат; потолок — в коде (прогон закрывается
  -- result_fetch_failed), чтобы испорченный ETag или сбой не крутили опрос вечно.
  result_fetch_attempts integer NOT NULL DEFAULT 0,
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  submitted_at timestamptz,
  finished_at timestamptz,
  CONSTRAINT rd_extraction_requests_phase_check
    CHECK (phase IN ('draft', 'submitted', 'finished')),
  CONSTRAINT rd_extraction_requests_external_request_id_uq UNIQUE (external_request_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS rd_extraction_requests_open_doc_uq
  ON rd_extraction_requests (source_document_id)
  WHERE phase <> 'finished';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS rd_extraction_requests_doc_created_idx
  ON rd_extraction_requests (source_document_id, created_at DESC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS rd_extraction_files (
  request_id uuid NOT NULL REFERENCES rd_extraction_requests (id) ON DELETE CASCADE,
  file_index integer NOT NULL,
  bytes bytea NOT NULL,
  PRIMARY KEY (request_id, file_index)
);
--> statement-breakpoint
ALTER TABLE rd_extraction_files ALTER COLUMN bytes SET STORAGE EXTERNAL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS sort_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid REFERENCES sort_categories (id) ON DELETE RESTRICT,
  code text NOT NULL,
  name text NOT NULL,
  description text,
  sort_order integer NOT NULL DEFAULT 0,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT sort_categories_code_uq UNIQUE (code),
  CONSTRAINT sort_categories_no_self_parent
    CHECK (parent_id IS NULL OR parent_id <> id),
  CONSTRAINT sort_categories_code_format
    CHECK (code ~ '^[a-z0-9_]{1,32}$')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS sort_categories_parent_idx
  ON sort_categories (parent_id);
