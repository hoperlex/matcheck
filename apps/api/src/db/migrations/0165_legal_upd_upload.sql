-- УПД, загруженная диспетчером в карточке приёмки, когда УПД нет в ЭДО.
-- Связь с приёмкой — строка delivery_edo_matches (как у УПД из ЭДО); колонка
-- помечает документ как юридическую УПД приёмки и хранит, куда его загрузили.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE source_documents
  ADD COLUMN IF NOT EXISTS legal_upload_delivery_id uuid
  REFERENCES deliveries(id) ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS source_documents_legal_upload_idx
  ON source_documents (legal_upload_delivery_id)
  WHERE legal_upload_delivery_id IS NOT NULL;
