/**
 * Сквозной сценарий цели: администратор выдаёт Мониторингу права на Приёмки, и
 * они доходят до маршрутов через ВСЕ слои разом.
 *
 * Слоёв четыре, и каждый по отдельности уже покрыт своим набором. Здесь
 * проверяется их стык — то, что раньше и ломалось: право проходило матрицу, но
 * упиралось в read-only-гард; проходило гард, но отсекалось allow-list; или
 * доходило до обработчика, где решала не матрица, а имя роли.
 *
 *   read-only-гард → матрица (хук) → allow-list (authorize) → assertPermission
 *
 * Проверяется и обратное: снятое право закрывает маршрут на первом же слое, а
 * выдача одной ячейки не открывает соседние.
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

/** Приложение со всеми слоями: гард, матрица, настоящий authorize, assertPermission. */
async function buildApp(opts: {
  role: UserRole;
  overrides?: OverrideRow[];
  /** Существует ли запись в БД — от этого зависит ветка upsert. */
  exists?: boolean;
}): Promise<FastifyInstance> {
  process.env.PERMISSIONS_ENFORCE = '1';
  process.env.REDIS_URL = 'redis://127.0.0.1:6399';
  vi.resetModules();
  const { default: permissionsPlugin } = await import('../src/plugins/permissions.js');
  const { assertAnyPermission, assertPermission } = await import('../src/lib/permissions/assert.js');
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

  // Копия боевого authorize вместе с меткой ролей: без неё инвентарь пуст, и
  // тест не проверял бы связку «расширение снимает allow-list».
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

  // Маршруты с боевыми allow-list (см. routes/deliveries.ts, photos.ts).
  instance.post(
    '/api/v1/deliveries',
    { preHandler: [authorize('admin', 'manager', 'inspector_kpp')] as never },
    async (req) => {
      // Как в бою: ветка решается наличием строки в БД, а не наличием input.id.
      await assertPermission(req, 'operations.deliveries', opts.exists ? 'edit' : 'create');
      return { ok: opts.exists ? 'edit' : 'create' };
    },
  );
  instance.patch(
    '/api/v1/deliveries/:id/flags',
    { preHandler: [authorize('admin', 'manager')] as never },
    async () => ({ ok: 'flags' }),
  );
  instance.patch('/api/v1/deliveries/:id/review', async () => ({ ok: 'review' }));
  // Тумблер «Разные получатели по документам»: allow-list и проверка матрицы
  // как в routes/delivery-document-recipients.ts.
  instance.patch(
    '/api/v1/deliveries/:id/recipient-mode',
    { preHandler: [authorize('admin', 'manager')] as never },
    async (req) => {
      await assertPermission(req, 'operations.deliveries', 'edit');
      return { ok: 'recipient-mode' };
    },
  );
  // Окно подбора УПД из ЭДО: чтение для кнопки привязки, allow-list как в
  // routes/delivery-edo.ts.
  instance.get(
    '/api/v1/deliveries/:id/edo-candidates',
    { preHandler: [authorize('admin', 'manager')] as never },
    async () => ({ ok: 'edo-candidates' }),
  );
  // Сохранение карточки документа, в том числе сторон (грузополучатель,
  // покупатель): allow-list как в routes/source-documents.ts.
  instance.patch(
    '/api/v1/source-documents/:id',
    { preHandler: [authorize('admin', 'manager')] as never },
    async () => ({ ok: 'document' }),
  );
  // Решение по копии-дубликату и окно к нему: allow-list как в
  // routes/source-documents.ts. Мониторинг проходит расширением той же ячейки.
  instance.post(
    '/api/v1/source-documents/:id/resolve-duplicate',
    { preHandler: [authorize('admin', 'manager')] as never },
    async () => ({ ok: 'resolve-duplicate' }),
  );
  instance.get(
    '/api/v1/source-documents/:id/duplicate-info',
    { preHandler: [authorize('admin', 'manager')] as never },
    async () => ({ ok: 'duplicate-info' }),
  );
  // Группы приёмок — действие «Проверять», как «Диспетчер»: allow-list
  // admin/manager/monitor, ячейка review.
  instance.post(
    '/api/v1/delivery-groups',
    { preHandler: [authorize('admin', 'manager', 'monitor')] as never },
    async () => ({ ok: 'group-compose' }),
  );
  instance.post(
    '/api/v1/delivery-groups/leave',
    { preHandler: [authorize('admin', 'manager', 'monitor')] as never },
    async () => ({ ok: 'group-leave' }),
  );
  instance.delete(
    '/api/v1/delivery-groups/:id',
    { preHandler: [authorize('admin', 'manager', 'monitor')] as never },
    async () => ({ ok: 'group-dissolve' }),
  );
  instance.get(
    '/api/v1/delivery-groups/:id/members',
    { preHandler: [authorize('admin', 'manager', 'monitor')] as never },
    async () => ({ ok: 'group-members' }),
  );
  // Предпросмотр перемещения: право подтвердить ИЛИ принять (routes/transfers.ts).
  instance.post(
    '/api/v1/transfers/:id/preview',
    { preHandler: [authorize('admin', 'manager', 'inspector_kpp', 'monitor', 'member')] as never },
    async (req) => {
      await assertAnyPermission(req, [
        { page: 'operations.transfers', action: 'review' },
        { page: 'operations.deliveries', action: 'create' },
      ]);
      return { ok: 'preview' };
    },
  );
  instance.post(
    '/api/v1/deliveries/bulk-hard-delete',
    { preHandler: [authorize('admin')] as never },
    async () => ({ ok: 'hard-delete' }),
  );
  // Веб-загрузка кадра — это ДВА маршрута подряд: presign выдаёт id, а байты
  // уходят в /content (отдельного /confirm портал не зовёт, его делает сам
  // эндпоинт). Правило у них разное по классу — dynamic против in-handler, —
  // поэтому проверять надо оба: раньше тест закреплял только первый.
  instance.post(
    '/api/v1/photos/presign',
    { preHandler: [authorize('admin', 'manager', 'inspector_kpp')] as never },
    async (req) => ({ ok: 'presign', stage: (req.body as { stage?: string }).stage ?? 'before' }),
  );
  instance.post(
    '/api/v1/photos/:id/content',
    { preHandler: [authorize('admin', 'manager', 'inspector_kpp')] as never },
    async (req) => {
      // Как в бою: вид операции известен только после findPhoto, поэтому право
      // сверяется в обработчике.
      await assertPermission(req, 'operations.deliveries', 'create');
      return { ok: 'content' };
    },
  );
  instance.post(
    '/api/v1/photos/:id/confirm',
    { preHandler: [authorize('admin', 'manager', 'inspector_kpp')] as never },
    async (req) => {
      await assertPermission(req, 'operations.deliveries', 'create');
      return { ok: 'confirm' };
    },
  );

  await instance.ready();
  return instance;
}

