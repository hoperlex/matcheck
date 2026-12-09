-- Реквизиты счёта-фактуры в самой УПД для 1С (тело v3, блок `invoice`;
-- план temp/upd-additional-expenses, раздел «Счёт-фактура в 1С»). Только ДОБАВЛЯЕТ.
--
-- source_documents.invoice_meta — то, что о счёте-фактуре известно из XML и не
--   хранилось: функция УПД (СЧФДОП — статус 1, ДОП — статус 2, СЧФ), исправление
--   (номер и дата), ИНН и КПП продавца. Пишется один раз при ручной загрузке XML-УПД
--   (0165) и при импорте карточки Диадока; у распознанных сканов и старых карточек NULL
--   (у карточек функция берётся из edo_receipts.document_function). Форма:
--   {"function": "СЧФДОП", "correction": {"number": "1", "date": "2026-11-02"} | null,
--    "sellerInn": "…", "sellerKpp": "…"}.
--   У УПД реестра ЭДО реквизиты берутся из XML при сборке ② — колонка не нужна.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE source_documents ADD COLUMN IF NOT EXISTS invoice_meta jsonb;
