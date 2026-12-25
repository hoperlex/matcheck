import type { FastifyInstance } from 'fastify';
import { ssoClientOf, ssoConfigOf } from '../plugins/sso.js';
import { eq, and, ne, isNull, sql } from 'drizzle-orm';
import { asZod } from '../lib/fastify.js';
import { isMobileClient } from '../lib/client-type.js';
import {
  ChangePasswordRequestSchema,
  LoginRequestSchema,
  LoginResponseSchema,
  RefreshResponseSchema,
  RegisterRequestSchema,
  RegisterResponseSchema,
  UpdateProfileRequestSchema,
  UserDtoSchema,
  ErrorResponseSchema,
} from '@matcheck/contracts';
import { users, authEvents, sessions } from '../db/schema.js';
import { hashPassword, verifyPassword, checkPasswordStrength } from '../domain/auth/password.js';
import { withVerifySlot } from '../domain/auth/verify-queue.js';
import { closeOpenResetRequest } from '../domain/auth/apply-password.js';
import { signAccessToken } from '../domain/auth/jwt.js';
import {
  createSessionAndRefresh,
  refreshCookieOptions,
  legacyRefreshCookieOptions,
  rotateRefreshTokenWithPolicy,
  REFRESH_COOKIE_NAME,
  ACCESS_COOKIE_NAME,
  accessCookieOptions,
  revokeBySessionId,
} from '../domain/auth/refresh.js';
import { IDLE_SECONDS_HEADER, LogoutRequestSchema, LogoutResponseSchema } from '@matcheck/contracts';
import { effectiveMode, passwordAllowedForRole } from '../domain/sso/config.js';
import {
  logoutWebSession,
  recheckBeforeRotate,
  ssoSessionPolicy,
} from '../domain/sso/oidc-session.js';
import { isLegacyWebRequest, OIDC_END_SESSION_PATH } from './sso.js';
import { setRefusalIdToken } from '../domain/sso/cookies.js';
import { verifyAccessToken } from '../domain/auth/jwt.js';
import { sha256Hex } from '../domain/auth/crypto.js';
import { loadEnv } from '../lib/env.js';
import { createBurstyRateLimit } from '../lib/auth-rate-limit.js';
import { isWebOnlyRole } from '../lib/roles.js';
import { siteIdsOfUser } from '../domain/auth/user-sites.js';
import { CAPABILITIES_HEADER } from '../domain/groups/claim-scope.js';

function capabilitiesHeaderOf(
  headers: Record<string, string | string[] | undefined>,
): string | undefined {
  const raw = headers[CAPABILITIES_HEADER];
  return Array.isArray(raw) ? raw.join(',') : raw;
}

const env = loadEnv();

type UserRow = {
  id: string;
  email: string;
  role: 'admin' | 'manager' | 'inspector_kpp' | 'contractor' | 'monitor' | 'observer' | 'member';
  isActive: boolean;
  siteId: string | null;
  contractorCustomerId: string | null;
  responsiblePersonId?: string | null;
  phone: string | null;
  fullName: string | null;
  createdAt: Date;
};

function userToDto(u: UserRow, siteIds: string[]) {
  return {
    id: u.id,
    email: u.email,
    role: u.role,
    isActive: u.isActive,
    siteId: u.siteId,
    // Объекты наблюдателя. У остальных ролей в user_sites строк нет, но и
    // запрашивать их незачем.
    siteIds: u.role === 'observer' ? siteIds : [],
    contractorCustomerId: u.contractorCustomerId,
    // Привязка к записи МОЛ — только если стоит: у учёток планшета её не бывает, и
    // ответ входа планшету остаётся прежним до байта.
    ...(u.responsiblePersonId ? { responsiblePersonId: u.responsiblePersonId } : {}),
    phone: u.phone,
    fullName: u.fullName,
    createdAt: u.createdAt.toISOString(),
  };
}

