import { z } from 'zod';
import { EmailSchema, PhoneSchema, UserDtoSchema, UserRoleSchema } from './auth.js';

/**
 * Единый вход su10 (Keycloak, OIDC через BFF) — контракты веба и админки.
 *
 * Мобильный клиент эти схемы не использует: планшет входит по паролю, как и
 * раньше (роли из AUTH_PASSWORD_ROLES). Поэтому схемы не регистрируются в
 * OpenAPI и не задевают Kotlin-клиент.
 */

/**
 * Режим входа портала.
 * - `password` — как раньше, единый вход выключен;
 * - `mixed` — доступны оба входа: пароль matcheck и единый вход su10;
 * - `keycloak` — офис входит только через su10, пароль остаётся у ролей планшета.
 */
export const AuthModeSchema = z.enum(['password', 'mixed', 'keycloak']);
export type AuthMode = z.infer<typeof AuthModeSchema>;

/** Состояние единого входа для /health и админки — без адресов и секретов. */
export const SsoHealthSchema = z.enum(['off', 'ok', 'unavailable', 'misconfigured']);
export type SsoHealth = z.infer<typeof SsoHealthSchema>;

/** `GET /api/v1/public/auth-config` — что показывать на странице входа. */
export const AuthConfigResponseSchema = z.object({
  mode: AuthModeSchema,
  // Вход через su10 сейчас доступен: режим mixed|keycloak и конфигурация в порядке.
  ssoReady: z.boolean(),
  // Кабинет su10 (смена пароля). null, если единый вход выключен.
  accountUrl: z.string().nullable(),
});
export type AuthConfigResponse = z.infer<typeof AuthConfigResponseSchema>;

/**
 * Коды в адресе `/login?sso_error=…`. Страница входа показывает текст только
 * для кодов из этого списка; всё остальное — общий «Не удалось войти».
 */
export const SSO_ERROR_CODES = [
  'state',
  'login_failed',
  'access_denied',
  'idp_unavailable',
  'inactive',
  'oidc_disabled',
  'config',
  'rate_limited',
  'logout_incomplete',
] as const;
export const SsoErrorCodeSchema = z.enum(SSO_ERROR_CODES);
export type SsoErrorCode = z.infer<typeof SsoErrorCodeSchema>;

/**
 * Коды ошибок API, связанные с единым входом (поле `error` тела ответа).
 * - `sso_only` (410) — вход и пароли — через su10;
 * - `sso_required` (401) — сессия закончилась, нужен вход через su10;
 * - `sso_no_access` (403) — в su10 отозван доступ к порталу;
 * - `sso_idle` (401) — вкладка простаивает, продление отложено до действия;
 * - `sso_unavailable` / `sso_recheck_pending` (503) — временно, повторить;
 * - `session_changed` (409) — в браузере уже вошёл другой пользователь;
 * - `csrf_origin` (403) — запрос по cookie пришёл не со своего сайта.
 */
export const SSO_API_ERRORS = {
  ssoOnly: 'sso_only',
  ssoRequired: 'sso_required',
  ssoNoAccess: 'sso_no_access',
  ssoIdle: 'sso_idle',
  ssoUnavailable: 'sso_unavailable',
  ssoRecheckPending: 'sso_recheck_pending',
  sessionChanged: 'session_changed',
  csrfOrigin: 'csrf_origin',
  kcSyncUnavailable: 'kc_sync_unavailable',
} as const;

/** Заголовок продления: сколько секунд пользователь ничего не делал во вкладке. */
export const IDLE_SECONDS_HEADER = 'x-matcheck-idle-sec';

/** Метка клиента в X-Matcheck-Capabilities: веб, понимающий единый вход. */
export const SSO_CLIENT_CAPABILITY = 'sso_v1';

// ─── Выход ────────────────────────────────────────────────────────────────

/**
 * Тело `POST /api/v1/auth/logout`. Веб передаёт `sessionId` — `sid` сессии, из
 * которой начат выход: сервер гасит только её и отвечает 409 `session_changed`,
 * если в браузере уже вошёл другой человек. Планшет тело не шлёт.
 */
