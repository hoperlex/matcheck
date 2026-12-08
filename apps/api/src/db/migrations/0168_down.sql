-- Откат 0168: сначала откатить API и портал (окно RD по контракту OCR v1).
-- Заявки OCR по файлам и попытки извлечения теряются безвозвратно (llm_calls
-- остаются). Прогоны v2, закрытые миграцией (error_code = contract_v2_retired),
-- НЕ открываются обратно: контракт v2 у RD снят, да и их байты черновиков удалены.
-- Незавершённые прогоны v1 перед DROP закрываются (как up закрывает прогоны v2):
-- у них нет заявки на уровне прогона (rd_request_id пуст), прежний код их не опрашивает
-- и не отправит (тело черновика пустое), а «один открытый прогон на документ» держал бы
-- документ занятым до ручной «Отменить».
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
UPDATE rd_extraction_requests
  SET phase = 'finished',
      error_code = 'contract_v1_rolled_back',
      error_message = 'Выпуск окна RD по контракту OCR v1 откачен. Запустите распознавание заново.',
      send_lease_until = NULL,
      next_poll_at = NULL,
      finished_at = now()
  WHERE phase <> 'finished';
--> statement-breakpoint
DROP TABLE IF EXISTS rd_or_extractions;
--> statement-breakpoint
DROP TABLE IF EXISTS rd_ocr_requests;
