/**
 * Сводка тестового запуска автокатегоризации УПД: `GET /api/v1/admin/upd-categorization/stats` — на
 * настоящем PostgreSQL, по HTTP (`app.inject`): ответ проходит через zod-схему маршрута.
 *
 * Обещания:
 *   - только admin (manager — 403);
 *   - счётчики документов по состояниям и `notEnrolled` (новый привязанный документ без строки
 *     очереди; старый — не в счёте), счётчики строк, сумма вызовов и стоимости;
 *   - список: реквизиты документа ЭДО и ручной УПД, счёт строк документа, все приёмки документа;
 *   - `attention` — только документы в сбое или со строками «низкая уверенность» / «не определена»
 *     / «сбой»; `limit` режет список, `total` — сколько подходит всего;
 *   - функцию не включали (`since` нет) — `notEnrolled` 0, маршрут не падает.
 *
 * Тестовая база общая для наборов: агрегаты проверяются приращением к замеру до посева.
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<своя база>
 * Без переменной набор пропускается. Живых вызовов нет.
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { drizzle } from 'drizzle-orm/postgres-js';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { UpdCategorizationStats } from '@matcheck/contracts';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import type { AuthUser } from '../../src/plugins/auth.js';
import {
  AUTO_UPD_ENABLED_KEY,
  AUTO_UPD_SINCE_KEY,
} from '../../src/domain/settings/app-settings.js';
import { updCategorizationStatsRoutes } from '../../src/routes/admin/upd-categorization-stats.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const RUN = String(Date.now()).slice(-8);
/** Далёкое будущее: чужие документы тестовой базы в охват не попадают. */
const SINCE = '2095-06-01T00:00:00.000Z';
const NEW_AT = '2095-06-02T09:00:00Z';
const OLD_AT = '2095-05-01T09:00:00Z';

type LineStatus = 'classified' | 'low_confidence' | 'unclassified' | 'service' | 'failed';

