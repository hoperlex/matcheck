/**
 * Выгрузка в 1С, версия 3 (ONEC_PAYLOAD_VERSION=3): только «② Проверено»
 * диспетчером, ровно в проверенном виде — на настоящем PostgreSQL.
 *
 * Обещания:
 *   - без ② приёмки в очереди нет; с ② — new, хеш = хеш снимка;
 *   - без ② (и без ack) не отдаётся и по id, номеру, пачкой, файлами —
 *     not_verified; без УПД ② не ставится; после ack — читается и без ②;
 *   - строки — из юридической УПД, признак кодом и названием; факт не уходит; поля категорий
 *     (Э4) есть всегда — у УПД вне автокатегоризации `null` / `not_categorized`;
 *   - правка после ② в 1С не уходит, пока ② не поставлена снова; повторная ②
 *     с другим содержимым — changed, ack его снимает; с тем же — ничего;
 *   - снятая до ack ② убирает приёмку из очереди; удаление уходит всегда;
 *   - changed от фазы A2 снимается ack тем же хешем (нет вечного repeat);
 *   - общая УПД: строки у приёмки с меньшим номером, у других linesIn;
 *   - устаревшие строки очередь пропускает, курсор идёт дальше;
 *   - файл ручной УПД — своим маршрутом; XML-маршрут ЭДО её не отдаёт;
 *   - «Материалы подрядчика» в 1С не уходят: ② ставится (и без получателя),
 *     в очереди нет, в теле таких УПД нет; у смешанной — только другие УПД;
 *     сменили на «МП» после выгрузки и ② снова — changed без УПД;
 *   - общая УПД: строки у приёмки, где эта УПД уходит в 1С, — по всем трём
 *     путям признака (общий, свой у УПД, свой у блока);
 *   - снимок ② до исключения (с УПД «МП») — устаревший, пока не перепроверят.
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { drizzle } from 'drizzle-orm/postgres-js';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import authPlugin from '../../src/plugins/auth.js';
import { integrationTokenRoutes } from '../../src/routes/integration-token.js';
import { integrationOnecRoutes } from '../../src/routes/integration-onec.js';
import { hashClientSecret } from '../../src/domain/auth/service-accounts.js';
import { dispatcherState, verifyDelivery, revokeVerification } from '../../src/domain/dispatcher/stages.js';
import { buildVerifiedBodies, snapshotHash } from '../../src/domain/dispatcher/verified-body.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const RUN = randomUUID().slice(0, 8);
const CLIENT_ID = `onec3-${RUN}`;
const SECRET = `mcs_v3_secret_${RUN}_0123456789abcdef0123456789`;

type QueueItem = { id: string; reason: string; detectedHash: string | null };

suite('выгрузка в 1С, версия 3: только проверенное диспетчером', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;
  let db: Db;
  let since: string | undefined;
  const objects = new Map<string, Buffer>();

  const siteId = randomUUID();
  const userId = randomUUID();
  const accountId = randomUUID();
  const molId = randomUUID();
  const supplierCpId = randomUUID();
  const otherCpId = randomUUID();
  let confirmedStatus = '';
  const created: string[] = [];
  const docs: string[] = [];

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 6 });
    db = drizzle(sql, { schema, casing: 'snake_case' }) as unknown as Db;
    app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(cookie);
    app.decorate('db', db as never);
    app.decorate('redis', { incr: async () => 1, expire: async () => 1, ttl: async () => 1 } as never);
    await app.register(authPlugin, { integrationEnabled: () => true });
    await app.register(integrationTokenRoutes, { enabled: () => true });
    await app.register(integrationOnecRoutes, {
      exportSince: () => since,
      windowDays: () => 30,
      payloadVersion: () => 3,
      readObject: async (key) => {
        const buf = objects.get(key);
        if (!buf) throw new Error('no such key');
        return buf;
      },
    });
    await app.ready();

    await sql`INSERT INTO sites (id, code, name) VALUES (${siteId}, ${`V3${RUN.slice(0, 6)}`}, 'Объект 1С v3')`;
    await sql`INSERT INTO users (id, email, password_hash, role) VALUES (${userId}, ${`onec3-${RUN}@t.local`}, 'x', 'monitor')`;
    await sql`INSERT INTO responsible_persons (id, full_name) VALUES (${molId}, 'МОЛ 1С v3')`;
    await sql`INSERT INTO counterparties (id, inn, name) VALUES (${supplierCpId}, '7716965027', 'ООО «Газобетон»')`;
    await sql`INSERT INTO counterparties (id, inn, name) VALUES (${otherCpId}, '7700000017', 'ООО «Выбран вручную»')`;
    await sql`INSERT INTO service_accounts (id, client_id, name, secret_hash, scopes)
              VALUES (${accountId}, ${CLIENT_ID}, '1С v3', ${hashClientSecret(SECRET)},
                      string_to_array('onec.deliveries:read,onec.deliveries:ack', ','))`;
    const [st] = await sql<{ id: string }[]>`
      SELECT id FROM statuses WHERE entity_type = 'delivery' AND code = 'confirmed_mol' LIMIT 1`;
    confirmedStatus = st!.id;
  });

  beforeEach(async () => {
    const [now] = await sql<{ t: string }[]>`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS t`;
    since = now!.t;
    await sql`DELETE FROM delivery_onec_exports`;
    await sql`DELETE FROM onec_detection_state`;
  });

  afterAll(async () => {
    await app?.close();
    if (!sql) return;
    await sql`DELETE FROM delivery_onec_exports`;
    await sql`DELETE FROM onec_detection_state`;
    await sql`DELETE FROM service_accounts WHERE id = ${accountId}`;
    await sql`DELETE FROM auth_events WHERE meta->>'clientId' = ${CLIENT_ID}`;
    await sql`DELETE FROM delivery_edo_matches WHERE delivery_id = ANY(${created})`;
    await sql`UPDATE deliveries SET dispatcher_verification_id = NULL, dispatcher_verified_at = NULL WHERE id = ANY(${created})`;
    await sql`DELETE FROM delivery_dispatcher_events WHERE delivery_id = ANY(${created})`;
    await sql`DELETE FROM delivery_items WHERE delivery_id = ANY(${created})`;
    await sql`DELETE FROM delivery_sources WHERE delivery_id = ANY(${created})`;
    await sql`DELETE FROM deliveries WHERE id = ANY(${created})`;
    await sql`DELETE FROM responsible_persons WHERE id = ${molId}`;
    await sql`DELETE FROM entity_deletions WHERE entity_id = ANY(${created})`;
    await sql`DELETE FROM source_documents WHERE id = ANY(${docs})`;
    await sql`DELETE FROM counterparties WHERE id = ANY(${[supplierCpId, otherCpId]})`;
    await sql`DELETE FROM users WHERE id = ${userId}`;
    await sql`DELETE FROM sites WHERE id = ${siteId}`;
    await sql.end({ timeout: 5 });
  });

  // ─────────────────────────── Сиды ───────────────────────────

  /** Приёмка с ①; получатель — МОЛ (без получателя ② недоступна, кроме «МП»). */
  async function delivery(
    purpose: string | null = 'tolling_act',
    opts: { recipient?: boolean } = {},
  ): Promise<string> {
    const id = randomUUID();
    created.push(id);
    const mol = opts.recipient === false ? null : molId;
    await sql`INSERT INTO deliveries (id, site_id, status_id, confirmed_by_mol_at, purpose, recipient_mol_id, dispatcher_checked_at)
      VALUES (${id}, ${siteId}, ${confirmedStatus}, clock_timestamp(), ${purpose}, ${mol}, now())`;
    // Факт приёмки — в 1С версии 3 не уходит.
    await sql`INSERT INTO delivery_items (delivery_id, name_raw, line_no, qty_actual, unit, price, vat_rate, vat_sum)
      VALUES (${id}, 'ФАКТ СО СКАНА', 1, 9, 'м3', 100, 20, 20)`;
    return id;
  }

  /** УПД, загруженная вручную вместо ЭДО, с одной строкой; файл — в хранилище. */
  async function manualUpd(deliveryId: string, qty = '12.5'): Promise<{ docId: string; matchId: string }> {
    const docId = randomUUID();
    const matchId = randomUUID();
    docs.push(docId);
    const key = `source-documents/${docId}/source.pdf`;
    objects.set(key, Buffer.from(`%PDF-1.4 ${docId}`));
    await sql`INSERT INTO source_documents (id, kind, direction, status, origin, site_id, doc_number, doc_date,
                                            supplier_inn_raw, total_sum, vat_sum, content_hash, legal_upload_delivery_id)
      VALUES (${docId}, 'upd', 'inbound', 'parsed', 'manual_pdf', ${siteId}, '153', '2031-12-02',
              '7716965027', 90000, 15000, ${'a'.repeat(64)}, ${deliveryId})`;
    await sql`INSERT INTO source_document_attachments (source_document_id, s3_key, filename, mime_type, size_bytes, role)
      VALUES (${docId}, ${key}, 'upd-153.pdf', 'application/pdf', ${objects.get(key)!.length}, 'original')`;
    await sql`INSERT INTO source_document_items (source_document_id, line_no, name_raw, qty, unit, price, sum, vat_rate, vat_sum)
      VALUES (${docId}, 1, 'Газобетонный блок D500', ${qty}, 'м3', 6000, 90000, 20, 15000)`;
    await sql`INSERT INTO delivery_edo_matches (id, delivery_id, source_document_id, linked_by_user_id)
      VALUES (${matchId}, ${deliveryId}, ${docId}, ${userId})`;
    return { docId, matchId };
  }

  /** ② «Проверено» тем же путём, что кнопка в карточке. */
  async function verify(deliveryId: string) {
    const state = await dispatcherState(db, deliveryId);
    expect(state!.blockers).toEqual([]);
    await verifyDelivery(db, {
      deliveryId,
      expectedFingerprint: state!.fingerprint,
      actorUserId: userId,
      readExport: async () => ({ state: 'storage_failed', totals: null, reasons: [], items: [] }),
    });
  }

  // ─────────────────────────── HTTP ───────────────────────────

  async function token(): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/public/integration/token',
      payload: { grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: SECRET },
    });
    expect(res.statusCode).toBe(200);
    return res.json().access_token as string;
  }
  const get = (url: string, tok: string) =>
    app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${tok}` } });
  async function queue(tok: string, qs = '') {
    const res = await get(`/api/v1/integration/1c/deliveries/queue${qs}`, tok);
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as { items: QueueItem[]; nextCursor: string | null };
  }
  const reasonOf = (q: { items: QueueItem[] }, id: string) => q.items.find((i) => i.id === id)?.reason ?? null;
  async function one(tok: string, id: string) {
    const res = await get(`/api/v1/integration/1c/deliveries/${id}`, tok);
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  }
  async function ack(tok: string, id: string, contentHash: string, hashVersion = 3) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/integration/1c/deliveries/ack',
      headers: { authorization: `Bearer ${tok}` },
      payload: { items: [{ id, contentHash, hashVersion }] },
    });
    expect(res.json().results[0].result).toBe('ok');
  }

  it('без ② — ни в очереди, ни по id, номеру, пачкой и файлом: not_verified', async () => {
    const tok = await token();
    const id = await delivery();
    const { matchId } = await manualUpd(id);
    const fileUrl = `/api/v1/integration/1c/deliveries/${id}/legal-upd/${matchId}/file`;
    expect(reasonOf(await queue(tok), id)).toBeNull();
    const byId = await get(`/api/v1/integration/1c/deliveries/${id}`, tok);
    expect(byId.statusCode).toBe(404);
    expect(byId.json()).toEqual({ error: 'not_verified' });
    const [row] = await sql<{ n: string }[]>`SELECT display_id::text AS n FROM deliveries WHERE id = ${id}`;
    const byNumber = await get(`/api/v1/integration/1c/deliveries/by-number/${row!.n}`, tok);
    expect(byNumber.statusCode).toBe(404);
    expect(byNumber.json()).toEqual({ error: 'not_verified' });
    const batch = await get(`/api/v1/integration/1c/deliveries?ids=${id}`, tok);
    expect(batch.statusCode, batch.body).toBe(200);
    expect(batch.json()).toMatchObject({ items: [], missing: [{ id, state: 'not_verified' }] });
    const file = await get(fileUrl, tok);
    expect(file.statusCode).toBe(404);
    expect(file.json()).toEqual({ error: 'not_verified' });
    const xml = await get(`/api/v1/integration/1c/deliveries/${id}/edo/${matchId}/xml`, tok);
    expect(xml.statusCode).toBe(404);
    expect(xml.json()).toEqual({ error: 'not_verified' });

    // С ② — те же пути отдают приёмку и файл; непроверенная соседка в пачке — not_verified.
    await verify(id);
    expect((await one(tok, id)).contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect((await get(fileUrl, tok)).statusCode).toBe(200);
    const other = await delivery();
    await manualUpd(other);
    const mixed = await get(`/api/v1/integration/1c/deliveries?ids=${id},${other}`, tok);
    expect(mixed.statusCode, mixed.body).toBe(200);
    const json = mixed.json() as { items: { id: string }[]; missing: unknown[] };
    expect(json.items.map((i) => i.id)).toEqual([id]);
    expect(json.missing).toEqual([{ id: other, state: 'not_verified' }]);
  });

  it('без УПД: ② не ставится (no_legal_upd), по id — not_verified', async () => {
    const tok = await token();
    const id = await delivery();
    const state = await dispatcherState(db, id);
    expect(state!.blockers.map((b) => b.code)).toContain('no_legal_upd');
    const res = await get(`/api/v1/integration/1c/deliveries/${id}`, tok);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'not_verified' });
  });

  it('② — new; тело: строки УПД, признак кодом и названием, путь файла; факта нет', async () => {
    const tok = await token();
    const id = await delivery();
    const { matchId } = await manualUpd(id);
    await verify(id);
    const q = await queue(tok);
    expect(reasonOf(q, id)).toBe('new');
    const body = await one(tok, id);
    expect(q.items.find((i) => i.id === id)!.detectedHash).toBe(body.contentHash);
    expect(body.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(body).toMatchObject({
      purpose: 'tolling_act',
      purposeLabel: 'Давальческий акт',
      dispatcher: { stale: false },
      export: { state: 'not_exported' },
    });
    expect(body.documents).toHaveLength(1);
    expect(body.documents[0]).toMatchObject({
      operator: 'manual',
      linesIn: null,
      file: { kind: 'original', path: `/api/v1/integration/1c/deliveries/${id}/legal-upd/${matchId}/file` },
    });
    expect(body.documents[0].lines.map((l: { name: string; qty: string }) => [l.name, l.qty])).toEqual([
      ['Газобетонный блок D500', '12.5000'],
    ]);
    expect(JSON.stringify(body)).not.toContain('ФАКТ СО СКАНА');
    // Поля категорий в ответе есть всегда (Э4, черновик): автокатегоризация не включена — значения по умолчанию.
    expect(body.documents[0].categorization).toBeNull();
    expect(body.documents[0].lines[0]).toMatchObject({
      category: null,
      subcategory: null,
      categoryStatus: 'not_categorized',
    });
    // ack хеша снимка — приёмка выгружена.
    await ack(tok, id, body.contentHash);
    expect(reasonOf(await queue(tok), id)).toBeNull();
  });

  it('правка после ② в 1С не уходит; повторная ② с другим содержимым — changed; ack снимает', async () => {
    const tok = await token();
    const id = await delivery();
    await manualUpd(id);
    await verify(id);
    const first = (await one(tok, id)).contentHash as string;
    await ack(tok, id, first);
    await sql`UPDATE deliveries SET purpose = 'realization' WHERE id = ${id}`;
    expect(reasonOf(await queue(tok), id)).toBeNull();
    // Повторная ② с тем же… нет: содержимое другое — changed с новым хешем.
    await verify(id);
    const q = await queue(tok);
    expect(reasonOf(q, id)).toBe('changed');
    const second = (await one(tok, id)).contentHash as string;
    expect(second).not.toBe(first);
    expect(q.items.find((i) => i.id === id)!.detectedHash).toBe(second);
    await ack(tok, id, second);
    expect(reasonOf(await queue(tok), id)).toBeNull();
    // ② снова с тем же содержимым — ничего.
    await verify(id);
    expect(reasonOf(await queue(tok), id)).toBeNull();
  });

  it('номер машины: в теле без пробелов по краям, пустой — null; правка после ② — ② устаревает, повторная — changed', async () => {
    const tok = await token();
    const id = await delivery();
    await sql`UPDATE deliveries SET vehicle_plate = '  А123ВС777 ' WHERE id = ${id}`;
    await manualUpd(id);
    await verify(id);
    const body = await one(tok, id);
    expect(body.vehiclePlate).toBe('А123ВС777');
    await ack(tok, id, body.contentHash);
    await sql`UPDATE deliveries SET vehicle_plate = 'В456ОР799' WHERE id = ${id}`;
    expect((await one(tok, id)).dispatcher.stale).toBe(true);
    expect(reasonOf(await queue(tok), id)).toBeNull();
    await verify(id);
    expect(reasonOf(await queue(tok), id)).toBe('changed');
    const again = await one(tok, id);
    expect(again.vehiclePlate).toBe('В456ОР799');
    expect(again.contentHash).not.toBe(body.contentHash);

    const blank = await delivery();
    await sql`UPDATE deliveries SET vehicle_plate = '   ' WHERE id = ${blank}`;
    await manualUpd(blank);
    await verify(blank);
    expect((await one(tok, blank)).vehiclePlate).toBeNull();
  });

  it('для 1С: у МОЛ ФИО из справочника (и в снимке без имени), цена с НДС из суммы, название поставщика УПД', async () => {
    const tok = await token();
    const id = await delivery();
    const { docId } = await manualUpd(id);
    await sql`UPDATE source_documents SET supplier_id = ${supplierCpId} WHERE id = ${docId}`;
    await verify(id);
    const body = await one(tok, id);
    // С 09.12.2026 ФИО МОЛ передаётся (решение 07.12 «без ФИО» отменено владельцем).
    expect(body.recipient).toMatchObject({ kind: 'mol', molId, name: 'МОЛ 1С v3' });
    expect(body.documents[0].recipient).toMatchObject({ kind: 'mol', molId, name: 'МОЛ 1С v3' });
    expect(body.documents[0].supplier).toEqual({ inn: '7716965027', kpp: null, name: 'ООО «Газобетон»' });
    // 90000 / 12.5 — из суммы с НДС.
    expect(body.documents[0].lines[0].priceWithVat).toBe('7200.0000');

    // Снимок 07.12–09.12: ФИО стёрто (name: null), цена «по ставке». 1С получает ФИО
    // из справочника по molId, цену — из суммы; хеш тот же, ② не устаревает, очередь — как была.
    await sql`UPDATE delivery_dispatcher_verifications
         SET snapshot = jsonb_set(jsonb_set(jsonb_set(snapshot, '{recipient,name}', 'null'),
                                            '{documents,0,recipient,name}', 'null'),
                                  '{documents,0,lines,0,priceWithVat}', '"7200.0020"')
       WHERE id = (SELECT dispatcher_verification_id FROM deliveries WHERE id = ${id})`;
    const again = await one(tok, id);
    expect(again.recipient.name).toBe('МОЛ 1С v3');
    expect(again.documents[0].recipient.name).toBe('МОЛ 1С v3');
    expect(again.documents[0].lines[0].priceWithVat).toBe('7200.0000');
    expect(again.contentHash).toBe(body.contentHash);
    expect(again.dispatcher.stale).toBe(false);
    expect(reasonOf(await queue(tok), id)).toBe('new');

    // ФИО справочное: уточнили в справочнике — 1С получает текущее, хеш тот же.
    await sql`UPDATE responsible_persons SET full_name = 'МОЛ 1С v3 (уточнено)' WHERE id = ${molId}`;
    try {
      const renamed = await one(tok, id);
      expect(renamed.recipient.name).toBe('МОЛ 1С v3 (уточнено)');
      expect(renamed.contentHash).toBe(body.contentHash);
    } finally {
      await sql`UPDATE responsible_persons SET full_name = 'МОЛ 1С v3' WHERE id = ${molId}`;
    }
  });

  it('поставщик для 1С — из УПД: шапка и название (и в снимке без них), ручной выбор не влияет, хеш тот же', async () => {
    const tok = await token();
    const id = await delivery();
    const { docId } = await manualUpd(id);
    await sql`UPDATE source_documents SET supplier_id = ${supplierCpId} WHERE id = ${docId}`;
    // Ручной поставщик приёмки с другим ИНН в 1С не уходит (решение владельца 15.12.2026).
    await sql`UPDATE deliveries SET supplier_id = ${otherCpId} WHERE id = ${id}`;
    await verify(id);
    const party = { inn: '7716965027', kpp: null, name: 'ООО «Газобетон»' };
    const body = await one(tok, id);
    expect(body.supplier).toEqual(party);
    expect(body.documents[0].supplier).toEqual(party);

    // Снимок ② до 07.12 (22974): шапка пустая, у УПД нет названия. 1С получает
    // поставщика из УПД, хеш тот же, ② не устаревает, очередь — как была.
    const verification = sql`(SELECT dispatcher_verification_id FROM deliveries WHERE id = ${id})`;
    await sql`UPDATE delivery_dispatcher_verifications
         SET snapshot = jsonb_set(jsonb_set(snapshot, '{supplier}', 'null'), '{documents,0,supplier,name}', 'null')
       WHERE id = ${verification}`;
    const again = await one(tok, id);
    expect(again.supplier).toEqual(party);
    expect(again.documents[0].supplier).toEqual(party);
    expect(again.contentHash).toBe(body.contentHash);
    expect(again.dispatcher.stale).toBe(false);
    expect(reasonOf(await queue(tok), id)).toBe('new');

    // УПД реестра ЭДО: название — как в реестре, и в шапке тоже.
    const edoAccountId = randomUUID();
    const exportId = randomUUID();
    await sql`INSERT INTO edo_accounts (id, provider, auth_mode, name, credentials_encrypted, box_id)
              VALUES (${edoAccountId}, 'sbis', 'sbis_service_key', ${`СБИС v3 ${RUN}`}, '{}', ${`sbis-v3-${RUN}`})`;
    try {
      await sql`INSERT INTO edo_export_documents
          (id, edo_account_id, message_id, entity_id, document_type, document_number, document_date,
           supplier_inn, supplier_name, total_sum, vat_sum, content_category, status, s3_key, content_sha256,
           size_bytes, received_at)
        VALUES (${exportId}, ${edoAccountId}, ${`m-${exportId}`}, ${`e-${exportId}`}, 'UniversalTransferDocument',
                '153', '2031-12-02', '7716965027', '  ООО "Стил-Лайт"  ', 90000, 15000, 'materials', 'stored',
                ${`edo/${exportId}.xml`}, ${'c'.repeat(64)}, 100, '2031-12-02T09:00:00Z')`;
      await sql`UPDATE delivery_dispatcher_verifications
           SET snapshot = jsonb_set(snapshot, '{documents,0,key}', ${JSON.stringify(`edo:${exportId}`)}::jsonb)
         WHERE id = ${verification}`;
      const edo = await one(tok, id);
      expect(edo.documents[0].supplier).toEqual({ inn: '7716965027', kpp: null, name: 'ООО "Стил-Лайт"' });
      expect(edo.supplier).toEqual({ inn: '7716965027', kpp: null, name: 'ООО "Стил-Лайт"' });
      expect(edo.contentHash).toBe(body.contentHash);
    } finally {
      await sql`DELETE FROM edo_export_documents WHERE id = ${exportId}`;
      await sql`DELETE FROM edo_accounts WHERE id = ${edoAccountId}`;
    }
  });

  it('② снята до ack — из очереди уходит; удаление после ack — deleted без ②', async () => {
    const tok = await token();
    const id = await delivery();
    await manualUpd(id);
    await verify(id);
    expect(reasonOf(await queue(tok), id)).toBe('new');
    await revokeVerification(db, { deliveryId: id, actorUserId: userId });
    expect(reasonOf(await queue(tok), id)).toBeNull();
    await verify(id);
    await ack(tok, id, (await one(tok, id)).contentHash);
    await revokeVerification(db, { deliveryId: id, actorUserId: userId });
    // Версию 1С уже подтвердила — приёмка читается и без ②.
    expect(await one(tok, id)).toMatchObject({ contentHash: null, dispatcher: { verifiedAt: null } });
    await sql`UPDATE deliveries SET pending_deletion_at = now(), pending_deletion_by_user_id = ${userId} WHERE id = ${id}`;
    expect(reasonOf(await queue(tok), id)).toBe('deleted');
    expect((await one(tok, id)).deletion).not.toBeNull();
  });

  it('changed от фазы A2 (восстановили до ack удаления) снимается ack тем же хешем', async () => {
    const tok = await token();
    const id = await delivery();
    await manualUpd(id);
    await verify(id);
    const hash = (await one(tok, id)).contentHash as string;
    await ack(tok, id, hash);
    await sql`UPDATE deliveries SET pending_deletion_at = now(), pending_deletion_by_user_id = ${userId} WHERE id = ${id}`;
    expect(reasonOf(await queue(tok), id)).toBe('deleted');
    await sql`UPDATE deliveries SET pending_deletion_at = NULL, pending_deletion_by_user_id = NULL WHERE id = ${id}`;
    const q = await queue(tok);
    expect(reasonOf(q, id)).toBe('changed');
    expect(q.items.find((i) => i.id === id)!.detectedHash).toBe(hash);
    await ack(tok, id, hash);
    expect(reasonOf(await queue(tok), id)).toBeNull();
  });

  it('общая УПД: строки у приёмки с меньшим номером, у второй — ссылка', async () => {
    const tok = await token();
    const first = await delivery();
    const second = await delivery();
    const { docId } = await manualUpd(first);
    await sql`INSERT INTO delivery_edo_matches (delivery_id, source_document_id) VALUES (${second}, ${docId})`;
    await verify(first);
    await verify(second);
    const a = await one(tok, first);
    const b = await one(tok, second);
    expect(a.documents[0].linesIn).toBeNull();
    expect(a.documents[0].lines).toHaveLength(1);
    expect(b.documents[0].linesIn).toMatchObject({ id: first });
    expect(b.documents[0].lines).toEqual([]);
    expect(b.totals.linesTotal).toBe(0);
  });

  it('устаревшая ② в очереди пропускается, курсор идёт дальше', async () => {
    const tok = await token();
    const stale = await delivery();
    await manualUpd(stale);
    await verify(stale);
    const fresh = await delivery();
    await manualUpd(fresh);
    await verify(fresh);
    await sql`UPDATE deliveries SET purpose = 'own_forces' WHERE id = ${stale}`;
    const page = await queue(tok, '?limit=1');
    expect(page.items.map((i) => i.id)).toEqual([fresh]);
  });

  it('файл ручной УПД — своим маршрутом с sha256; XML-маршрут ЭДО её не отдаёт', async () => {
    const tok = await token();
    const id = await delivery();
    const { matchId, docId } = await manualUpd(id);
    await verify(id);
    const file = await get(`/api/v1/integration/1c/deliveries/${id}/legal-upd/${matchId}/file`, tok);
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-type']).toContain('application/pdf');
    expect(file.headers['x-content-sha256']).toMatch(/^[0-9a-f]{64}$/);
    expect(file.rawPayload.toString()).toContain(docId);
    const xml = await get(`/api/v1/integration/1c/deliveries/${id}/edo/${matchId}/xml`, tok);
    expect(xml.statusCode).toBe(404);
  });

  // ─────────────────── «Материалы подрядчика» в 1С не уходят ───────────────────

  it('«МП»: ② ставится и без получателя, в очереди нет; по номеру — без УПД', async () => {
    const tok = await token();
    const preview = await delivery('contractor_materials', { recipient: false });
    await manualUpd(preview);
    // Без ② — не отдаётся.
    const hidden = await get(`/api/v1/integration/1c/deliveries/${preview}`, tok);
    expect(hidden.statusCode).toBe(404);
    expect(hidden.json()).toEqual({ error: 'not_verified' });
    const id = await delivery('contractor_materials', { recipient: false });
    await manualUpd(id);
    await verify(id);
    expect(reasonOf(await queue(tok), id)).toBeNull();
    const body = await one(tok, id);
    expect(body).toMatchObject({
      purpose: 'contractor_materials',
      documents: [],
      totals: { linesTotal: 0 },
      dispatcher: { stale: false },
    });
    expect(body.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('смешанная: в 1С только УПД с другим признаком, итоги — по ней', async () => {
    const tok = await token();
    const id = await delivery();
    const keep = await manualUpd(id);
    const drop = await manualUpd(id, '3');
    await sql`UPDATE delivery_edo_matches SET own_purpose = true, purpose = 'contractor_materials' WHERE id = ${drop.matchId}`;
    await verify(id);
    expect(reasonOf(await queue(tok), id)).toBe('new');
    const body = await one(tok, id);
    expect(body.documents.map((d: { matchId: string }) => d.matchId)).toEqual([keep.matchId]);
    expect(body.totals.linesTotal).toBe(1);
  });

  it('выгружена, потом «МП» и ② снова — changed без УПД; признак вернули — changed с УПД', async () => {
    const tok = await token();
    const id = await delivery();
    await manualUpd(id);
    await verify(id);
    const first = (await one(tok, id)).contentHash as string;
    await ack(tok, id, first);
    await sql`UPDATE deliveries SET purpose = 'contractor_materials' WHERE id = ${id}`;
    await verify(id);
    expect(reasonOf(await queue(tok), id)).toBe('changed');
    const empty = await one(tok, id);
    expect(empty.documents).toEqual([]);
    await ack(tok, id, empty.contentHash);
    expect(reasonOf(await queue(tok), id)).toBeNull();
    await sql`UPDATE deliveries SET purpose = 'tolling_act' WHERE id = ${id}`;
    await verify(id);
    expect(reasonOf(await queue(tok), id)).toBe('changed');
    const back = await one(tok, id);
    expect(back.documents).toHaveLength(1);
    expect(back.contentHash).toBe(first);
  });

  it.each<[string, (first: string, matchId: string) => Promise<void>]>([
    [
      'общий признак приёмки',
      async (first) => {
        await sql`UPDATE deliveries SET purpose = 'contractor_materials' WHERE id = ${first}`;
      },
    ],
    [
      'свой признак у УПД',
      async (_first, matchId) => {
        await sql`UPDATE delivery_edo_matches SET own_purpose = true, purpose = 'contractor_materials' WHERE id = ${matchId}`;
      },
    ],
    [
      'свой признак у блока',
      async (first, matchId) => {
        const scanId = randomUUID();
        docs.push(scanId);
        await sql`INSERT INTO source_documents (id, kind, direction, status, origin, site_id, doc_number, doc_date)
          VALUES (${scanId}, 'upd', 'inbound', 'parsed', 'manual_pdf', ${siteId}, '153', '2031-12-02')`;
        await sql`INSERT INTO delivery_sources (delivery_id, source_document_id, own_purpose, purpose)
          VALUES (${first}, ${scanId}, true, 'contractor_materials')`;
        await sql`UPDATE delivery_edo_matches SET section_document_id = ${scanId} WHERE id = ${matchId}`;
      },
    ],
  ])('общая УПД, у первой приёмки «МП» (%s) — строки у второй', async (_name, makeCm) => {
    const tok = await token();
    const first = await delivery();
    const second = await delivery();
    const { docId, matchId } = await manualUpd(first);
    await sql`INSERT INTO delivery_edo_matches (delivery_id, source_document_id) VALUES (${second}, ${docId})`;
    await makeCm(first, matchId);
    await verify(first);
    await verify(second);
    expect((await one(tok, first)).documents).toEqual([]);
    const b = await one(tok, second);
    expect(b.documents[0].linesIn).toBeNull();
    expect(b.documents[0].lines).toHaveLength(1);
    const q = await queue(tok);
    expect(reasonOf(q, first)).toBeNull();
    expect(reasonOf(q, second)).toBe('new');
  });

  it('снимок ② до исключения (с УПД «МП») — устаревший: в очереди нет; повторная ② заменяет', async () => {
    const tok = await token();
    const id = await delivery('contractor_materials');
    await manualUpd(id);
    await verify(id);
    // Так снимок выглядел до 04.12.2026: полное тело с УПД «МП» и его хеш.
    const full = (await buildVerifiedBodies(db, [id])).get(id)!.body;
    expect(full.documents).toHaveLength(1);
    await sql`UPDATE delivery_dispatcher_verifications v
                 SET snapshot = ${JSON.stringify(full)}::jsonb, snapshot_hash = ${snapshotHash(full)}
                FROM deliveries d
               WHERE d.id = ${id} AND v.id = d.dispatcher_verification_id`;
    expect(reasonOf(await queue(tok), id)).toBeNull();
    expect((await one(tok, id)).dispatcher.stale).toBe(true);
    expect((await dispatcherState(db, id))!.stage2!.stale).toBe(true);
    await verify(id);
    expect((await dispatcherState(db, id))!.stage2!.stale).toBe(false);
    expect((await one(tok, id)).documents).toEqual([]);
    expect(reasonOf(await queue(tok), id)).toBeNull();
  });
});