afterEach(async () => {
  await app?.close();
  app = undefined;
  process.env = { ...ORIGINAL_ENV };
});

const post = (i: FastifyInstance, url: string, payload?: unknown) =>
  i.inject({ method: 'POST', url, payload: payload ?? {} });
const patch = (i: FastifyInstance, url: string) => i.inject({ method: 'PATCH', url, payload: {} });
const get = (i: FastifyInstance, url: string) => i.inject({ method: 'GET', url });

/** Права монитора на Приёмки: то, что администратор проставил бы галочками. */
const monitorGranted = (patchRow: Partial<Omit<OverrideRow, 'role' | 'pageId'>>) => [
  row('monitor', 'operations.deliveries', { canView: true, canReview: true, ...patchRow }),
];

describe('предпросмотр перемещения: подтвердить или принять', () => {
  const preview = async (role: UserRole, overrides: OverrideRow[] = []) => {
    app = await buildApp({ role, overrides });
    return (await post(app, '/api/v1/transfers/1/preview')).statusCode;
  };
  const transfers = (canReview: boolean) => row('monitor', 'operations.transfers', { canView: true, canReview });
  const deliveries = (canCreate: boolean) => row('monitor', 'operations.deliveries', { canView: true, canCreate });

  it.each([
    ['только подтверждать', true, false, 200],
    ['только принимать', false, true, 200],
    ['ни того ни другого', false, false, 403],
  ])('%s', async (_, review, create, status) => {
    expect(await preview('monitor', [transfers(review), deliveries(create)])).toBe(status);
  });

  it('по умолчанию открыт «Мониторингу» и инспектору, наблюдателю — нет', async () => {
    expect(await preview('monitor')).toBe(200);
    expect(await preview('inspector_kpp')).toBe(200);
    expect(await preview('observer', [row('observer', 'operations.transfers', { canView: true })])).toBe(403);
  });
});