/**
 * Пауза перед ответом на неверный пароль: n-я подряд неудача ждёт
 * BASE * 2^(n-1), но не дольше 30 секунд. Это ЕДИНСТВЕННОЕ, что тормозит
 * перебор на /auth/login — ни блокировки аккаунта, ни rate-limit там больше
 * нет, потому что оба отказывали и тем, кто вводил верный пароль.
 */
async function backoffSleep(failed: number) {
  if (failed <= 0 || env.AUTH_BACKOFF_BASE_MS === 0) return;
  const ms = Math.min(30_000, env.AUTH_BACKOFF_BASE_MS * 2 ** Math.min(failed - 1, 5));
  await new Promise((r) => setTimeout(r, ms));
}

/**
 * Считает текущую неудачу и возвращает длину серии вместе с ней: первая
 * неудача даёт 1. Серия протухает после часа без единой ошибки — иначе
 * счётчик копился месяцами и складывал ошибки, разделённые неделями.
 *
 * Инкремент делает Postgres в одном UPDATE: читать-затем-писать нельзя, две
 * параллельные попытки увидели бы одно и то же значение и одна затёрла бы
 * другую.
 */
async function registerLoginFailure(app: FastifyInstance, userId: string): Promise<number> {
  const [row] = await app.db
    .update(users)
    .set({
      failedLoginCount: sql`CASE
        WHEN ${users.lastFailedLoginAt} IS NULL
          OR ${users.lastFailedLoginAt} < now() - interval '1 hour' THEN 1
        ELSE ${users.failedLoginCount} + 1
      END`,
      lastFailedLoginAt: sql`now()`,
    })
    .where(eq(users.id, userId))
    .returning({ failedLoginCount: users.failedLoginCount });
  return row?.failedLoginCount ?? 1;
}

// Mobile-клиенты (Android/iOS) не могут хранить HttpOnly-cookie между запросами,
// поэтому при заголовке X-Client-Type: mobile отдаём refresh-token в теле ответа
// и не ставим cookies. Веб остаётся на cookie-flow без изменений.
//
// Само определение переехало в lib/client-type.ts: теперь по нему различает
// клиентов не только авторизация (см. восстановление единицы измерения в
// routes/deliveries.ts).

function refreshExpiresInSeconds(expiresAt: Date): number {
  return Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
}

/** Ответ «вход и пароли — через единый вход» (режим keycloak). */
const SSO_ONLY = {
  error: 'sso_only',
  message: 'Вход и пароли — через единый вход su10',
} as const;

/** Секунд без действий пользователя во вкладке (заголовок веба); null — не прислан. */
function idleSecondsOf(headers: Record<string, string | string[] | undefined>): number | null {
  const raw = headers[IDLE_SECONDS_HEADER];
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), 365 * 86_400) : null;
}

function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const m = /^Bearer\s+(.+)$/i.exec(authHeader);
  const token = m?.[1]?.trim();
  return token && token.length > 0 ? token : null;
}

