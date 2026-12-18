-- Привязка учётки к записи МОЛ (склады, этап Э4): чьи материалы видит «Пользователь».
--
-- users.responsible_person_id — запись справочника МОЛ. Одна запись — одна учётка
-- (частичный UNIQUE). Привязку можно поставить и менеджеру («Мои материалы»).
-- Привязка к подрядчику — существующая users.contractor_customer_id (у member скоуп
-- подрядчика lib/contractor-scope.ts не включается: он только для role = 'contractor').
--
-- FK RESTRICT: запись МОЛ с учёткой не удаляется молча — API отвечает 409 «привязана
-- к учётке», а не теряет доступ человека.
--
-- CHECK:
--   • не обе привязки сразу (у всех ролей);
--   • активный member привязан хотя бы к одной (вместе с первым — ровно к одной).
-- Сейчас member-учёток нет, и ни одна строка этим условиям не противоречит.
--
-- Повторный прогон безопасен: IF NOT EXISTS у колонки и индекса, CHECK пересоздаётся.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE users ADD COLUMN IF NOT EXISTS responsible_person_id uuid
  REFERENCES responsible_persons (id) ON DELETE RESTRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS users_responsible_person_unique
  ON users (responsible_person_id) WHERE responsible_person_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_binding_single_chk;
--> statement-breakpoint
ALTER TABLE users ADD CONSTRAINT users_binding_single_chk
  CHECK (responsible_person_id IS NULL OR contractor_customer_id IS NULL);
--> statement-breakpoint
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_member_binding_chk;
--> statement-breakpoint
ALTER TABLE users ADD CONSTRAINT users_member_binding_chk
  CHECK (role <> 'member' OR NOT is_active
         OR responsible_person_id IS NOT NULL OR contractor_customer_id IS NOT NULL);
