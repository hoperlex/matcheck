/**
 * Метки «доп. услуга / материал» и ② «Проверено» при включённой матрице прав
 * (план temp/upd-additional-expenses, ред. 3, B2).
 *
 * Дыра, которую закрывает `expandableBy: UNSCOPED` у этих маршрутов: выданное инспектору КПП
 * «Проверять» (расширение «по умолчанию всем») снимало бы allow-list маршрута, а сверки объекта
 * приёмки в `writeMarks` и `verifyDelivery` нет — он правил бы метки и ставил ② на приёмках любых
 * объектов. Теперь расширение открывает эти маршруты только ролям без скоупа строк
 * (monitor, observer); admin, manager и monitor на дефолтах работают как раньше.
 *
 * Маршруты здесь — те же шаблоны и тот же allow-list (admin, manager, monitor), что в боевых
 * routes/delivery-dispatcher.ts и routes/delivery-edo-expenses.ts; реестр прав — настоящий.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UserRole } from '@matcheck/contracts';

type OverrideRow = {
  role: string;
  pageId: string;
  canView: boolean;
  canCreate: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canReview: boolean;
};

const ORIGINAL_ENV = { ...process.env };
let app: FastifyInstance | undefined;

const row = (
  role: string,
  pageId: string,
  patch: Partial<Omit<OverrideRow, 'role' | 'pageId'>>,
): OverrideRow => ({
  role,
  pageId,
  canView: patch.canView ?? false,
  canCreate: patch.canCreate ?? false,
  canEdit: patch.canEdit ?? false,
  canDelete: patch.canDelete ?? false,
  canReview: patch.canReview ?? false,
});

async function buildApp(opts: { role: UserRole; overrides?: OverrideRow[] }): Promise<FastifyInstance> {
  process.env.PERMISSIONS_ENFORCE = '1';
  process.env.REDIS_URL = 'redis://127.0.0.1:6399';
  vi.resetModules();
  const { default: permissionsPlugin } = await import('../src/plugins/permissions.js');
  const { ALLOWED_ROLES } = await import('../src/plugins/auth.js');

  const instance = Fastify({ logger: false });
  instance.setValidatorCompiler(validatorCompiler);
  instance.setSerializerCompiler(serializerCompiler);
  instance.decorate('db', {
    select: () => ({ from: () => Promise.resolve(opts.overrides ?? []) }),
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
  instance.addHook('onRequest', async (req) => {
    req.user = {
      id: '11111111-1111-1111-1111-111111111111',
      role: opts.role,
      siteId: null,
      contractorCustomerId: null,
      sessionId: 'sess',
    };
  });
  instance.setErrorHandler((err, _req, reply) => {
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    return reply.code(status).send({ error: err.name, message: err.message });
  });
  await instance.register(permissionsPlugin);

  const authorize = (...roles: UserRole[]) =>
    (instance as unknown as { authorize: (...r: UserRole[]) => unknown }).authorize(...roles);
  const preHandler = [authorize('admin', 'manager', 'monitor')] as never;
  instance.get('/api/v1/deliveries/:id/dispatcher', { preHandler }, async () => ({ ok: 'state' }));
  instance.post('/api/v1/deliveries/:id/dispatcher-verify', { preHandler }, async () => ({ ok: 'verify' }));
  instance.delete('/api/v1/deliveries/:id/dispatcher-verify', { preHandler }, async () => ({ ok: 'revoke' }));
  instance.put(
    '/api/v1/deliveries/:id/edo-matches/:matchId/items/:key/expense',
    { preHandler },
    async () => ({ ok: 'mark' }),
  );
  instance.put(
    '/api/v1/deliveries/:id/edo-matches/:matchId/expense-all',
    { preHandler },
    async () => ({ ok: 'mark-all' }),
  );
  await instance.ready();
  return instance;
}

afterEach(async () => {
  await app?.close();
  app = undefined;
  process.env = { ...ORIGINAL_ENV };
});

/** Все пять маршрутов: состояние ②, поставить ②, снять ②, метка строки, метка всей УПД. */
const codes = async (i: FastifyInstance) =>
  (
    await Promise.all([
      i.inject({ method: 'GET', url: '/api/v1/deliveries/1/dispatcher' }),
      i.inject({ method: 'POST', url: '/api/v1/deliveries/1/dispatcher-verify', payload: {} }),
      i.inject({ method: 'DELETE', url: '/api/v1/deliveries/1/dispatcher-verify' }),
      i.inject({
        method: 'PUT',
        url: '/api/v1/deliveries/1/edo-matches/2/items/p0/expense',
        payload: {},
      }),
      i.inject({ method: 'PUT', url: '/api/v1/deliveries/1/edo-matches/2/expense-all', payload: {} }),
    ])
  ).map((res) => res.statusCode);