export const LogoutRequestSchema = z
  .object({
    sessionId: z.string().uuid().optional(),
    // «Выйти везде»: погасить все SSO-сессии пользователя.
    everywhere: z.boolean().optional(),
  })
  .optional();
export type LogoutRequest = z.infer<typeof LogoutRequestSchema>;

export const LogoutResponseSchema = z.object({
  ok: z.boolean(),
  // Для SSO-сессии — переход на выход из su10 (`/api/auth/oidc/end-session`).
  endSessionUrl: z.string().optional(),
});
export type LogoutResponse = z.infer<typeof LogoutResponseSchema>;

// ─── Заявки на доступ ─────────────────────────────────────────────────────

export const IdentityRequestStatusSchema = z.enum(['pending', 'linked', 'rejected']);
export type IdentityRequestStatus = z.infer<typeof IdentityRequestStatusSchema>;

/** Откуда заявка: человек вошёл сам (`login`) или доступ выдан в su10 (`kc_sync`). */
export const IdentityRequestOriginSchema = z.enum(['login', 'kc_sync']);
export type IdentityRequestOrigin = z.infer<typeof IdentityRequestOriginSchema>;

/** Фильтры раздела: «Ожидают», «Привязаны автоматически», «Отклонённые», «Привязанные». */
export const IdentityRequestFilterSchema = z.enum(['pending', 'auto', 'rejected', 'linked']);
export type IdentityRequestFilter = z.infer<typeof IdentityRequestFilterSchema>;

/** Подсказка «похожий пользователь matcheck» (только пользователи без связи). */
export const IdentitySimilarUserSchema = z.object({
  id: z.string().uuid(),
  email: z.string(),
  fullName: z.string().nullable(),
  role: UserRoleSchema,
  isActive: z.boolean(),
  lastLoginAt: z.string().nullable(),
  // По чему совпало: почта целиком, ФИО или часть почты до «@».
  match: z.enum(['email', 'full_name', 'email_local']),
});
export type IdentitySimilarUser = z.infer<typeof IdentitySimilarUserSchema>;

export const IdentityLinkedUserSchema = z.object({
  id: z.string().uuid(),
  email: z.string(),
  fullName: z.string().nullable(),
  role: UserRoleSchema,
});

export const IdentityRequestDtoSchema = z.object({
  id: z.string().uuid(),
  subject: z.string().uuid(),
  email: z.string().nullable(),
  fullName: z.string().nullable(),
  status: IdentityRequestStatusSchema,
  origin: IdentityRequestOriginSchema,
  createdAt: z.string(),
  // NULL, пока человек ни разу не входил («ещё не входил(а)»).
  firstSeenAt: z.string().nullable(),
  lastSeenAt: z.string().nullable(),
  decidedAt: z.string().nullable(),
  // Привязан автоматически по почте (decided_by = 'auto:email').
  autoLinked: z.boolean(),
  // Кто принял решение (ФИО или почта администратора); null — автоматически или не решено.
  decidedByName: z.string().nullable(),
  linkedUser: IdentityLinkedUserSchema.nullable(),
  // Автопривязка для этой учётки запрещена решением администратора («Отвязать»/«Отклонить»).
  autoLinkBlocked: z.boolean(),
  similar: z.array(IdentitySimilarUserSchema),
});
export type IdentityRequestDto = z.infer<typeof IdentityRequestDtoSchema>;

export const IdentityRequestListQuerySchema = z.object({
  filter: IdentityRequestFilterSchema.default('pending'),
});

/** Итог сверки группы — только числа. */
export const AccessSyncResultSchema = z.object({
  members: z.number().int(),
  created: z.number().int(),
  linked: z.number().int(),
  updated: z.number().int(),
  withdrawn: z.number().int(),
  // Сессии связанных пользователей не из группы, помеченные «перепроверить».
  recheck: z.number().int(),
  // Участники, пропущенные из-за неподдерживаемого id.
  skipped: z.number().int(),
  // Чистка и «перепроверить» пропущены защитой от пустой выгрузки.
  guarded: z.boolean(),
});
export type AccessSyncResult = z.infer<typeof AccessSyncResultSchema>;

