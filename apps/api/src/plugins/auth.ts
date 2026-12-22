import fp from 'fastify-plugin';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { eq, sql } from 'drizzle-orm';
import { verifyAccessToken, type AccessTokenClaims } from '../domain/auth/jwt.js';
import { users, sessions, unauthorizedAccessLog } from '../db/schema.js';
import { ACCESS_COOKIE_NAME } from '../domain/auth/refresh.js';
import {
  resolveServicePrincipal,
  type ServicePrincipal,
} from '../domain/auth/service-accounts.js';
import { clientIpOf } from '../lib/client-ip.js';
import { pathForLog } from '../lib/log-path.js';
import { isMobileClient } from '../lib/client-type.js';
import { loadEnv } from '../lib/env.js';

export type AuthUser = {
  id: string;
  role: 'admin' | 'manager' | 'inspector_kpp' | 'contractor' | 'monitor' | 'observer' | 'member';
  // Привязка к объекту. У inspector_kpp определяет область видимости;
  // читаем из БД на каждом запросе, чтобы смена объекта применялась
  // моментально без перевыпуска токена.
  siteId: string | null;
  // Привязка к подрядчику (id из справочника customer_counterparties).
  // У роли contractor определяет область видимости (свои приёмки/отгрузки/
  // документы по всем объектам). Читаем из БД на каждом запросе — как siteId.
  contractorCustomerId: string | null;
  // Объекты наблюдателя (user_sites). Заполняется только у роли observer, у
  // остальных пусто. Пустой список у наблюдателя — «не видит ничего». Читаем
  // из БД на каждом запросе, как siteId. Скоуп считает lib/site-scope.ts.
  // Необязательное: отсутствие у наблюдателя трактуется как пустой список,
  // то есть безопасно — «не видит ничего».
  siteIds?: string[];
  // Запись МОЛ, чьи материалы видит учётка (0175): у member — МОЛ, у менеджера —
  // «Мои материалы». Читаем из БД на каждом запросе, как siteId. Необязательное:
  // отсутствие = привязки нет.
  responsiblePersonId?: string | null;
  sessionId: string;
};

/**
 * Метка со списком ролей на функции-страже, которую возвращает app.authorize.
 *
 * Symbol, а не обычное поле: страж — обычный preHandler, и случайное совпадение
 * имён с чужим свойством дало бы неверный инвентарь прав.
 */
export const ALLOWED_ROLES = Symbol.for('matcheck.authorize.roles');

