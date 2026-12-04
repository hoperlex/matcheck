-- Единый вход su10 (Keycloak, OIDC через BFF) — см. docs/SSO.md.
--
-- Только добавления: существующие строки users/sessions не переписываются.
-- sessions.auth_method — константный DEFAULT (PG 11+, без перезаписи таблицы);
-- CHECK добавляется NOT VALID: старые строки и так 'password', новые проверяются.
-- Таблица sessions горячая (каждый запрос читает её строку), lock_timeout
-- ограничивает ожидание блокировки: лучше упасть миграцией, чем подвесить API.
--
-- identity_links    — связь учётки su10 (issuer, sub) с пользователем matcheck;
--                     users.id не меняется.
-- identity_requests — заявки на доступ: нет пары → администратор решает.
--                     CHECK держит инвариант «linked ⇒ есть пользователь»:
--                     удаление пользователя без сброса заявки упадёт.
-- identity_autolink_blocks — решения «не привязывать автоматически» («Отвязать»,
--                     «Отклонить»); живут независимо от чистки очереди заявок.
-- oidc_sessions     — токены Keycloak SSO-сессии (AES-GCM, AAD = id сессии).
--                     Строку удаляет триггер при любом гашении сессии.
-- oidc_logout_hints — id_token для выхода из su10 после локального выхода
--                     (10 минут), чтобы повтор потерянного ответа работал.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS auth_method text NOT NULL DEFAULT 'password';
--> statement-breakpoint
ALTER TABLE sessions ADD CONSTRAINT sessions_auth_method_check
  CHECK (auth_method IN ('password', 'oidc')) NOT VALID;
--> statement-breakpoint
-- Веб-запрос от сборки без метки sso_v1. Ставится и не стирается новыми вкладками
-- (last_seen_capabilities перезаписывается каждым запросом): гейт переключения
-- видит старую вкладку, даже если рядом открыта новая.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS legacy_web_seen_at timestamptz;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS identity_links (
  issuer text NOT NULL,
  subject uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source text NOT NULL CHECK (source IN ('email', 'request', 'admin')),
  -- 'auto:email' или id администратора.
  linked_by text,
  linked_at timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz,
  PRIMARY KEY (issuer, subject),
  CONSTRAINT identity_links_issuer_user_unique UNIQUE (issuer, user_id)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS identity_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issuer text NOT NULL,
  subject uuid NOT NULL,
  email text,
  full_name text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'linked', 'rejected')),
  origin text NOT NULL CHECK (origin IN ('login', 'kc_sync')),
  created_at timestamptz NOT NULL DEFAULT now(),
  first_seen_at timestamptz,
  last_seen_at timestamptz,
  decided_by text,
  decided_at timestamptz,
  linked_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT identity_requests_issuer_subject_unique UNIQUE (issuer, subject),
  CONSTRAINT identity_requests_linked_has_user CHECK (status <> 'linked' OR linked_user_id IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS identity_requests_status_idx
  ON identity_requests (status, created_at DESC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS identity_autolink_blocks (
  issuer text NOT NULL,
  subject uuid NOT NULL,
  reason text NOT NULL CHECK (reason IN ('unlink', 'reject')),
  decided_by text NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (issuer, subject)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS oidc_sessions (
  session_id uuid PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  issuer text NOT NULL,
  subject uuid NOT NULL,
  kc_sid text,
  refresh_token_enc text NOT NULL,
  id_token_enc text NOT NULL,
  -- Последняя УСПЕШНАЯ перепроверка в Keycloak: от неё считаются свежесть и
  -- офлайн-бюджет. Запрос «перепроверить» хранится отдельно.
  kc_checked_at timestamptz NOT NULL,
  kc_outage_since timestamptz,
  kc_denied text,
  recheck_requested_at timestamptz,
  recheck_lease_until timestamptz,
  recheck_lease_token uuid,
  last_activity_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS oidc_sessions_user_idx ON oidc_sessions (user_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS oidc_logout_hints (
  session_id uuid PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  id_token_enc text NOT NULL,
  expires_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION oidc_sessions_drop_on_invalidate() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM oidc_sessions WHERE session_id = NEW.id;
  RETURN NULL;
END
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS sessions_invalidated_drop_oidc ON sessions;
--> statement-breakpoint
CREATE TRIGGER sessions_invalidated_drop_oidc
  AFTER UPDATE OF invalidated_at ON sessions
  FOR EACH ROW
  WHEN (OLD.invalidated_at IS NULL AND NEW.invalidated_at IS NOT NULL)
  EXECUTE FUNCTION oidc_sessions_drop_on_invalidate();
