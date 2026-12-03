DROP INDEX IF EXISTS source_documents_legal_upload_idx;
ALTER TABLE source_documents DROP COLUMN IF EXISTS legal_upload_delivery_id;
