/**
 * Два этапа диспетчера: ① «УПД есть» → ② «Проверено» — на настоящем PostgreSQL.
 *
 * Обещания:
 *   - ② ставится только при ①, подтверждённой приёмке, юридической УПД с
 *     прочитанными строками, признаке и получателе; иначе — код причины;
 *   - «Материалы подрядчика»: ② ставится и без получателя, в снимок (то, что
 *     уйдёт в 1С) такая УПД не попадает;
 *   - снимок — ровно то, что уйдёт в 1С: строки из XML УПД реестра, признак
 *     кодом и названием; факт приёмки не уходит;
 *   - отпечаток не равен ожидаемому — 409 `changed` (смотрел одно, отметил другое);
 *   - правка признака после ② делает её устаревшей, правка факта — нет;
 *   - снять ① при ② нельзя; ② снимается и ставится заново с историей;
 *   - общая УПД: строки у приёмки с меньшим номером, смена владельца — устаревание;
 *   - хранилище не ответило — 503, ничего не записано.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/matcheck_test
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { drizzle } from 'drizzle-orm/postgres-js';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import type { AuthUser } from '../../src/plugins/auth.js';
import type * as S3Signer from '../../src/domain/storage/s3.signer.js';

const s3 = vi.hoisted(() => ({ files: new Map<string, Buffer>() }));
vi.mock('../../src/domain/storage/s3.signer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof S3Signer>()),
  getObject: vi.fn(async (key: string) => {
    const file = s3.files.get(key);
    if (!file) throw new Error(`S3 GET ${key} failed: HTTP 503`);
    return file;
  }),
}));

const { deliveryRoutes } = await import('../../src/routes/deliveries.js');
const { syncRoutes } = await import('../../src/routes/sync.js');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;
const RUN = String(Date.now()).slice(-6);

const XML = `<?xml version="1.0" encoding="UTF-8"?>
<Файл ИдФайл="ON_NSCHFDOPPR_DISP_${RUN}" ВерсФорм="5.03">
  <Документ КНД="1115131" Функция="СЧФДОП">
    <СвСчФакт НомерДок="2894-${RUN}" ДатаДок="26.11.2031">
      <СвПрод><ИдСв><СвЮЛУч НаимОрг="ООО «Первый вентиляционный»" ИННЮЛ="7743429410" КПП="774301001"/></ИдСв></СвПрод>
    </СвСчФакт>
    <ТаблСчФакт>
      <СведТов НомСтр="1" НаимТов="Воздуховод 200" НаимЕдИзм="м" ОКЕИ_Тов="006" КолТов="10" ЦенаТов="1000"
               СтТовБезНДС="10000" НалСт="20%" СтТовУчНал="12000"><СумНал><СумНал>2000</СумНал></СумНал></СведТов>
      <СведТов НомСтр="2" НаимТов="Доставка" НаимЕдИзм="усл" КолТов="1" ЦенаТов="500"
               СтТовБезНДС="500" НалСт="20%" СтТовУчНал="600"><СумНал><СумНал>100</СумНал></СумНал>
        <ДопСведТов ПрТовРаб="3"/></СведТов>
      <ВсегоОпл СтТовБезНДСВсего="10500" СтТовУчНалВсего="12600"><СумНалВсего><СумНал>2100</СумНал></СумНалВсего></ВсегоОпл>
    </ТаблСчФакт>
  </Документ>
</Файл>`;

type State = {
  stage1: { at: string } | null;
  stage2: { at: string; stale: boolean } | null;
  fingerprint: string;
  blockers: { code: string }[];
  warnings: { code: string }[];
  legalUpds: { key: string; state: string; operator: string }[];
};

suite('этапы диспетчера: ① «УПД есть» → ② «Проверено» (реальный PostgreSQL)', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;
  let db: Db;

  const siteId = randomUUID();
  const managerId = randomUUID();
  const accountId = randomUUID();
  const exportId = randomUUID();
  const s3Key = `edo-export/test/${exportId}.xml`;
  const a = randomUUID(); // приёмка с УПД реестра
  const b = randomUUID(); // вторая машина той же УПД
  const notConfirmed = randomUUID();
  const scanId = randomUUID();
  const factItemId = randomUUID();
  const manualId = randomUUID();
  const molId = randomUUID();

  const manager = { id: managerId, role: 'manager', siteId: null } as unknown as AuthUser;
  const inspector = { id: randomUUID(), role: 'inspector_kpp', siteId } as unknown as AuthUser;
  let currentUser: AuthUser = manager;

  const state = async (id = a): Promise<State> => {
    const res = await app.inject({ method: 'GET', url: `/api/v1/deliveries/${id}/dispatcher` });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as State;
  };
  const verify = (fingerprint: string, id = a) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/deliveries/${id}/dispatcher-verify`,
      payload: { expectedFingerprint: fingerprint },
    });
  const stage1 = (checked: boolean, id = a) =>
    app.inject({ method: 'PATCH', url: `/api/v1/deliveries/${id}/dispatcher-check`, payload: { checked } });
  const currentVerification = async (id = a) =>
    (
      await sql<{ id: string | null; snapshot: Record<string, unknown> | null; snapshot_hash: string | null }[]>`
        SELECT v.id, v.snapshot, v.snapshot_hash FROM deliveries d
          LEFT JOIN delivery_dispatcher_verifications v ON v.id = d.dispatcher_verification_id
         WHERE d.id = ${id}`
    )[0]!;

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 4 });
    db = drizzle(sql, { schema, casing: 'snake_case' }) as unknown as Db;
    app = Fastify({ logger: false });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorate('db', db as never);
    app.decorate('permissions', {
      enforced: false,
      get: async () => new Map(),
      routeRoles: new Map(),
      invalidateLocal: () => {},
      invalidateEverywhere: async () => {},
    } as never);
    app.decorate('authenticate', async (req: { user?: AuthUser }) => {
      req.user = currentUser;
    });
    app.decorate(
      'authorize',
      (...roles: AuthUser['role'][]) =>
        async (req: { user?: AuthUser }, reply: { code: (c: number) => { send: (b: unknown) => void } }) => {
          if (!req.user || !roles.includes(req.user.role)) reply.code(403).send({ error: 'forbidden' });
        },
    );
    await app.register(deliveryRoutes);
    await app.register(syncRoutes);
    await app.ready();

    await sql`INSERT INTO sites (id, code, name) VALUES (${siteId}, ${`DV${RUN}`}, 'Этапы диспетчера')`;
    await sql`INSERT INTO users (id, email, password_hash, role) VALUES (${managerId}, ${`disp-${managerId}@test`}, 'x', 'manager')`;
    const [confirmed] = await sql<{ id: string }[]>`
      SELECT id FROM statuses WHERE entity_type = 'delivery' AND code = 'confirmed_mol' LIMIT 1`;
    const [filled] = await sql<{ id: string }[]>`
      SELECT id FROM statuses WHERE entity_type = 'delivery' AND code = 'filled' LIMIT 1`;
    await sql`INSERT INTO responsible_persons (id, full_name) VALUES (${molId}, 'МОЛ этапов')`;
    for (const id of [a, b]) {
      await sql`INSERT INTO deliveries (id, site_id, inspector_id, status_id, arrived_at, confirmed_by_mol_at, purpose, recipient_mol_id, version)
                VALUES (${id}, ${siteId}, ${managerId}, ${confirmed!.id}, '2031-11-27T07:00:00Z', '2031-11-27T09:00:00Z', 'tolling_act', ${molId}, 1)`;
    }
    await sql`INSERT INTO deliveries (id, site_id, inspector_id, status_id, arrived_at, version)
              VALUES (${notConfirmed}, ${siteId}, ${managerId}, ${filled!.id}, '2031-11-27T07:00:00Z', 1)`;
    // Скан УПД — блок материалов приёмки и его факт (в 1С не уходит).
    await sql`INSERT INTO source_documents (id, kind, direction, status, origin, site_id, doc_number, doc_date)
              VALUES (${scanId}, 'upd', 'inbound', 'parsed', 'manual_pdf', ${siteId}, ${`2894-${RUN}`}, '2031-11-26')`;
    await sql`INSERT INTO delivery_sources (delivery_id, source_document_id) VALUES (${a}, ${scanId})`;
    await sql`INSERT INTO delivery_items (id, delivery_id, source_document_id, name_raw, qty_actual, unit, line_no)
              VALUES (${factItemId}, ${a}, ${scanId}, 'Воздуховод', 9, 'м', 1)`;
    // УПД реестра СБИС с XML в хранилище, привязана к блоку скана.
    s3.files.set(s3Key, Buffer.from(XML, 'utf8'));
    await sql`INSERT INTO edo_accounts (id, provider, auth_mode, name, credentials_encrypted, box_id)
              VALUES (${accountId}, 'sbis', 'sbis_service_key', ${`СБИС ${RUN}`}, '{}', ${`sbis-d-${RUN}`})`;
    await sql`INSERT INTO edo_export_documents
        (id, edo_account_id, message_id, entity_id, document_type, document_number, document_date,
         supplier_inn, supplier_name, total_sum, vat_sum, content_category, status, s3_key, content_sha256,
         size_bytes, received_at)
      VALUES (${exportId}, ${accountId}, ${`m-${exportId}`}, ${`e-${exportId}`}, 'UniversalTransferDocument',
              ${`2894-${RUN}`}, '2031-11-26', '7743429410', 'ООО «Первый вентиляционный»', 12600, 2100,
              'materials', 'stored', ${s3Key}, ${exportId.replace(/-/g, '').padEnd(64, '0')},
              ${Buffer.byteLength(XML)}, '2031-11-26T09:00:00Z')`;
    await sql`INSERT INTO delivery_edo_matches (delivery_id, export_document_id, section_document_id)
              VALUES (${a}, ${exportId}, ${scanId})`;
  });

  beforeEach(() => {
    currentUser = manager;
  });

  afterAll(async () => {
    if (!sql) return;
    await app.close();
    const ids = [a, b, notConfirmed];
    await sql`DELETE FROM delivery_edo_matches WHERE delivery_id = ANY(${ids})`;
    await sql`UPDATE deliveries SET dispatcher_verification_id = NULL, dispatcher_verified_at = NULL WHERE id = ANY(${ids})`;
    await sql`DELETE FROM delivery_dispatcher_events WHERE delivery_id = ANY(${ids})`;
    await sql`DELETE FROM deliveries WHERE id = ANY(${ids})`;
    await sql`DELETE FROM responsible_persons WHERE id = ${molId}`;
    await sql`DELETE FROM edo_export_documents WHERE id = ${exportId}`;
    await sql`DELETE FROM edo_accounts WHERE id = ${accountId}`;
    await sql`DELETE FROM source_documents WHERE site_id = ${siteId}`;
    await sql`DELETE FROM users WHERE id = ${managerId}`;
    await sql`DELETE FROM sites WHERE id = ${siteId}`;
    await sql.end({ timeout: 5 });
  });

  it('без ① — ② недоступна; ① ставится, повтор не меняет автора', async () => {
    expect((await state()).blockers.map((x) => x.code)).toEqual(['no_stage1']);
    expect((await stage1(true)).statusCode).toBe(200);
    const [first] = await sql<{ at: string }[]>`SELECT dispatcher_checked_at::text AS at FROM deliveries WHERE id = ${a}`;
    expect((await stage1(true)).statusCode).toBe(200);
    const [second] = await sql<{ at: string }[]>`SELECT dispatcher_checked_at::text AS at FROM deliveries WHERE id = ${a}`;
    expect(second!.at).toBe(first!.at);
    const s = await state();
    expect(s.stage1).not.toBeNull();
    expect(s.blockers).toEqual([]);
    expect(s.legalUpds).toEqual([expect.objectContaining({ key: `edo:${exportId}`, operator: 'sbis', state: 'ready' })]);
  });

  it('чужой отпечаток — 409 changed; ничего не записано', async () => {
    const res = await verify('f1:not-this-one');
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'changed' });
    expect((await currentVerification()).id).toBeNull();
  });

  it('② — снимок: строки из XML УПД, признак кодом и названием; факт не уходит', async () => {
    const before = await state();
    const res = await verify(before.fingerprint);
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as State).stage2).toMatchObject({ stale: false });
    const v = await currentVerification();
    expect(v.snapshot_hash).toMatch(/^[0-9a-f]{64}$/);
    const snap = v.snapshot as {
      purpose: string;
      purposeLabel: string;
      documents: { key: string; purposeLabel: string; lines: { name: string; sumWithVat: string; itemKind: string }[] }[];
    };
    expect(snap.purpose).toBe('tolling_act');
    expect(snap.purposeLabel).toBe('Давальческий акт');
    expect(snap.documents).toHaveLength(1);
    expect(snap.documents[0]!.key).toBe(`edo:${exportId}`);
    expect(snap.documents[0]!.lines.map((l) => [l.name, l.sumWithVat, l.itemKind])).toEqual([
      ['Воздуховод 200', '12000.00', 'goods'],
      ['Доставка', '600.00', 'service'],
    ]);
    expect(JSON.stringify(snap)).not.toContain('"Воздуховод"');
    // Счёт-фактура в самой УПД (09.12.2026): функция и КПП — из шапки XML.
    const doc0 = (v.snapshot as { documents: { invoice?: unknown; supplier: { kpp: string | null } }[] })
      .documents[0]!;
    expect(doc0.invoice).toEqual({
      isInvoice: true,
      status: 1,
      function: 'СЧФДОП',
      number: `2894-${RUN}`,
      date: '2031-11-26',
      correction: null,
      seller: { inn: '7743429410', kpp: '774301001' },
      totalSum: '12600.00',
      vatSum: '2100.00',
    });
    expect(doc0.supplier.kpp).toBe('774301001');
    const events = await sql`SELECT stage, action FROM delivery_dispatcher_events WHERE delivery_id = ${a} ORDER BY id`;
    expect(events.map((e) => `${e.stage}:${e.action}`)).toEqual(['upd_present:set', 'verified:set']);
  });

  it('повтор ② при свежей проверке — та же запись', async () => {
    const before = (await currentVerification()).id;
    const res = await verify((await state()).fingerprint);
    expect(res.statusCode).toBe(200);
    expect((await currentVerification()).id).toBe(before);
  });

  it('правка факта — ② свежая; фильтр «проверено» и список это видят', async () => {
    await sql`UPDATE delivery_items SET qty_actual = 7 WHERE id = ${factItemId}`;
    expect((await state()).stage2).toMatchObject({ stale: false });
    const list = await app.inject({ method: 'GET', url: `/api/v1/deliveries?siteIds=${siteId}&dispatcherCheck=verified` });
    expect(list.statusCode, list.body).toBe(200);
    const items = (list.json() as { items: { id: string; dispatcherVerifiedStale?: boolean }[] }).items;
    expect(items.map((i) => i.id)).toEqual([a]);
    expect(items[0]!.dispatcherVerifiedStale).toBe(false);
    const updPresent = await app.inject({ method: 'GET', url: `/api/v1/deliveries?siteIds=${siteId}&dispatcherCheck=upd_present` });
    expect((updPresent.json() as { items: { id: string }[] }).items.map((i) => i.id)).not.toContain(a);
  });

  it('правка признака после ② — «изменено после проверки»; снять ① нельзя', async () => {
    await sql`UPDATE deliveries SET purpose = 'realization' WHERE id = ${a}`;
    expect((await state()).stage2).toMatchObject({ stale: true });
    const list = await app.inject({ method: 'GET', url: `/api/v1/deliveries?siteIds=${siteId}&dispatcherCheck=verified` });
    expect((list.json() as { items: { dispatcherVerifiedStale?: boolean }[] }).items[0]!.dispatcherVerifiedStale).toBe(true);
    const uncheck = await stage1(false);
    expect(uncheck.statusCode).toBe(409);
    expect(uncheck.json()).toMatchObject({ error: 'verified_first' });
    const bulk = await app.inject({
      method: 'POST',
      url: '/api/v1/deliveries/bulk-dispatcher-check',
      payload: { ids: [a], checked: false },
    });
    expect(bulk.json()).toEqual({ changed: [], skipped: [{ id: a, reason: 'verified' }] });
  });

  it('повторная ② после правки — новая запись, прежняя отозвана', async () => {
    const old = (await currentVerification()).id;
    const res = await verify((await state()).fingerprint);
    expect(res.statusCode, res.body).toBe(200);
    const now = await currentVerification();
    expect(now.id).not.toBe(old);
    expect((now.snapshot as { purpose: string }).purpose).toBe('realization');
    const [prev] = await sql<{ revoked_at: Date | null }[]>`SELECT revoked_at FROM delivery_dispatcher_verifications WHERE id = ${old}`;
    expect(prev!.revoked_at).not.toBeNull();
  });

  it('общая УПД: строки — у приёмки с меньшим номером; смена владельца — устаревание', async () => {
    await sql`INSERT INTO delivery_edo_matches (delivery_id, export_document_id) VALUES (${b}, ${exportId})`;
    // Владелец не сменился — у первой приёмки ② свежая.
    expect((await state(a)).stage2).toMatchObject({ stale: false });
    expect((await stage1(true, b)).statusCode).toBe(200);
    const res = await verify((await state(b)).fingerprint, b);
    expect(res.statusCode, res.body).toBe(200);
    const snap = (await currentVerification(b)).snapshot as {
      documents: { linesIn: { id: string } | null; lines: unknown[] }[];
    };
    expect(snap.documents[0]!.linesIn?.id).toBe(a);
    expect(snap.documents[0]!.lines).toEqual([]);
    // Строки у другой приёмки, но счёт-фактура — свойство документа: блок есть.
    expect((snap.documents[0] as { invoice?: { status: number; seller: { kpp: string } } }).invoice).toMatchObject({
      status: 1,
      seller: { kpp: '774301001' },
    });
    // Первую приёмку удалили — строки теперь у второй: её ② устарела.
    await sql`UPDATE deliveries SET pending_deletion_at = now(), pending_deletion_by_user_id = ${managerId} WHERE id = ${a}`;
    expect((await state(b)).stage2).toMatchObject({ stale: true });
    await sql`UPDATE deliveries SET pending_deletion_at = NULL, pending_deletion_by_user_id = NULL WHERE id = ${a}`;
    expect((await state(b)).stage2).toMatchObject({ stale: false });
  });

  it('хранилище не ответило — 503, ② не записана', async () => {
    await sql`UPDATE deliveries SET purpose = 'own_forces' WHERE id = ${a}`;
    const fingerprint = (await state()).fingerprint;
    const before = (await currentVerification()).id;
    s3.files.delete(s3Key);
    const res = await verify(fingerprint);
    s3.files.set(s3Key, Buffer.from(XML, 'utf8'));
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: 'storage_unavailable' });
    expect((await currentVerification()).id).toBe(before);
  });

  it('счёт-фактура: ДОП — «без счёта-фактуры», ручная PDF без статуса — «не определён» (предупреждения)', async () => {
    const codes = async () => (await state()).warnings.map((w) => w.code);
    await sql`UPDATE edo_export_documents SET document_function = 'ДОП' WHERE id = ${exportId}`;
    expect(await codes()).toContain('upd_not_invoice');
    await sql`UPDATE edo_export_documents SET document_function = 'СЧФДОП' WHERE id = ${exportId}`;
    expect(await codes()).not.toContain('upd_not_invoice');
    expect(await codes()).not.toContain('upd_invoice_unknown');

    const pdfId = randomUUID();
    await sql`INSERT INTO source_documents (id, kind, direction, status, origin, site_id, legal_upload_delivery_id, doc_number)
              VALUES (${pdfId}, 'upd', 'inbound', 'parsed', 'manual_pdf', ${siteId}, ${a}, ${`PDF-${RUN}`})`;
    await sql`INSERT INTO delivery_edo_matches (delivery_id, source_document_id) VALUES (${a}, ${pdfId})`;
    try {
      expect(await codes()).toContain('upd_invoice_unknown');
      // Статус известен (сохранён при загрузке XML или распознан) — предупреждения нет.
      const meta = JSON.stringify({ function: 'СЧФДОП', correction: null, sellerInn: null, sellerKpp: null });
      await sql`UPDATE source_documents SET invoice_meta = ${meta}::jsonb WHERE id = ${pdfId}`;
      expect(await codes()).not.toContain('upd_invoice_unknown');
    } finally {
      await sql`DELETE FROM delivery_edo_matches WHERE source_document_id = ${pdfId}`;
      await sql`DELETE FROM source_documents WHERE id = ${pdfId}`;
    }
  });

  it('ручная УПД ещё распознаётся — upd_not_ready; признака нет — no_purpose', async () => {
    await sql`INSERT INTO source_documents (id, kind, direction, status, origin, site_id, legal_upload_delivery_id)
              VALUES (${manualId}, 'upd', 'inbound', 'queued', 'manual_pdf', ${siteId}, ${a})`;
    await sql`INSERT INTO delivery_edo_matches (delivery_id, source_document_id) VALUES (${a}, ${manualId})`;
    await sql`UPDATE deliveries SET purpose = NULL WHERE id = ${a}`;
    const codes = (await state()).blockers.map((x) => x.code);
    expect(codes).toEqual(expect.arrayContaining(['upd_not_ready', 'no_purpose']));
    const res = await verify((await state()).fingerprint);
    expect(res.statusCode).toBe(422);
    await sql`DELETE FROM delivery_edo_matches WHERE source_document_id = ${manualId}`;
    await sql`UPDATE deliveries SET purpose = 'tolling_act' WHERE id = ${a}`;
  });

  it('нет получателя — no_recipient (422); «Материалы подрядчика» — ② и без него, в снимке УПД нет', async () => {
    await sql`UPDATE deliveries SET recipient_mol_id = NULL WHERE id = ${a}`;
    const s = await state();
    expect(s.blockers).toEqual([
      { code: 'no_recipient', message: expect.stringContaining('Укажите получателя') },
    ]);
    const res = await verify(s.fingerprint);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ error: 'no_recipient' });
    await sql`UPDATE deliveries SET purpose = 'contractor_materials' WHERE id = ${a}`;
    const cm = await state();
    expect(cm.blockers).toEqual([]);
    const ok = await verify(cm.fingerprint);
    expect(ok.statusCode, ok.body).toBe(200);
    expect((ok.json() as State).stage2).toMatchObject({ stale: false });
    const snap = (await currentVerification()).snapshot as { purpose: string; documents: unknown[] };
    expect(snap.purpose).toBe('contractor_materials');
    expect(snap.documents).toEqual([]);
    await sql`UPDATE deliveries SET purpose = 'tolling_act', recipient_mol_id = ${molId} WHERE id = ${a}`;
  });

  it('не подтверждена МОЛ — not_confirmed', async () => {
    expect((await stage1(true, notConfirmed)).statusCode).toBe(200);
    const s = await state(notConfirmed);
    expect(s.blockers.map((x) => x.code)).toEqual(expect.arrayContaining(['not_confirmed', 'no_legal_upd']));
    const res = await verify(s.fingerprint, notConfirmed);
    expect(res.statusCode).toBe(422);
  });

  it('снять ② — история и ① снова снимается', async () => {
    const del = await app.inject({ method: 'DELETE', url: `/api/v1/deliveries/${b}/dispatcher-verify` });
    expect(del.statusCode).toBe(200);
    expect((del.json() as State).stage2).toBeNull();
    expect((await stage1(false, b)).statusCode).toBe(200);
    const events = await sql`SELECT stage, action FROM delivery_dispatcher_events WHERE delivery_id = ${b} ORDER BY id`;
    expect(events.map((e) => `${e.stage}:${e.action}`)).toEqual([
      'upd_present:set',
      'verified:set',
      'verified:unset',
      'upd_present:unset',
    ]);
  });

  it('инспектор — 403; /sync без полей ②', async () => {
    currentUser = inspector;
    expect((await app.inject({ method: 'GET', url: `/api/v1/deliveries/${a}/dispatcher` })).statusCode).toBe(403);
    expect((await verify('f1:x')).statusCode).toBe(403);
    currentUser = manager;
    const sync = await app.inject({ method: 'GET', url: '/api/v1/sync?windowDays=90' });
    expect(sync.statusCode).toBe(200);
    const mine = (sync.json() as { deliveries: Record<string, unknown>[] }).deliveries.find((d) => d.id === a);
    if (mine) {
      expect(mine).not.toHaveProperty('dispatcherVerifiedAt');
      expect(mine).not.toHaveProperty('dispatcherCheckedAt');
    }
  });
});