export async function authRoutes(rawApp: FastifyInstance): Promise<void> {
  const app = asZod(rawApp);
  // Профиль с объектами наблюдателя. Запрос к user_sites — только для observer.
  const dtoOf = async (u: UserRow) =>
    userToDto(u, u.role === 'observer' ? await siteIdsOfUser(app.db, u.id) : []);
  app.post(
    '/api/v1/auth/register',
    {
      preHandler: createBurstyRateLimit({
        burst: 5,
        burstWindowSec: 900,
        slowWindowSec: 60,
        keyPrefix: 'register',
        noun: 'регистрации',
      }),
      schema: {
        body: RegisterRequestSchema,
        response: {
          200: RegisterResponseSchema,
          400: ErrorResponseSchema,
          409: ErrorResponseSchema,
          410: ErrorResponseSchema,
          429: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      // Самостоятельной регистрации в режиме единого входа нет: людей заводит
      // администратор доступа su10, а пользователей планшета — админ портала.
      if (effectiveMode(ssoConfigOf(app)) === 'keycloak') return reply.code(410).send(SSO_ONLY);
      const { email, password, fullName } = req.body;
      const check = await checkPasswordStrength(password, email);
      if (!check.ok) {
        return reply.code(400).send({
          error: 'weak_password',
          message: 'Password does not meet requirements',
          details: check,
        });
      }
      const [existing] = await app.db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, email))
        .limit(1);
      if (existing) {
        return reply.code(409).send({ error: 'email_taken', message: 'Email already registered' });
      }
      const passwordHash = await hashPassword(password);
      const trimmedFullName = fullName?.trim() || null;
      const [created] = await app.db
        .insert(users)
        .values({
          email,
          passwordHash,
          // Новая регистрация — «Пользователь» (склады, решение владельца 17.12): неактивен,
          // пока админ не включит его и не укажет, чьи материалы ему видны.
          role: 'member',
          isActive: false,
          fullName: trimmedFullName,
        })
        .returning();
      if (!created) throw new Error('Failed to create user');
      await app.db.insert(authEvents).values({
        userId: created.id,
        event: 'user_registered',
        ip: req.ip,
        userAgent: req.headers['user-agent'] ?? null,
      });
      return { ok: true as const, user: userToDto(created, []) };
    },
  );

  // Вход. Ни одного ограничителя, способного отказать ДО проверки пароля:
  // верные логин и пароль пускают всегда. Раньше здесь стояли два таких, и оба
  // били по своим же — burst-лимит с ключом по IP (общий на офисный NAT, где
  // сидят десятки пользователей) и блокировка аккаунта на 30 минут по счётчику,
  // который не сбрасывался неделями. Человек с правильным паролем получал 429
  // или 423 и не понимал, какой из отказов про что.
  //
  // Что осталось против перебора: нарастающая пауза перед ответом на неверный
  // пароль (backoffSleep) и очередь bcrypt-проверок (withVerifySlot), которая
  // задерживает, но никому не отказывает.
  app.post(
    '/api/v1/auth/login',
    {
      schema: {
        body: LoginRequestSchema,
        response: {
          200: LoginResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          410: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { email, password } = req.body;
      const ssoCfg = ssoConfigOf(app);
      // Режим keycloak: офис входит только через su10. Веб — сразу 410, до
      // проверки пароля (форма входа в этом режиме и так уводит на su10).
      // Планшет — после проверки: пароль остаётся у ролей AUTH_PASSWORD_ROLES.
      // X-Client-Type здесь выбирает только формат ответа; защиту даёт роль.
      if (effectiveMode(ssoCfg) === 'keycloak' && !isMobileClient(req)) {
        return reply.code(410).send(SSO_ONLY);
      }
      const [user] = await app.db.select().from(users).where(eq(users.email, email)).limit(1);

      const ok = await withVerifySlot(() => verifyPassword(password, user?.passwordHash ?? null));
      if (!user || !ok) {
        if (user) {
          await app.db.insert(authEvents).values({
            userId: user.id,
            event: 'login_failure',
            ip: req.ip,
            userAgent: req.headers['user-agent'] ?? null,
          });
          await backoffSleep(await registerLoginFailure(app, user.id));
        } else {
          await app.db.insert(authEvents).values({
            emailHash: sha256Hex(email),
            event: 'login_failure',
            ip: req.ip,
            userAgent: req.headers['user-agent'] ?? null,
          });
          // Считать серию не по чему — пользователя нет. Держим паузу как у
          // первой неудачи существующего аккаунта, чтобы мгновенный ответ не
          // выдавал «такого email у нас не заводили».
          await backoffSleep(1);
        }
        return reply
          .code(401)
          .send({ error: 'invalid_credentials', message: 'Invalid email or password' });
      }

      if (!user.isActive) {
        return reply
          .code(401)
          .send({ error: 'account_inactive', message: 'Account is not active' });
      }

      // contractor, monitor и observer — роли только для веб-портала: мобильный
      // клиент их не поддерживает, а мобильный sync для них закрыт. Отклоняем на
      // входе, чтобы web-token такой роли вообще не появлялся у мобильного
      // приложения (список — lib/roles.ts).
      if (isMobileClient(req) && isWebOnlyRole(user.role)) {
        return reply
          .code(403)
          .send({ error: 'web_only_role', message: 'This role is web-only' });
      }

      if (!passwordAllowedForRole(user.role, ssoCfg)) {
        return reply.code(410).send(SSO_ONLY);
      }

      // Успешный вход обнуляет всё, что влияло на паузы: следующая опечатка
      // снова стоит один базовый шаг, а не тридцать секунд. lockedUntil больше
      // никогда не выставляется, но старые значения из БД надо гасить — иначе
      // они останутся висеть в админке навсегда.
      await app.db
        .update(users)
        .set({ failedLoginCount: 0, lastFailedLoginAt: null, lockedUntil: null })
        .where(eq(users.id, user.id));
      // Человек вспомнил пароль сам — гасим его заявку на сброс, иначе тег
      // «Запросил сброс» висел бы в админке, пока кто-то не закроет вручную.
      // По частичному индексу обычно задевает ноль строк.
      await closeOpenResetRequest(app.db, user.id);

      // Возможности клиента пишутся в сессию: по ним объединение машин видит
      // необновлённые планшеты объекта (machine-merge.ts, outdatedTabletSessions).
      // Вход старой сборке не закрываем ни на каком объекте (решение 26.11):
      // обычную машину она оформляет прежним путём, а объединённую сервер
      // защищает при записи приёмки (machine-claim.ts) — выкидывать незачем.
      const capabilityHeader = capabilitiesHeaderOf(req.headers);

      const refresh = await createSessionAndRefresh(
        user.id,
        req.ip,
        req.headers['user-agent'] ?? undefined,
        capabilityHeader,
        { legacyWeb: isLegacyWebRequest(req, isMobileClient(req)) },
      );
      const access = await signAccessToken({
        sub: user.id,
        role: user.role,
        sid: refresh.sessionId,
        aal: 'aal1',
      });

      if (isMobileClient(req)) {
        return {
          accessToken: access,
          expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
          user: await dtoOf(user),
          refreshToken: refresh.token,
          refreshExpiresIn: refreshExpiresInSeconds(refresh.expiresAt),
        };
      }

      reply.setCookie(REFRESH_COOKIE_NAME, refresh.token, refreshCookieOptions());
      reply.setCookie(ACCESS_COOKIE_NAME, access, accessCookieOptions());
      return {
        accessToken: access,
        expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
        user: await dtoOf(user),
      };
    },
  );

  app.post(
    '/api/v1/auth/refresh',
    {
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
      schema: {
        response: {
          200: RefreshResponseSchema,
          401: ErrorResponseSchema,
          // 403 sso_no_access — в su10 отозван доступ к порталу (только SSO-сессии).
          403: ErrorResponseSchema,
          // 429 отдаёт плагин rate-limit. Клиенту важно не спутать его с 401:
          // сессия жива, нужен повтор позже, токены сбрасывать нельзя.
          429: ErrorResponseSchema,
          // 503 sso_unavailable / sso_recheck_pending — временно, без ротации.
          503: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const mobile = isMobileClient(req);
      const presented = mobile
        ? extractBearerToken(req.headers.authorization)
        : req.cookies[REFRESH_COOKIE_NAME];
      if (!presented) {
        return reply.code(401).send({ error: 'no_refresh' });
      }
      const capabilityHeader = capabilitiesHeaderOf(req.headers);
      const ssoCfg = ssoConfigOf(app);
      const idleSec = mobile ? null : idleSecondsOf(req.headers);

      // Фаза А (domain/sso/oidc-session.ts): перепроверка SSO-сессии в Keycloak
      // ДО ротации. Отказ «простой» ничего не поворачивает и не гасит.
      const client = ssoClientOf(app);
      if (client) {
        const phase = await recheckBeforeRotate({
          db: app.db,
          presented,
          idleSec,
          cfg: ssoCfg,
          client,
          log: req.log,
        });
        if (phase === 'idle') return reply.code(401).send({ error: 'sso_idle' });
      }

      // Фаза Б — политика под блокировкой ротации, одна для ротации и replay.
      const result = await rotateRefreshTokenWithPolicy(
        presented,
        req.ip,
        req.headers['user-agent'] ?? undefined,
        capabilityHeader,
        {
          sessionPolicy: ssoSessionPolicy(ssoCfg, { isMobile: mobile, idleSec }),
          legacyWeb: isLegacyWebRequest(req, mobile),
        },
      );
      // Cookie на 401 больше не очищаем: запоздалый ответ старой вкладки стёр бы
      // cookie человека, только что вошедшего во второй вкладке. Мёртвая cookie
      // безвредна — её перезапишет следующий вход; выход очищает её явно.
      if (!result) return reply.code(401).send({ error: 'invalid_refresh' });
      if ('denied' in result) {
        const d = result.denied;
        if (d.kind === 'deny') {
          if (d.retryAfterSec) reply.header('retry-after', String(d.retryAfterSec));
          return reply.code(503).send({ error: d.error });
        }
        if (d.status === 403 && d.logoutIdToken && !mobile) setRefusalIdToken(reply, d.logoutIdToken);
        return reply.code(d.status).send({ error: d.error });
      }
      // Повтор потерянного ответа — не ошибка и не ротация: ни один токен не
      // выпущен, клиент получает ту же замену. В логе видно отдельно от штатных
      // refresh, чтобы всплеск повторов читался как «клиенты не получают ответы»
      // (обычно — тормоза API), а не терялся в общем потоке.
      if (result.replayed) {
        req.log.info(
          { sessionId: result.sessionId, mobile },
          'refresh replay: повтор потерянного ответа, сессия сохранена',
        );
      }

      const [user] = await app.db
        .select({ role: users.role })
        .from(users)
        .where(eq(users.id, result.userId))
        .limit(1);
      if (!user) return reply.code(401).send({ error: 'invalid_refresh' });

      const ttl = result.accessTtlSec ?? env.ACCESS_TOKEN_TTL_SECONDS;
      const access = await signAccessToken(
        {
          sub: result.userId,
          role: user.role,
          sid: result.sessionId,
          aal: 'aal1',
        },
        result.accessTtlSec,
      );

      if (mobile) {
        return {
          accessToken: access,
          expiresIn: ttl,
          refreshToken: result.newToken,
          refreshExpiresIn: refreshExpiresInSeconds(result.expiresAt),
        };
      }

      reply.clearCookie(REFRESH_COOKIE_NAME, legacyRefreshCookieOptions());
      reply.setCookie(REFRESH_COOKIE_NAME, result.newToken, refreshCookieOptions());
      reply.setCookie(ACCESS_COOKIE_NAME, access, accessCookieOptions(result.accessTtlSec));
      return { accessToken: access, expiresIn: ttl };
    },
  );

  // Выход. Маршрут публичный (PUBLIC_PATHS в plugins/auth.ts): повтор после
  // потерянного ответа должен дойти до обработчика, а не получить 401 от
  // глобального гарда — сессия к тому моменту уже погашена. Подделка с чужого
  // сайта отсекается CSRF-гардом (plugins/security.ts).
  //
  // Планшет (X-Client-Type: mobile, Bearer access) — прежнее поведение побайтно:
  // живой access-токен обязателен, сессия гасится по sid.
  //
  // Веб — по refresh-cookie: гасим только сессию, из которой начат выход (её id
  // в теле — sessionId, и он же в sid Bearer, если тот прислан). Иначе 409
  // session_changed: в браузере уже вошёл другой человек, его не трогаем.
  app.post(
    '/api/v1/auth/logout',
    {
      schema: {
        // nullable: планшет шлёт POST без тела (Retrofit, Content-Length: 0), и
        // Fastify отдаёт валидатору null — без этого выход планшета падал в 500.
        body: LogoutRequestSchema.nullable(),
        response: {
          200: LogoutResponseSchema,
          401: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      if (isMobileClient(req)) {
        await app.authenticate(req, reply);
        if (reply.sent) return reply;
        if (req.user) await revokeBySessionId(req.user.sessionId);
        if (req.user) {
          await app.db.insert(authEvents).values({
            userId: req.user.id,
            event: 'logout',
            ip: req.ip,
          });
        }
        return { ok: true };
      }

      const presented = req.cookies[REFRESH_COOKIE_NAME];
      if (!presented) return reply.code(401).send({ error: 'unauthorized' });
      let bearerSid: string | undefined;
      const bearer = extractBearerToken(req.headers.authorization);
      if (bearer) {
        try {
          bearerSid = (await verifyAccessToken(bearer)).sid;
        } catch {
          // Просроченный access не мешает выходу: опознаём по cookie и sessionId.
        }
      }
      const outcome = await logoutWebSession(app.db, {
        refreshToken: presented,
        sessionId: req.body?.sessionId,
        bearerSid,
        everywhere: req.body?.everywhere === true,
        ip: req.ip,
        userAgent: req.headers['user-agent'] ?? undefined,
      });
      if (outcome.kind === 'session_changed') {
        return reply.code(409).send({ error: 'session_changed' });
      }
      if (outcome.kind === 'unknown') return reply.code(401).send({ error: 'unauthorized' });
      reply.clearCookie(REFRESH_COOKIE_NAME, refreshCookieOptions());
      reply.clearCookie(REFRESH_COOKIE_NAME, legacyRefreshCookieOptions());
      reply.clearCookie(ACCESS_COOKIE_NAME, accessCookieOptions());
      return outcome.sso ? { ok: true, endSessionUrl: OIDC_END_SESSION_PATH } : { ok: true };
    },
  );

  app.get(
    '/api/v1/auth/me',
    {
      preHandler: [app.authenticate],
      schema: { response: { 200: UserDtoSchema, 401: ErrorResponseSchema } },
    },
    async (req, reply) => {
      if (!req.user) return reply.code(401).send({ error: 'unauthorized' });
      const [user] = await app.db.select().from(users).where(eq(users.id, req.user.id)).limit(1);
      if (!user) return reply.code(401).send({ error: 'unauthorized' });
      return await dtoOf(user);
    },
  );

  // Личный кабинет: пользователь правит свой профиль. Сейчас доступно
  // только ФИО — email = логин (требует верификации), роль/объект = задача
  // админа. Пустая строка после trim сохраняется как NULL.
  app.patch(
    '/api/v1/auth/me',
    {
      preHandler: [app.authenticate],
      schema: {
        body: UpdateProfileRequestSchema,
        response: { 200: UserDtoSchema, 401: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      if (!req.user) return reply.code(401).send({ error: 'unauthorized' });
      const trimmedName = req.body.fullName?.trim() || null;
      // phone отсутствует в body → не трогаем поле. Пустая строка после
      // trim → null (мобила различает «нет контакта» именно по null,
      // см. PhoneCell в админке).
      const patch: { fullName: string | null; phone?: string | null; updatedAt: Date } = {
        fullName: trimmedName,
        updatedAt: new Date(),
      };
      if (req.body.phone !== undefined) {
        const trimmedPhone = req.body.phone?.trim() ?? '';
        patch.phone = trimmedPhone.length > 0 ? trimmedPhone : null;
      }
      await app.db.update(users).set(patch).where(eq(users.id, req.user.id));
      const [user] = await app.db.select().from(users).where(eq(users.id, req.user.id)).limit(1);
      if (!user) return reply.code(401).send({ error: 'unauthorized' });
      return await dtoOf(user);
    },
  );

  // Личный кабинет: смена пароля. Требуем текущий пароль — защита от
  // случая, когда злоумышленник получил активную сессию: без знания
  // текущего пароля он не сможет «угнать» учётку через смену.
  // Все остальные сессии этого юзера инвалидируются через
  // sessionsInvalidatedAt — middleware authenticate проверит и
  // отклонит старые refresh'и.
  app.post(
    '/api/v1/auth/change-password',
    {
      preHandler: [app.authenticate],
      schema: {
        body: ChangePasswordRequestSchema,
        response: {
          200: UserDtoSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          410: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      if (!req.user) return reply.code(401).send({ error: 'unauthorized' });
      const { currentPassword, newPassword } = req.body;
      const [user] = await app.db.select().from(users).where(eq(users.id, req.user.id)).limit(1);
      if (!user) return reply.code(401).send({ error: 'unauthorized' });
      // Пароль SSO-сессии — в кабинете su10; в режиме keycloak пароль matcheck
      // остаётся только у ролей планшета.
      const [current] = await app.db
        .select({ authMethod: sessions.authMethod })
        .from(sessions)
        .where(eq(sessions.id, req.user.sessionId))
        .limit(1);
      if (current?.authMethod === 'oidc' || !passwordAllowedForRole(user.role, ssoConfigOf(app))) {
        return reply.code(410).send(SSO_ONLY);
      }
      const ok = await verifyPassword(currentPassword, user.passwordHash);
      if (!ok) {
        await app.db.insert(authEvents).values({
          userId: user.id,
          event: 'password_change_failed',
          ip: req.ip,
          userAgent: req.headers['user-agent'] ?? null,
        });
        return reply
          .code(400)
          .send({ error: 'wrong_current_password', message: 'Неверный текущий пароль' });
      }
      const strength = await checkPasswordStrength(newPassword, user.email);
      if (!strength.ok) {
        return reply.code(400).send({
          error: 'weak_password',
          message: 'Новый пароль не отвечает требованиям',
          details: strength,
        });
      }
      const newHash = await hashPassword(newPassword);
      const now = new Date();
      await app.db
        .update(users)
        .set({
          passwordHash: newHash,
          passwordChangedAt: now,
          // Помечаем момент инвалидации: middleware authenticate отклонит
          // все access-токены, ВЫДАННЫЕ ДО этого времени (сравнение по iat,
          // см. plugins/auth.ts). Старый токен текущей сессии тоже протухнет,
          // но фронт прозрачно получит свежий через refresh (его iat > now),
          // поэтому пользователь из текущей вкладки не разлогинивается. Вход
          // новым паролем сразу выдаёт токен с iat > now и работает без
          // 60-секундной задержки (была багом до фикса).
          sessionsInvalidatedAt: now,
          updatedAt: now,
        })
        .where(eq(users.id, user.id));
      // Безопасность: убиваем все ДРУГИЕ сессии пользователя в БД — их
      // access-токены отклонит middleware (session.invalidatedAt), а
      // refresh-токены перестанут обновляться (refresh.ts проверяет тот же
      // флаг). Текущая сессия (req.user.sessionId) остаётся живой, чтобы из
      // активной вкладки пользователя не выбрасывало. Без этого смена пароля
      // не выкидывала бы старые устройства/украденные refresh-сессии.
      await app.db
        .update(sessions)
        .set({ invalidatedAt: now })
        .where(
          and(
            eq(sessions.userId, user.id),
            ne(sessions.id, req.user.sessionId),
            isNull(sessions.invalidatedAt),
          ),
        );
      await app.db.insert(authEvents).values({
        userId: user.id,
        event: 'password_changed',
        ip: req.ip,
        userAgent: req.headers['user-agent'] ?? null,
      });
      const [updated] = await app.db.select().from(users).where(eq(users.id, user.id)).limit(1);
      if (!updated) return reply.code(401).send({ error: 'unauthorized' });
      return await dtoOf(updated);
    },
  );
}
