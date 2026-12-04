-- Откат 0162. ПОРЯДОК (docs/SSO.md, «Откат кода»):
--   1) AUTH_MODE=password и пересоздание api/worker/mail-worker — вход su10 закрыт;
--   2) tsx scripts/sso-revoke-sessions.ts — погасить SSO-сессии, пока они
--      отличимы по auth_method (иначе старый код продлевал бы их как парольные);
--   3) SELECT count(*) FROM sessions WHERE auth_method='oidc' AND invalidated_at IS NULL → 0;
--   4) pg_dump -t identity_links -t identity_requests -t identity_autolink_blocks;
--   5) только затем этот откат.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DROP TRIGGER IF EXISTS sessions_invalidated_drop_oidc ON sessions;
--> statement-breakpoint
DROP FUNCTION IF EXISTS oidc_sessions_drop_on_invalidate();
--> statement-breakpoint
DROP TABLE IF EXISTS oidc_logout_hints;
--> statement-breakpoint
DROP TABLE IF EXISTS oidc_sessions;
--> statement-breakpoint
DROP TABLE IF EXISTS identity_autolink_blocks;
--> statement-breakpoint
DROP TABLE IF EXISTS identity_requests;
--> statement-breakpoint
DROP TABLE IF EXISTS identity_links;
--> statement-breakpoint
ALTER TABLE sessions DROP COLUMN IF EXISTS legacy_web_seen_at;
--> statement-breakpoint
ALTER TABLE sessions DROP CONSTRAINT IF EXISTS sessions_auth_method_check;
--> statement-breakpoint
ALTER TABLE sessions DROP COLUMN IF EXISTS auth_method;
