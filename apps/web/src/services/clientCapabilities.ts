import { SSO_CLIENT_CAPABILITY } from '@matcheck/contracts';

/**
 * Что умеет портал — заголовок X-Matcheck-Capabilities на каждом запросе.
 *
 * group_claim_v1 — портал понимает typed-отказы протокола «одна машина — одна
 * приёмка» (group_claimed и др.) и показывает их сообщением. На объектах, где
 * протокол включён, сервер отвечает 426 клиенту без этого признака: старая
 * сборка такие ответы не понимает (см. apps/api/src/domain/groups/claim-scope.ts).
 *
 * sso_v1 — портал понимает единый вход su10: новые исходы refresh (sso_idle,
 * sso_no_access, 503 перепроверки), выход с sessionId и базы IndexedDB на
 * пользователя. По отсутствию метки сервер видит вкладки старой сборки
 * (sessions.legacy_web_seen_at) — это гейт перед режимом keycloak.
 */
export const CAPABILITIES_HEADER = 'X-Matcheck-Capabilities';
export const PORTAL_CAPABILITIES = `group_claim_v1,${SSO_CLIENT_CAPABILITY}`;
