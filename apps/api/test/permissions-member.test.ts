/**
 * Роль «Пользователь» (member, склады Э4): доступ — только разрешающий список маршрутов
 * (lib/permissions/member-routes.ts) и самообслуживание. Матрица ему ничего не выдаёт.
 *
 * Здесь проверяется противоположное «фича ничего не меняет» наборов permissions-noop и
 * permissions-defaults: у роли нет «до», поэтому доказывается, что закрыто ВСЁ, кроме
 * списка, — при PERMISSIONS_ENFORCE 0 и 1, для любого класса маршрута (в том числе
 * `in-handler`, который у остальных ролей решает обработчик), и даже если в БД вписать
 * этой роли все права матрицы мимо интерфейса.
 *
 * Приложение поднимается настоящим плагином прав, маршруты-заглушки — из инвентаря с
 * боевыми allow-list, как в permissions-observer.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MATRIX,
  MANAGED_ROLES,
  PAGE_ACTIONS,
  PAGE_IDS,
  canExpand,
  type UserRole,
} from '@matcheck/contracts';
import { ROUTE_PERMISSIONS, routeKey } from '../src/lib/permissions/route-map.js';
import { MEMBER_ROUTES } from '../src/lib/permissions/member-routes.js';
import { WEB_ONLY_ROLES } from '../src/lib/roles.js';
import { collectRoutes, isSyntheticMethod, type RouteRow } from './helpers/route-inventory.js';

const ORIGINAL_ENV = { ...process.env };
let app: FastifyInstance | undefined;
let inventory: RouteRow[] = [];

/** Все права матрицы роли member — как если бы их вписали в БД мимо интерфейса. */
const ALL_GRANTED = PAGE_IDS.map((pageId) => ({
  role: 'member',
  pageId,
  canView: true,
  canCreate: true,
  canEdit: true,
  canDelete: true,
  canReview: true,
}));

async function buildApp(
  enforce: '0' | '1',
  overrides: typeof ALL_GRANTED = [],
): Promise<FastifyInstance> {
  process.env.PERMISSIONS_ENFORCE = enforce;
  process.env.REDIS_URL = 'redis://127.0.0.1:6399';
  vi.resetModules();
  const { default: permissionsPlugin } = await import('../src/plugins/permissions.js');
  const { ALLOWED_ROLES } = await import('../src/plugins/auth.js');

  const instance = Fastify({ logger: false });
  instance.setValidatorCompiler(validatorCompiler);
  instance.setSerializerCompiler(serializerCompiler);
  instance.decorate('db', {
    select: () => ({ from: () => Promise.resolve(overrides) }),
  } as never);
  instance.decorate('redis', { publish: async () => 0 } as never);
  instance.decorate('logUnauthorized', (async () => {}) as never);
  instance.decorate('authenticate', (async () => {}) as never);
  instance.decorate('authorize', (...roles: UserRole[]) => {
    const guard = async (
      req: { user?: { role: UserRole }; permissionExpanded?: boolean },
      reply: { code: (c: number) => { send: (b: unknown) => void } },
    ) => {
      if (req.permissionExpanded) return;
      if (!req.user || !roles.includes(req.user.role)) {
        reply.code(403).send({ error: 'forbidden', message: 'Insufficient role' });
      }
    };
    (guard as unknown as Record<symbol, unknown>)[ALLOWED_ROLES] = roles;
    return guard;
  });

  // Как боевой auth-плагин: на публичном периметре пользователя нет.
  const PUBLIC_PREFIXES = ['/api/v1/public/', '/api/v1/share/', '/health'];
  instance.addHook('onRequest', async (req) => {
    if (PUBLIC_PREFIXES.some((p) => req.url.startsWith(p))) return;
    req.user = {
      id: '22222222-2222-2222-2222-222222222222',
      role: 'member',
      siteId: null,
      contractorCustomerId: null,
      responsiblePersonId: '33333333-3333-3333-3333-333333333333',
      sessionId: 'sess',
    };
  });
  instance.setErrorHandler((err, _req, reply) =>
    reply.code((err as { statusCode?: number }).statusCode ?? 500).send({ error: err.name }),
  );

  await instance.register(permissionsPlugin);

  const authorize = (...roles: UserRole[]) =>
    (instance as unknown as { authorize: (...r: UserRole[]) => unknown }).authorize(...roles);

  for (const r of inventory) {
    const method = r.method.toLowerCase() as 'get' | 'post' | 'patch' | 'put' | 'delete';
    if (!['get', 'post', 'patch', 'put', 'delete'].includes(method)) continue;
    const opts = r.roles.length > 0 ? { preHandler: [authorize(...r.roles)] as never } : {};
    instance[method](r.url, opts, async () => ({ ok: true }));
  }

  await instance.ready();
  return instance;
}

