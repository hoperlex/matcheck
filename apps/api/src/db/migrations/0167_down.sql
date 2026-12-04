-- Откат 0167: удаляет записи, вставленные миграцией (сначала подкатегории,
-- потом категории), и колонку external_uid. Записи, созданные в приложении
-- после миграции, external_uid не имеют и не затрагиваются; если к
-- категории из миграции добавлены свои подкатегории, удаление упадёт
-- (ON DELETE RESTRICT) — сначала удалить их вручную.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DELETE FROM sort_categories WHERE parent_id IS NOT NULL AND external_uid IS NOT NULL;
--> statement-breakpoint
DELETE FROM sort_categories WHERE parent_id IS NULL AND external_uid IS NOT NULL;
--> statement-breakpoint
ALTER TABLE sort_categories DROP COLUMN IF EXISTS external_uid;
