-- Окно «Распознать в RD» → контракт RD OCR v1 и извлечение полей через OpenRouter
-- (только admin). Боевой конвейер распознавания эти таблицы не читает и не пишет.
-- Миграция только ДОБАВЛЯЕТ (колонки v2 у rd_extraction_requests остаются: старый
-- код совместим при откате; убрать их — отдельной миграцией следующего выпуска).
--
-- rd_ocr_requests — заявка OCR на каждый файл прогона (RD v1 принимает ровно один
--   файл на заявку). id выдаёт БД. external_request_id — ключ идемпотентности у RD
--   (matcheck:sd:<документ>:<прогон>:f<i>), уникален. request_body — замороженное
--   тело POST файла (строка, без секретов): «превью = отправленному». Ответ RD с
--   адресом загрузки здесь НЕ хранится.
--   phase: pending — не отправлен; submitted — заявка в RD, идёт опрос; finished —
--   результат получен или заявка закрыта с ошибкой (error_code).
--   send_lease_until — аренда отправки файла; next_send_at — пауза после
--   429 client_backlog_full / rate_limited (Retry-After). Остальные поля заявки
--   (rd_state, last_status, next_poll_at, result_raw, result_etag…) — те же, что у
--   прогона v2, но на уровне файла. result_raw — тело результата как пришло
--   (с ПДн, как llm_calls.response_raw).
-- rd_or_extractions — попытка извлечения полей документа вызовом OpenRouter, строка
--   на попытку. Частичный уникальный индекс: на прогон не более одной незавершённой
--   попытки (условный захват с арендой lease_until). result_json — ответ модели как
--   есть (форма UpdPdfParsed, без правок); pages — какие листы ушли, размеры,
--   ступень сжатия. prompt_id и llm_call_id — SET NULL: журнал и промты живут своей
--   жизнью.
-- Прогоны v2: незавершённые закрываются с error_code = contract_v2_retired — у них
--   нет пары в rd_ocr_requests, а контракт v2 у RD снят. На бою таких 0; при 0 и при
--   N миграция не падает. Байты черновиков удаляются вместе с закрытием (они нужны
--   только открытому черновику).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS rd_ocr_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES rd_extraction_requests (id) ON DELETE CASCADE,
  file_index integer NOT NULL,
  external_request_id text NOT NULL,
  request_body text NOT NULL,
  phase text NOT NULL DEFAULT 'pending',
  send_lease_until timestamptz,
  next_send_at timestamptz,
  rd_request_id text,
  rd_state text,
  last_status jsonb,
  next_poll_at timestamptz,
  last_x_request_id text,
  result_raw text,
  result_etag text,
  -- Подряд неудачных попыток забрать готовый результат; потолок — в коде.
  result_fetch_attempts integer NOT NULL DEFAULT 0,
  error_code text,
  error_message text,
  submitted_at timestamptz,
  finished_at timestamptz,
  cancel_requested_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rd_ocr_requests_phase_check
    CHECK (phase IN ('pending', 'submitted', 'finished')),
  CONSTRAINT rd_ocr_requests_external_request_id_uq UNIQUE (external_request_id),
  CONSTRAINT rd_ocr_requests_run_file_uq UNIQUE (run_id, file_index)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS rd_or_extractions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES rd_extraction_requests (id) ON DELETE CASCADE,
  attempt_no integer NOT NULL,
  phase text NOT NULL,
  lease_until timestamptz,
  model text,
  prompt_id uuid REFERENCES prompts (id) ON DELETE SET NULL,
  prompt_doc_kind text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  latency_ms integer,
  prompt_tokens integer,
  completion_tokens integer,
  reasoning_tokens integer,
  cost_usd numeric,
  finish_reason text,
  llm_call_id uuid REFERENCES llm_calls (id) ON DELETE SET NULL,
  result_json jsonb,
  error_code text,
  error_message text,
  pages jsonb,
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rd_or_extractions_phase_check
    CHECK (phase IN ('running', 'finished')),
  CONSTRAINT rd_or_extractions_run_attempt_uq UNIQUE (run_id, attempt_no)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS rd_or_extractions_open_run_uq
  ON rd_or_extractions (run_id)
  WHERE phase <> 'finished';
--> statement-breakpoint
DELETE FROM rd_extraction_files
  WHERE request_id IN (SELECT id FROM rd_extraction_requests WHERE phase <> 'finished');
--> statement-breakpoint
UPDATE rd_extraction_requests
  SET phase = 'finished',
      error_code = 'contract_v2_retired',
      error_message = 'Прогон создан по контракту RD v2, который больше не поддерживается. Запустите распознавание заново.',
      send_lease_until = NULL,
      next_poll_at = NULL,
      finished_at = now()
  WHERE phase <> 'finished';
