import fp from 'fastify-plugin';
import helmet from '@fastify/helmet';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import type { FastifyRequest } from 'fastify';
import { loadEnv } from '../lib/env.js';
import { RateLimitError } from '../lib/http-error.js';
import { isMobileClient } from '../lib/client-type.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
/** Маршруты, где учётные данные веба — refresh-cookie (даже при наличии Bearer). */
const COOKIE_CREDENTIAL_ROUTES = new Set(['/api/v1/auth/refresh', '/api/v1/auth/logout']);

function originOf(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/**
 * CSRF-гард для запросов, авторизованных cookie.
 *
 * SameSite=Strict от соседних порталов *.su10.ru не защищает: для браузера это
 * тот же сайт. Поэтому изменяющий запрос, учётные данные которого браузер
 * подставил сам (cookie), должен прийти со своей страницы:
 * `Sec-Fetch-Site: same-origin` либо `Origin` из разрешённых. Нет ни того, ни
 * другого — отказ (все браузеры офиса шлют Sec-Fetch-Site; проверено по
 * sessions.last_seen_ua 26.11).
 *
 * Без проверки проходят запросы, у которых учётные данные в заголовке
 * Authorization: Bearer веба, refresh планшета, machine JWT 1С — их браузер
 * сам не подставит. X-Client-Type устройство не удостоверяет; он лишь значит,
 * что учётные данные запроса — в Authorization, а не в cookie.
 */
export function csrfVerdict(
  req: Pick<FastifyRequest, 'method' | 'headers' | 'authVia'> & { routeOptions?: { url?: string } },
  allowedOrigins: ReadonlySet<string>,
): 'ok' | 'reject' {
  if (SAFE_METHODS.has(req.method)) return 'ok';
  const route = req.routeOptions?.url ?? '';
  const cookieBased =
    req.authVia === 'cookie' ||
    (COOKIE_CREDENTIAL_ROUTES.has(route) && !isMobileClient(req as FastifyRequest));
  if (!cookieBased) return 'ok';
  const site = req.headers['sec-fetch-site'];
  if (typeof site === 'string') return site === 'same-origin' ? 'ok' : 'reject';
  const origin = originOf(typeof req.headers.origin === 'string' ? req.headers.origin : undefined);
  if (origin) return allowedOrigins.has(origin) ? 'ok' : 'reject';
  return 'reject';
}

export function allowedOriginsFromEnv(env: { PUBLIC_BASE_URL?: string; CORS_ORIGIN: string }): Set<string> {
  const out = new Set<string>();
  const add = (v: string | undefined) => {
    const o = originOf(v?.trim());
    if (o) out.add(o);
  };
  add(env.PUBLIC_BASE_URL);
  for (const v of env.CORS_ORIGIN.split(',')) add(v);
  return out;
}

/**
 * Ответ на превышение лимита. Вынесен наружу, чтобы тесты проверяли ровно ту
 * функцию, которую использует боевой плагин, а не свою копию.
 *
 * Плагин бросает возвращённое значение как ошибку, поэтому это должен быть
 * HttpError — иначе errorHandler не увидит статуса и отдаст 500 (так и было
 * до этой правки на всех роутах с config.rateLimit).
 */
export function rateLimitErrorResponse(ctx: { ttl: number }): RateLimitError {
  const retryAfterSec = Math.max(1, Math.ceil(ctx.ttl / 1000));
  return new RateLimitError(`Слишком много запросов. Повторите через ${retryAfterSec} сек.`);
}

export default fp(async (app) => {
  const env = loadEnv();

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        connectSrc: ["'self'"],
        frameSrc: ["'self'", 'blob:', 'https://s3.cloud.ru'],
        frameAncestors: ["'self'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
      },
    },
    strictTransportSecurity:
      env.NODE_ENV === 'production'
        ? { maxAge: 63072000, includeSubDomains: true, preload: true }
        : false,
  });

  await app.register(cors, {
    origin: env.CORS_ORIGIN.split(',').map((s) => s.trim()),
    credentials: true,
  });

  await app.register(cookie, {
    parseOptions: { secure: env.COOKIE_SECURE, sameSite: 'strict' },
  });

  await app.register(rateLimit, {
    global: false,
    redis: app.redis,
    nameSpace: 'matcheck-rl:',
    keyGenerator: (req) => `${req.ip}`,
    skipOnError: true,
    errorResponseBuilder: (_req, ctx) => rateLimitErrorResponse(ctx),
  });

  // CSRF-гард (см. csrfVerdict). preHandler — после глобального onRequest
  // плагина auth, который выставляет req.authVia.
  const allowedOrigins = allowedOriginsFromEnv(env);
  app.addHook('preHandler', async (req, reply) => {
    if (csrfVerdict(req, allowedOrigins) === 'ok') return;
    await req.server.logUnauthorized?.(req, 403, 'csrf_origin', req.user?.id);
    return reply.code(403).send({ error: 'csrf_origin', message: 'Запрос не со страницы портала' });
  });
});