export type AuthorizeGuard = ((req: FastifyRequest, reply: FastifyReply) => Promise<void>) & {
  [ALLOWED_ROLES]?: AuthUser['role'][];
};

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthUser;
    /**
     * Машинная учётка внешней системы — только на /api/v1/integration/*.
     * Там req.user не заполняется никогда: машинный канал не получает прав
     * пользователя, а матрица ролей его не судит (plugins/permissions.ts).
     */
    serviceAccount?: ServicePrincipal;
    /**
     * Откуда взят пользовательский токен: заголовок Authorization или cookie
     * (fallback для EventSource, <img>, <iframe>). Запросы по cookie браузер
     * подставляет сам — их изменяющие методы проверяет CSRF-гард
     * (plugins/security.ts).
     */
    authVia?: 'bearer' | 'cookie';
  }
  interface FastifyInstance {
    /** preHandler машинного канала: у учётки должно быть право scope, иначе 403. */
    requireScope: (scope: string) => (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    authenticate: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    authorize: (
      ...roles: AuthUser['role'][]
    ) => (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    /**
     * Запись отказа в unauthorized_access_log. Вынесена наружу, чтобы
     * плагин прав писал свои 403 в тот же журнал: расследование инцидента
     * «пользователь не может работать» должно смотреть в одно место.
     */
    logUnauthorized: (
      req: FastifyRequest,
      statusCode: number,
      errorMessage: string,
      userId?: string,
    ) => Promise<void>;
  }
}

const PUBLIC_PATHS = new Set([
  '/health',
  '/api/v1/auth/login',
  '/api/v1/auth/register',
  '/api/v1/auth/refresh',
  // Выход сам опознаёт сессию (refresh-cookie или Bearer планшета): повтор
  // после потерянного ответа должен дойти до обработчика, а не получить 401
  // здесь — сессия к тому моменту уже погашена (routes/auth.ts).
  '/api/v1/auth/logout',
  // Единый вход su10 — навигации браузера (routes/sso.ts). Пути фиксированы
  // контуром, поэтому живут вне /api/v1/public/.
  '/api/auth/oidc/login',
  '/api/auth/oidc/callback',
  '/api/auth/oidc/end-session',
]);


/**
 * Namespace роутов, открытых без авторизации.
 *
 * Отсутствие `preHandler: app.authenticate` роут публичным НЕ делает: ниже
 * висит глобальный onRequest-хук, который режет всё, чего нет в этом списке.
 * Поэтому каждый публичный вход обязан лежать под этим префиксом — и весь
 * публичный периметр проверяется одним grep по 'api/v1/public'.
 */
const PUBLIC_ROUTE_PREFIX = '/api/v1/public/';

/**
 * Namespace машинного канала внешних систем (docs/fin_auth.md §2).
 *
 * Здесь принимается ТОЛЬКО machine-токен и ТОЛЬКО из заголовка Authorization:
 * пользовательский JWT отвергается (другой audience и тип), cookie не читается —
 * браузер пользователя не должен попадать в машинный канал своей сессией.
 */
export const INTEGRATION_ROUTE_PREFIX = '/api/v1/integration/';

const ONEC_ROUTE_PREFIX = '/api/v1/integration/1c/';

export type AuthPluginOptions = {
  /**
   * Открыт ли канал для шаблона маршрута. По умолчанию — рубильник из env
   * (ONEC_INTEGRATION_ENABLED для /1c/); неизвестный канал закрыт. Параметр —
   * для тестов: loadEnv кэширует значение на весь процесс.
   */
  integrationEnabled?: (routeUrl: string) => boolean;
};

function defaultIntegrationEnabled(routeUrl: string): boolean {
  if (routeUrl.startsWith(ONEC_ROUTE_PREFIX)) return loadEnv().ONEC_INTEGRATION_ENABLED;
  return false;
}

export default fp<AuthPluginOptions>(async (app, opts) => {
  const integrationEnabled = opts.integrationEnabled ?? defaultIntegrationEnabled;
  async function logUnauthorized(
    req: FastifyRequest,
    statusCode: number,
    errorMessage: string,
    userId?: string,
  ) {
    try {
      await app.db.insert(unauthorizedAccessLog).values({
        userId: userId ?? null,
        statusCode,
        method: req.method,
        path: pathForLog(req.url),
        ip: req.ip,
        userAgent: req.headers['user-agent'] ?? null,
        errorMessage,
      });
    } catch (err) {
      app.log.warn({ err }, 'failed to write unauthorized_access_log');
    }
  }

  async function attachUser(req: FastifyRequest): Promise<AuthUser | null> {
    // Основной источник — Authorization: Bearer <jwt>. Fallback на cookie нужен
    // только для клиентов, которые не умеют выставлять заголовок (нативный
    // EventSource, например, для SSE на /api/v1/events).
    const header = req.headers.authorization;
    let token: string | undefined;
    if (header?.startsWith('Bearer ')) {
      token = header.slice(7);
      req.authVia = 'bearer';
    } else {
      const cookieToken = req.cookies[ACCESS_COOKIE_NAME];
      if (cookieToken) {
        token = cookieToken;
        req.authVia = 'cookie';
      }
    }
    if (!token) return null;
    try {
      const claims: AccessTokenClaims = await verifyAccessToken(token);
      const [session] = await app.db
        .select({
          id: sessions.id,
          invalidatedAt: sessions.invalidatedAt,
          userId: sessions.userId,
        })
        .from(sessions)
        .where(eq(sessions.id, claims.sid))
        .limit(1);
      if (!session || session.invalidatedAt) return null;

      const [user] = await app.db
        .select({
          id: users.id,
          role: users.role,
          isActive: users.isActive,
          siteId: users.siteId,
          contractorCustomerId: users.contractorCustomerId,
          responsiblePersonId: users.responsiblePersonId,
          // Подзапрос только для наблюдателя: CASE не вычисляет невыбранную
          // ветку, остальные роли лишнего обращения к user_sites не делают.
          // json_agg, а не array_agg: драйвер разбирает json сам, а uuid[]
          // пришёл бы строкой.
          // Колонки внешней таблицы — с явным именем: drizzle внутри select
          // рендерит колонку users.id как голое "id", и подзапрос нашёл бы его
          // во внешней таблице лишь потому, что в user_sites такой колонки нет.
          siteIds: sql<string[]>`case when users.role = 'observer'
            then (select coalesce(json_agg(us.site_id order by us.site_id), '[]'::json)
                  from user_sites us where us.user_id = users.id)
            else '[]'::json end`,
          sessionsInvalidatedAt: users.sessionsInvalidatedAt,
          passwordChangedAt: users.passwordChangedAt,
        })
        .from(users)
        .where(eq(users.id, claims.sub))
        .limit(1);
      if (!user || !user.isActive) return null;
      // Инвалидация сессий при смене пароля: отклоняем токены, ВЫДАННЫЕ ДО
      // момента sessionsInvalidatedAt. Сравниваем со временем выпуска токена
      // (iat, секунды), а НЕ с «сейчас» — иначе свежий токен, полученный при
      // входе новым паролем, тоже отклонялся бы первые ~60с после смены
      // (баг: «сменил пароль → не могу войти»). Запас 1с — на округление iat
      // вниз до секунды, чтобы вход в ту же секунду, что и смена, не отвергался.
      if (
        user.sessionsInvalidatedAt &&
        claims.iat != null &&
        claims.iat * 1000 < user.sessionsInvalidatedAt.getTime() - 1000
      ) {
        return null;
      }
      return {
        id: user.id,
        role: user.role,
        siteId: user.siteId,
        contractorCustomerId: user.contractorCustomerId,
        siteIds: Array.isArray(user.siteIds) ? user.siteIds : [],
        responsiblePersonId: user.responsiblePersonId,
        sessionId: claims.sid,
      };
    } catch {
      return null;
    }
  }

  app.decorate('logUnauthorized', logUnauthorized);

  app.decorate('authenticate', async (req: FastifyRequest, reply: FastifyReply) => {
    // Глобальный onRequest-хук (ниже) уже прогнал attachUser и проставил
    // req.user — onRequest всегда идёт до preHandler. Без этого выхода каждый
    // маршрут с `preHandler: [app.authenticate]` (их 159) делал ВТОРУЮ пару
    // SELECT'ов (sessions + users) и вторую verifyAccessToken на запрос: БД
    // внешняя, так что это лишний сетевой round-trip на каждый вызов, включая
    // каждую миниатюру фото.
    //
    // Ветку attachUser ниже сохраняем: на публичных путях (PUBLIC_ROUTE_PREFIX,
    // PUBLIC_PATHS, /health) глобальный хук выходит рано и req.user не ставит,
    // а маршрут под этим префиксом всё же может попросить аутентификацию.
    if (req.user) return;
    const user = await attachUser(req);
    if (!user) {
      await logUnauthorized(req, 401, 'invalid_or_missing_token');
      reply.code(401).send({ error: 'unauthorized', message: 'Authentication required' });
      return;
    }
    req.user = user;
  });

  app.decorate('authorize', (...roles: AuthUser['role'][]) => {
    const guard = async (req: FastifyRequest, reply: FastifyReply) => {
      if (!req.user) {
        await logUnauthorized(req, 401, 'missing_user_after_auth');
        reply.code(401).send({ error: 'unauthorized' });
        return;
      }
      // Право на этот маршрут выдано матрицей сверх дефолта роли — allow-list
      // не применяем. Отметку ставит плагин прав, и только для явного
      // расширения: на дефолтных правах маршрут по-прежнему защищён списком
      // ролей, иначе выдача одной ячейки открыла бы и соседние маршруты с
      // более узким доступом.
      if (req.permissionExpanded) return;
      if (!roles.includes(req.user.role)) {
        await logUnauthorized(req, 403, `role_required:${roles.join('|')}`, req.user.id);
        reply.code(403).send({ error: 'forbidden', message: 'Insufficient role' });
        return;
      }
    };
    // Список ролей вешаем на саму функцию-страж: по нему onRoute-хук плагина
    // прав строит рантайм-инвентарь «маршрут → allow-list». Альтернатива —
    // продублировать роли в реестре прав — разъезжалась бы с роутами молча:
    // достаточно поменять authorize у одного роута и забыть про вторую копию.
    (guard as AuthorizeGuard)[ALLOWED_ROLES] = roles;
    return guard;
  });

  app.decorate('requireScope', (scope: string) => {
    return async (req: FastifyRequest, reply: FastifyReply) => {
      if (!req.serviceAccount) {
        await logUnauthorized(req, 401, 'integration_principal_missing');
        reply.code(401).send({ error: 'unauthorized' });
        return;
      }
      if (!req.serviceAccount.scopes.includes(scope)) {
        await logUnauthorized(req, 403, `scope_required:${scope}`);
        reply.code(403).send({ error: 'insufficient_scope', message: `Нужно право ${scope}` });
      }
    };
  });

  app.addHook('onRequest', async (req, reply) => {
    // Машинный канал — до публичного периметра и до пользовательской проверки.
    // Тоже по ШАБЛОНУ роута: сырой url подделывается так же, как у public.
    const routeUrl = req.routeOptions?.url;
    if (routeUrl?.startsWith(INTEGRATION_ROUTE_PREFIX)) {
      if (!integrationEnabled(routeUrl)) {
        reply.code(503).send({ error: 'integration_disabled' });
        return;
      }
      const header = req.headers.authorization;
      const token = header?.startsWith('Bearer ') ? header.slice(7) : null;
      const principal = token
        ? await resolveServicePrincipal(app.db, token, clientIpOf(req))
        : null;
      if (!principal) {
        await logUnauthorized(req, 401, 'integration_auth_required');
        reply.code(401).send({ error: 'unauthorized' });
        return;
      }
      req.serviceAccount = principal;
      return;
    }
    // Матчим ШАБЛОН роута, а не сырой req.url: сырой можно подделать
    // (`/api/v1/public/../sites`), шаблон выдаёт роутер уже после матчинга.
    // На 404 routeOptions.url отсутствует — поведение прежнее, 401.
    // req.user при этом НЕ заполняется: залогиненный пользователь, открывший
    // публичную страницу, не получает на ней скрытых привилегий.
    if (routeUrl?.startsWith(PUBLIC_ROUTE_PREFIX)) {
      return;
    }
    const path = req.url.split('?')[0] ?? '';
    // Выход планшета (Bearer access) идёт через этот гард, как до единого
    // входа: мёртвый токен получает прежний 401 { error: 'unauthorized' }
    // побайтно. Публичным выход сделан только ради веба (refresh-cookie).
    const tabletLogout = path === '/api/v1/auth/logout' && isMobileClient(req);
    if ((PUBLIC_PATHS.has(path) && !tabletLogout) || req.url.startsWith('/health')) {
      return;
    }
    const user = await attachUser(req);
    if (user) {
      req.user = user;
      return;
    }
    await logUnauthorized(req, 401, 'global_auth_required');
    reply.code(401).send({ error: 'unauthorized' });
  });
});
