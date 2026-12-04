-- Откат 0158: сначала выключить PARTY_CANONICAL_DISPLAY и откатить код.
-- Прочитанные названия (*_name_raw) не затрагивались — теряется только ссылка
-- на запись справочника и след сопоставления.
DROP INDEX IF EXISTS source_documents_consignee_cc_idx;
DROP INDEX IF EXISTS source_documents_buyer_cc_idx;
ALTER TABLE source_documents
  DROP COLUMN IF EXISTS party_canonical,
  DROP COLUMN IF EXISTS consignee_customer_counterparty_id,
  DROP COLUMN IF EXISTS buyer_customer_counterparty_id;
