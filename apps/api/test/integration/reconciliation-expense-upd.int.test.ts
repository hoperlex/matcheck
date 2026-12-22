/**
 * Сверка строк УПД и УПД доп. услуг — на настоящем PostgreSQL
 * (domain/operations/reconciliation-sources.ts, план temp/upd-additional-expenses, ред. 3, B1.4).
 *
 * «Доставка» отдельной УПД, привязанная к приёмке, строк материалов не даёт и пару с документом
 * скана не занимает: её убирают из УПД приёмки ДО `computeEdoSummary`, поэтому
 *   - у блока две УПД (материалы + «Доставка») — эталон есть, это материалы;
 *   - у документа без блока пару по номеру берёт УПД на материалы, а не «Доставка».
 * Состав — по индексу строк и правкам, без чтения XML: не индексирована — unknown, УПД остаётся
 * (как раньше). Сводка ЭДО карточки и итоги списка этим не меняются.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<база>
 * Без переменной набор пропускается.
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { drizzle } from 'drizzle-orm/postgres-js';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ReconciliationSources } from '@matcheck/contracts';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import { routeKey } from '../../src/lib/permissions/route-map.js';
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

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;
const RUN = String(Date.now()).slice(-6);
const INN = '7701677700';

const MATERIAL = 'Бирка кабельная «У-136» белая';

function xmlOf(number: string, lines: { name: string; kind: number }[]): string {
  const rows = lines
    .map(
      (l, i) => `<СведТов НомСтр="${i + 1}" НаимТов="${l.name}" НаимЕдИзм="шт" КолТов="1" ЦенаТов="100"
        СтТовБезНДС="100" НалСт="20%" СтТовУчНал="120"><СумНал><СумНал>20</СумНал></СумНал>
        <ДопСведТов ПрТовРаб="${l.kind}"/></СведТов>`,
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<Файл ИдФайл="ON_NSCHFDOPPR_RX_${RUN}" ВерсФорм="5.03">
  <Документ КНД="1115131" Функция="СЧФДОП">
    <СвСчФакт НомерДок="${number}" ДатаДок="23.10.2031">
      <СвПрод><ИдСв><СвЮЛУч НаимОрг="ООО «Фаворит-Электро»" ИННЮЛ="${INN}" КПП="770101001"/></ИдСв></СвПрод>
    </СвСчФакт>
    <ТаблСчФакт>
${rows}
      <ВсегоОпл СтТовБезНДСВсего="${lines.length * 100}" СтТовУчНалВсего="${lines.length * 120}"><СумНалВсего><СумНал>${lines.length * 20}</СумНал></СумНалВсего></ВсегоОпл>
    </ТаблСчФакт>
  </Документ>
</Файл>`;
}

type Edo = NonNullable<ReconciliationSources['documents'][number]['edo']>;

suite('сверка и УПД доп. услуг (реальный PostgreSQL)', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;
  const manager = { id: randomUUID(), role: 'manager', siteId: null } as unknown as AuthUser;
  const siteId = randomUUID();
  const accountId = randomUUID();
  const deliveries: string[] = [];

  async function mkDelivery(): Promise<string> {
    const id = randomUUID();
    const [status] = await sql<{ id: string }[]>`
      SELECT id FROM statuses WHERE entity_type = 'delivery' AND code = 'confirmed_mol' LIMIT 1`;
    await sql`INSERT INTO deliveries (id, site_id, status_id, version) VALUES (${id}, ${siteId}, ${status!.id}, 1)`;
    deliveries.push(id);
    return id;
  }

  /** Скан УПД — блок приёмки со своей строкой. */
  async function scan(deliveryId: string, number: string): Promise<string> {
    const id = randomUUID();
    await sql`INSERT INTO source_documents
        (id, kind, direction, status, origin, site_id, doc_number, doc_date, supplier_inn_raw)
      VALUES (${id}, 'upd', 'inbound', 'parsed', 'manual_pdf', ${siteId}, ${number}, '2031-10-23', ${INN})`;
    await sql`INSERT INTO source_document_items (source_document_id, line_no, row_no, name_raw, qty, unit)
      VALUES (${id}, 1, 1, ${MATERIAL}, '1', 'шт')`;
    await sql`INSERT INTO delivery_sources (delivery_id, source_document_id) VALUES (${deliveryId}, ${id})`;
    return id;
  }

  async function exportDoc(
    number: string,
    lines: { name: string; kind: number }[],
  ): Promise<string> {
    const id = randomUUID();
    const xml = xmlOf(number, lines);
    const s3Key = `edo/rx/${id}.xml`;
    s3.files.set(s3Key, Buffer.from(xml, 'utf8'));
    await sql`INSERT INTO edo_export_documents
        (id, edo_account_id, message_id, entity_id, document_type, document_number, document_date,
         supplier_inn, seller_inns, supplier_name, total_sum, vat_sum, content_category,
         status, s3_key, content_sha256, size_bytes, received_at)
      VALUES (${id}, ${accountId}, ${`m-${id}`}, ${`e-${id}`}, 'UniversalTransferDocument',
              ${number}, '2031-10-23', ${INN}, ${[INN]}, 'ООО «Фаворит-Электро»', ${lines.length * 120},
              ${lines.length * 20}, 'materials', 'stored', ${s3Key}, ${id.replace(/-/g, '').padEnd(64, '0')},
              ${Buffer.byteLength(xml)}, '2031-10-23T09:00:00Z')`;
    return id;
  }

  async function link(deliveryId: string, exportId: string, section?: string): Promise<string> {
    const id = randomUUID();
    await sql`INSERT INTO delivery_edo_matches (id, delivery_id, export_document_id, section_document_id, linked_by_user_id)
      VALUES (${id}, ${deliveryId}, ${exportId}, ${section ?? null}, ${manager.id})`;
    return id;
  }

  /** Читает строки УПД — карточка лениво пишет индекс. */
  async function index(deliveryId: string, matchId: string) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/deliveries/${deliveryId}/edo-matches/${matchId}/items`,
    });
    expect(res.statusCode, res.body).toBe(200);
  }

  async function edoOf(deliveryId: string, scanId: string): Promise<Edo | null> {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/deliveries/${deliveryId}/reconciliation-sources`,
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as ReconciliationSources;
    return body.documents.find((d) => d.documentId === scanId)?.edo ?? null;
  }

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 4 });
    const db = drizzle(sql, { schema, casing: 'snake_case' }) as unknown as Db;
    app = Fastify({ logger: false });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorate('db', db as never);
    app.decorate('permissions', {
      enforced: false,
      get: async () => new Map(),
      routeRoles: new Map([
        [routeKey('GET', '/api/v1/deliveries/:id/edo-matches'), ['admin', 'manager']],
      ]),
      invalidateLocal: () => {},
      invalidateEverywhere: async () => {},
    } as never);
    app.decorate('authenticate', async (req: { user?: AuthUser }) => {
      req.user = manager;
    });
    app.decorate('authorize', () => async () => undefined);
    await app.register(deliveryRoutes);
    await app.ready();

    await sql`INSERT INTO sites (id, code, name) VALUES (${siteId}, ${`RX${RUN}`}, 'Сверка и доп. услуги')`;
    await sql`INSERT INTO users (id, email, password_hash, role)
      VALUES (${manager.id}, ${`rx-${manager.id}@test`}, 'x', 'manager')`;
    await sql`INSERT INTO edo_accounts (id, provider, auth_mode, name, credentials_encrypted, box_id)
      VALUES (${accountId}, 'sbis', 'sbis_service_key', ${`СБИС ${RUN}`}, '{}', ${`sbis-rx-${RUN}`})`;
  });

  afterAll(async () => {
    if (!sql) return;
    await app?.close();
    await sql`DELETE FROM delivery_edo_matches WHERE delivery_id = ANY(${deliveries})`;
    await sql`DELETE FROM deliveries WHERE id = ANY(${deliveries})`;
    await sql`DELETE FROM edo_export_documents WHERE edo_account_id = ${accountId}`;
    await sql`DELETE FROM source_documents WHERE site_id = ${siteId}`;
    await sql`DELETE FROM edo_accounts WHERE id = ${accountId}`;
    await sql`DELETE FROM users WHERE id = ${manager.id}`;
    await sql`DELETE FROM sites WHERE id = ${siteId}`;
    await sql.end({ timeout: 5 });
  });

  it('две УПД у блока (материалы + «Доставка»): «Доставка» не отнимает эталон', async () => {
    const d = await mkDelivery();
    const number = `БЛ-${RUN}-A`;
    const block = await scan(d, number);
    const materials = await exportDoc(number, [{ name: MATERIAL, kind: 1 }]);
    const delivery = await exportDoc(`ДОС-${RUN}-A`, [{ name: 'Доставка', kind: 3 }]);
    const mMaterials = await link(d, materials, block);
    const mDelivery = await link(d, delivery, block);

    // Доставка не индексирована — состав неизвестен, УПД остаётся: у блока две УПД, эталона нет.
    expect(await edoOf(d, block)).toBeNull();

    // Строки прочитаны (индекс записан) — «Доставка» убрана, эталон — материалы.
    await index(d, mDelivery);
    await index(d, mMaterials);
    const edo = await edoOf(d, block);
    expect(edo).toMatchObject({ matchId: mMaterials, state: 'ready' });
    expect(edo!.rows.map((r) => r.nameRaw)).toEqual([MATERIAL]);
  });

  it('без блока: пару по номеру берёт УПД на материалы, а не «Доставка» с тем же номером', async () => {
    const d = await mkDelivery();
    const number = `НОМ-${RUN}-B`;
    const block = await scan(d, number);
    // «Доставка» привязана раньше и забрала бы пару.
    const delivery = await exportDoc(number, [{ name: 'Доставка', kind: 3 }]);
    const materials = await exportDoc(number, [{ name: MATERIAL, kind: 1 }]);
    const mDelivery = await link(d, delivery);
    const mMaterials = await link(d, materials);

    expect((await edoOf(d, block))?.matchId).toBe(mDelivery);

    await index(d, mDelivery);
    await index(d, mMaterials);
    const edo = await edoOf(d, block);
    expect(edo).toMatchObject({ matchId: mMaterials, state: 'ready' });
    expect(edo!.rows.map((r) => r.nameRaw)).toEqual([MATERIAL]);
  });

  it('«Доставка» — единственная УПД блока: пары нет (материалов в ней нет), а не пара с доставкой', async () => {
    const d = await mkDelivery();
    const number = `ЕД-${RUN}-C`;
    const block = await scan(d, number);
    const delivery = await exportDoc(number, [{ name: 'Доставка', kind: 3 }]);
    const m = await link(d, delivery, block);
    expect((await edoOf(d, block))?.matchId).toBe(m);
    await index(d, m);
    expect(await edoOf(d, block)).toBeNull();
  });

  it('метка «Это материал» возвращает УПД в сверку', async () => {
    const d = await mkDelivery();
    const number = `МЕТ-${RUN}-D`;
    const block = await scan(d, number);
    const delivery = await exportDoc(number, [{ name: 'Доставка', kind: 3 }]);
    const m = await link(d, delivery, block);
    await index(d, m);
    expect(await edoOf(d, block)).toBeNull();
    const [doc] = await sql<{ id: string }[]>`SELECT id FROM edo_export_documents WHERE id = ${delivery}`;
    await sql`INSERT INTO upd_line_expense_marks (export_document_id, line_key, name_raw, mark)
      VALUES (${doc!.id}, 'p0', 'Доставка', 'material')`;
    expect((await edoOf(d, block))?.matchId).toBe(m);
  });
});