export const AccessSyncStateSchema = z.object({
  // Сверка настроена и включена (режим mixed|keycloak и KC_ADMIN_* заданы).
  available: z.boolean(),
  mode: AuthModeSchema,
  lastRunAt: z.string().nullable(),
  lastResult: AccessSyncResultSchema.nullable(),
  // Короткий текст последней ошибки — без адресов, секретов и ответов Admin API.
  lastError: z.string().nullable(),
});
export type AccessSyncState = z.infer<typeof AccessSyncStateSchema>;

export const IdentityRequestListResponseSchema = z.object({
  items: z.array(IdentityRequestDtoSchema),
  counts: z.object({
    pending: z.number().int(),
    auto: z.number().int(),
    rejected: z.number().int(),
    linked: z.number().int(),
  }),
  // «Связаны N из M офисных пользователей, работавших за 30 дней».
  coverage: z.object({ linked: z.number().int(), total: z.number().int() }),
  sync: AccessSyncStateSchema,
});
export type IdentityRequestListResponse = z.infer<typeof IdentityRequestListResponseSchema>;

export const AccessSyncResponseSchema = z.object({
  result: AccessSyncResultSchema,
  ranAt: z.string(),
  // true — вернули итог недавнего прогона (троттлинг 15 с), в Keycloak не ходили.
  cached: z.boolean(),
});
export type AccessSyncResponse = z.infer<typeof AccessSyncResponseSchema>;

/** «Создать пользователя» по заявке: роль, объект и прочее — из формы администратора. */
export const IdentityCreateUserBodySchema = z.object({
  // Почта из заявки; админ задаёт её, только если в заявке почты нет.
  email: EmailSchema.optional(),
  fullName: z.string().trim().max(200).nullable().optional(),
  role: UserRoleSchema,
  siteId: z.string().uuid().nullable().optional(),
  siteIds: z.array(z.string().uuid()).max(200).optional(),
  contractorCustomerId: z.string().uuid().nullable().optional(),
  // Роль member: «Это МОЛ: …» (или подрядчик выше). Учётка создаётся активной,
  // поэтому без привязки — 400.
  responsiblePersonId: z.string().uuid().nullable().optional(),
  phone: PhoneSchema,
});
export type IdentityCreateUserBody = z.infer<typeof IdentityCreateUserBodySchema>;

/** «Привязать к существующему». */
export const IdentityLinkBodySchema = z.object({ userId: z.string().uuid() });
export type IdentityLinkBody = z.infer<typeof IdentityLinkBodySchema>;

export const IdentityRequestActionResponseSchema = z.object({ request: IdentityRequestDtoSchema });
export type IdentityRequestActionResponse = z.infer<typeof IdentityRequestActionResponseSchema>;

// ─── Пользователи (админка) ───────────────────────────────────────────────

/** Связь пользователя matcheck с учёткой su10 — в списке «Пользователи». */
export const AdminUserSsoSchema = z.object({
  source: z.enum(['email', 'request', 'admin']),
  autoLinked: z.boolean(),
  linkedAt: z.string(),
  lastLoginAt: z.string().nullable(),
});
export type AdminUserSso = z.infer<typeof AdminUserSsoSchema>;

/**
 * Строка списка `GET /api/v1/admin/users`. Отдельная схема, чтобы не трогать
 * UserDto, который планшет получает в `/auth/me`.
 */
export const AdminUserDtoSchema = UserDtoSchema.extend({
  sso: AdminUserSsoSchema.nullable(),
  // В текущем режиме у роли есть вход по паролю (роль планшета или режим не keycloak).
  passwordLogin: z.boolean(),
});
export type AdminUserDto = z.infer<typeof AdminUserDtoSchema>;

/** «Пользователь планшета» — только роли из AUTH_PASSWORD_ROLES; пароль — через ссылку. */
export const TabletUserCreateBodySchema = z.object({
  email: EmailSchema,
  fullName: z.string().trim().min(1).max(200),
  role: UserRoleSchema,
  siteId: z.string().uuid().nullable().optional(),
  phone: PhoneSchema,
});
export type TabletUserCreateBody = z.infer<typeof TabletUserCreateBodySchema>;