describe('Мониторинг без выданных прав', () => {
  it('пишет только отметку проверки — как и было', async () => {
    app = await buildApp({ role: 'monitor' });
    expect((await patch(app, '/api/v1/deliveries/1/review')).statusCode).toBe(200);
    expect((await post(app, '/api/v1/deliveries')).statusCode).toBe(403);
    expect((await patch(app, '/api/v1/deliveries/1/flags')).statusCode).toBe(403);
    expect((await post(app, '/api/v1/photos/presign', { operationKind: 'delivery' })).statusCode)
      .toBe(403);
    // Второй маршрут веб-загрузки закрыт на том же первом слое.
    expect((await post(app, '/api/v1/photos/photo-1/content')).statusCode).toBe(403);
    // Окно подбора УПД из ЭДО — часть привязки, без «Редактировать» закрыто.
    expect((await get(app, '/api/v1/deliveries/1/edo-candidates')).statusCode).toBe(403);
    expect((await patch(app, '/api/v1/deliveries/1/recipient-mode')).statusCode).toBe(403);
  });
});

describe('группы приёмок: менеджер, мониторинг и админ — по «Проверять»', () => {
  const groupRoutes = (i: FastifyInstance) => [
    post(i, '/api/v1/delivery-groups'),
    post(i, '/api/v1/delivery-groups/leave'),
    i.inject({ method: 'DELETE', url: '/api/v1/delivery-groups/1' }),
    get(i, '/api/v1/delivery-groups/1/members'),
  ];
  const codes = async (i: FastifyInstance) =>
    (await Promise.all(groupRoutes(i))).map((res) => res.statusCode);

  it('мониторинг на дефолтах собирает и распускает группы через все слои', async () => {
    app = await buildApp({ role: 'monitor' });
    expect(await codes(app)).toEqual([200, 200, 200, 200]);
  });

  it('менеджер на дефолтах — тоже; админу матрица не нужна', async () => {
    app = await buildApp({ role: 'manager' });
    expect(await codes(app)).toEqual([200, 200, 200, 200]);
    await app.close();
    app = await buildApp({
      role: 'admin',
      overrides: [row('admin', 'operations.deliveries', { canReview: false })],
    });
    expect(await codes(app)).toEqual([200, 200, 200, 200]);
  });

  it('снятое «Проверять» закрывает группы мониторингу', async () => {
    app = await buildApp({
      role: 'monitor',
      overrides: [row('monitor', 'operations.deliveries', { canView: true, canReview: false })],
    });
    expect(await codes(app)).toEqual([403, 403, 403, 403]);
  });

  it('инспектору и подрядчику закрыто', async () => {
    app = await buildApp({ role: 'inspector_kpp' });
    expect(await codes(app)).toEqual([403, 403, 403, 403]);
    await app.close();
    app = await buildApp({ role: 'contractor' });
    expect(await codes(app)).toEqual([403, 403, 403, 403]);
  });
});

