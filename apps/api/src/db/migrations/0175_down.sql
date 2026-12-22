-- Откат 0175: сначала откатить API и веб (роль member, «Мои материалы»).
-- Учётки «Пользователь» выключаются и переводятся в manager (неактивные — как обычная
-- регистрация до Э4), привязки к МОЛ снимаются. Записи МОЛ и подрядчиков не трогаются.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
UPDATE users SET role = 'manager', is_active = false, contractor_customer_id = NULL,
       sessions_invalidated_at = now(), updated_at = now()
 WHERE role = 'member';
--> statement-breakpoint
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_member_binding_chk;
--> statement-breakpoint
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_binding_single_chk;
--> statement-breakpoint
DROP INDEX IF EXISTS users_responsible_person_unique;
--> statement-breakpoint
ALTER TABLE users DROP COLUMN IF EXISTS responsible_person_id;