suite('сводка автокатегоризации УПД (реальный PostgreSQL)', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;
  let db: Db;
  let savedSettings: { key: string; value: unknown }[] = [];

  const siteId = randomUUID();
  const userId = randomUUID();
  const accountId = randomUUID();
  const supplierCp = randomUUID();
  const deliveryA = randomUUID();
  const deliveryB = randomUUID();
  const displayIds = new Map<string, number>();

  const admin = { id: randomUUID(), role: 'admin', siteId: null } as unknown as AuthUser;
  const manager = { id: userId, role: 'manager', siteId: null } as unknown as AuthUser;
  let currentUser: AuthUser = admin;

  // Документы посева.
  const ids = {
    done: '', // ЭДО, две приёмки, строки: 2 уверенно + услуга
    low: '', // ЭДО, строки: низкая уверенность + уверенно
    failed: '', // ЭДО, сбой без строк
    notEnrolled: '', // ЭДО, новый, привязан, строки очереди нет
    old: '', // ЭДО, привязан до since, строки очереди нет
    manual: '', // ручная УПД, в очереди pending
  };

  async function putSetting(key: string, value: unknown) {
    await sql`INSERT INTO settings (key, value) VALUES (${key}, ${JSON.stringify(value)}::jsonb)
                ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  }
  async function clearSettings() {
    await sql`DELETE FROM settings WHERE key IN (${AUTO_UPD_ENABLED_KEY}, ${AUTO_UPD_SINCE_KEY})`;
  }

  async function edoDoc(receivedAt: string, number: string): Promise<string> {
    const id = randomUUID();
    await sql`INSERT INTO edo_export_documents
          (id, edo_account_id, message_id, entity_id, document_type, document_number, document_date,
           supplier_inn, supplier_name, status, s3_key, content_sha256, size_bytes, received_at)
        VALUES (${id}, ${accountId}, ${`m-${id}`}, ${`e-${id}`}, 'UniversalTransferDocument',
                ${number}, '2095-06-02', '7701677700', 'ООО «Поставщик»', 'stored', ${`k/${id}.xml`},
                ${id.replace(/-/g, '').padEnd(64, '0')}, 1000, ${receivedAt})`;
    return id;
  }

  /**
   * Привязка тем же моментом, что получение (ЭДО) или загрузка (ручная УПД) документа: «новый» —
   * по времени привязки (хотфикс 11.12.2026), `NEW_AT` — новая привязка, `OLD_AT` — старая.
   */
  async function link(doc: { export?: string; source?: string }, deliveryId = deliveryA) {
    await sql`INSERT INTO delivery_edo_matches (id, delivery_id, export_document_id, source_document_id, linked_by_user_id, linked_at)
                VALUES (${randomUUID()}, ${deliveryId}, ${doc.export ?? null}, ${doc.source ?? null}, ${userId},
                        coalesce((SELECT received_at FROM edo_export_documents WHERE id = ${doc.export ?? null}::uuid),
                                 (SELECT created_at FROM source_documents WHERE id = ${doc.source ?? null}::uuid),
                                 now()))`;
  }

  async function queueRow(
    doc: { export?: string; source?: string },
    status: 'pending' | 'done' | 'failed',
    o: { calls?: number; cost?: number; attempts?: number; error?: string } = {},
  ): Promise<string> {
    const id = randomUUID();
    const docKey = doc.export ? `edo:${doc.export}` : `src:${doc.source}`;
    await sql`INSERT INTO upd_categorizations
          (id, doc_key, export_document_id, source_document_id, status, attempts, last_error_code,
           finished_at, calls, input_tokens, cost_usd)
        VALUES (${id}, ${docKey}, ${doc.export ?? null}, ${doc.source ?? null}, ${status},
                ${o.attempts ?? 0}, ${o.error ?? null},
                ${status === 'pending' ? null : '2095-06-02T10:00:00Z'},
                ${o.calls ?? 0}, ${(o.calls ?? 0) * 100}, ${o.cost ?? 0})`;
    return id;
  }

  async function line(categorizationId: string, status: LineStatus) {
    await sql`INSERT INTO upd_categorization_lines (categorization_id, row_key, status, revision)
                VALUES (${categorizationId}, ${randomUUID()}, ${status}, 1)`;
  }

  async function getStats(query = ''): Promise<{ status: number; body: UpdCategorizationStats }> {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/upd-categorization/stats${query}`,
    });
    return { status: res.statusCode, body: res.json() as UpdCategorizationStats };
  }
  const docOf = (body: UpdCategorizationStats, exportId: string) =>
    body.recent.find((d) => d.docKey === `edo:${exportId}`);

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 4 });
    db = drizzle(sql, { schema, casing: 'snake_case' }) as unknown as Db;
    app = Fastify({ logger: false });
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
    await app.register(updCategorizationStatsRoutes);
    await app.ready();

    savedSettings = await sql<{ key: string; value: unknown }[]>`
        SELECT key, value FROM settings WHERE key IN (${AUTO_UPD_ENABLED_KEY}, ${AUTO_UPD_SINCE_KEY})`;
    await clearSettings();

    await sql`INSERT INTO sites (id, code, name) VALUES (${siteId}, ${`ST${RUN}`}, 'Сводка категорий')`;
    await sql`INSERT INTO users (id, email, password_hash, role, site_id)
                VALUES (${userId}, ${`st-${userId}@test`}, 'x', 'manager', NULL)`;
    await sql`INSERT INTO edo_accounts (id, provider, auth_mode, name, credentials_encrypted, box_id)
                VALUES (${accountId}, 'sbis', 'sbis_service_key', ${`СБИС ${RUN}`}, '{}', ${`sbis-st-${RUN}`})`;
    await sql`INSERT INTO counterparties (id, inn, name) VALUES (${supplierCp}, ${`77${RUN}`}, 'ООО «Ручной поставщик»')`;
    const statusId = (
      await sql<{ id: string }[]>`
          SELECT id FROM statuses WHERE entity_type = 'delivery' AND code = 'not_filled' LIMIT 1`
    )[0]!.id;
    for (const id of [deliveryA, deliveryB]) {
      const [row] = await sql<{ display_id: string }[]>`
          INSERT INTO deliveries (id, site_id, inspector_id, status_id, arrived_at, version)
          VALUES (${id}, ${siteId}, ${userId}, ${statusId}, '2095-06-03T07:00:00Z', 1)
          RETURNING display_id`;
      displayIds.set(id, Number(row!.display_id));
    }
  });

  beforeEach(() => {
    currentUser = admin;
  });

  afterAll(async () => {
    if (!sql) return;
    await app.close();
    await sql`DELETE FROM delivery_edo_matches WHERE delivery_id IN (${deliveryA}, ${deliveryB})`;
    await sql`DELETE FROM edo_export_documents WHERE edo_account_id = ${accountId}`;
    await sql`DELETE FROM source_documents WHERE site_id = ${siteId}`;
    await sql`DELETE FROM deliveries WHERE site_id = ${siteId}`;
    await sql`DELETE FROM counterparties WHERE id = ${supplierCp}`;
    await sql`DELETE FROM edo_accounts WHERE id = ${accountId}`;
    await sql`DELETE FROM users WHERE id = ${userId}`;
    await sql`DELETE FROM sites WHERE id = ${siteId}`;
    await clearSettings();
    for (const s of savedSettings) await putSetting(s.key, s.value);
    await sql.end({ timeout: 5 });
  });

  it('manager — 403', async () => {
    currentUser = manager;
    const res = await getStats();
    expect(res.status).toBe(403);
  });

  it('функцию не включали: since нет, notEnrolled 0, маршрут отвечает', async () => {
    const { status, body } = await getStats();
    expect(status).toBe(200);
    expect(body.enabled).toBe(false);
    expect(body.since).toBeNull();
    expect(body.documents.notEnrolled).toBe(0);
    expect(body.filter).toBe('all');
  });

  it('счётчики, список с реквизитами и приёмками, фильтр «требуют внимания», предел', async () => {
    await putSetting(AUTO_UPD_SINCE_KEY, SINCE);
    await putSetting(AUTO_UPD_ENABLED_KEY, true);
    const before = (await getStats()).body;

    ids.done = await edoDoc(NEW_AT, `Д-${RUN}`);
    await link({ export: ids.done }, deliveryA);
    await link({ export: ids.done }, deliveryB);
    const qDone = await queueRow({ export: ids.done }, 'done', { calls: 2, cost: 0.0015 });
    await line(qDone, 'classified');
    await line(qDone, 'classified');
    await line(qDone, 'service');

    ids.low = await edoDoc(NEW_AT, `Н-${RUN}`);
    await link({ export: ids.low });
    const qLow = await queueRow({ export: ids.low }, 'done', { calls: 2, cost: 0.0005 });
    await line(qLow, 'low_confidence');
    await line(qLow, 'classified');

    ids.failed = await edoDoc(NEW_AT, `С-${RUN}`);
    await link({ export: ids.failed });
    await queueRow({ export: ids.failed }, 'failed', { attempts: 5, error: 'lease_expired' });

    ids.notEnrolled = await edoDoc(NEW_AT, `О-${RUN}`);
    await link({ export: ids.notEnrolled });
    ids.old = await edoDoc(OLD_AT, `Ст-${RUN}`);
    await link({ export: ids.old });

    ids.manual = randomUUID();
    await sql`INSERT INTO source_documents
          (id, kind, direction, status, origin, site_id, supplier_id, doc_number, doc_date, created_at,
           legal_upload_delivery_id)
        VALUES (${ids.manual}, 'upd', 'inbound', 'parsed', 'manual_xml', ${siteId}, ${supplierCp},
                ${`Р-${RUN}`}, '2095-06-04', ${NEW_AT}, ${deliveryB})`;
    await link({ source: ids.manual }, deliveryB);
    await queueRow({ source: ids.manual }, 'pending');

    const { status, body } = await getStats('?limit=200');
    expect(status).toBe(200);
    expect(body.enabled).toBe(true);
    expect(body.since).toBe(SINCE);

    // Документы: приращение к замеру до посева.
    expect(body.documents.done - before.documents.done).toBe(2);
    expect(body.documents.failed - before.documents.failed).toBe(1);
    expect(body.documents.pending - before.documents.pending).toBe(1);
    // Привязанный после since без строки очереди — да; привязанный до since — нет.
    expect(body.documents.notEnrolled - before.documents.notEnrolled).toBe(1);
    // Строки.
    expect(body.lines.classified - before.lines.classified).toBe(3);
    expect(body.lines.service - before.lines.service).toBe(1);
    expect(body.lines.lowConfidence - before.lines.lowConfidence).toBe(1);
    expect(body.lines.unclassified - before.lines.unclassified).toBe(0);
    // Вызовы и стоимость.
    expect(body.calls - before.calls).toBe(4);
    expect(body.inputTokens - before.inputTokens).toBe(400);
    expect(body.costUsd - before.costUsd).toBeCloseTo(0.002, 6);
    expect(body.lastFinishedAt).not.toBeNull();

    // Список: документ ЭДО с двумя приёмками.
    const done = docOf(body, ids.done);
    expect(done).toMatchObject({
      kind: 'edo',
      provider: 'sbis',
      documentNumber: `Д-${RUN}`,
      documentDate: '2095-06-02',
      supplierName: 'ООО «Поставщик»',
      receivedAt: new Date(NEW_AT).toISOString(),
      status: 'done',
      calls: 2,
      lines: { classified: 2, lowConfidence: 0, unclassified: 0, service: 1, failed: 0 },
    });
    expect(done?.costUsd).toBeCloseTo(0.0015, 6);
    expect(done?.deliveries).toEqual(
      [deliveryA, deliveryB]
        .map((id) => ({ id, displayId: displayIds.get(id)! }))
        .sort((a, b) => a.displayId - b.displayId),
    );
    // Сбой: попытки и код, строк нет.
    expect(docOf(body, ids.failed)).toMatchObject({
      status: 'failed',
      attempts: 5,
      lastErrorCode: 'lease_expired',
      lines: { classified: 0, lowConfidence: 0, unclassified: 0, service: 0, failed: 0 },
    });
    // Ручная УПД: реквизиты из source_documents, поставщик — контрагент.
    const manual = body.recent.find((d) => d.docKey === `src:${ids.manual}`);
    expect(manual).toMatchObject({
      kind: 'source',
      provider: 'manual_xml',
      documentNumber: `Р-${RUN}`,
      documentDate: '2095-06-04',
      supplierName: 'ООО «Ручной поставщик»',
      status: 'pending',
      deliveries: [{ id: deliveryB, displayId: displayIds.get(deliveryB) }],
    });
    // Без строки очереди в списке нет.
    expect(docOf(body, ids.notEnrolled)).toBeUndefined();
    expect(docOf(body, ids.old)).toBeUndefined();

    // «Требуют внимания»: сбой и низкая уверенность — да; чистый и ждущий — нет.
    const attention = (await getStats('?filter=attention&limit=200')).body;
    expect(attention.filter).toBe('attention');
    expect(docOf(attention, ids.low)).toBeDefined();
    expect(docOf(attention, ids.failed)).toBeDefined();
    expect(docOf(attention, ids.done)).toBeUndefined();
    expect(attention.recent.find((d) => d.docKey === `src:${ids.manual}`)).toBeUndefined();
    expect(attention.total).toBeGreaterThanOrEqual(2);

    // Предел: в списке один документ, total — все подходящие.
    const one = (await getStats('?limit=1')).body;
    expect(one.recent).toHaveLength(1);
    expect(one.total).toBe(body.total);
    expect(body.total).toBeGreaterThanOrEqual(4);
  });

  it('неверный limit — 400', async () => {
    expect((await getStats('?limit=0')).status).toBe(400);
    expect((await getStats('?limit=201')).status).toBe(400);
    expect((await getStats('?filter=bogus')).status).toBe(400);
  });
});