describe('администратор выдал Мониторингу «Создавать»', () => {
  it('создание приёмки проходит все четыре слоя', async () => {
    app = await buildApp({ role: 'monitor', overrides: monitorGranted({ canCreate: true }) });
    const res = await post(app, '/api/v1/deliveries');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: 'create' });
  });

  it('загрузка фото приёмки тоже открывается — оба маршрута веб-пути', async () => {
    app = await buildApp({ role: 'monitor', overrides: monitorGranted({ canCreate: true }) });
    const presign = await post(app, '/api/v1/photos/presign', { operationKind: 'delivery' });
    expect(presign.statusCode).toBe(200);
    // Без этой проверки право «доезжало» до presign, а байты упирались в 403:
    // у /content другой класс правила и своя сверка после findPhoto.
    expect((await post(app, '/api/v1/photos/photo-1/content')).statusCode).toBe(200);
    expect((await post(app, '/api/v1/photos/photo-1/confirm')).statusCode).toBe(200);
  });

  it('фото 2 Этапа открыто тем же правом, что и 1 Этапа', async () => {
    // Жалоба мониторинга звучала как «нельзя добавить фото на 2 этапе», поэтому
    // закрепляем: этап на решение о доступе не влияет — stage доезжает до
    // обработчика как есть.
    app = await buildApp({ role: 'monitor', overrides: monitorGranted({ canCreate: true }) });
    const res = await post(app, '/api/v1/photos/presign', {
      operationKind: 'delivery',
      stage: 'after',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: 'presign', stage: 'after' });
  });

  it('но правка существующей записи — нет: это другое право', async () => {
    // Хук пустил запрос до обработчика (одна ячейка расширена), а
    // assertPermission после SELECT отказал. Без второй фазы монитор правил бы
    // чужие приёмки по праву «Создавать».
    app = await buildApp({
      role: 'monitor',
      exists: true,
      overrides: monitorGranted({ canCreate: true }),
    });
    const res = await post(app, '/api/v1/deliveries');
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'permission_denied' });
  });

  it('и соседние маршруты той же страницы остаются закрытыми', async () => {
    app = await buildApp({ role: 'monitor', overrides: monitorGranted({ canCreate: true }) });
    expect((await patch(app, '/api/v1/deliveries/1/flags')).statusCode).toBe(403);
  });
});

describe('администратор выдал Мониторингу «Редактировать»', () => {
  it('правка существующей записи и флаги открываются', async () => {
    app = await buildApp({
      role: 'monitor',
      exists: true,
      overrides: monitorGranted({ canEdit: true }),
    });
    expect((await post(app, '/api/v1/deliveries')).statusCode).toBe(200);
    // flags — manager-only маршрут, открывается расширением (expandableBy).
    expect((await patch(app, '/api/v1/deliveries/1/flags')).statusCode).toBe(200);
  });

  it('создание при этом закрыто', async () => {
    app = await buildApp({ role: 'monitor', overrides: monitorGranted({ canEdit: true }) });
    expect((await post(app, '/api/v1/deliveries')).statusCode).toBe(403);
  });

  it('окно подбора УПД из ЭДО открывается тем же правом, что и привязка', async () => {
    // Кнопку «+ УПД из ЭДО» рисует возможность link_source, которую даёт это
    // право. Раньше чтение окна было вне матрицы, allow-list не снимался, и
    // кнопка вела в 403 «Не удалось загрузить УПД из ЭДО».
    app = await buildApp({ role: 'monitor', overrides: monitorGranted({ canEdit: true }) });
    expect((await get(app, '/api/v1/deliveries/1/edo-candidates')).statusCode).toBe(200);
  });

  it('тумблер «Разные получатели» открывается тем же правом', async () => {
    // Раньше монитор видел тумблер серым: роль была зашита и в вебе, и в
    // обработчике, а маршрут не открывался расширением.
    app = await buildApp({ role: 'monitor', overrides: monitorGranted({ canEdit: true }) });
    const res = await patch(app, '/api/v1/deliveries/1/recipient-mode');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: 'recipient-mode' });
  });
});

