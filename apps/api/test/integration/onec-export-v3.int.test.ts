/**
 * Выгрузка в 1С, версия 3 (ONEC_PAYLOAD_VERSION=3): только «② Проверено»
 * диспетчером, ровно в проверенном виде — на настоящем PostgreSQL.
 *
 * Обещания:
 *   - без ② приёмки в очереди нет; с ② — new, хеш = хеш снимка;
 *   - строки — из юридической УПД, признак кодом и названием; факт не уходит;
 *   - правка после ② в 1С не уходит, пока ② не поставлена снова; повторная ②
 *     с другим содержимым — changed, ack его снимает; с тем же — ничего;
 *   - снятая до ack ② убирает приёмку из очереди; удаление уходит всегда;
 *   - changed от фазы A2 снимается ack тем же хешем (нет вечного repeat);
 *   - общая УПД: строки у приёмки с меньшим номером, у других linesIn;
 *   - устаревшие строки очередь пропускает, курсор идёт дальше;
 *   - файл ручной УПД — своим маршрутом; XML-маршрут ЭДО её не отдаёт.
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
    await sql`DELETE FROM deliveries WHERE id = ANY(${created})`;
    await sql`DELETE FROM entity_deletions WHERE entity_id = ANY(${created})`;
    await sql`DELETE FROM source_documents WHERE id = ANY(${docs})`;
    await sql`DELETE FROM users WHERE id = ${userId}`;
    await sql`DELETE FROM sites WHERE id = ${siteId}`;
    await sql.end({ timeout: 5 });
  });

  // ─────────────────────────── Сиды ───────────────────────────

  async function delivery(purpose: string | null = 'tolling_act'): Promise<string> {
    const id = randomUUID();
    created.push(id);
    await sql`INSERT INTO deliveries (id, site_id, status_id, confirmed_by_mol_at, purpose, dispatcher_checked_at)
      VALUES (${id}, ${siteId}, ${confirmedStatus}, clock_timestamp(), ${purpose}, now())`;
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

  it('без ② — нет в очереди; по номеру — предпросмотр без хеша', async () => {
    const tok = await token();
    const id = await delivery();
    await manualUpd(id);
    expect(reasonOf(await queue(tok), id)).toBeNull();
    const body = await one(tok, id);
    expect(body).toMatchObject({ hashVersion: 3, contentHash: null, dispatcher: { verifiedAt: null } });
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
    await sql`UPDATE deliveries SET pending_deletion_at = now(), pending_deletion_by_user_id = ${userId} WHERE id = ${id}`;
    expect(reasonOf(await queue(tok), id)).toBe('deleted');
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
    const file = await get(`/api/v1/integration/1c/deliveries/${id}/legal-upd/${matchId}/file`, tok);
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-type']).toContain('application/pdf');
    expect(file.headers['x-content-sha256']).toMatch(/^[0-9a-f]{64}$/);
    expect(file.rawPayload.toString()).toContain(docId);
    const xml = await get(`/api/v1/integration/1c/deliveries/${id}/edo/${matchId}/xml`, tok);
    expect(xml.statusCode).toBe(404);
  });
});
