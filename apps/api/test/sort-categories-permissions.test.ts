/**
 * «Категории материалов» (справочник sort_categories) не выдаются никому, даже строкой, записанной в БД в
 * обход матрицы. Общий перебор permissions-grant-revoke эту страницу пропускает
 * (она в NEVER_GRANTABLE), поэтому проверка — отдельная, на настоящем плагине
 * прав и с тем же allow-list маршрутов, что в бою.
 *
 * Служебные маршруты RD (`always`, matrixOnly: NO) страницы в матрице не имеют: их открывает
 * только authorize('admin', 'manager') (решение владельца 03.12), а галочка любой другой
 * страницы их не открывает прочим ролям. «Группы (бета)» — `POST /api/v1/sorting/run` — только
 * authorize('admin') (решение владельца В4, 08.12.2026): manager получает 403, как и прочие.
 *
 * Контроль: та же принудительная строка для расширяемой страницы (почта)
 * маршрут ОТКРЫВАЕТ — значит 403 ниже даёт именно запрет страницы, а не
 * сломанный стенд.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PageId, UserRole } from '@matcheck/contracts';

const ORIGINAL_ENV = { ...process.env };
let app: FastifyInstance | undefined;

type Row = {
  role: string;
  pageId: string;
  canView: boolean;
  canCreate: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canReview: boolean;
  canReparse: boolean;
};

const forced = (page: PageId, role: UserRole = 'manager'): Row => ({
  role,
  pageId: page,
  canView: true,
  canCreate: true,
  canEdit: true,
  canDelete: true,
  canReview: false,
  canReparse: false,
});

const SORT_CATEGORY_ROUTES: [string, string][] = [
  ['GET', '/api/v1/admin/sort-categories'],
  ['POST', '/api/v1/admin/sort-categories'],
  ['PATCH', '/api/v1/admin/sort-categories/:id'],
];

const RD_ROUTES: [string, string][] = [
  ['GET', '/api/v1/admin/rd/source-documents/:id/runs'],
  ['POST', '/api/v1/admin/rd/source-documents/:id/draft'],
  ['GET', '/api/v1/admin/rd/runs/:id'],
  ['GET', '/api/v1/admin/rd/runs/:id/result'],
  ['POST', '/api/v1/admin/rd/runs/:id/send'],
  ['POST', '/api/v1/admin/rd/runs/:id/cancel'],
  ['POST', '/api/v1/admin/rd/runs/:id/extract'],
];

/** «Группы (бета)» и «Повторить» автокатегоризацию — только admin. */
const ADMIN_ONLY_ROUTES: [string, string][] = [
  ['POST', '/api/v1/sorting/run'],
  ['POST', '/api/v1/deliveries/:id/edo-matches/:matchId/categorization/retry'],
];

const ROUTES = [...SORT_CATEGORY_ROUTES, ...RD_ROUTES, ...ADMIN_ONLY_ROUTES];

async function buildApp(overrides: Row[], role: UserRole = 'manager'): Promise<FastifyInstance> {
  process.env.PERMISSIONS_ENFORCE = '1';
  process.env.REDIS_URL = 'redis://127.0.0.1:6399';
  vi.resetModules();
  const { default: permissionsPlugin } = await import('../src/plugins/permissions.js');
  const { ALLOWED_ROLES } = await import('../src/plugins/auth.js');

  const instance = Fastify({ logger: false });
  instance.setValidatorCompiler(validatorCompiler);
  instance.setSerializerCompiler(serializerCompiler);
  instance.decorate('db', { select: () => ({ from: () => Promise.resolve(overrides) }) } as never);
  instance.decorate('redis', { publish: async () => 0 } as never);
  instance.decorate('logUnauthorized', (async () => {}) as never);
  instance.decorate('authenticate', (async () => {}) as never);
  // Тот же страж, что в plugins/auth.ts: явное расширение матрицы обходит allow-list.
  instance.decorate('authorize', (...roles: UserRole[]) => {
    const guard = async (
      req: { user?: { role: UserRole }; permissionExpanded?: boolean },
      reply: { code: (c: number) => { send: (b: unknown) => void } },
    ) => {
      if (req.permissionExpanded) return;
      if (!req.user || !roles.includes(req.user.role)) reply.code(403).send({ error: 'forbidden' });
    };
    (guard as unknown as Record<symbol, unknown>)[ALLOWED_ROLES] = roles;
    return guard;
  });
  instance.addHook('onRequest', async (req) => {
    req.user = {
      id: '11111111-1111-1111-1111-111111111111',
      role,
      siteId: null,
      contractorCustomerId: null,
      sessionId: 'sess',
    };
  });
  await instance.register(permissionsPlugin);
  const authorize = (instance as unknown as { authorize: (...r: UserRole[]) => unknown }).authorize;
  for (const [method, url] of [
    ...ROUTES,
    ['GET', '/api/v1/admin/mail-accounts'] as [string, string],
  ]) {
    instance.route({
      method: method as 'GET',
      url,
      // Как в бою: окно RD — admin и manager; сортировка, «Повторить», справочник и почта — admin.
      preHandler: [
        RD_ROUTES.some(([m, u]) => m === method && u === url)
          ? authorize('admin', 'manager')
          : authorize('admin'),
      ] as never,
      handler: async () => ({ ok: true }),
    });
  }
  await instance.ready();
  return instance;
}