describe('карточка документа: стороны правят админ и Мониторинг с «Редактировать»', () => {
  const documentsRow = (canEdit: boolean) => [
    row('monitor', 'documents.list', { canView: true, canEdit }),
  ];

  it('выданная ячейка открывает сохранение карточки через все слои', async () => {
    app = await buildApp({ role: 'monitor', overrides: documentsRow(true) });
    const res = await patch(app, '/api/v1/source-documents/1');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: 'document' });
  });

  it('без ячейки — отказ: Мониторинг остаётся только на чтение', async () => {
    app = await buildApp({ role: 'monitor', overrides: documentsRow(false) });
    expect((await patch(app, '/api/v1/source-documents/1')).statusCode).toBe(403);
  });

  it('администратору матрица не нужна', async () => {
    app = await buildApp({ role: 'admin' });
    expect((await patch(app, '/api/v1/source-documents/1')).statusCode).toBe(200);
  });
});

describe('дубликат документа: «разрешить» у Мониторинга с «Редактировать»', () => {
  const documentsRow = (canEdit: boolean) => [
    row('monitor', 'documents.list', { canView: true, canEdit }),
  ];

  it('выданная ячейка открывает и окно, и само решение', async () => {
    app = await buildApp({ role: 'monitor', overrides: documentsRow(true) });
    const info = await get(app, '/api/v1/source-documents/1/duplicate-info');
    expect(info.statusCode).toBe(200);
    expect(info.json()).toMatchObject({ ok: 'duplicate-info' });
    const res = await post(app, '/api/v1/source-documents/1/resolve-duplicate', {
      action: 'keep',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: 'resolve-duplicate' });
  });

  it('без ячейки — отказ на первом слое', async () => {
    app = await buildApp({ role: 'monitor', overrides: documentsRow(false) });
    expect((await get(app, '/api/v1/source-documents/1/duplicate-info')).statusCode).toBe(403);
    expect(
      (await post(app, '/api/v1/source-documents/1/resolve-duplicate', { action: 'keep' }))
        .statusCode,
    ).toBe(403);
  });

  it('инспектору закрыто: документы ему не выдаются', async () => {
    app = await buildApp({ role: 'inspector_kpp' });
    expect(
      (await post(app, '/api/v1/source-documents/1/resolve-duplicate', { action: 'keep' }))
        .statusCode,
    ).toBe(403);
  });
});

describe('границы выдачи', () => {
  it('«Удалять» не открывает удаление навсегда', async () => {
    // bulk-hard-delete admin-only и помечен expandableBy: [] — иначе выдача
    // дала бы монитору больше, чем есть у менеджера.
    app = await buildApp({ role: 'monitor', overrides: monitorGranted({ canDelete: true }) });
    expect((await post(app, '/api/v1/deliveries/bulk-hard-delete')).statusCode).toBe(403);
  });

  it('снятая отметка проверки закрывает её маршрут', async () => {
    app = await buildApp({
      role: 'monitor',
      overrides: [row('monitor', 'operations.deliveries', { canView: true, canReview: false })],
    });
    expect((await patch(app, '/api/v1/deliveries/1/review')).statusCode).toBe(403);
  });

  it('права на Приёмки не открывают Отгрузки', async () => {
    app = await buildApp({ role: 'monitor', overrides: monitorGranted({ canCreate: true }) });
    const res = await post(app, '/api/v1/photos/presign', { operationKind: 'shipment' });
    expect(res.statusCode).toBe(403);
  });

  it('инспектору окно подбора УПД из ЭДО закрыто, хотя «Редактировать» у него базовое', async () => {
    // Расширение снимает allow-list только ролям без скоупа по объекту
    // (UNSCOPED), а у инспектора записи ограничены объектом.
    app = await buildApp({ role: 'inspector_kpp' });
    expect((await get(app, '/api/v1/deliveries/1/edo-candidates')).statusCode).toBe(403);
  });

  it('подрядчику выданная строка не помогает: гард держит его первым слоем', async () => {
    app = await buildApp({
      role: 'contractor',
      overrides: [
        row('contractor', 'operations.deliveries', { canView: true, canCreate: true }),
      ],
    });
    expect((await post(app, '/api/v1/deliveries')).statusCode).toBe(403);
  });
});
