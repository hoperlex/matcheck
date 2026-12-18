/**
 * Приёмка и отгрузка со ссылкой на удалённый документ (реальный PostgreSQL).
 *
 * Случай с боя 18.12.2026: УПД удалили на портале, а планшет прислал приёмку
 * с её id. Проверка источников выбирала только существующие строки, поэтому
 * отсутствующий id проходил её молча, а вставка связи падала на внешнем ключе:
 * 500. Пятисотые планшет повторяет бесконечно. Теперь ответ — 404
 * source_document_not_found («УПД не найдена»): ничего не записано, повтор
 * даёт тот же ответ, а планшет на 404 повторы прекращает и показывает
 * мутацию в «Очереди» с причиной.
 *
 * Набор интеграционный: внешний ключ, откат транзакции и ожидание блокировки
 * строки документа на моках не воспроизводятся.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<база>
 * Без переменной набор пропускается.
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { drizzle } from 'drizzle-orm/postgres-js';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deliveryRoutes } from '../../src/routes/deliveries.js';
import { shipmentRoutes } from '../../src/routes/shipments.js';
import * as schema from '../../src/db/schema.js';
import type { AuthUser } from '../../src/plugins/auth.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

suite('удалённый документ в приёмке и отгрузке (реальный PostgreSQL)', { timeout: 40_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;
  let currentUser: AuthUser;

  const siteId = randomUUID();
  const inspectorId = randomUUID();
  const managerId = randomUUID();
  const inspectorSession = randomUUID();
  const managerSession = randomUUID();

  const asInspector: AuthUser = {
    id: inspectorId,
    role: 'inspector_kpp',
    siteId,
    contractorCustomerId: null,
    sessionId: inspectorSession,
  };
  const asManager: AuthUser = {
    id: managerId,
    role: 'manager',
    siteId: null,
    contractorCustomerId: null,
    sessionId: managerSession,
  };

  beforeAll(async () => {
    // Пул на 6: ответ держит одно соединение, «чужая» транзакция с блокировкой
    // документа — второе, ожидание по pg_stat_activity — третье.
    sql = postgres(TEST_DATABASE_URL!, { max: 6 });
    app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorate('db', drizzle(sql, { schema }) as never);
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
    await app.register(shipmentRoutes);
    await app.ready();

    await sql`INSERT INTO sites (id, code, name) VALUES (${siteId}, ${'IDS'}, 'Integration deleted source')
      ON CONFLICT DO NOTHING`;
    await sql`INSERT INTO users (id, email, password_hash, role, site_id) VALUES
      (${inspectorId}, ${`ids-i-${inspectorId}@test`}, 'x', 'inspector_kpp', ${siteId}),
      (${managerId}, ${`ids-m-${managerId}@test`}, 'x', 'manager', NULL)
      ON CONFLICT DO NOTHING`;
    await sql`INSERT INTO sessions (id, user_id) VALUES
      (${inspectorSession}, ${inspectorId}), (${managerSession}, ${managerId})
      ON CONFLICT DO NOTHING`;
  });

  afterAll(async () => {
    await app?.close();
    if (!sql) return;
    // Строки операций ссылаются на документы с RESTRICT — операции удаляем первыми.
    await sql`DELETE FROM deliveries WHERE site_id = ${siteId}`;
    await sql`DELETE FROM shipments WHERE site_id = ${siteId}`;
    await sql`DELETE FROM source_documents WHERE site_id = ${siteId}`;
    await sql`DELETE FROM sessions WHERE user_id IN (${inspectorId}, ${managerId})`;
    await sql`DELETE FROM users WHERE id IN (${inspectorId}, ${managerId})`;
    await sql`DELETE FROM sites WHERE id = ${siteId}`;
    await sql.end({ timeout: 5 });
  });

  async function makeDoc(direction: 'inbound' | 'outbound'): Promise<string> {
    const id = randomUUID();
    await sql`
      INSERT INTO source_documents (id, kind, direction, status, origin, site_id, doc_number, doc_date, total_sum, parsed_at)
      VALUES (${id}, 'upd', ${direction}, 'parsed', 'manual_pdf', ${siteId}, ${`IDS-${id.slice(0, 6)}`}, now(), '100.00', now())`;
    return id;
  }

  /** Документ, которого уже нет: заведён и удалён, как на портале. */
  async function deletedDoc(direction: 'inbound' | 'outbound'): Promise<string> {
    const id = await makeDoc(direction);
    await sql`DELETE FROM source_documents WHERE id = ${id}`;
    return id;
  }

  const item = (sourceDocumentId: string | null) => ({
    nameRaw: 'Кабель ВВГнг 3х2.5',
    unit: 'м',
    lineNo: 1,
    qtyActual: '10',
    sourceDocumentId,
  });

  const deliveryBody = (id: string | undefined, sourceDocumentIds: string[], items: unknown[] = []) => ({
    ...(id ? { id } : {}),
    statusCode: 'filled',
    siteId,
    items,
    sourceDocumentIds,
  });

  const shipmentBody = (id: string, sourceDocumentIds: string[], items: unknown[] = []) => ({
    id,
    statusCode: 'shipped',
    // Списание: получатель не нужен, проверяются только документы.
    kind: 'writeoff',
    siteId,
    shippedAt: '2026-12-18T09:00:00.000Z',
    items,
    sourceDocumentIds,
  });

  const post = (url: string, payload: unknown) => app.inject({ method: 'POST', url, payload: payload as object });

  async function count(table: 'deliveries' | 'shipments', id: string): Promise<number> {
    const rows =
      table === 'deliveries'
        ? await sql`SELECT 1 FROM deliveries WHERE id = ${id}`
        : await sql`SELECT 1 FROM shipments WHERE id = ${id}`;
    return rows.length;
  }

  async function deliveryChildren(id: string) {
    const [r] = await sql<{ sources: number; items: number; events: number }[]>`
      SELECT (SELECT count(*)::int FROM delivery_sources WHERE delivery_id = ${id}) AS sources,
             (SELECT count(*)::int FROM delivery_items WHERE delivery_id = ${id}) AS items,
             (SELECT count(*)::int FROM delivery_source_link_events WHERE delivery_id = ${id}) AS events`;
    return r!;
  }

  async function shipmentChildren(id: string) {
    const [r] = await sql<{ sources: number; items: number }[]>`
      SELECT (SELECT count(*)::int FROM shipment_sources WHERE shipment_id = ${id}) AS sources,
             (SELECT count(*)::int FROM shipment_items WHERE shipment_id = ${id}) AS items`;
    return r!;
  }

  function expectNotFound(res: { statusCode: number; body: string; json: () => unknown }) {
    expect(res.statusCode, res.body).toBe(404);
    expect(res.json()).toEqual({ error: 'source_document_not_found', message: 'УПД не найдена' });
  }

  /**
   * Документ удаляют в «чужой» транзакции, пока запрос ждёт блокировку его
   * строки: так проверка источников встречает id, который был жив, когда
   * маршрут его читал. Ждём, пока запрос встанет в очередь за блокировкой,
   * и только потом удаляем и отпускаем.
   */
  async function deleteWhileRequestWaits<T>(docId: string, request: () => Promise<T>): Promise<T> {
    let markLocked!: () => void;
    const locked = new Promise<void>((r) => (markLocked = r));
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const holder = sql.begin(async (tx) => {
      await tx`SELECT id FROM source_documents WHERE id = ${docId} FOR UPDATE`;
      markLocked();
      await released;
      await tx`DELETE FROM source_documents WHERE id = ${docId}`;
    });
    await locked;
    const pending = request();
    try {
      let waiting = false;
      for (let i = 0; i < 250 && !waiting; i++) {
        const rows = await sql`
          SELECT 1 FROM pg_stat_activity
           WHERE datname = current_database()
             AND wait_event_type = 'Lock'
             AND query ILIKE '%source_documents%for update%'`;
        waiting = rows.length > 0;
        if (!waiting) await new Promise((r) => setTimeout(r, 20));
      }
      expect(waiting, 'запрос не встал в ожидание блокировки документа').toBe(true);
    } finally {
      release();
      await holder;
    }
    return await pending;
  }

  describe('приёмка', () => {
    it('планшет: создание с удалённой УПД → 404, ничего не записано; повтор — тот же 404', async () => {
      currentUser = asInspector;
      const kept = await makeDoc('inbound');
      const gone = await deletedDoc('inbound');
      const id = randomUUID();
      const body = deliveryBody(id, [kept, gone], [item(gone)]);

      for (let attempt = 0; attempt < 2; attempt++) {
        expectNotFound(await post('/api/v1/deliveries', body));
        expect(await count('deliveries', id)).toBe(0);
        expect(await deliveryChildren(id)).toEqual({ sources: 0, items: 0, events: 0 });
        // Живой документ из того же запроса тоже не привязан: всё или ничего.
        const linkedKept = await sql`SELECT 1 FROM delivery_sources WHERE source_document_id = ${kept}`;
        expect(linkedKept.length).toBe(0);
      }
    });

    it('после 404 та же приёмка без удалённой УПД создаётся, повтор её не задваивает', async () => {
      currentUser = asInspector;
      const kept = await makeDoc('inbound');
      const gone = await deletedDoc('inbound');
      const id = randomUUID();
      expectNotFound(await post('/api/v1/deliveries', deliveryBody(id, [kept, gone], [item(gone)])));

      const fixed = deliveryBody(id, [kept], [item(kept)]);
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await post('/api/v1/deliveries', fixed);
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().sourceDocumentIds).toEqual([kept]);
        expect(await deliveryChildren(id)).toEqual({ sources: 1, items: 1, events: 1 });
      }
    });

    it('портал: создание без id с удалённой УПД → 404, приёмка не создана', async () => {
      currentUser = asManager;
      const gone = await deletedDoc('inbound');
      const before = await sql`SELECT 1 FROM deliveries WHERE site_id = ${siteId}`;
      expectNotFound(await post('/api/v1/deliveries', deliveryBody(undefined, [gone])));
      const after = await sql`SELECT 1 FROM deliveries WHERE site_id = ${siteId}`;
      expect(after.length).toBe(before.length);
    });

    it('привязка: документ удалён, пока привязка ждала его блокировку → 404, а не 500', async () => {
      currentUser = asManager;
      const id = randomUUID();
      const created = await post('/api/v1/deliveries', deliveryBody(id, []));
      expect(created.statusCode, created.body).toBe(200);
      const doc = await makeDoc('inbound');

      const res = await deleteWhileRequestWaits(doc, () =>
        post(`/api/v1/deliveries/${id}/link-source`, { sourceDocumentId: doc }),
      );
      expectNotFound(res);
      expect(await deliveryChildren(id)).toEqual({ sources: 0, items: 0, events: 0 });
    });
  });

  describe('отгрузка', () => {
    it('создание с удалённой УПД → 404, ничего не записано; повтор — тот же 404', async () => {
      currentUser = asInspector;
      const kept = await makeDoc('outbound');
      const gone = await deletedDoc('outbound');
      const id = randomUUID();
      const body = shipmentBody(id, [kept, gone], [item(gone)]);

      for (let attempt = 0; attempt < 2; attempt++) {
        expectNotFound(await post('/api/v1/shipments', body));
        expect(await count('shipments', id)).toBe(0);
        expect(await shipmentChildren(id)).toEqual({ sources: 0, items: 0 });
      }

      const fixed = await post('/api/v1/shipments', shipmentBody(id, [kept], [item(kept)]));
      expect(fixed.statusCode, fixed.body).toBe(200);
      expect(await shipmentChildren(id)).toEqual({ sources: 1, items: 1 });
    });

    it('привязка: документ удалён, пока привязка ждала его блокировку → 404, а не 500', async () => {
      currentUser = asManager;
      const id = randomUUID();
      const created = await post('/api/v1/shipments', shipmentBody(id, []));
      expect(created.statusCode, created.body).toBe(200);
      const doc = await makeDoc('outbound');

      const res = await deleteWhileRequestWaits(doc, () =>
        post(`/api/v1/shipments/${id}/link-source`, { sourceDocumentId: doc }),
      );
      expectNotFound(res);
      expect(await shipmentChildren(id)).toEqual({ sources: 0, items: 0 });
    });
  });
});