afterEach(async () => {
  await app?.close();
  app = undefined;
  process.env = { ...ORIGINAL_ENV };
});

const ID = '00000000-0000-4000-8000-000000000001';

describe('Категории сортировки не выдаются менеджеру даже строкой в БД', () => {
  it('контроль: та же строка для почты открывает маршрут', async () => {
    app = await buildApp([forced('admin.mail_accounts')]);
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/mail-accounts' });
    expect(res.statusCode).toBe(200);
  });

  it.each(SORT_CATEGORY_ROUTES)(
    '%s %s — 403 при принудительном view/create/edit/delete',
    async (method, url) => {
      app = await buildApp([forced('admin.sort_categories')]);
      const res = await app.inject({
        method: method as 'GET',
        url: url.replace(':id', ID),
        payload: method === 'GET' ? undefined : {},
      });
      expect(res.statusCode).toBe(403);
    },
  );
});

describe('служебные маршруты RD закрыты всем, кроме admin и manager', () => {
  it.each(RD_ROUTES)(
    '%s %s — monitor 403 даже при выданных документах и категориях сортировки',
    async (method, url) => {
      app = await buildApp(
        [forced('admin.sort_categories', 'monitor'), forced('documents.list', 'monitor')],
        'monitor',
      );
      const res = await app.inject({
        method: method as 'GET',
        url: url.replace(':id', ID),
        payload: method === 'GET' ? undefined : {},
      });
      expect(res.statusCode).toBe(403);
    },
  );

  it.each(RD_ROUTES)('%s %s — manager проходит (окно RD открыто manager)', async (method, url) => {
    app = await buildApp([], 'manager');
    const res = await app.inject({
      method: method as 'GET',
      url: url.replace(':id', ID),
      payload: method === 'GET' ? undefined : {},
    });
    expect(res.statusCode).toBe(200);
  });
});

describe('«Группы (бета)» и «Повторить» категории УПД — только admin', () => {
  it.each(ADMIN_ONLY_ROUTES)(
    '%s %s — manager 403, в том числе при выданных документах и категориях сортировки',
    async (method, url) => {
      app = await buildApp(
        [
          forced('admin.sort_categories'),
          forced('documents.list'),
          forced('operations.deliveries'),
        ],
        'manager',
      );
      const res = await app.inject({
        method: method as 'GET',
        url: url.replace(':id', ID).replace(':matchId', ID),
        payload: method === 'GET' ? undefined : {},
      });
      expect(res.statusCode).toBe(403);
    },
  );

  it.each(ADMIN_ONLY_ROUTES)('%s %s — monitor 403', async (method, url) => {
    app = await buildApp([forced('documents.list', 'monitor')], 'monitor');
    const res = await app.inject({
      method: method as 'GET',
      url: url.replace(':id', ID).replace(':matchId', ID),
      payload: method === 'GET' ? undefined : {},
    });
    expect(res.statusCode).toBe(403);
  });

  it.each(ADMIN_ONLY_ROUTES)('%s %s — admin проходит', async (method, url) => {
    app = await buildApp([], 'admin');
    const res = await app.inject({
      method: method as 'GET',
      url: url.replace(':id', ID).replace(':matchId', ID),
      payload: method === 'GET' ? undefined : {},
    });
    expect(res.statusCode).toBe(200);
  });
});
