-- Откат 0163: сначала откатить API и портал (служебное окно RD, справочник
-- категорий сортировки). Прогоны RD, их результаты и справочник категорий
-- теряются безвозвратно; документы и боевой конвейер не затрагиваются.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DROP TABLE IF EXISTS rd_extraction_files;
--> statement-breakpoint
DROP TABLE IF EXISTS rd_extraction_requests;
--> statement-breakpoint
DROP TABLE IF EXISTS sort_categories;
