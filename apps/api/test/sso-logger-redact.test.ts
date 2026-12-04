/**
 * Журнал без секретов единого входа (lib/logger.ts, lib/log-path.ts).
 *
 * В строке запроса /api/auth/oidc/callback — одноразовый code и state. Их не
 * должно быть ни в журнале запросов (сериализатор req боевого логгера), ни в
 * unauthorized_access_log, ни в метриках. Токены Keycloak и PKCE verifier в
 * объектах журнала — под redact.
 *
 * Проверяется БОЕВОЙ экземпляр logger: Fastify с loggerInstance сливает свои
 * сериализаторы с нашими, и если бы его req-сериализатор победил, сырой url с
 * code попал бы в «incoming request». Поток логгера подменён на массив строк.
 */
import { vi, afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

vi.hoisted(() => {
  process.env.LOG_LEVEL = 'info';
  process.env.REQUEST_METRICS_ENABLED = '1';
});

import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { symbols as pinoSymbols } from 'pino';
import { logger } from '../src/lib/logger.js';
import { pathForLog } from '../src/lib/log-path.js';
import metricsPlugin from '../src/plugins/metrics.js';
import authPlugin from '../src/plugins/auth.js';
import { ssoRoutes } from '../src/routes/sso.js';
import { parseSsoConfig } from '../src/domain/sso/config.js';
import { loadEnv, type Env } from '../src/lib/env.js';

type LogLine = { msg?: string; route?: string; req?: { url?: string }; [k: string]: unknown };

const CODE = 'SECRETCODE-0a1b2c3d';
const STATE = 'SECRETSTATE-4e5f6a7b';
const SESSION_STATE = 'SESSIONSTATE-8c9d';

const lines: string[] = [];
(logger as unknown as Record<symbol, unknown>)[pinoSymbols.streamSym] = {
  write: (s: string) => {
    lines.push(s);
  },
};

let app: FastifyInstance;
const unauthorizedRows: Array<Record<string, unknown>> = [];

beforeAll(async () => {
  app = Fastify({ loggerInstance: logger }) as unknown as FastifyInstance;
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(cookie);
  await app.register(metricsPlugin);
  // БД — только для журнала отказов: перехватываем вставку в unauthorized_access_log.
  app.decorate('db', {
    insert: () => ({
      values: async (v: Record<string, unknown>) => {
        unauthorizedRows.push(v);
      },
    }),
  } as never);
  app.decorate('redis', { incr: async () => 1, expire: async () => 1 } as never);
  const cfg = parseSsoConfig({ env: { ...loadEnv(), AUTH_MODE: 'password' } as Env });
  app.decorate('sso', { config: () => cfg, client: () => null } as never);
  await app.register(authPlugin);
  await app.register(ssoRoutes);
  app.get('/api/v1/diag', { config: {} }, async () => ({ ok: true }));
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  lines.length = 0;
  unauthorizedRows.length = 0;
});

const query = `?code=${CODE}&state=${STATE}&session_state=${SESSION_STATE}&iss=https%3A%2F%2Fauth.su10.ru%2Frealms%2Fsu10`;

describe('code и state из строки запроса /api/auth/* не попадают в журналы', () => {
  it('callback: журнал запросов и метрики пишут только путь', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/auth/oidc/callback${query}` });
    expect(res.statusCode).toBe(302);
    const all = lines.join('\n');
    // Журнал запросов действительно писался — иначе проверка была бы пустой.
    const incoming = lines.map((l) => JSON.parse(l) as LogLine).find((l) => l.msg === 'incoming request');
    expect(incoming?.req?.url).toBe('/api/auth/oidc/callback');
    const metric = lines.map((l) => JSON.parse(l) as LogLine).find((l) => l.msg === 'req-metric');
    expect(metric?.route).toBe('/api/auth/oidc/callback');
    for (const secret of [CODE, STATE, SESSION_STATE]) expect(all).not.toContain(secret);
  });

  it('несуществующий /api/auth/* (404 → глобальный гард): ни unauthorized_access_log, ни метрика не берут query', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/auth/oidc/nope${query}` });
    expect(res.statusCode).toBe(401);
    expect(unauthorizedRows).toHaveLength(1);
    expect(unauthorizedRows[0]!.path).toBe('/api/auth/oidc/nope');
    const metric = lines.map((l) => JSON.parse(l) as LogLine).find((l) => l.msg === 'req-metric');
    expect(metric?.route).toBe('/api/auth/oidc/nope');
    const all = `${lines.join('\n')}\n${JSON.stringify(unauthorizedRows)}`;
    for (const secret of [CODE, STATE, SESSION_STATE]) expect(all).not.toContain(secret);
  });

  it('прочие пути пишутся с query, как раньше (диагностика не теряется)', async () => {
    await app.inject({ method: 'GET', url: '/api/v1/missing?page=2' });
    expect(unauthorizedRows[0]!.path).toBe('/api/v1/missing?page=2');
    const incoming = lines.map((l) => JSON.parse(l) as LogLine).find((l) => l.msg === 'incoming request');
    expect(incoming?.req?.url).toBe('/api/v1/missing?page=2');
  });

  it('pathForLog: обрезка только у /api/auth/*', () => {
    expect(pathForLog(`/api/auth/oidc/callback${query}`)).toBe('/api/auth/oidc/callback');
    expect(pathForLog('/api/auth/oidc/login')).toBe('/api/auth/oidc/login');
    expect(pathForLog('/api/v1/auth/refresh?x=1')).toBe('/api/v1/auth/refresh?x=1');
  });
});

describe('redact: токены Keycloak и PKCE', () => {
  it('id_token, refresh_token, code_verifier, refreshToken — на верхнем уровне и во вложенном объекте', () => {
    logger.info(
      {
        id_token: 'IDT-top',
        refresh_token: 'RT-top',
        code_verifier: 'CV-top',
        refreshToken: 'RT2-top',
        session_state: 'SS-top',
        access_token: 'AT-top',
        tokens: {
          id_token: 'IDT-nested',
          refresh_token: 'RT-nested',
          refreshToken: 'RT2-nested',
          code_verifier: 'CV-nested',
          access_token: 'AT-nested',
        },
        headers: { authorization: 'Bearer AUTH-h', cookie: '__Host-refresh=COOKIE-h', 'set-cookie': 'SETCOOKIE-h' },
        res: { headers: { 'set-cookie': 'SETCOOKIE-res' } },
      },
      'проверка redact',
    );
    const line = lines.find((l) => l.includes('проверка redact'))!;
    expect(line).toBeDefined();
    for (const secret of [
      'IDT-top',
      'RT-top',
      'CV-top',
      'RT2-top',
      'SS-top',
      'AT-top',
      'IDT-nested',
      'RT-nested',
      'RT2-nested',
      'CV-nested',
      'AT-nested',
      'AUTH-h',
      'COOKIE-h',
      'SETCOOKIE-h',
      'SETCOOKIE-res',
    ]) {
      expect(line).not.toContain(secret);
    }
    expect(line).toContain('[REDACTED]');
  });

  it('поля code и state (коды ошибок) в журнале остаются — их сокрытие испортило бы диагностику', () => {
    logger.info({ code: 'ECONNREFUSED', state: 'unavailable' }, 'диагностика');
    const line = JSON.parse(lines.find((l) => l.includes('диагностика'))!) as Record<string, unknown>;
    expect(line.code).toBe('ECONNREFUSED');
    expect(line.state).toBe('unavailable');
  });
});