const OK = [200, 200, 200, 200, 200];
const DENIED = [403, 403, 403, 403, 403];

describe('реестр: расширение этих маршрутов — только ролям без скоупа строк', () => {
  it('expandableBy = monitor и observer у меток и ②', async () => {
    const { ROUTE_PERMISSIONS } = await import('../src/lib/permissions/route-map.js');
    const keys = [
      'GET /api/v1/deliveries/:id/dispatcher',
      'POST /api/v1/deliveries/:id/dispatcher-verify',
      'DELETE /api/v1/deliveries/:id/dispatcher-verify',
      'PUT /api/v1/deliveries/:id/edo-matches/:matchId/items/:key/expense',
      'PUT /api/v1/deliveries/:id/edo-matches/:matchId/expense-all',
    ];
    for (const key of keys) {
      const rule = ROUTE_PERMISSIONS.get(key);
      expect(rule, key).toMatchObject({ page: 'operations.deliveries', action: 'review' });
      expect(rule!.expandableBy, key).toEqual(['monitor', 'observer']);
    }
  });
});

describe('матрица включена: «Проверять» на метках и ②', () => {
  it('инспектор КПП с выданным «Проверять» — 403 на метках и ② (allow-list не снимается)', async () => {
    app = await buildApp({
      role: 'inspector_kpp',
      overrides: [row('inspector_kpp', 'operations.deliveries', { canView: true, canReview: true })],
    });
    expect(await codes(app)).toEqual(DENIED);
  });

  it('инспектор КПП без выданных прав — 403', async () => {
    app = await buildApp({ role: 'inspector_kpp' });
    expect(await codes(app)).toEqual(DENIED);
  });

  it('монитор на дефолтах — метки и ② работают', async () => {
    app = await buildApp({ role: 'monitor' });
    expect(await codes(app)).toEqual(OK);
  });

  it('монитор: снятое «Проверять» закрывает метки и ②', async () => {
    app = await buildApp({
      role: 'monitor',
      overrides: [row('monitor', 'operations.deliveries', { canView: true, canReview: false })],
    });
    expect(await codes(app)).toEqual(DENIED);
  });

  it('менеджер с выданным «Проверять» — проходит, как и на дефолтах; без него — 403', async () => {
    app = await buildApp({ role: 'manager' });
    expect(await codes(app)).toEqual(OK);
    await app.close();
    app = await buildApp({
      role: 'manager',
      overrides: [row('manager', 'operations.deliveries', { canView: true, canReview: true })],
    });
    expect(await codes(app)).toEqual(OK);
    await app.close();
    app = await buildApp({
      role: 'manager',
      overrides: [row('manager', 'operations.deliveries', { canView: true, canReview: false })],
    });
    expect(await codes(app)).toEqual(DENIED);
  });

  it('админ — как был, матрица ему не мешает', async () => {
    app = await buildApp({ role: 'admin' });
    expect(await codes(app)).toEqual(OK);
    await app.close();
    app = await buildApp({
      role: 'admin',
      overrides: [row('admin', 'operations.deliveries', { canReview: false })],
    });
    expect(await codes(app)).toEqual(OK);
  });

  it('подрядчик — 403', async () => {
    app = await buildApp({ role: 'contractor' });
    expect(await codes(app)).toEqual(DENIED);
  });
});
