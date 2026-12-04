-- Единое название покупателя и грузополучателя по справочнику «Контрагенты
-- заказчика» (domain/directories/party-canonical.ts).
--
-- Прочитанное моделью (*_name_raw, *_inn_raw) и прежние связи buyer_id /
-- consignee_id не меняются. Новые колонки — только ссылка на запись
-- справочника, которую портал показывает вместо прочитанного текста, и след
-- того, как она выбрана (by_inn / by_name / manual) или почему не выбрана
-- (name_inn_conflict / inn_suggestion / none).
ALTER TABLE source_documents
  ADD COLUMN IF NOT EXISTS buyer_customer_counterparty_id uuid
    REFERENCES customer_counterparties(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS consignee_customer_counterparty_id uuid
    REFERENCES customer_counterparties(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS party_canonical jsonb;

-- Для фильтра и сортировки списка документов по покупателю/грузополучателю.
CREATE INDEX IF NOT EXISTS source_documents_buyer_cc_idx
  ON source_documents (buyer_customer_counterparty_id)
  WHERE buyer_customer_counterparty_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS source_documents_consignee_cc_idx
  ON source_documents (consignee_customer_counterparty_id)
  WHERE consignee_customer_counterparty_id IS NOT NULL;