function urlOf(pattern: string): string {
  return pattern.replace(/:[A-Za-z]+/g, 'x');
}

async function call(instance: FastifyInstance, method: string, pattern: string) {
  return instance.inject({
    method: method.toUpperCase() as 'GET',
    url: urlOf(pattern),
    payload: method.toUpperCase() === 'GET' ? undefined : {},
  });
}

const isSelf = (r: RouteRow) =>
  ROUTE_PERMISSIONS.get(routeKey(r.method, r.url))?.matrixOnly?.mode === 'allow';
const isMemberRoute = (r: RouteRow) => MEMBER_ROUTES.has(`${r.method.toUpperCase()} ${r.url}`);

beforeAll(async () => {
  inventory = (await collectRoutes()).filter((x) => !isSyntheticMethod(x.method));
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  process.env = { ...ORIGINAL_ENV };
});

describe('«Пользователь» вне матрицы', () => {
  it('в дефолте ни одного права и выдать нельзя ни одного', () => {
    expect(MANAGED_ROLES).toContain('member');
    const granted: string[] = [];
    const grantable: string[] = [];
    for (const page of PAGE_IDS) {
      for (const action of PAGE_ACTIONS) {
        if (DEFAULT_MATRIX.member[page][action]) granted.push(`${page}:${action}`);
        if (canExpand('member', page, action)) grantable.push(`${page}:${action}`);
      }
    }
    expect(granted).toEqual([]);
    expect(grantable).toEqual([]);
  });

  it('web-only: планшетный вход ему не выдаётся', () => {
    expect(WEB_ONLY_ROLES).toContain('member');
  });

  it('каждый маршрут списка существует в инвентаре (опечатка открыла бы пустоту)', () => {
    const known = new Set(inventory.map((r) => `${r.method.toUpperCase()} ${r.url}`));
    expect([...MEMBER_ROUTES].filter((k) => !known.has(k))).toEqual([]);
  });
});

describe.each(['0', '1'] as const)('PERMISSIONS_ENFORCE=%s', (enforce) => {
  it('всё вне списка и самообслуживания — 403, любой класс маршрута', async () => {
    app = await buildApp(enforce);
    const open: string[] = [];
    for (const r of inventory) {
      if (isSelf(r) || isMemberRoute(r)) continue;
      const res = await call(app, r.method, r.url);
      if (res.statusCode !== 403) open.push(`${r.method} ${r.url} → ${res.statusCode}`);
    }
    expect(open, 'Пользователю открыт маршрут вне разрешающего списка').toEqual([]);
  });

  it('все права матрицы, вписанные в БД, ничего не открывают', async () => {
    app = await buildApp(enforce, ALL_GRANTED);
    const open: string[] = [];
    for (const r of inventory) {
      if (isSelf(r) || isMemberRoute(r)) continue;
      const res = await call(app, r.method, r.url);
      if (res.statusCode !== 403) open.push(`${r.method} ${r.url} → ${res.statusCode}`);
    }
    expect(open).toEqual([]);
  });

  it('каждый маршрут списка открыт (и проходит allow-list маршрута)', async () => {
    app = await buildApp(enforce);
    const closed: string[] = [];
    for (const r of inventory.filter(isMemberRoute)) {
      const res = await call(app, r.method, r.url);
      if (res.statusCode === 403) closed.push(`${r.method} ${r.url}`);
    }
    expect(closed).toEqual([]);
    expect(inventory.filter(isMemberRoute).length).toBe(MEMBER_ROUTES.size);
  });

  it('самообслуживание открыто: вход, выход, профиль, смена пароля, свои права', async () => {
    app = await buildApp(enforce);
    const closed: string[] = [];
    for (const r of inventory.filter(isSelf)) {
      const res = await call(app, r.method, r.url);
      if (res.statusCode === 403) closed.push(`${r.method} ${r.url}`);
    }
    expect(closed).toEqual([]);
    expect(inventory.filter(isSelf).map((r) => `${r.method} ${r.url}`)).toEqual(
      expect.arrayContaining(['GET /api/v1/auth/me', 'GET /api/v1/me/permissions']),
    );
  });

  it('планшетная синхронизация и поток событий закрыты', async () => {
    app = await buildApp(enforce);
    for (const [m, u] of [
      ['GET', '/api/v1/sync'],
      ['GET', '/api/v1/events'],
    ] as const) {
      if (!inventory.some((r) => r.method === m && r.url === u)) continue;
      expect((await call(app, m, u)).statusCode, `${m} ${u}`).toBe(403);
    }
  });
});
