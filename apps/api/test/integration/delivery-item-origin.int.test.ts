/**
 * Происхождение позиций приёмки и владение связями с документами.
 *
 * Зачем интеграционные: всё проверяемое живёт в SQL и в порядке операций внутри
 * транзакции — деструктивный upsert (DELETE + INSERT позиций), дедупликация при
 * привязке, сохранение атрибуции при отвязке. На моках это не воспроизводится:
 * там нет ни FK, ни реального переписывания строк.
 *
 * Запуск: см. шапку foreign-site.int.test.ts (тот же TEST_DATABASE_URL).
 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import Fastify, { type FastifyInstance } from 'fastify';
import { drizzle } from 'drizzle-orm/postgres-js';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { deliveryRoutes } from '../../src/routes/deliveries.js';
import {
  deliveries,
  deliveryItems,
  deliverySources,
  sessions,
  sites,
  sourceDocumentItems,
  sourceDocuments,
  statuses,
  users,
} from '../../src/db/schema.js';
import type { AuthUser } from '../../src/plugins/auth.js';
import {
  relinkDeliveryItems,
  RelinkRefusedError,
  type RelinkInput,
} from '../../src/domain/operations/relink-delivery-items.js';

// Восстановление единицы измерения проверяется здесь же: инфраструктура та же,
// а на тесты происхождения флаг не влияет — они не шлют X-Client-Type, и режим
// для них остаётся 'off'.
//
// vi.hoisted, а не обычное присваивание: loadEnv кеширует разбор окружения при
// ПЕРВОМ обращении, а его делают модули верхнего уровня (db/client, s3.signer и
// другие) прямо во время импорта — то есть раньше тела файла.
vi.hoisted(() => {
  process.env.UNIT_FROM_DOCUMENT = 'on';
});

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

suite('происхождение позиций приёмки (реальный PostgreSQL)', () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;
  let currentUser: AuthUser;

  const siteId = randomUUID();
  const managerId = randomUUID();
  const sessionId = randomUUID();

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 4 });
    const db = drizzle(sql, {
      schema: {
        deliveries,
        deliveryItems,
        deliverySources,
        sessions,
        sites,
        sourceDocuments,
        sourceDocumentItems,
        statuses,
        users,
      },
    });

    app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorate('db', db as never);
    app.decorate('authenticate', async (req: { user?: AuthUser }) => {
      req.user = currentUser;
    });
    app.decorate(
      'authorize',
      (...roles: AuthUser['role'][]) =>
        async (
          req: { user?: AuthUser },
          reply: { code: (c: number) => { send: (b: unknown) => void } },
        ) => {
          if (!req.user || !roles.includes(req.user.role)) {
            reply.code(403).send({ error: 'forbidden' });
          }
        },
    );
    await app.register(deliveryRoutes);
    await app.ready();

    await sql`INSERT INTO sites (id, code, name) VALUES (${siteId}, ${'IOR'}, 'Integration origin')
      ON CONFLICT DO NOTHING`;
    await sql`INSERT INTO users (id, email, password_hash, role, site_id)
      VALUES (${managerId}, ${`ior-${managerId}@test`}, 'x', 'manager', ${siteId})
      ON CONFLICT DO NOTHING`;

    // На created_by_session_id висит FK, поэтому сессия должна существовать —
    // в бою её создаёт plugins/auth.ts на каждом запросе.
    await sql`INSERT INTO sessions (id, user_id) VALUES (${sessionId}, ${managerId})
      ON CONFLICT DO NOTHING`;

    currentUser = {
      id: managerId,
      role: 'manager',
      siteId: null,
      contractorCustomerId: null,
      sessionId,
    };
  });

  afterAll(async () => {
    await app?.close();
    if (!sql) return;
    // delivery_items.source_document_id — RESTRICT, поэтому приёмки удаляем
    // раньше документов; иначе чистка упадёт на FK.
    await sql`DELETE FROM deliveries WHERE site_id = ${siteId}`;
    await sql`DELETE FROM sessions WHERE user_id = ${managerId}`;
    await sql`DELETE FROM source_documents WHERE site_id = ${siteId}`;
    await sql`DELETE FROM users WHERE id = ${managerId}`;
    await sql`DELETE FROM sites WHERE id = ${siteId}`;
    await sql.end({ timeout: 5 });
  });

  /** УПД с позициями. Возвращает id документа и id его строк по порядку. */
  async function makeUpd(
    docNumber: string,
    items: Array<{ name: string; qty: string; unit?: string }>,
  ): Promise<{ id: string; itemIds: string[] }> {
    const id = randomUUID();
    await sql`
      INSERT INTO source_documents (id, kind, direction, status, origin, site_id, doc_number, doc_date, total_sum, parsed_at)
      VALUES (${id}, 'upd', 'inbound', 'parsed', 'manual_pdf', ${siteId}, ${docNumber}, now(), '100.00', now())`;
    const itemIds: string[] = [];
    for (const [idx, it] of items.entries()) {
      const itemId = randomUUID();
      itemIds.push(itemId);
      await sql`
        INSERT INTO source_document_items (id, source_document_id, name_raw, qty, unit, line_no)
        VALUES (${itemId}, ${id}, ${it.name}, ${it.qty}, ${it.unit ?? 'шт'}, ${idx + 1})`;
    }
    return { id, itemIds };
  }

  /** Проставляет документу снимок сверки — как его пишет валидатор при разборе. */
  async function setValidation(
    docId: string,
    v: {
      hasMismatch: boolean;
      checks?: unknown[];
      warnings?: unknown[];
      itemsCountActual?: number;
    },
  ) {
    const checks = [...(v.checks ?? [])];
    if (v.itemsCountActual !== undefined) {
      checks.push({
        name: 'items_count',
        scope: 'document',
        expected: v.itemsCountActual,
        actual: v.itemsCountActual,
        diff: 0,
        tolerance: 0,
        ok: true,
      });
    }
    const payload = {
      hasMismatch: v.hasMismatch,
      checkedAt: new Date().toISOString(),
      checks,
      ...(v.warnings ? { warnings: v.warnings } : {}),
    };
    await sql`UPDATE source_documents SET validation = ${JSON.stringify(payload)}::jsonb WHERE id = ${docId}`;
  }

  const failedRowCheck = (row: number) => ({
    name: 'row_qty_price',
    scope: { row },
    expected: 42941.57,
    actual: 6438.78,
    diff: 36502.79,
    tolerance: 42.94,
    ok: false,
  });

  const upsert = (body: Record<string, unknown>, headers?: Record<string, string>) =>
    app.inject({ method: 'POST', url: '/api/v1/deliveries', payload: body, headers });

  /** Запрос «как с планшета»: заголовок ставит AuthHeaderInterceptor. */
  const upsertFromTablet = (body: Record<string, unknown>) =>
    upsert(body, { 'x-client-type': 'mobile' });

  const link = (deliveryId: string, sourceDocumentId: string) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/deliveries/${deliveryId}/link-source`,
      payload: { sourceDocumentId },
    });

  const unlink = (deliveryId: string, sourceDocumentId: string) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/deliveries/${deliveryId}/unlink-source`,
      payload: { sourceDocumentId },
    });

  const linkEvents = (deliveryId: string) =>
    app.inject({ method: 'GET', url: `/api/v1/deliveries/${deliveryId}/source-link-events` });

  async function itemsOf(deliveryId: string) {
    return await sql<
      {
        id: string;
        name_raw: string;
        line_no: number;
        source_document_id: string | null;
        source_document_item_id: string | null;
      }[]
    >`SELECT id, name_raw, line_no, source_document_id, source_document_item_id
        FROM delivery_items WHERE delivery_id = ${deliveryId} ORDER BY line_no`;
  }

  async function sourcesOf(deliveryId: string) {
    const rows = await sql<{ source_document_id: string }[]>`
      SELECT source_document_id FROM delivery_sources WHERE delivery_id = ${deliveryId}`;
    return rows.map((r) => r.source_document_id).sort();
  }

  /**
   * Ждёт, пока запрос с текстом `queryPrefix` встанет в ожидание блокировки —
   * так тест пересечения убеждается, что upsert уже прошёл раннюю проверку и
   * упёрся в строку, которую держит конкурент.
   */
  async function waitForLockWaiter(queryPrefix: string): Promise<void> {
    for (let i = 0; i < 250; i++) {
      const rows = await sql`
        SELECT 1 FROM pg_stat_activity
         WHERE datname = current_database()
           AND wait_event_type = 'Lock'
           AND query ILIKE ${queryPrefix + '%'}`;
      if (rows.length > 0) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`запрос «${queryPrefix}…» не встал в ожидание блокировки`);
  }

  /** Пустая приёмка без документов — отправная точка большинства сценариев. */
  async function makeDelivery(): Promise<string> {
    const id = randomUUID();
    const res = await upsert({
      id,
      statusCode: 'filled',
      siteId,
      items: [],
      sourceDocumentIds: [],
    });
    expect(res.statusCode, res.body).toBe(200);
    return id;
  }

  it('привязка документа проставляет позициям происхождение', async () => {
    const upd = await makeUpd('О-1', [{ name: 'Арматура 12', qty: '2' }]);
    const deliveryId = await makeDelivery();

    expect((await link(deliveryId, upd.id)).statusCode).toBe(200);

    const items = await itemsOf(deliveryId);
    expect(items).toHaveLength(1);
    expect(items[0]!.source_document_id).toBe(upd.id);
    expect(items[0]!.source_document_item_id).toBe(upd.itemIds[0]);
  });

  it('повторная привязка того же документа не двоит позиции', async () => {
    const upd = await makeUpd('О-2', [{ name: 'Цемент М500', qty: '10' }]);
    const deliveryId = await makeDelivery();

    await link(deliveryId, upd.id);
    const second = await link(deliveryId, upd.id);

    expect(second.statusCode).toBe(409);
    expect(await itemsOf(deliveryId)).toHaveLength(1);
  });

  it('история хранит успешные привязку и отвязку с автором и временем', async () => {
    const document = await makeUpd('О-аудит', []);
    const deliveryId = await makeDelivery();
    expect((await linkEvents(deliveryId)).json()).toEqual({ items: [] });
    expect((await link(deliveryId, document.id)).statusCode).toBe(200);
    expect((await link(deliveryId, document.id)).statusCode).toBe(409);
    expect((await unlink(deliveryId, document.id)).statusCode).toBe(200);
    expect((await unlink(deliveryId, document.id)).statusCode).toBe(404);

    const response = await linkEvents(deliveryId);
    expect(response.statusCode, response.body).toBe(200);
    const { items } = response.json();
    expect(items).toHaveLength(2);
    expect(items.map((event: { action: string }) => event.action)).toEqual(['unlinked', 'linked']);
    for (const event of items) {
      expect(event).toMatchObject({
        sourceDocumentId: document.id,
        docNumber: 'О-аудит',
        actorUserId: managerId,
        actorName: `ior-${managerId}@test`,
      });
      expect(Number.isNaN(Date.parse(event.createdAt))).toBe(false);
    }
    // Удаление самого УПД не убирает события, если нет других связей с документом.
    await sql`DELETE FROM source_documents WHERE id = ${document.id}`;
    const remaining = (await linkEvents(deliveryId)).json().items;
    expect(remaining).toHaveLength(2);
    expect(remaining[0]).toMatchObject({ sourceDocumentId: document.id, docNumber: null });
  });

  it('создание с планшета сохраняет автора привязки, а история закрыта инспектору', async () => {
    const document = await makeUpd('О-аудит-планшет', []);
    const deliveryId = randomUUID();
    const manager = currentUser;
    currentUser = { ...manager, role: 'inspector_kpp', siteId };
    try {
      const created = await upsertFromTablet({
        id: deliveryId,
        statusCode: 'filled',
        siteId,
        items: [],
        sourceDocumentIds: [document.id],
      });
      expect(created.statusCode, created.body).toBe(200);
      expect((await linkEvents(deliveryId)).statusCode).toBe(403);
    } finally {
      currentUser = manager;
    }
    const history = (await linkEvents(deliveryId)).json();
    expect(history.items).toHaveLength(1);
    expect(history.items[0]).toMatchObject({
      action: 'linked',
      sourceDocumentId: document.id,
      actorUserId: managerId,
    });
  });

  it('одинаковые позиции двух УПД дают две строки', async () => {
    // Машина привезла два документа с одной и той же позицией. Раньше дедуп
    // шёл по всей приёмке и вторую строку гасил — приёмка занижалась.
    const first = await makeUpd('О-3', [{ name: 'Плита ПК 60', qty: '4' }]);
    const second = await makeUpd('О-4', [{ name: 'Плита ПК 60', qty: '4' }]);
    const deliveryId = await makeDelivery();

    await link(deliveryId, first.id);
    await link(deliveryId, second.id);

    const items = await itemsOf(deliveryId);
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.source_document_id).sort()).toEqual([first.id, second.id].sort());
  });

  it('upsert без поля происхождения не обнуляет атрибуцию (старый планшет)', async () => {
    const upd = await makeUpd('О-5', [{ name: 'Гипсокартон', qty: '30' }]);
    const deliveryId = await makeDelivery();
    await link(deliveryId, upd.id);

    const before = await itemsOf(deliveryId);
    // Планшет присылает строку так, как умеет: с id и без sourceDocumentId.
    const res = await upsert({
      id: deliveryId,
      statusCode: 'filled',
      siteId,
      sourceDocumentIds: [upd.id],
      items: [
        {
          id: before[0]!.id,
          nameRaw: before[0]!.name_raw,
          qtyActual: '28',
          unit: 'шт',
          lineNo: 1,
        },
      ],
    });

    expect(res.statusCode).toBe(200);
    const after = await itemsOf(deliveryId);
    expect(after[0]!.source_document_id).toBe(upd.id);
    expect(after[0]!.source_document_item_id).toBe(upd.itemIds[0]);
  });

  it('строка, созданная без происхождения, получает привязку следующим сохранением', async () => {
    // Инцидент 14289: планшет создал приёмку сразу со связью на УПД, но позицию
    // прислал без происхождения — при СОЗДАНИИ оно берётся только из запроса,
    // поэтому в БД лёг null. Раньше такая строка оставалась без привязки
    // навсегда: пустое наследство перекрывало присланное значение на шаге 3.
    const upd = await makeUpd('О-5б', [{ name: 'ЦПС-С5', qty: '22' }]);
    const deliveryId = randomUUID();

    const created = await upsert({
      id: deliveryId,
      statusCode: 'filled',
      siteId,
      sourceDocumentIds: [upd.id],
      items: [{ nameRaw: 'ЦПС-С5', qtyActual: '22', unit: 'шт', lineNo: 1 }],
    });
    expect(created.statusCode, created.body).toBe(200);

    const before = await itemsOf(deliveryId);
    expect(before[0]!.source_document_id).toBeNull();

    const again = await upsert({
      id: deliveryId,
      statusCode: 'filled',
      siteId,
      sourceDocumentIds: [upd.id],
      items: [
        {
          id: before[0]!.id,
          nameRaw: 'ЦПС-С5',
          qtyActual: '22',
          // Единица исправлена относительно документа — запасное сопоставление
          // по названию и единице такую строку не ловит.
          unit: 'шт',
          lineNo: 1,
          sourceDocumentId: upd.id,
          sourceDocumentItemId: upd.itemIds[0],
        },
      ],
    });
    expect(again.statusCode, again.body).toBe(200);

    const after = await itemsOf(deliveryId);
    expect(after[0]!.source_document_id).toBe(upd.id);
    expect(after[0]!.source_document_item_id).toBe(upd.itemIds[0]);
  });

  it('создание с несуществующей строкой документа не падает с 23503', async () => {
    const upd = await makeUpd('О-5д', [{ name: 'Профиль', qty: '8' }]);
    const deliveryId = randomUUID();

    const res = await upsert({
      id: deliveryId,
      statusCode: 'filled',
      siteId,
      sourceDocumentIds: [upd.id],
      items: [
        {
          nameRaw: 'Профиль',
          qtyActual: '8',
          unit: 'шт',
          lineNo: 1,
          sourceDocumentId: upd.id,
          sourceDocumentItemId: randomUUID(),
        },
      ],
    });

    expect(res.statusCode, res.body).toBe(200);
    const [item] = await itemsOf(deliveryId);
    expect(item!.source_document_id).toBe(upd.id);
    expect(item!.source_document_item_id).toBeNull();
  });

  it('upsert с несуществующей строкой документа не падает с 23503', async () => {
    const upd = await makeUpd('О-5е', [{ name: 'Кабель', qty: '20' }]);
    const deliveryId = randomUUID();
    await upsert({
      id: deliveryId,
      statusCode: 'filled',
      siteId,
      sourceDocumentIds: [upd.id],
      items: [{ nameRaw: 'Кабель', qtyActual: '20', unit: 'м', lineNo: 1 }],
    });
    const [before] = await itemsOf(deliveryId);

    const res = await upsert({
      id: deliveryId,
      statusCode: 'filled',
      siteId,
      sourceDocumentIds: [upd.id],
      items: [
        {
          id: before!.id,
          nameRaw: 'Кабель',
          qtyActual: '20',
          unit: 'м',
          lineNo: 1,
          sourceDocumentId: upd.id,
          sourceDocumentItemId: randomUUID(),
        },
      ],
    });

    expect(res.statusCode, res.body).toBe(200);
    const [item] = await itemsOf(deliveryId);
    expect(item!.source_document_id).toBe(upd.id);
    expect(item!.source_document_item_id).toBeNull();
  });

  it('строке без происхождения нельзя приписать непривязанный документ', async () => {
    const mine = await makeUpd('О-5в', [{ name: 'Сетка кладочная', qty: '15' }]);
    const foreign = await makeUpd('О-5г', [{ name: 'Сетка кладочная', qty: '15' }]);
    const deliveryId = randomUUID();

    await upsert({
      id: deliveryId,
      statusCode: 'filled',
      siteId,
      sourceDocumentIds: [mine.id],
      items: [{ nameRaw: 'Сетка кладочная', qtyActual: '15', unit: 'шт', lineNo: 1 }],
    });
    const before = await itemsOf(deliveryId);

    const res = await upsert({
      id: deliveryId,
      statusCode: 'filled',
      siteId,
      sourceDocumentIds: [mine.id],
      items: [
        {
          id: before[0]!.id,
          nameRaw: 'Сетка кладочная',
          qtyActual: '15',
          unit: 'шт',
          lineNo: 1,
          sourceDocumentId: foreign.id,
          sourceDocumentItemId: foreign.itemIds[0],
        },
      ],
    });

    expect(res.statusCode, res.body).toBe(200);
    const after = await itemsOf(deliveryId);
    expect(after[0]!.source_document_id).toBeNull();
    expect(after[0]!.source_document_item_id).toBeNull();
  });

  it('удаление строки из середины не рвёт атрибуцию соседей (портал)', async () => {
    // Портал шлёт позиции со своими id из БД и пересчитывает lineNo сплошняком
    // (KppPage.buildPatch), а происхождение не шлёт вовсе. После удаления
    // средней строки у оставшихся меняются и номер, и — если менеджер поправил
    // название — сам текст. Опознать их можно только по id.
    const upd = await makeUpd('О-5а', [
      { name: 'Уголок 50', qty: '3' },
      { name: 'Уголок 63', qty: '4' },
      { name: 'Уголок 75', qty: '5' },
    ]);
    const deliveryId = await makeDelivery();
    await link(deliveryId, upd.id);

    const before = await itemsOf(deliveryId);
    expect(before).toHaveLength(3);
    const kept = [before[0]!, before[2]!];

    const res = await upsert({
      id: deliveryId,
      statusCode: 'filled',
      siteId,
      sourceDocumentIds: [upd.id],
      items: kept.map((i, idx) => ({
        id: i.id,
        // Первую строку менеджер заодно переименовал — запасное сопоставление
        // по названию на ней бы не сработало.
        nameRaw: idx === 0 ? 'Уголок 50 (оцинк.)' : i.name_raw,
        unit: 'шт',
        lineNo: idx + 1,
      })),
    });

    expect(res.statusCode, res.body).toBe(200);
    const after = await itemsOf(deliveryId);
    expect(after).toHaveLength(2);
    expect(after.map((i) => i.source_document_id)).toEqual([upd.id, upd.id]);
    expect(after.map((i) => i.source_document_item_id)).toEqual([upd.itemIds[0], upd.itemIds[2]]);
  });

  it('клиент не может переписать происхождение существующей строки', async () => {
    const mine = await makeUpd('О-6', [{ name: 'Кирпич', qty: '1000' }]);
    const other = await makeUpd('О-7', [{ name: 'Песок', qty: '5' }]);
    const deliveryId = await makeDelivery();
    await link(deliveryId, mine.id);
    await link(deliveryId, other.id);

    const before = await itemsOf(deliveryId);
    const brick = before.find((i) => i.name_raw === 'Кирпич')!;

    await upsert({
      id: deliveryId,
      statusCode: 'filled',
      siteId,
      sourceDocumentIds: [mine.id, other.id],
      items: before.map((i, idx) => ({
        id: i.id,
        nameRaw: i.name_raw,
        unit: 'шт',
        lineNo: idx + 1,
        // Подменяем происхождение кирпича на чужой документ.
        sourceDocumentId: i.id === brick.id ? other.id : i.source_document_id,
      })),
    });

    const after = await itemsOf(deliveryId);
    expect(after.find((i) => i.name_raw === 'Кирпич')!.source_document_id).toBe(mine.id);
  });

  it('новая строка не может сослаться на документ вне приёмки', async () => {
    const linked = await makeUpd('О-8', [{ name: 'Труба', qty: '3' }]);
    const foreign = await makeUpd('О-9', [{ name: 'Профиль', qty: '7' }]);
    const deliveryId = await makeDelivery();
    await link(deliveryId, linked.id);

    await upsert({
      id: deliveryId,
      statusCode: 'filled',
      siteId,
      sourceDocumentIds: [linked.id],
      items: [
        {
          nameRaw: 'Дописанное руками',
          unit: 'шт',
          lineNo: 1,
          sourceDocumentId: foreign.id,
          sourceDocumentItemId: foreign.itemIds[0],
        },
      ],
    });

    const after = await itemsOf(deliveryId);
    expect(after).toHaveLength(1);
    expect(after[0]!.source_document_id).toBeNull();
    expect(after[0]!.source_document_item_id).toBeNull();
  });

  it('upsert с урезанным набором не отвязывает документы', async () => {
    const first = await makeUpd('О-10', [{ name: 'Балка', qty: '2' }]);
    const second = await makeUpd('О-11', [{ name: 'Швеллер', qty: '2' }]);
    const deliveryId = await makeDelivery();
    await link(deliveryId, first.id);
    await link(deliveryId, second.id);

    // Планшет знает только про первый документ и присылает его один.
    const res = await upsert({
      id: deliveryId,
      statusCode: 'filled',
      siteId,
      sourceDocumentIds: [first.id],
      items: [],
    });

    expect(res.statusCode).toBe(200);
    expect(await sourcesOf(deliveryId)).toEqual([first.id, second.id].sort());
  });

  it('upsert не привязывает документы к существующей приёмке', async () => {
    const upd = await makeUpd('О-12', [{ name: 'Утеплитель', qty: '20' }]);
    const deliveryId = await makeDelivery();

    await upsert({
      id: deliveryId,
      statusCode: 'filled',
      siteId,
      sourceDocumentIds: [upd.id],
      items: [],
    });

    expect(await sourcesOf(deliveryId)).toEqual([]);
  });

  it('отвязка снимает связь, но сохраняет позиции и их происхождение', async () => {
    const upd = await makeUpd('О-13', [{ name: 'Пеноблок', qty: '50' }]);
    const deliveryId = await makeDelivery();
    await link(deliveryId, upd.id);

    const res = await unlink(deliveryId, upd.id);

    expect(res.statusCode).toBe(200);
    expect(await sourcesOf(deliveryId)).toEqual([]);
    const items = await itemsOf(deliveryId);
    expect(items).toHaveLength(1);
    expect(items[0]!.source_document_id).toBe(upd.id);
  });

  it('повторная привязка после отвязки не двоит позиции', async () => {
    const upd = await makeUpd('О-14', [{ name: 'Штукатурка', qty: '15' }]);
    const deliveryId = await makeDelivery();
    await link(deliveryId, upd.id);
    await unlink(deliveryId, upd.id);

    expect((await link(deliveryId, upd.id)).statusCode).toBe(200);

    expect(await itemsOf(deliveryId)).toHaveLength(1);
    expect(await sourcesOf(deliveryId)).toEqual([upd.id]);
  });

  it('отвязка того, что не привязано, отвечает 404 и ничего не меняет', async () => {
    const upd = await makeUpd('О-15', [{ name: 'Краска', qty: '5' }]);
    const deliveryId = await makeDelivery();

    const res = await unlink(deliveryId, upd.id);

    expect(res.statusCode).toBe(404);
    expect(await itemsOf(deliveryId)).toHaveLength(0);
  });

  // ── Отвязка с удалением строк блока (deleteItems) ───────────────────────
  //
  // Главный риск — не само удаление, а возврат удалённых строк устаревшей
  // формой: upsert переписывает позиции целиком, и старый список со строками
  // отвязанного документа вставил бы их обратно «без привязки». Поэтому кроме
  // удаления здесь закреплены сверка версии в отвязке, 409 второй вкладке и
  // пересечение отвязки с upsert, прошедшим раннюю проверку версии.
  describe('отвязка с удалением строк блока', () => {
    const unlinkDeleting = (deliveryId: string, sourceDocumentId: string, baseVersion?: number) =>
      app.inject({
        method: 'POST',
        url: `/api/v1/deliveries/${deliveryId}/unlink-source`,
        payload: {
          sourceDocumentId,
          deleteItems: true,
          ...(baseVersion !== undefined ? { baseVersion } : {}),
        },
      });

    async function versionOf(deliveryId: string): Promise<number> {
      const [row] = await sql<{ version: number }[]>`
        SELECT version FROM deliveries WHERE id = ${deliveryId}`;
      return row!.version;
    }

    /** Строки из БД в форме, в которой их шлёт форма портала. */
    const asUpsertItems = (rows: Awaited<ReturnType<typeof itemsOf>>) =>
      rows.map((r) => ({
        id: r.id,
        nameRaw: r.name_raw,
        qtyActual: '1',
        unit: 'шт',
        lineNo: r.line_no,
        sourceDocumentId: r.source_document_id,
        sourceDocumentItemId: r.source_document_item_id,
      }));

    const save = (deliveryId: string, baseVersion: number, items: unknown[]) =>
      upsert({
        id: deliveryId,
        statusCode: 'filled',
        siteId,
        baseVersion,
        sourceDocumentIds: [],
        items,
      });

    /** Приёмка с двумя УПД: у первой две строки, у второй одна. */
    async function twoDocDelivery(tag: string) {
      const first = await makeUpd(`${tag}-1`, [
        { name: `${tag} Арматура 12`, qty: '2' },
        { name: `${tag} Арматура 16`, qty: '3' },
      ]);
      const second = await makeUpd(`${tag}-2`, [{ name: `${tag} Цемент`, qty: '10' }]);
      const deliveryId = await makeDelivery();
      expect((await link(deliveryId, first.id)).statusCode).toBe(200);
      expect((await link(deliveryId, second.id)).statusCode).toBe(200);
      return { first, second, deliveryId };
    }

    it('удаляет весь блок документа, включая строку, добавленную в него вручную', async () => {
      const { first, second, deliveryId } = await twoDocDelivery('УД-1');
      // «+ Материал» в блоке первой УПД: строка получает её source_document_id,
      // а позиции документа у неё нет. Плюс строка без привязки.
      const saved = await save(deliveryId, await versionOf(deliveryId), [
        ...asUpsertItems(await itemsOf(deliveryId)),
        {
          nameRaw: 'Ручная в блоке',
          qtyActual: '1',
          unit: 'шт',
          lineNo: 10,
          sourceDocumentId: first.id,
        },
        { nameRaw: 'Без привязки', qtyActual: '1', unit: 'шт', lineNo: 11, sourceDocumentId: null },
      ]);
      expect(saved.statusCode, saved.body).toBe(200);
      expect(
        (await itemsOf(deliveryId)).filter((i) => i.source_document_id === first.id),
      ).toHaveLength(3);

      const res = await unlinkDeleting(deliveryId, first.id, await versionOf(deliveryId));

      expect(res.statusCode, res.body).toBe(200);
      const after = await itemsOf(deliveryId);
      expect(after.map((i) => i.name_raw).sort()).toEqual(['Без привязки', 'УД-1 Цемент']);
      expect(after.find((i) => i.name_raw === 'УД-1 Цемент')!.source_document_id).toBe(second.id);
      expect(await sourcesOf(deliveryId)).toEqual([second.id]);
      // Блоку отвязанного документа держаться не на чем — в сводке его нет.
      const dto = res.json() as { sourceDocuments: { id: string }[]; items: unknown[] };
      expect(dto.sourceDocuments.map((d) => d.id)).toEqual([second.id]);
      expect(dto.items).toHaveLength(2);
    });

    it('устаревшая версия — 409, связь и все строки на месте', async () => {
      const upd = await makeUpd('УД-2', [{ name: 'УД-2 Кирпич', qty: '100' }]);
      const deliveryId = await makeDelivery();
      await link(deliveryId, upd.id);
      const seen = await versionOf(deliveryId);
      // Пока окно подтверждения открыто, планшет добавил строку в тот же блок.
      const fromTablet = await save(deliveryId, seen, [
        ...asUpsertItems(await itemsOf(deliveryId)),
        {
          nameRaw: 'УД-2 Кирпич облицовочный',
          qtyActual: '5',
          unit: 'шт',
          lineNo: 2,
          sourceDocumentId: upd.id,
        },
      ]);
      expect(fromTablet.statusCode, fromTablet.body).toBe(200);

      const res = await unlinkDeleting(deliveryId, upd.id, seen);

      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ error: 'conflict' });
      expect(await sourcesOf(deliveryId)).toEqual([upd.id]);
      expect(await itemsOf(deliveryId)).toHaveLength(2);
    });

    it('без baseVersion удаление не принимается (400)', async () => {
      const upd = await makeUpd('УД-3', [{ name: 'УД-3 Песок', qty: '7' }]);
      const deliveryId = await makeDelivery();
      await link(deliveryId, upd.id);

      const res = await unlinkDeleting(deliveryId, upd.id);

      expect(res.statusCode).toBe(400);
      expect(await sourcesOf(deliveryId)).toEqual([upd.id]);
      expect(await itemsOf(deliveryId)).toHaveLength(1);
    });

    it('документ, отвязанный раньше без удаления, — 404, его строки целы', async () => {
      const upd = await makeUpd('УД-4', [{ name: 'УД-4 Щебень', qty: '9' }]);
      const deliveryId = await makeDelivery();
      await link(deliveryId, upd.id);
      await unlink(deliveryId, upd.id);

      const res = await unlinkDeleting(deliveryId, upd.id, await versionOf(deliveryId));

      expect(res.statusCode).toBe(404);
      expect(await itemsOf(deliveryId)).toHaveLength(1);
    });

    it('повторная привязка после удаления возвращает строки документа', async () => {
      const upd = await makeUpd('УД-5', [{ name: 'УД-5 Брус', qty: '4' }]);
      const deliveryId = await makeDelivery();
      await link(deliveryId, upd.id);
      expect(
        (await unlinkDeleting(deliveryId, upd.id, await versionOf(deliveryId))).statusCode,
      ).toBe(200);
      expect(await itemsOf(deliveryId)).toHaveLength(0);

      expect((await link(deliveryId, upd.id)).statusCode).toBe(200);

      const items = await itemsOf(deliveryId);
      expect(items).toHaveLength(1);
      expect(items[0]!.source_document_item_id).toBe(upd.itemIds[0]);
    });

    it('полный путь одной вкладки: отвязка, сохранение остальных правок, перечитка', async () => {
      const { first, second, deliveryId } = await twoDocDelivery('УД-6');
      const v = await versionOf(deliveryId);
      const snapshot = await itemsOf(deliveryId);

      expect((await unlinkDeleting(deliveryId, first.id, v)).statusCode).toBe(200);

      // Форма убрала строки первой УПД и сохраняет правку факта во второй — с
      // версией, на которую ответила отвязка.
      const kept = asUpsertItems(snapshot.filter((i) => i.source_document_id !== first.id)).map(
        (i) => ({ ...i, qtyActual: '9' }),
      );
      const res = await save(deliveryId, v + 1, kept);
      expect(res.statusCode, res.body).toBe(200);

      const reread = await app.inject({ method: 'GET', url: `/api/v1/deliveries/${deliveryId}` });
      const dto = reread.json() as {
        items: { nameRaw: string; qtyActual: string | null; sourceDocumentId: string | null }[];
      };
      expect(dto.items).toHaveLength(1);
      expect(dto.items[0]).toMatchObject({ sourceDocumentId: second.id });
      expect(Number(dto.items[0]!.qtyActual)).toBe(9);
    });

    it('вторая вкладка со старым списком получает 409, строки не возвращаются', async () => {
      const { first, deliveryId } = await twoDocDelivery('УД-7');
      const v = await versionOf(deliveryId);
      const staleForm = asUpsertItems(await itemsOf(deliveryId));

      expect((await unlinkDeleting(deliveryId, first.id, v)).statusCode).toBe(200);
      // Вторая вкладка открыта до отвязки: её форма помнит строки первой УПД.
      const res = await save(deliveryId, v, staleForm);

      expect(res.statusCode, res.body).toBe(409);
      const after = await itemsOf(deliveryId);
      expect(after).toHaveLength(1);
      expect(
        after.some((i) => i.source_document_id === first.id || i.source_document_id === null),
      ).toBe(false);
    });

    it('отвязка между ранней проверкой версии и UPDATE: upsert получает 409, строки не возвращаются', async () => {
      // Детерминированное пересечение: T0 держит строку приёмки, upsert проходит
      // раннюю проверку (existing читается вне транзакции) и встаёт в очередь
      // на блокировку строки — первым оператором своей транзакции он берёт её
      // FOR UPDATE ради признака (domain/operations/delivery-purpose.ts); T0
      // делает ровно то, что делает отвязка с удалением, и фиксируется. Без
      // условия версии в UPDATE upsert записал бы старый список, и строки
      // первой УПД вернулись бы «без привязки».
      const { first, deliveryId } = await twoDocDelivery('УД-8');
      const v = await versionOf(deliveryId);
      const staleForm = asUpsertItems(await itemsOf(deliveryId));

      let locked!: () => void;
      let proceed!: () => void;
      const lockedP = new Promise<void>((r) => (locked = r));
      const proceedP = new Promise<void>((r) => (proceed = r));
      const t0 = sql.begin(async (tx) => {
        await tx`SELECT id FROM deliveries WHERE id = ${deliveryId} FOR UPDATE`;
        locked();
        await proceedP;
        await tx`DELETE FROM delivery_sources WHERE delivery_id = ${deliveryId} AND source_document_id = ${first.id}`;
        await tx`DELETE FROM delivery_items WHERE delivery_id = ${deliveryId} AND source_document_id = ${first.id}`;
        await tx`UPDATE deliveries SET version = version + 1 WHERE id = ${deliveryId}`;
      });
      await lockedP;

      const upsertP = save(deliveryId, v, staleForm);
      await waitForLockWaiter('%from "deliveries"%for update');
      proceed();
      await t0;
      const res = await upsertP;

      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ error: 'conflict', serverVersion: v + 1 });
      const after = await itemsOf(deliveryId);
      expect(after).toHaveLength(1);
      expect(
        after.some((i) => i.source_document_id === first.id || i.source_document_id === null),
      ).toBe(false);
    });
  });

  it('ручная приёмка без документов работает как прежде', async () => {
    // Инвариант «Создать приёмку» / «Ручной внос»: ни связей, ни атрибуции,
    // позиции целиком из запроса.
    const deliveryId = randomUUID();
    const res = await upsert({
      id: deliveryId,
      statusCode: 'confirmed_mol',
      siteId,
      sourceDocumentIds: [],
      items: [
        { nameRaw: 'Ветошь', qtyActual: '3', unit: 'кг', lineNo: 1 },
        { nameRaw: 'Перчатки', qtyActual: '10', unit: 'пар', lineNo: 2 },
      ],
    });

    expect(res.statusCode).toBe(200);
    const items = await itemsOf(deliveryId);
    expect(items.map((i) => i.name_raw)).toEqual(['Ветошь', 'Перчатки']);
    expect(items.every((i) => i.source_document_id === null)).toBe(true);
    expect(await sourcesOf(deliveryId)).toEqual([]);
  });

  it('backfill миграции сопоставляет только однозначное', async () => {
    // Гоняем ровно тот SQL, что уехал в 0096: он идемпотентен (WHERE
    // source_document_id IS NULL), поэтому повторный прогон на новых данных
    // безопасен и проверяет настоящую логику, а не её пересказ.
    const migration = await readFile(
      new URL('../../src/db/migrations/0096_multi_upd_delivery.sql', import.meta.url),
      'utf8',
    );
    const backfill = migration.slice(migration.indexOf('WITH single_source AS ('));
    expect(backfill).toContain('UPDATE "delivery_items"');

    const upd = await makeUpd('О-17', [
      { name: 'Профлист С8', qty: '12' },
      { name: 'Саморез кровельный', qty: '500' },
      { name: 'Саморез кровельный', qty: '500' },
    ]);
    const deliveryId = await makeDelivery();
    await sql`INSERT INTO delivery_sources (delivery_id, source_document_id)
      VALUES (${deliveryId}, ${upd.id})`;
    // Позиции кладём напрямую, без атрибуции — так выглядит история до 0096.
    await sql`INSERT INTO delivery_items (delivery_id, name_raw, qty_planned, unit, line_no) VALUES
      (${deliveryId}, 'Профлист С8', '12', 'шт', 1),
      (${deliveryId}, 'Саморез кровельный', '500', 'шт', 2),
      (${deliveryId}, 'Саморез кровельный', '500', 'шт', 3),
      (${deliveryId}, 'Саморез кровельный', '250', 'шт', 4),
      (${deliveryId}, 'Ветошь', '2', 'кг', 5)`;

    await sql.unsafe(backfill);

    const items = await itemsOf(deliveryId);
    const byName = (name: string, lineNo: number) =>
      items.find((i) => i.name_raw === name && i.line_no === lineNo)!;

    // Однозначная строка получила и документ, и точную строку-источник.
    expect(byName('Профлист С8', 1).source_document_id).toBe(upd.id);
    expect(byName('Профлист С8', 1).source_document_item_id).toBe(upd.itemIds[0]);

    // «Саморезов» в приёмке три, в документе два — ключ неоднозначен целиком,
    // и ни одна из трёх строк атрибуции не получает.
    expect(byName('Саморез кровельный', 2).source_document_id).toBeNull();
    expect(byName('Саморез кровельный', 3).source_document_id).toBeNull();
    expect(byName('Саморез кровельный', 4).source_document_id).toBeNull();

    // Ручная строка остаётся без происхождения — приписать её УПД было бы
    // враньём в интерфейсе.
    expect(byName('Ветошь', 5).source_document_id).toBeNull();
  });

  it('служебную запись пакета к приёмке привязать нельзя', async () => {
    // Промежуточный документ сборки логических УПД остаётся техническим до
    // публикации: его позиции ещё меняются, а часть страниц может быть не
    // распознана. Привязать такой документ — значит принять половину поставки.
    const techId = randomUUID();
    await sql`
      INSERT INTO source_documents (id, kind, direction, status, origin, site_id, is_technical)
      VALUES (${techId}, 'upd', 'inbound', 'queued', 'manual_pdf', ${siteId}, true)`;
    const deliveryId = await makeDelivery();

    const linked = await link(deliveryId, techId);
    expect(linked.statusCode).toBe(404);

    // И при создании приёмки — тоже: там набор связей берётся из запроса.
    const created = await upsert({
      id: randomUUID(),
      statusCode: 'filled',
      siteId,
      items: [],
      sourceDocumentIds: [techId],
    });
    expect(created.statusCode).toBe(404);
    expect(await sourcesOf(deliveryId)).toEqual([]);
  });

  it('сводка sourceDocuments: связанные первыми, отвязанный остаётся с linked:false', async () => {
    // Шапка карточки считает номера и суммы по linked, блоки материалов — по
    // всем упомянутым. Поэтому отвязанный документ обязан приехать в сводке, но
    // с linked:false: иначе его блок остался бы без подписи.
    const first = await makeUpd('О-17', [{ name: 'Труба 108', qty: '3' }]);
    const second = await makeUpd('О-18', [{ name: 'Отвод 108', qty: '6' }]);
    const deliveryId = await makeDelivery();
    await link(deliveryId, first.id);
    await link(deliveryId, second.id);
    expect((await unlink(deliveryId, first.id)).statusCode).toBe(200);

    const res = await app.inject({ method: 'GET', url: `/api/v1/deliveries/${deliveryId}` });
    expect(res.statusCode, res.body).toBe(200);
    const dto = res.json() as {
      sourceDocumentIds: string[];
      sourceDocuments: {
        id: string;
        linked: boolean;
        docNumber: string | null;
        docDate: string | null;
      }[];
    };

    expect(dto.sourceDocumentIds).toEqual([second.id]);
    expect(dto.sourceDocuments.map((d) => d.id)).toEqual([second.id, first.id]);
    expect(dto.sourceDocuments.map((d) => d.linked)).toEqual([true, false]);
    expect(dto.sourceDocuments.map((d) => d.docNumber)).toEqual(['О-18', 'О-17']);
    // Дата — YYYY-MM-DD, а не ISO-таймстемп: карточка печатает её как есть.
    expect(dto.sourceDocuments[0]!.docDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // Позиции обоих документов на месте — отвязка их не трогает.
    const items = await itemsOf(deliveryId);
    expect(items.map((i) => i.source_document_id).sort()).toEqual([first.id, second.id].sort());
  });

  it('связанный документ без позиций всё равно попадает в сводку', async () => {
    // Распознавание не дало ни одной строки — блок «Материалы · УПД № … (0)»
    // должен появиться, иначе документ исчезает из карточки целиком.
    const empty = await makeUpd('О-19', []);
    const deliveryId = await makeDelivery();
    expect((await link(deliveryId, empty.id)).statusCode).toBe(200);

    const res = await app.inject({ method: 'GET', url: `/api/v1/deliveries/${deliveryId}` });
    const dto = res.json() as { sourceDocuments: { id: string; linked: boolean }[] };
    expect(dto.sourceDocuments).toEqual([expect.objectContaining({ id: empty.id, linked: true })]);
    expect(await itemsOf(deliveryId)).toHaveLength(0);
  });

  it('форма одиночного DTO совпадает с элементом списка', async () => {
    // Инвариант «batch == одиночный» держался на комментарии: sources и photos
    // не сортировались вовсе, а lineNo дублируется. Сверяем то, что сравнимо:
    // порядок позиций, порядок связей и всю сводку документов.
    const first = await makeUpd('О-20', [{ name: 'Швеллер 16', qty: '2' }]);
    const second = await makeUpd('О-21', [{ name: 'Уголок 50', qty: '8' }]);
    const deliveryId = await makeDelivery();
    await link(deliveryId, first.id);
    await link(deliveryId, second.id);

    const single = (
      await app.inject({ method: 'GET', url: `/api/v1/deliveries/${deliveryId}` })
    ).json() as Record<string, unknown>;
    const listRes = await app.inject({ method: 'GET', url: '/api/v1/deliveries?limit=200' });
    expect(listRes.statusCode, listRes.body).toBe(200);
    const fromList = (listRes.json() as { items: Record<string, unknown>[] }).items.find(
      (d) => d.id === deliveryId,
    );

    expect(fromList).toBeDefined();
    expect(fromList!.sourceDocuments).toEqual(single.sourceDocuments);
    expect(fromList!.sourceDocumentIds).toEqual(single.sourceDocumentIds);
    expect((fromList!.items as { id: string }[]).map((i) => i.id)).toEqual(
      (single.items as { id: string }[]).map((i) => i.id),
    );
    // В батче есть ещё и primarySourceDocument — он обязан указывать на первый
    // элемент сводки, иначе список и карточка назовут «основными» разные бумаги.
    const primary = fromList!.primarySourceDocument as { id: string } | null;
    expect(primary?.id).toBe((single.sourceDocuments as { id: string }[])[0]!.id);
  });

  it('сохранение приёмки из нескольких документов не теряет строк и происхождения', async () => {
    // Карточка показывает материалы блоками по документам, но в state и в
    // payload они остаются одним плоским списком: upsert переписывает
    // delivery_items целиком, и строка, выпавшая из списка, исчезла бы из БД.
    const first = await makeUpd('О-22', [
      { name: 'Кабель ВВГнг 3х2.5', qty: '100' },
      { name: 'Гофра 20', qty: '50' },
    ]);
    const second = await makeUpd('О-23', [{ name: 'Щит ЩРН-12', qty: '2' }]);
    const deliveryId = await makeDelivery();
    await link(deliveryId, first.id);
    await link(deliveryId, second.id);

    const before = await itemsOf(deliveryId);
    expect(before).toHaveLength(3);

    // Правим одну строку и добавляем новую в блок второго документа — ровно то,
    // что делает кнопка «+ Материал» в заголовке блока.
    const res = await upsert({
      id: deliveryId,
      statusCode: 'filled',
      siteId,
      sourceDocumentIds: [first.id, second.id],
      items: [
        ...before.map((i) => ({
          id: i.id,
          nameRaw: i.name_raw,
          qtyActual: i.name_raw === 'Гофра 20' ? '45' : null,
          unit: 'шт',
          lineNo: i.line_no,
        })),
        {
          nameRaw: 'Клеммник WAGO',
          qtyPlanned: '10',
          unit: 'шт',
          lineNo: 4,
          sourceDocumentId: second.id,
        },
      ],
    });
    expect(res.statusCode, res.body).toBe(200);

    const after = await itemsOf(deliveryId);
    expect(after).toHaveLength(4);
    // Ни одна строка не потеряла свой документ.
    expect(after.filter((i) => i.source_document_id === first.id)).toHaveLength(2);
    expect(after.filter((i) => i.source_document_id === second.id)).toHaveLength(2);
    // Новая строка получила происхождение блока, в который её добавили.
    const added = after.find((i) => i.name_raw === 'Клеммник WAGO')!;
    expect(added.source_document_id).toBe(second.id);
    expect(added.source_document_item_id).toBeNull();
  });

  it('происхождение из запроса принимается только для привязанных документов', async () => {
    // Клиент не должен уметь приписать строку чужой бумаге: у карточки блоки
    // подписаны документами приёмки, и «чужое» происхождение сделало бы блок,
    // которого в поставке нет.
    const linked = await makeUpd('О-24', [{ name: 'Лоток 100', qty: '5' }]);
    const foreign = await makeUpd('О-25', [{ name: 'Крышка лотка', qty: '5' }]);
    const deliveryId = await makeDelivery();
    await link(deliveryId, linked.id);

    const res = await upsert({
      id: deliveryId,
      statusCode: 'filled',
      siteId,
      sourceDocumentIds: [linked.id],
      items: [
        {
          nameRaw: 'Подвес',
          qtyPlanned: '3',
          unit: 'шт',
          lineNo: 9,
          sourceDocumentId: foreign.id,
        },
      ],
    });
    expect(res.statusCode, res.body).toBe(200);

    const items = await itemsOf(deliveryId);
    const added = items.find((i) => i.name_raw === 'Подвес')!;
    expect(added.source_document_id).toBeNull();
  });

  it('переименование строки ОТВЯЗАННОГО документа не теряет привязку', async () => {
    // Гонка, ради которой введён шаг 1.5. Пока документ привязан, атрибуцию
    // спасает шаг 3: клиент возвращает происхождение, и сервер принимает его в
    // пределах привязанных документов. У отвязанного документа этой страховки
    // нет — присланное происхождение отбрасывается намеренно, чтобы позиции
    // нельзя было приписать чужой УПД. Тогда всё держится на сопоставлении со
    // строкой в БД: по id (устарел после сохранения с планшета) или по названию
    // (изменилось, потому что менеджер и правил текст). Ключом остаётся только
    // ссылка на позицию документа.
    const upd = await makeUpd('О-20', [{ name: 'погворгрнт', qty: '21' }]);
    const deliveryId = await makeDelivery();
    await link(deliveryId, upd.id);

    const opened = await itemsOf(deliveryId);
    const staleId = opened[0]!.id;

    // Приёмку сохранил планшет: id строк пересозданы (их выдаёт Postgres,
    // upsert устроен как DELETE + INSERT).
    const fromTablet = await upsert({
      id: deliveryId,
      statusCode: 'filled',
      siteId,
      sourceDocumentIds: [upd.id],
      items: [{ id: staleId, nameRaw: 'погворгрнт', qtyActual: '21', unit: 'м3', lineNo: 1 }],
    });
    expect(fromTablet.statusCode, fromTablet.body).toBe(200);
    expect((await itemsOf(deliveryId))[0]!.id).not.toBe(staleId);

    // Документ отвязали — позиции и их происхождение остаются (unlink их не
    // трогает намеренно).
    expect((await unlink(deliveryId, upd.id)).statusCode).toBe(200);

    // Портал шлёт устаревший id, исправленный текст и АКТУАЛЬНУЮ версию: со
    // старой маршрут ответил бы 409 и до сопоставления дело бы не дошло.
    const [row] = await sql<{ version: number }[]>`
      SELECT version FROM deliveries WHERE id = ${deliveryId}
    `;
    const res = await upsert({
      id: deliveryId,
      statusCode: 'filled',
      siteId,
      baseVersion: row!.version,
      sourceDocumentIds: [],
      items: [
        {
          id: staleId,
          sourceDocumentId: upd.id,
          sourceDocumentItemId: upd.itemIds[0],
          nameRaw: 'пог/погрузчик',
          qtyActual: '21',
          unit: 'м3',
          lineNo: 1,
        },
      ],
    });

    expect(res.statusCode, res.body).toBe(200);
    const after = await itemsOf(deliveryId);
    expect(after).toHaveLength(1);
    expect(after[0]!.name_raw).toBe('пог/погрузчик');
    expect(after[0]!.source_document_id).toBe(upd.id);
    expect(after[0]!.source_document_item_id).toBe(upd.itemIds[0]);
  });

  it('переименование сохраняет привязку, даже если клиент прислал только ссылку на позицию', async () => {
    // Клиент вправе не присылать sourceDocumentId (поле необязательное), и
    // тогда шаг 3 промолчит: он опирается именно на документ. Ссылки на позицию
    // достаточно, чтобы узнать строку в БД и унаследовать её происхождение
    // ОТТУДА — присланному значению сервер по-прежнему не верит.
    const upd = await makeUpd('О-20а', [{ name: 'Бордюр БР 100', qty: '40' }]);
    const deliveryId = await makeDelivery();
    await link(deliveryId, upd.id);

    const opened = await itemsOf(deliveryId);
    const staleId = opened[0]!.id;
    await upsert({
      id: deliveryId,
      statusCode: 'filled',
      siteId,
      sourceDocumentIds: [upd.id],
      items: [{ id: staleId, nameRaw: 'Бордюр БР 100', qtyActual: '40', unit: 'шт', lineNo: 1 }],
    });

    const res = await upsert({
      id: deliveryId,
      statusCode: 'filled',
      siteId,
      sourceDocumentIds: [upd.id],
      items: [
        {
          id: staleId,
          sourceDocumentItemId: upd.itemIds[0],
          nameRaw: 'Бордюр БР 100.20.8',
          qtyActual: '40',
          unit: 'шт',
          lineNo: 1,
        },
      ],
    });

    expect(res.statusCode, res.body).toBe(200);
    const after = await itemsOf(deliveryId);
    expect(after[0]!.name_raw).toBe('Бордюр БР 100.20.8');
    expect(after[0]!.source_document_id).toBe(upd.id);
    expect(after[0]!.source_document_item_id).toBe(upd.itemIds[0]);
  });

  it('переименованная строка не двоится при повторной привязке документа', async () => {
    // Дедупликация в link-source опирается на sourceDocumentItemId, а запасным
    // ключом — на «название + единица + количество». Сохранённая привязка
    // (предыдущий тест) закрывает и этот путь: без неё повторный link добавил бы
    // строку заново, и позиция задвоилась бы.
    const upd = await makeUpd('О-21', [{ name: 'погворгрнт', qty: '21' }]);
    const deliveryId = await makeDelivery();
    await link(deliveryId, upd.id);

    const opened = await itemsOf(deliveryId);
    const res = await upsert({
      id: deliveryId,
      statusCode: 'filled',
      siteId,
      sourceDocumentIds: [upd.id],
      items: [
        {
          id: opened[0]!.id,
          nameRaw: 'пог/погрузчик',
          qtyActual: '21',
          unit: 'м3',
          lineNo: 1,
        },
      ],
    });
    expect(res.statusCode, res.body).toBe(200);

    expect((await unlink(deliveryId, upd.id)).statusCode).toBe(200);
    expect((await link(deliveryId, upd.id)).statusCode).toBe(200);

    const after = await itemsOf(deliveryId);
    expect(after).toHaveLength(1);
    expect(after[0]!.name_raw).toBe('пог/погрузчик');
    expect(after[0]!.source_document_item_id).toBe(upd.itemIds[0]);
  });

  it('пустое название отклоняется, позиция остаётся прежней', async () => {
    // Портал раньше молча выбрасывал такую строку при сохранении — вместе с
    // количеством, ценой и привязкой к документу. Инвариант держит контракт:
    // trim().min(1), поэтому строка из пробелов тоже не проходит.
    const upd = await makeUpd('О-22', [{ name: 'Щебень 20-40', qty: '12' }]);
    const deliveryId = await makeDelivery();
    await link(deliveryId, upd.id);
    const before = await itemsOf(deliveryId);

    const res = await upsert({
      id: deliveryId,
      statusCode: 'filled',
      siteId,
      sourceDocumentIds: [upd.id],
      items: [{ id: before[0]!.id, nameRaw: '   ', qtyActual: '12', unit: 'т', lineNo: 1 }],
    });

    expect(res.statusCode).toBe(400);
    const after = await itemsOf(deliveryId);
    expect(after).toHaveLength(1);
    expect(after[0]!.name_raw).toBe('Щебень 20-40');
    expect(after[0]!.source_document_item_id).toBe(upd.itemIds[0]);
  });

  it('документ, чьи позиции лежат в приёмке, удалить нельзя', async () => {
    const upd = await makeUpd('О-16', [{ name: 'Саморезы', qty: '1000' }]);
    const deliveryId = await makeDelivery();
    await link(deliveryId, upd.id);
    await unlink(deliveryId, upd.id);

    // Связи уже нет, но происхождение осталось — RESTRICT держит документ.
    await expect(sql`DELETE FROM source_documents WHERE id = ${upd.id}`).rejects.toMatchObject({
      code: '23503',
    });
  });

  // ── Сводка сверки документа в карточке и списке ──────────────────────────
  //
  // Главное, что здесь закреплено: форма ответа одиночного и батч-пути
  // совпадает. Колонки документов в батч-пути перечислены вручную, мимо общего
  // SOURCE_DOCUMENT_SUMMARY_COLUMNS, и забыть там поле — значит получить плашку
  // в карточке и её молчаливое отсутствие в списке.

  it('здоровый документ: поля validation нет вовсе', async () => {
    const doc = await makeUpd('О-30', [{ name: 'Труба', qty: '2' }]);
    const deliveryId = await makeDelivery();
    await link(deliveryId, doc.id);

    const res = await app.inject({ method: 'GET', url: `/api/v1/deliveries/${deliveryId}` });
    const dto = res.json() as { sourceDocuments: Record<string, unknown>[] };
    expect(dto.sourceDocuments[0]).toBeDefined();
    expect('validation' in dto.sourceDocuments[0]!).toBe(false);
  });

  it('расхождение: сводка одинакова в карточке и в списке (parity)', async () => {
    const doc = await makeUpd('О-31', [
      { name: 'Воздуховод 600', qty: '2' },
      { name: 'Воздуховод 1150', qty: '3' },
    ]);
    await setValidation(doc.id, {
      hasMismatch: true,
      checks: [failedRowCheck(1), failedRowCheck(2)],
      itemsCountActual: 2,
    });
    const deliveryId = await makeDelivery();
    await link(deliveryId, doc.id);

    const single = await app.inject({ method: 'GET', url: `/api/v1/deliveries/${deliveryId}` });
    const singleDto = single.json() as { sourceDocuments: { validation?: unknown }[] };
    const v = singleDto.sourceDocuments[0]!.validation as {
      hasMismatch: boolean;
      failedChecks: unknown[];
      problemItemIds: string[];
    };
    expect(v.hasMismatch).toBe(true);
    expect(v.failedChecks).toHaveLength(2);
    // Подсветка адресуется id позиций документа, а не номерами строк приёмки.
    expect(v.problemItemIds).toEqual(doc.itemIds);

    const list = await app.inject({ method: 'GET', url: '/api/v1/deliveries?limit=50' });
    const listDto = list.json() as {
      items: { id: string; sourceDocuments?: unknown[] }[];
    };
    const fromList = listDto.items.find((d) => d.id === deliveryId);
    expect(fromList?.sourceDocuments).toEqual(singleDto.sourceDocuments);
  });

  it('только подозрение: сводка есть, hasMismatch остаётся false', async () => {
    // Кейс мониторинга: арифметика сошлась, но в количестве стоит код единицы
    // измерения. Признак очереди потому и «checks ИЛИ warnings».
    const doc = await makeUpd('О-32', [{ name: 'Кабель', qty: '796' }]);
    await setValidation(doc.id, {
      hasMismatch: false,
      warnings: [{ name: 'unit_code_as_qty', scope: { row: 1 } }],
      itemsCountActual: 1,
    });
    const deliveryId = await makeDelivery();
    await link(deliveryId, doc.id);

    const res = await app.inject({ method: 'GET', url: `/api/v1/deliveries/${deliveryId}` });
    const dto = res.json() as { sourceDocuments: { validation?: Record<string, unknown> }[] };
    const v = dto.sourceDocuments[0]!.validation!;
    expect(v.hasMismatch).toBe(false);
    expect(v.warnings).toHaveLength(1);
    expect(v.problemItemIds).toEqual([doc.itemIds[0]]);
  });

  it('устаревший снимок: текст остаётся, подсветки нет', async () => {
    const doc = await makeUpd('О-33', [{ name: 'Труба', qty: '1' }]);
    // В снимке пять позиций, а в базе одна: он описывает другой список.
    await setValidation(doc.id, {
      hasMismatch: true,
      checks: [failedRowCheck(1)],
      itemsCountActual: 5,
    });
    const deliveryId = await makeDelivery();
    await link(deliveryId, doc.id);

    const res = await app.inject({ method: 'GET', url: `/api/v1/deliveries/${deliveryId}` });
    const dto = res.json() as { sourceDocuments: { validation?: Record<string, unknown> }[] };
    expect((dto.sourceDocuments[0]!.validation!.failedChecks as unknown[]).length).toBe(1);
    expect(dto.sourceDocuments[0]!.validation!.problemItemIds).toEqual([]);
  });

  it('фильтр doc_attention отбирает и расхождение, и подозрение', async () => {
    const mismatchDoc = await makeUpd('О-34', [{ name: 'Труба', qty: '2' }]);
    await setValidation(mismatchDoc.id, {
      hasMismatch: true,
      checks: [failedRowCheck(1)],
      itemsCountActual: 1,
    });
    const warnDoc = await makeUpd('О-35', [{ name: 'Кабель', qty: '796' }]);
    await setValidation(warnDoc.id, {
      hasMismatch: false,
      warnings: [{ name: 'unit_code_as_qty', scope: { row: 1 } }],
      itemsCountActual: 1,
    });
    const cleanDoc = await makeUpd('О-36', [{ name: 'Отвод', qty: '4' }]);

    const withMismatch = await makeDelivery();
    await link(withMismatch, mismatchDoc.id);
    const withWarning = await makeDelivery();
    await link(withWarning, warnDoc.id);
    const healthy = await makeDelivery();
    await link(healthy, cleanDoc.id);

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/deliveries?limit=100&features=doc_attention',
    });
    const ids = (res.json() as { items: { id: string }[] }).items.map((d) => d.id);
    expect(ids).toContain(withMismatch);
    expect(ids).toContain(withWarning);
    expect(ids).not.toContain(healthy);
  });

  it('мониторинг видит сводку: она для него единственный источник', async () => {
    // Замечания в приёмках оставляет роль monitor, а documents.list:view есть
    // только у manager и contractor — уйти за подробностями в «Документы» он не
    // может. Если сводка не доедет до его DTO, вся затея бессмысленна.
    const doc = await makeUpd('О-37', [{ name: 'Труба', qty: '2' }]);
    await setValidation(doc.id, {
      hasMismatch: true,
      checks: [failedRowCheck(1)],
      itemsCountActual: 1,
    });
    const deliveryId = await makeDelivery();
    await link(deliveryId, doc.id);

    const asManager = currentUser;
    currentUser = { ...asManager, role: 'monitor' };
    try {
      const res = await app.inject({ method: 'GET', url: `/api/v1/deliveries/${deliveryId}` });
      expect(res.statusCode, res.body).toBe(200);
      const dto = res.json() as { sourceDocuments: { validation?: Record<string, unknown> }[] };
      expect(dto.sourceDocuments[0]!.validation).toBeDefined();
      expect(dto.sourceDocuments[0]!.validation!.problemItemIds).toEqual([doc.itemIds[0]]);
    } finally {
      currentUser = asManager;
    }
  });

  it('подтверждённая МОЛ приёмка сводки не получает и в очередь не попадает', async () => {
    // Сигнал нужен там, где его ещё можно отработать: от разбора документа до
    // «Подтвердить МОЛ» проходит в медиане 142 минуты, и это всё окно. У
    // закрытой приёмки правка невозможна, а плашка на ней превратила бы историю
    // в стену пометок — на момент выката таких приёмок 432 из 435. Разбор
    // архива остаётся ручной работой мониторинга.
    const doc = await makeUpd('О-38', [{ name: 'Труба', qty: '2' }]);
    await setValidation(doc.id, {
      hasMismatch: true,
      checks: [failedRowCheck(1)],
      itemsCountActual: 1,
    });
    const deliveryId = await makeDelivery();
    await link(deliveryId, doc.id);

    // Пока приёмка открыта — сводка есть.
    const open = await app.inject({ method: 'GET', url: `/api/v1/deliveries/${deliveryId}` });
    expect(
      (open.json() as { sourceDocuments: { validation?: unknown }[] }).sourceDocuments[0]!
        .validation,
    ).toBeDefined();

    await sql`
      UPDATE deliveries SET status_id = (
        SELECT id FROM statuses WHERE code = 'confirmed_mol' AND entity_type = 'delivery'
      ) WHERE id = ${deliveryId}`;

    const closed = await app.inject({ method: 'GET', url: `/api/v1/deliveries/${deliveryId}` });
    const closedDoc = (closed.json() as { sourceDocuments: Record<string, unknown>[] })
      .sourceDocuments[0]!;
    expect('validation' in closedDoc).toBe(false);

    // Та же форма в списке — иначе карточка и список разошлись бы.
    const list = await app.inject({ method: 'GET', url: '/api/v1/deliveries?limit=100' });
    const fromList = (
      list.json() as { items: { id: string; sourceDocuments?: Record<string, unknown>[] }[] }
    ).items.find((d) => d.id === deliveryId);
    expect('validation' in (fromList!.sourceDocuments![0] ?? {})).toBe(false);

    const queue = await app.inject({
      method: 'GET',
      url: '/api/v1/deliveries?limit=100&features=doc_attention',
    });
    const ids = (queue.json() as { items: { id: string }[] }).items.map((d) => d.id);
    expect(ids).not.toContain(deliveryId);
  });

  it('покрытие позиций: доехали не все — DTO это показывает', async () => {
    // Воспроизведение приёмки 13157: в документе три позиции, в приёмке две.
    const doc = await makeUpd('О-39', [
      { name: 'Трубка 13x035', qty: '300', unit: 'м' },
      { name: 'Трубка 13x042', qty: '230', unit: 'м' },
      { name: 'Трубка 13x048', qty: '60', unit: 'м' },
    ]);
    const deliveryId = await makeDelivery();
    await link(deliveryId, doc.id);

    // Планшет присылает усечённый список — так теряется позиция на бою.
    const after = await upsert({
      id: deliveryId,
      statusCode: 'filled',
      siteId,
      items: [
        {
          nameRaw: 'Трубка 13x042',
          qtyActual: '230',
          unit: 'м',
          lineNo: 1,
          sourceDocumentId: doc.id,
          sourceDocumentItemId: doc.itemIds[1],
        },
        {
          nameRaw: 'Трубка 13x048',
          qtyActual: '60',
          unit: 'м',
          lineNo: 2,
          sourceDocumentId: doc.id,
          sourceDocumentItemId: doc.itemIds[2],
        },
      ],
    });
    expect(after.statusCode, after.body).toBe(200);

    const single = await app.inject({ method: 'GET', url: `/api/v1/deliveries/${deliveryId}` });
    const dto = single.json() as {
      sourceDocuments: { itemsCount?: number; coveredItemsCount?: number }[];
    };
    expect(dto.sourceDocuments[0]!.itemsCount).toBe(3);
    expect(dto.sourceDocuments[0]!.coveredItemsCount).toBe(2);

    // Та же форма в списке — счётчик считается на странице одним запросом.
    const list = await app.inject({ method: 'GET', url: '/api/v1/deliveries?limit=100' });
    const fromList = (
      list.json() as { items: { id: string; sourceDocuments?: unknown[] }[] }
    ).items.find((d) => d.id === deliveryId);
    expect(fromList?.sourceDocuments).toEqual(dto.sourceDocuments);
  });

  // ── Согласованность признака «Требует проверки» ──────────────────────────
  //
  // Фильтр, значок в списке и колонка выгрузки обязаны отбирать ОДНИ И ТЕ ЖЕ
  // приёмки. До правки каждый считал своё: фильтр учитывал сверку фото, а
  // значок и выгрузка — только сводки связанных документов, и приёмка с
  // сигналом лишь от фото попадала в отфильтрованную выдачу, выглядя чистой.

  async function makePhotoWithValidation(deliveryId: string, hasSignal: boolean) {
    const photoId = randomUUID();
    await sql`
      INSERT INTO delivery_photos (id, delivery_id, kind, stage, s3_key, content_hash)
      VALUES (${photoId}, ${deliveryId}, 'document', 'before', ${`test/${photoId}.jpg`}, ${randomUUID().replace(/-/g, '')})`;
    const validation = hasSignal
      ? {
          hasMismatch: true,
          checkedAt: new Date().toISOString(),
          checks: [
            {
              name: 'row_qty_price',
              scope: { row: 1 },
              expected: 2400,
              actual: 38400,
              diff: 36000,
              tolerance: 2.4,
              ok: false,
            },
          ],
        }
      : { hasMismatch: false, checkedAt: new Date().toISOString(), checks: [] };
    await sql`
      INSERT INTO photo_recognized_items (id, delivery_photo_id, parser, validation)
      VALUES (${randomUUID()}, ${photoId}, 'photo_v1', ${JSON.stringify(validation)}::jsonb)`;
  }

  it('сигнал только от фото: и фильтр, и признак в DTO его видят', async () => {
    const deliveryId = await makeDelivery();
    await makePhotoWithValidation(deliveryId, true);

    const single = await app.inject({ method: 'GET', url: `/api/v1/deliveries/${deliveryId}` });
    expect((single.json() as { docAttention?: boolean }).docAttention).toBe(true);

    const list = await app.inject({ method: 'GET', url: '/api/v1/deliveries?limit=100' });
    const fromList = (
      list.json() as { items: { id: string; docAttention?: boolean }[] }
    ).items.find((d) => d.id === deliveryId);
    expect(fromList?.docAttention).toBe(true);

    const queue = await app.inject({
      method: 'GET',
      url: '/api/v1/deliveries?limit=100&features=doc_attention',
    });
    expect((queue.json() as { items: { id: string }[] }).items.map((d) => d.id)).toContain(
      deliveryId,
    );
  });

  it('здоровое фото сигнала не даёт — ни в DTO, ни в очереди', async () => {
    const deliveryId = await makeDelivery();
    await makePhotoWithValidation(deliveryId, false);

    const single = await app.inject({ method: 'GET', url: `/api/v1/deliveries/${deliveryId}` });
    expect((single.json() as { docAttention?: boolean }).docAttention).toBe(false);

    const queue = await app.inject({
      method: 'GET',
      url: '/api/v1/deliveries?limit=100&features=doc_attention',
    });
    expect((queue.json() as { items: { id: string }[] }).items.map((d) => d.id)).not.toContain(
      deliveryId,
    );
  });

  it('признак и очередь совпадают на всей странице списка', async () => {
    // Главный инвариант: не бывает строки со значком вне фильтра и наоборот.
    const withDoc = await makeDelivery();
    const doc = await makeUpd('О-41', [{ name: 'Труба', qty: '2' }]);
    await setValidation(doc.id, {
      hasMismatch: true,
      checks: [failedRowCheck(1)],
      itemsCountActual: 1,
    });
    await link(withDoc, doc.id);
    const withPhoto = await makeDelivery();
    await makePhotoWithValidation(withPhoto, true);
    await makeDelivery();

    const list = await app.inject({ method: 'GET', url: '/api/v1/deliveries?limit=200' });
    const flagged = new Set(
      (list.json() as { items: { id: string; docAttention?: boolean }[] }).items
        .filter((d) => d.docAttention === true)
        .map((d) => d.id),
    );
    const queue = await app.inject({
      method: 'GET',
      url: '/api/v1/deliveries?limit=200&features=doc_attention',
    });
    const inQueue = new Set((queue.json() as { items: { id: string }[] }).items.map((d) => d.id));

    expect([...flagged].sort()).toEqual([...inQueue].sort());
    expect(flagged.has(withDoc)).toBe(true);
    expect(flagged.has(withPhoto)).toBe(true);
  });

  it('подтверждённая МОЛ приёмка признака не получает даже с фото-сигналом', async () => {
    const deliveryId = await makeDelivery();
    await makePhotoWithValidation(deliveryId, true);
    await sql`
      UPDATE deliveries SET status_id = (
        SELECT id FROM statuses WHERE code = 'confirmed_mol' AND entity_type = 'delivery'
      ) WHERE id = ${deliveryId}`;

    const single = await app.inject({ method: 'GET', url: `/api/v1/deliveries/${deliveryId}` });
    expect((single.json() as { docAttention?: boolean }).docAttention).toBe(false);
  });
  describe('единица измерения восстанавливается из документа', () => {
    /** Единицы строк приёмки по порядку. */
    async function unitsOf(deliveryId: string): Promise<string[]> {
      const rows = await sql<{ unit: string }[]>`
        SELECT unit FROM delivery_items WHERE delivery_id = ${deliveryId} ORDER BY line_no`;
      return rows.map((r) => r.unit);
    }

    const itemFromDoc = (
      upd: { id: string; itemIds: string[] },
      over: Record<string, unknown> = {},
    ) => ({
      nameRaw: 'Плиты минераловатные',
      qtyActual: '30',
      unit: 'шт',
      lineNo: 1,
      sourceDocumentId: upd.id,
      sourceDocumentItemId: upd.itemIds[0],
      ...over,
    });

    it('планшет прислал «шт» на финализации — берём единицу документа', async () => {
      // Ровно потеря Stage2FormViewModel: форма знает «м³», а в запрос уезжает «шт».
      const upd = await makeUpd('ЕД-1', [{ name: 'Плиты минераловатные', qty: '30', unit: 'м³' }]);
      const deliveryId = randomUUID();
      await upsertFromTablet({
        id: deliveryId,
        statusCode: 'filled',
        siteId,
        sourceDocumentIds: [upd.id],
        items: [itemFromDoc(upd)],
      });

      const res = await upsertFromTablet({
        id: deliveryId,
        statusCode: 'confirmed_mol',
        siteId,
        sourceDocumentIds: [upd.id],
        items: [itemFromDoc(upd)],
      });

      expect(res.statusCode, res.body).toBe(200);
      expect(await unitsOf(deliveryId)).toEqual(['м³']);
    });

    it('оба этапа офлайн: приёмка впервые приезжает как confirmed_mol', async () => {
      // Очередь мутаций схлопывает upsert'ы в последний, поэтому строки в БД ещё
      // нет и ветка create обязана уметь то же, что update.
      const upd = await makeUpd('ЕД-2', [{ name: 'Кабель', qty: '84', unit: 'м' }]);
      const deliveryId = randomUUID();

      const res = await upsertFromTablet({
        id: deliveryId,
        statusCode: 'confirmed_mol',
        siteId,
        sourceDocumentIds: [upd.id],
        items: [itemFromDoc(upd, { nameRaw: 'Кабель', qtyActual: '84' })],
      });

      expect(res.statusCode, res.body).toBe(200);
      expect(await unitsOf(deliveryId)).toEqual(['м']);
    });

    it('запрос без поля unit — так шлёт старый APK', async () => {
      const upd = await makeUpd('ЕД-3', [{ name: 'Гайка', qty: '70', unit: 'кг' }]);
      const deliveryId = randomUUID();
      const { unit: _unit, ...withoutUnit } = itemFromDoc(upd, {
        nameRaw: 'Гайка',
        qtyActual: '70',
      });

      const res = await upsertFromTablet({
        id: deliveryId,
        statusCode: 'confirmed_mol',
        siteId,
        sourceDocumentIds: [upd.id],
        items: [withoutUnit],
      });

      expect(res.statusCode, res.body).toBe(200);
      expect(await unitsOf(deliveryId)).toEqual(['кг']);
    });

    it('портал сохраняет осознанное «шт»: там единицу выбирают руками', async () => {
      const upd = await makeUpd('ЕД-4', [{ name: 'Шайба', qty: '75', unit: 'кг' }]);
      const deliveryId = randomUUID();

      const res = await upsert({
        id: deliveryId,
        statusCode: 'confirmed_mol',
        siteId,
        sourceDocumentIds: [upd.id],
        items: [itemFromDoc(upd, { nameRaw: 'Шайба', qtyActual: '75' })],
      });

      expect(res.statusCode, res.body).toBe(200);
      expect(await unitsOf(deliveryId)).toEqual(['шт']);
    });

    it('осознанную единицу планшета не трогаем', async () => {
      const upd = await makeUpd('ЕД-5', [{ name: 'Труба', qty: '12', unit: 'м' }]);
      const deliveryId = randomUUID();

      const res = await upsertFromTablet({
        id: deliveryId,
        statusCode: 'confirmed_mol',
        siteId,
        sourceDocumentIds: [upd.id],
        items: [itemFromDoc(upd, { nameRaw: 'Труба', qtyActual: '12', unit: 'пог.м' })],
      });

      expect(res.statusCode, res.body).toBe(200);
      expect(await unitsOf(deliveryId)).toEqual(['пог.м']);
    });

    it('до финализации ничего не подменяем', async () => {
      const upd = await makeUpd('ЕД-6', [{ name: 'Профиль', qty: '5', unit: 'м' }]);
      const deliveryId = randomUUID();

      const res = await upsertFromTablet({
        id: deliveryId,
        statusCode: 'filled',
        siteId,
        sourceDocumentIds: [upd.id],
        items: [itemFromDoc(upd, { nameRaw: 'Профиль', qtyActual: '5' })],
      });

      expect(res.statusCode, res.body).toBe(200);
      expect(await unitsOf(deliveryId)).toEqual(['шт']);
    });

    it('строка чужого документа не даёт единицу', async () => {
      // Происхождение указывает на свой документ, а ссылка на строку — на чужой:
      // в схеме это два независимых FK, и согласованность не гарантирована.
      const mine = await makeUpd('ЕД-7', [{ name: 'Уголок', qty: '3', unit: 'шт' }]);
      const foreign = await makeUpd('ЕД-8', [{ name: 'Уголок', qty: '3', unit: 'т' }]);
      const deliveryId = randomUUID();

      const res = await upsertFromTablet({
        id: deliveryId,
        statusCode: 'confirmed_mol',
        siteId,
        sourceDocumentIds: [mine.id],
        items: [
          itemFromDoc(mine, {
            nameRaw: 'Уголок',
            qtyActual: '3',
            sourceDocumentItemId: foreign.itemIds[0],
          }),
        ],
      });

      expect(res.statusCode, res.body).toBe(200);
      expect(await unitsOf(deliveryId)).toEqual(['шт']);
      const [item] = await itemsOf(deliveryId);
      expect(item!.source_document_id).toBe(mine.id);
      expect(item!.source_document_item_id).toBeNull();
    });

    it('отвязанный документ единицу не отдаёт', async () => {
      const upd = await makeUpd('ЕД-9', [{ name: 'Сетка', qty: '15', unit: 'м2' }]);
      const deliveryId = randomUUID();
      await upsertFromTablet({
        id: deliveryId,
        statusCode: 'filled',
        siteId,
        sourceDocumentIds: [upd.id],
        items: [itemFromDoc(upd, { nameRaw: 'Сетка', qtyActual: '15' })],
      });
      expect((await unlink(deliveryId, upd.id)).statusCode).toBe(200);

      const before = await itemsOf(deliveryId);
      const res = await upsertFromTablet({
        id: deliveryId,
        statusCode: 'confirmed_mol',
        siteId,
        sourceDocumentIds: [],
        items: [
          {
            id: before[0]!.id,
            nameRaw: 'Сетка',
            qtyActual: '15',
            unit: 'шт',
            lineNo: 1,
          },
        ],
      });

      expect(res.statusCode, res.body).toBe(200);
      expect(await unitsOf(deliveryId)).toEqual(['шт']);
    });
  });

  /**
   * Строки планшета без происхождения. Боевой случай — приёмка 24687: 2 Этап
   * из черновика прислал строки с чужими id, без ссылки на документ и с «шт»
   * вместо «м2», и прежние ключи сопоставления на них промахнулись.
   */
  describe('строки планшета без происхождения: сопоставление по названию', () => {
    async function rowsOf(deliveryId: string) {
      return await sql<
        {
          name_raw: string;
          unit: string;
          line_no: number;
          source_document_id: string | null;
          source_document_item_id: string | null;
        }[]
      >`SELECT name_raw, unit, line_no, source_document_id, source_document_item_id
          FROM delivery_items WHERE delivery_id = ${deliveryId} ORDER BY line_no`;
    }

    async function versionNow(deliveryId: string): Promise<number> {
      const [row] = await sql<{ version: number }[]>`
        SELECT version FROM deliveries WHERE id = ${deliveryId}`;
      return row!.version;
    }

    const NAMES = [
      'Стеклопакет 880х1448 - 8 шт.',
      'Стеклопакет 780х1348 - 4 шт.',
      'Уплотнитель EPDM',
    ] as const;
    const UNITS = ['м2', 'м2', 'шт'] as const;
    const QTYS = ['10.192', '4.204', '5'] as const;

    const makeGlassUpd = (docNumber: string) =>
      makeUpd(
        docNumber,
        NAMES.map((name, idx) => ({ name, qty: QTYS[idx]!, unit: UNITS[idx]! })),
      );

    /** 1 Этап: строки документа с происхождением и единицей документа. */
    async function stage1(docNumber: string) {
      const upd = await makeGlassUpd(docNumber);
      const deliveryId = randomUUID();
      const res = await upsertFromTablet({
        id: deliveryId,
        statusCode: 'filled',
        siteId,
        sourceDocumentIds: [upd.id],
        items: NAMES.map((nameRaw, idx) => ({
          nameRaw,
          qtyActual: QTYS[idx],
          unit: UNITS[idx],
          lineNo: idx + 1,
          sourceDocumentId: upd.id,
          sourceDocumentItemId: upd.itemIds[idx],
        })),
      });
      expect(res.statusCode, res.body).toBe(200);
      return { upd, deliveryId };
    }

    /** 2 Этап из черновика: первая строка удалена, id чужие, «шт», без происхождения. */
    const stage2Items = () =>
      NAMES.slice(1).map((nameRaw, idx) => ({
        id: randomUUID(),
        nameRaw,
        qtyActual: QTYS[idx + 1],
        unit: 'шт',
        lineNo: idx + 1,
      }));

    it('планшет: строки узнаются по названию, единица возвращается из документа', async () => {
      const { upd, deliveryId } = await stage1('НМ-1');

      const res = await upsertFromTablet({
        id: deliveryId,
        statusCode: 'confirmed_mol',
        siteId,
        baseVersion: await versionNow(deliveryId),
        sourceDocumentIds: [upd.id],
        items: stage2Items(),
      });

      expect(res.statusCode, res.body).toBe(200);
      expect(await rowsOf(deliveryId)).toEqual([
        {
          name_raw: NAMES[1],
          unit: 'м2',
          line_no: 1,
          source_document_id: upd.id,
          source_document_item_id: upd.itemIds[1],
        },
        {
          name_raw: NAMES[2],
          unit: 'шт',
          line_no: 2,
          source_document_id: upd.id,
          source_document_item_id: upd.itemIds[2],
        },
      ]);
    });

    it('портал: тот же запрос без заголовка планшета — прежнее поведение', async () => {
      const { upd, deliveryId } = await stage1('НМ-2');

      const res = await upsert({
        id: deliveryId,
        statusCode: 'confirmed_mol',
        siteId,
        baseVersion: await versionNow(deliveryId),
        sourceDocumentIds: [upd.id],
        items: stage2Items(),
      });

      expect(res.statusCode, res.body).toBe(200);
      const rows = await rowsOf(deliveryId);
      expect(rows.map((r) => r.source_document_id)).toEqual([null, null]);
      expect(rows.map((r) => r.unit)).toEqual(['шт', 'шт']);
    });

    it('не финализация (filled): привязка возвращается, единица остаётся присланной', async () => {
      // Единицу восстанавливает только финализация 2 Этапа (unitModeFor), а
      // привязку — любой запрос планшета.
      const { upd, deliveryId } = await stage1('НМ-3');

      const res = await upsertFromTablet({
        id: deliveryId,
        statusCode: 'filled',
        siteId,
        baseVersion: await versionNow(deliveryId),
        sourceDocumentIds: [upd.id],
        items: stage2Items(),
      });

      expect(res.statusCode, res.body).toBe(200);
      const rows = await rowsOf(deliveryId);
      expect(rows.map((r) => r.source_document_item_id)).toEqual([upd.itemIds[1], upd.itemIds[2]]);
      expect(rows.map((r) => r.unit)).toEqual(['шт', 'шт']);
    });

    it('создание сразу подтверждённой приёмки без происхождения: строки узнаются по названию', async () => {
      // Оба этапа ушли офлайн одним запросом — наследовать при создании не от
      // чего, поэтому строки сопоставляются с позициями привязанного документа.
      const upd = await makeGlassUpd('НМ-4');
      const deliveryId = randomUUID();

      const res = await upsertFromTablet({
        id: deliveryId,
        statusCode: 'confirmed_mol',
        siteId,
        sourceDocumentIds: [upd.id],
        items: NAMES.map((nameRaw, idx) => ({
          id: randomUUID(),
          nameRaw,
          qtyActual: QTYS[idx],
          unit: 'шт',
          lineNo: idx + 1,
        })),
      });

      expect(res.statusCode, res.body).toBe(200);
      const rows = await rowsOf(deliveryId);
      expect(rows.map((r) => r.source_document_item_id)).toEqual(upd.itemIds);
      expect(rows.map((r) => r.unit)).toEqual(['м2', 'м2', 'шт']);
    });

    it('создание без заголовка планшета — без привязки, как раньше', async () => {
      const upd = await makeGlassUpd('НМ-5');
      const deliveryId = randomUUID();

      const res = await upsert({
        id: deliveryId,
        statusCode: 'confirmed_mol',
        siteId,
        sourceDocumentIds: [upd.id],
        items: NAMES.map((nameRaw, idx) => ({
          nameRaw,
          qtyActual: QTYS[idx],
          unit: 'шт',
          lineNo: idx + 1,
        })),
      });

      expect(res.statusCode, res.body).toBe(200);
      expect((await rowsOf(deliveryId)).every((r) => r.source_document_id === null)).toBe(true);
    });

    it('создание приёмки не встаёт во взаимную блокировку с переразбором документа', async () => {
      // T0 делает то, что обычный переразбор воркера: UPDATE документа, затем
      // DELETE и INSERT его позиций (worker.ts, без правок количества). Создание
      // со ссылками на позиции стартует, пока T0 держит документ. Раньше оно
      // успевало взять KEY SHARE на позиции и вставало ждать документ, а T0 на
      // DELETE ждал позиции — цикл, 40P01. Теперь создание первым делом ждёт
      // документ и позиций не трогает.
      const upd = await makeGlassUpd('НМ-6');
      const deliveryId = randomUUID();

      let locked!: () => void;
      let proceed!: () => void;
      const lockedP = new Promise<void>((r) => (locked = r));
      const proceedP = new Promise<void>((r) => (proceed = r));
      const t0 = sql.begin(async (tx) => {
        await tx`UPDATE source_documents SET updated_at = now() WHERE id = ${upd.id}`;
        locked();
        await proceedP;
        await tx`DELETE FROM source_document_items WHERE source_document_id = ${upd.id}`;
        for (const [idx, name] of NAMES.entries()) {
          await tx`
            INSERT INTO source_document_items (id, source_document_id, name_raw, qty, unit, line_no)
            VALUES (${randomUUID()}, ${upd.id}, ${name}, ${QTYS[idx]!}, ${UNITS[idx]!}, ${idx + 1})`;
        }
      });
      await lockedP;

      const createP = upsertFromTablet({
        id: deliveryId,
        statusCode: 'filled',
        siteId,
        sourceDocumentIds: [upd.id],
        items: NAMES.map((nameRaw, idx) => ({
          nameRaw,
          qtyActual: QTYS[idx],
          unit: UNITS[idx],
          lineNo: idx + 1,
          sourceDocumentId: upd.id,
          sourceDocumentItemId: upd.itemIds[idx],
        })),
      });
      await waitForLockWaiter('%from "source_documents"%for update');
      proceed();
      await t0;
      const res = await createP;

      expect(res.statusCode, res.body).toBe(200);
      // Ссылки на старые позиции устарели и отброшены, документ остался.
      const rows = await rowsOf(deliveryId);
      expect(rows.every((r) => r.source_document_id === upd.id)).toBe(true);
      expect(rows.every((r) => r.source_document_item_id === null)).toBe(true);
    });
  });

  /** Адресный ремонт приёмки — domain/operations/relink-delivery-items.ts. */
  describe('ремонт: возврат привязки строкам приёмки', () => {
    type Row = {
      id: string;
      unit: string;
      source_document_id: string | null;
      source_document_item_id: string | null;
    };

    /** Приёмка в состоянии 24687: строки УПД без привязки и с «шт». */
    async function brokenDelivery(docNumber: string) {
      const upd = await makeUpd(docNumber, [
        { name: 'Стеклопакет 880х1448 - 8 шт.', qty: '10.192', unit: 'м2' },
        { name: 'Стеклопакет 780х1348 - 4 шт.', qty: '4.204', unit: 'м2' },
      ]);
      await sql`UPDATE source_document_items SET price = 6487.81 WHERE source_document_id = ${upd.id}`;
      const deliveryId = randomUUID();
      const res = await upsertFromTablet({
        id: deliveryId,
        statusCode: 'filled',
        siteId,
        sourceDocumentIds: [upd.id],
        items: [
          {
            nameRaw: 'Стеклопакет 880х1448 - 8 шт.',
            qtyActual: '10.192',
            price: '6487.81',
            unit: 'м2',
            lineNo: 1,
          },
          {
            nameRaw: 'Стеклопакет 780х1348 - 4 шт.',
            qtyActual: '4.204',
            price: '6487.81',
            unit: 'м2',
            lineNo: 2,
          },
        ].map((it, idx) => ({
          ...it,
          sourceDocumentId: upd.id,
          sourceDocumentItemId: upd.itemIds[idx],
        })),
      });
      expect(res.statusCode, res.body).toBe(200);
      await sql`
        UPDATE delivery_items
           SET source_document_id = NULL, source_document_item_id = NULL, unit = 'шт'
         WHERE delivery_id = ${deliveryId}`;
      const items = await sql<{ id: string }[]>`
        SELECT id FROM delivery_items WHERE delivery_id = ${deliveryId} ORDER BY line_no`;
      const [v] = await sql<
        { version: number }[]
      >`SELECT version FROM deliveries WHERE id = ${deliveryId}`;
      const input: RelinkInput = {
        deliveryId,
        documentId: upd.id,
        expectedVersion: v!.version,
        pairs: items.map((it, idx) => ({ itemId: it.id, sourceDocumentItemId: upd.itemIds[idx]! })),
      };
      return { upd, deliveryId, input };
    }

    const run = (input: RelinkInput) => sql.begin((tx) => relinkDeliveryItems(tx, input));

    async function snapshot(deliveryId: string) {
      const [d] = await sql<
        { version: number }[]
      >`SELECT version FROM deliveries WHERE id = ${deliveryId}`;
      const rows = await sql<Row[]>`
        SELECT id, unit, source_document_id, source_document_item_id
          FROM delivery_items WHERE delivery_id = ${deliveryId} ORDER BY line_no`;
      return { version: d!.version, rows: [...rows] };
    }

    it('возвращает привязку и единицу документа, поднимает версию', async () => {
      const { upd, deliveryId, input } = await brokenDelivery('РМ-1');

      const result = await run(input);

      expect(result.versionAfter).toBe(input.expectedVersion + 1);
      const after = await snapshot(deliveryId);
      expect(after.version).toBe(input.expectedVersion + 1);
      expect(after.rows.map((r) => r.source_document_item_id)).toEqual(upd.itemIds);
      expect(after.rows.map((r) => r.source_document_id)).toEqual([upd.id, upd.id]);
      expect(after.rows.map((r) => r.unit)).toEqual(['м2', 'м2']);
    });

    it('ранний отказ: версия не совпала — ничего не изменено', async () => {
      const { deliveryId, input } = await brokenDelivery('РМ-2');
      const before = await snapshot(deliveryId);

      await expect(
        run({ ...input, expectedVersion: input.expectedVersion + 5 }),
      ).rejects.toBeInstanceOf(RelinkRefusedError);
      expect(await snapshot(deliveryId)).toEqual(before);
    });

    it('поздний отказ после повышения версии: изменилась цена — откат целиком', async () => {
      const { deliveryId, input } = await brokenDelivery('РМ-3');
      await sql`UPDATE delivery_items SET price = 1 WHERE id = ${input.pairs[1]!.itemId}`;
      const before = await snapshot(deliveryId);

      await expect(run(input)).rejects.toThrow(/не совпали/);
      const after = await snapshot(deliveryId);
      expect(after).toEqual(before);
      expect(after.rows.every((r) => r.source_document_id === null && r.unit === 'шт')).toBe(true);
    });

    it('повторный запуск после успеха отказывает', async () => {
      const { input } = await brokenDelivery('РМ-4');
      await run(input);

      await expect(run(input)).rejects.toBeInstanceOf(RelinkRefusedError);
      await expect(
        run({ ...input, expectedVersion: input.expectedVersion + 1 }),
      ).rejects.toBeInstanceOf(RelinkRefusedError);
    });

    it('сохранение со старой версией после ремонта получает 409, строки целы', async () => {
      const { upd, deliveryId, input } = await brokenDelivery('РМ-5');
      await run(input);
      const repaired = await snapshot(deliveryId);

      const res = await upsertFromTablet({
        id: deliveryId,
        statusCode: 'confirmed_mol',
        siteId,
        baseVersion: input.expectedVersion,
        sourceDocumentIds: [upd.id],
        items: [
          { nameRaw: 'Стеклопакет 880х1448 - 8 шт.', qtyActual: '10.192', unit: 'шт', lineNo: 1 },
        ],
      });

      expect(res.statusCode, res.body).toBe(409);
      expect(await snapshot(deliveryId)).toEqual(repaired);
    });

    it('откат транзакции после успешного ремонта ничего не оставляет (сухой прогон)', async () => {
      const { deliveryId, input } = await brokenDelivery('РМ-6');
      const before = await snapshot(deliveryId);

      await expect(
        sql.begin(async (tx) => {
          await relinkDeliveryItems(tx, input);
          throw new Error('dry run');
        }),
      ).rejects.toThrow('dry run');
      expect(await snapshot(deliveryId)).toEqual(before);
    });

    it('строк в приёмке больше, чем пар, — отказ', async () => {
      const { deliveryId, input } = await brokenDelivery('РМ-7');
      const before = await snapshot(deliveryId);

      await expect(run({ ...input, pairs: input.pairs.slice(0, 1) })).rejects.toThrow(/состав/);
      expect(await snapshot(deliveryId)).toEqual(before);
    });
  });
});
