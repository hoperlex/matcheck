/**
 * Правки «доп. услуга / материал» у строк юридической УПД — на настоящем
 * PostgreSQL (domain/expenses/marks.ts, routes/delivery-edo-expenses.ts):
 *   - строки отдают три слоя (правило, правка, итог) и тип УПД;
 *   - правка строки и «вся УПД» меняют итог и тип; «как автоматически» — снимает;
 *   - устаревшая версия документа или чужой ключ — 409, правка не пишется;
 *   - правка — свойство документа: общая УПД одинакова во всех приёмках;
 *   - позиции ручной УПД пересоздали с тем же содержимым — правка жива;
 *     содержимое изменилось — правка не применяется, старая версия — 409;
 *   - права как у ②: монитор правит, инспектор — 403.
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
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import type { AuthUser } from '../../src/plugins/auth.js';
import type * as S3Signer from '../../src/domain/storage/s3.signer.js';
import type * as Events from '../../src/routes/events.js';

const s3 = vi.hoisted(() => ({ files: new Map<string, Buffer>() }));
/** События обновления карточек: повтор той же правки их слать не должен. */
const events = vi.hoisted(() => ({ published: [] as { entityId: string }[] }));

vi.mock('../../src/routes/events.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Events>()),
  publishEvent: vi.fn((_app: unknown, event: { entityId: string }) => {
    events.published.push(event);
  }),
}));

vi.mock('../../src/domain/storage/s3.signer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof S3Signer>()),
  getObject: vi.fn(async (key: string) => {
    const file = s3.files.get(key);
    if (!file) throw new Error(`S3 GET ${key} failed: HTTP 404`);
    return file;
  }),
}));

const { deliveryRoutes } = await import('../../src/routes/deliveries.js');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const RUN = String(Date.now()).slice(-6);

/** УПД 22778 в миниатюре: бетон, раствор, доставка с ПрТовРаб=3. */
const XML = `<?xml version="1.0" encoding="UTF-8"?>
<Файл ИдФайл="ON_NSCHFDOPPR_EXP_${RUN}" ВерсФорм="5.03">
  <Документ КНД="1115131" Функция="СЧФДОП">
    <СвСчФакт НомерДок="25909-${RUN}" ДатаДок="30.10.2031">
      <СвПрод><ИдСв><СвЮЛУч НаимОрг="ООО «ЭРКОН»" ИННЮЛ="7701677700" КПП="770101001"/></ИдСв></СвПрод>
    </СвСчФакт>
    <ТаблСчФакт>
      <СведТов НомСтр="1" НаимТов="Бетонная смесь БСТ B25 П4 F200 W8" НаимЕдИзм="м3" КолТов="1.5" ЦенаТов="5819.67"
               СтТовБезНДС="8729.51" НалСт="22%" СтТовУчНал="10650"><СумНал><СумНал>1920.49</СумНал></СумНал>
        <ДопСведТов ПрТовРаб="1"/></СведТов>
      <СведТов НомСтр="2" НаимТов="Цементный раствор М200 ПК3 F100" НаимЕдИзм="м3" КолТов="6" ЦенаТов="5163.94"
               СтТовБезНДС="30983.61" НалСт="22%" СтТовУчНал="37800"><СумНал><СумНал>6816.39</СумНал></СумНал>
        <ДопСведТов ПрТовРаб="1"/></СведТов>
      <СведТов НомСтр="3" НаимТов="Доставка автобетоносмесителем" НаимЕдИзм="м3" КолТов="18" ЦенаТов="901.64"
               СтТовБезНДС="16229.51" НалСт="22%" СтТовУчНал="19800"><СумНал><СумНал>3570.49</СумНал></СумНал>
        <ДопСведТов ПрТовРаб="3"/></СведТов>
      <ВсегоОпл СтТовБезНДСВсего="55942.63" СтТовУчНалВсего="68250"><СумНалВсего><СумНал>12307.37</СумНал></СумНалВсего></ВсегоОпл>
    </ТаблСчФакт>
  </Документ>
</Файл>`;

type Line = {
  key: string;
  auto: { kind: string; source: string } | null;
  mark: { mark: string; by: string | null; at: string } | null;
  effective: { kind: string; source: string } | null;
};
type Items = {
  items: { nameRaw: string; expense: Line }[];
  documentVersion: string | null;
  composition: string;
};
type Written = { documentVersion: string; composition: string; lines: Line[] };

suite(
  'правки «доп. услуга / материал» у строк УПД (реальный PostgreSQL)',
  { timeout: 120_000 },
  () => {
    let app: FastifyInstance;
    let sql: ReturnType<typeof postgres>;

    const siteId = randomUUID();
    const managerId = randomUUID();
    const accountId = randomUUID();
    const deliveryA = randomUUID();
    const deliveryB = randomUUID();
    const cardId = randomUUID();
    const exportId = randomUUID();
    let matchA = '';
    let matchB = '';
    let cardMatch = '';

    const manager = { id: managerId, role: 'manager', siteId: null } as unknown as AuthUser;
    let currentUser: AuthUser = manager;

    const getItems = async (delivery: string, match: string) => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/deliveries/${delivery}/edo-matches/${match}/items`,
      });
      expect(res.statusCode).toBe(200);
      return res.json() as Items;
    };
    const putLine = (delivery: string, match: string, key: string, body: object) =>
      app.inject({
        method: 'PUT',
        url: `/api/v1/deliveries/${delivery}/edo-matches/${match}/items/${key}/expense`,
        payload: body,
      });
    const putAll = (delivery: string, match: string, body: object) =>
      app.inject({
        method: 'PUT',
        url: `/api/v1/deliveries/${delivery}/edo-matches/${match}/expense-all`,
        payload: body,
      });

    beforeAll(async () => {
      sql = postgres(TEST_DATABASE_URL!, { max: 4 });
      const db = drizzle(sql, { schema, casing: 'snake_case' }) as unknown as Db;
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
            if (!req.user || !roles.includes(req.user.role))
              reply.code(403).send({ error: 'forbidden' });
          },
      );
      await app.register(deliveryRoutes);
      await app.ready();

      await sql`INSERT INTO sites (id, code, name) VALUES (${siteId}, ${`EXP${RUN}`}, 'Доп. услуги')`;
      await sql`INSERT INTO users (id, email, password_hash, role, site_id, full_name)
              VALUES (${managerId}, ${`exp-${managerId}@test`}, 'x', 'manager', NULL, 'Иванов И.')`;
      await sql`INSERT INTO edo_accounts (id, provider, auth_mode, name, credentials_encrypted, box_id)
              VALUES (${accountId}, 'sbis', 'sbis_service_key', ${`СБИС ${RUN}`}, '{}', ${`sbis-e-${RUN}`})`;
      const statusId = (
        await sql<
          { id: string }[]
        >`SELECT id FROM statuses WHERE entity_type = 'delivery' AND code = 'not_filled' LIMIT 1`
      )[0]!.id;
      for (const id of [deliveryA, deliveryB]) {
        await sql`INSERT INTO deliveries (id, site_id, inspector_id, status_id, arrived_at, version)
                VALUES (${id}, ${siteId}, ${managerId}, ${statusId}, '2031-10-30T07:00:00Z', 1)`;
      }
      const s3Key = `edo-export/test/${exportId}.xml`;
      s3.files.set(s3Key, Buffer.from(XML, 'utf8'));
      await sql`INSERT INTO edo_export_documents
        (id, edo_account_id, message_id, entity_id, document_type, document_number, supplier_inn,
         content_category, status, s3_key, content_sha256, size_bytes, received_at)
      VALUES (${exportId}, ${accountId}, ${`m-${exportId}`}, ${`e-${exportId}`}, 'UniversalTransferDocument',
              ${`25909-${RUN}`}, '7701677700', 'materials', 'stored', ${s3Key}, ${'a'.repeat(64)},
              ${Buffer.byteLength(XML)}, '2031-10-30T09:00:00Z')`;
      matchA = randomUUID();
      matchB = randomUUID();
      await sql`INSERT INTO delivery_edo_matches (id, delivery_id, export_document_id, linked_by_user_id)
              VALUES (${matchA}, ${deliveryA}, ${exportId}, ${managerId}),
                     (${matchB}, ${deliveryB}, ${exportId}, ${managerId})`;

      // Ручная УПД (карточка): материал + «Доставка» без признака — правило по названию.
      await sql`INSERT INTO source_documents (id, kind, direction, status, origin, site_id, doc_number, doc_date)
              VALUES (${cardId}, 'upd', 'inbound', 'parsed', 'edo_diadoc', ${siteId}, ${`К-${RUN}`}, '2031-10-29')`;
      await sql`INSERT INTO source_document_items (id, source_document_id, line_no, name_raw, qty, unit, sum)
              VALUES (${randomUUID()}, ${cardId}, 1, 'Труба ПП 20', '40.0000', 'шт', '2400.00'),
                     (${randomUUID()}, ${cardId}, 2, 'Доставка', '1.0000', 'шт', '1500.00')`;
      cardMatch = randomUUID();
      await sql`INSERT INTO delivery_edo_matches (id, delivery_id, source_document_id, linked_by_user_id)
              VALUES (${cardMatch}, ${deliveryA}, ${cardId}, ${managerId})`;
    });

    afterAll(async () => {
      if (!sql) return;
      await app.close();
      await sql`DELETE FROM delivery_edo_matches WHERE delivery_id IN (${deliveryA}, ${deliveryB})`;
      await sql`DELETE FROM edo_export_documents WHERE edo_account_id = ${accountId}`;
      await sql`DELETE FROM deliveries WHERE site_id = ${siteId}`;
      await sql`DELETE FROM source_documents WHERE id = ${cardId}`;
      await sql`DELETE FROM edo_accounts WHERE id = ${accountId}`;
      await sql`DELETE FROM users WHERE id = ${managerId}`;
      await sql`DELETE FROM sites WHERE id = ${siteId}`;
      await sql.end({ timeout: 5 });
    });

    it('строки реестра: три слоя и тип УПД; правка строки, «материал», снятие', async () => {
      const before = await getItems(deliveryA, matchA);
      expect(before.composition).toBe('mixed');
      expect(before.documentVersion).toBe('a'.repeat(64));
      expect(before.items.map((i) => i.expense.effective?.kind ?? null)).toEqual([
        null,
        null,
        'delivery',
      ]);
      expect(before.items[2]!.expense).toMatchObject({
        key: 'p2',
        auto: { kind: 'delivery', source: 'xml' },
        mark: null,
      });

      // Вид у строки, которую правило не поймало.
      const painted = await putLine(deliveryA, matchA, 'p0', {
        documentVersion: before.documentVersion,
        mark: 'painting',
      });
      expect(painted.statusCode).toBe(200);
      const w1 = painted.json() as Written;
      expect(w1.lines[0]).toMatchObject({
        auto: null,
        mark: { mark: 'painting', by: 'Иванов И.' },
        effective: { kind: 'painting', source: 'manual' },
      });
      expect(w1.composition).toBe('mixed');

      // «Это материал» у доставки: тип становится «с материалами».
      const material = await putLine(deliveryA, matchA, 'p2', {
        documentVersion: w1.documentVersion,
        mark: 'material',
      });
      expect((material.json() as Written).lines[2]).toMatchObject({
        mark: { mark: 'material' },
        effective: null,
      });

      // Снять обе правки — снова правило.
      await putLine(deliveryA, matchA, 'p0', { documentVersion: w1.documentVersion, mark: null });
      const back = (
        await putLine(deliveryA, matchA, 'p2', { documentVersion: w1.documentVersion, mark: null })
      ).json() as Written;
      expect(back.lines.map((l) => l.mark)).toEqual([null, null, null]);
      expect(back.composition).toBe('mixed');
    });

    it('вся УПД: доп. услуги → материалы → автоматически', async () => {
      const v = (await getItems(deliveryA, matchA)).documentVersion!;
      const all = (
        await putAll(deliveryA, matchA, { documentVersion: v, action: 'expenses', kind: 'loading' })
      ).json() as Written;
      expect(all.composition).toBe('expenses_only');
      // Строки, которые уже были услугой, свой вид сохраняют.
      expect(all.lines.map((l) => l.effective?.kind)).toEqual(['loading', 'loading', 'delivery']);
      expect(all.lines[2]!.mark).toBeNull();

      const mats = (
        await putAll(deliveryA, matchA, { documentVersion: v, action: 'materials' })
      ).json() as Written;
      expect(mats.composition).toBe('materials');
      expect(mats.lines.every((l) => l.mark?.mark === 'material')).toBe(true);

      const auto = (
        await putAll(deliveryA, matchA, { documentVersion: v, action: 'auto' })
      ).json() as Written;
      expect(auto.composition).toBe('mixed');
      expect(auto.lines.every((l) => l.mark === null)).toBe(true);
    });

    it('устаревшая версия или чужой ключ — 409, ничего не записано', async () => {
      const stale = await putLine(deliveryA, matchA, 'p0', {
        documentVersion: 'b'.repeat(64),
        mark: 'painting',
      });
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toMatchObject({ error: 'document_changed' });
      const v = (await getItems(deliveryA, matchA)).documentVersion!;
      const missing = await putLine(deliveryA, matchA, 'p9', {
        documentVersion: v,
        mark: 'painting',
      });
      expect(missing.statusCode).toBe(409);
      const [{ n }] = await sql<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM upd_line_expense_marks WHERE export_document_id = ${exportId}`;
      expect(n).toBe(0);
    });

    it('общая УПД: правка из одной приёмки видна в другой', async () => {
      const v = (await getItems(deliveryA, matchA)).documentVersion!;
      expect(
        (await putLine(deliveryA, matchA, 'p2', { documentVersion: v, mark: 'material' }))
          .statusCode,
      ).toBe(200);
      const fromB = await getItems(deliveryB, matchB);
      expect(fromB.composition).toBe('materials');
      expect(fromB.items[2]!.expense.mark).toMatchObject({ mark: 'material' });
      await putAll(deliveryB, matchB, { documentVersion: v, action: 'auto' });
      expect((await getItems(deliveryA, matchA)).composition).toBe('mixed');
    });

    it('ручная УПД: правка переживает пересоздание позиций с тем же содержимым, но не их изменение', async () => {
      const first = await getItems(deliveryA, cardMatch);
      expect(first.composition).toBe('mixed');
      expect(first.documentVersion).toMatch(/^s[0-9a-f]{64}$/);
      expect(first.items[1]!.expense).toMatchObject({ auto: { kind: 'delivery', source: 'rule' } });
      const key = first.items[0]!.expense.key;
      const w = await putLine(deliveryA, cardMatch, key, {
        documentVersion: first.documentVersion,
        mark: 'other',
      });
      expect(w.statusCode).toBe(200);
      expect((w.json() as Written).composition).toBe('expenses_only');

      // Пересоздание с тем же содержимым (как правка карточки без изменений) — правка жива.
      await sql`DELETE FROM source_document_items WHERE source_document_id = ${cardId}`;
      await sql`INSERT INTO source_document_items (id, source_document_id, line_no, name_raw, qty, unit, sum)
              VALUES (${randomUUID()}, ${cardId}, 1, 'Труба ПП 20', '40.0000', 'шт', '2400.00'),
                     (${randomUUID()}, ${cardId}, 2, 'Доставка', '1.0000', 'шт', '1500.00')`;
      const same = await getItems(deliveryA, cardMatch);
      expect(same.documentVersion).toBe(first.documentVersion);
      expect(same.items[0]!.expense.mark).toMatchObject({ mark: 'other' });

      // Количество изменилось — правка не применяется, старая версия — 409.
      await sql`UPDATE source_document_items SET qty = '41.0000' WHERE source_document_id = ${cardId} AND line_no = 1`;
      const changed = await getItems(deliveryA, cardMatch);
      expect(changed.documentVersion).not.toBe(first.documentVersion);
      expect(changed.items[0]!.expense.mark).toBeNull();
      expect(changed.composition).toBe('mixed');
      const stale = await putLine(deliveryA, cardMatch, key, {
        documentVersion: first.documentVersion,
        mark: null,
      });
      expect(stale.statusCode).toBe(409);

      // Следующая запись по документу убирает правку исчезнувшей строки.
      await putLine(deliveryA, cardMatch, changed.items[1]!.expense.key, {
        documentVersion: changed.documentVersion,
        mark: 'delivery',
      });
      const marks = await sql<
        { line_key: string }[]
      >`SELECT line_key FROM upd_line_expense_marks WHERE source_document_id = ${cardId}`;
      expect(marks.map((m) => m.line_key)).toEqual([changed.items[1]!.expense.key]);
    });

    it('идемпотентность: повтор той же правки и «всей УПД» ничего не меняет и событий не шлёт', async () => {
      const v = (await getItems(deliveryA, matchA)).documentVersion!;
      const markRows = () =>
        sql<{ line_key: string; mark: string; set_at: string }[]>`
        SELECT line_key, mark, set_at::text FROM upd_line_expense_marks
         WHERE export_document_id = ${exportId} ORDER BY line_key`;

      // Снять отсутствующую правку — не изменение.
      events.published.length = 0;
      expect(
        (await putLine(deliveryA, matchA, 'p0', { documentVersion: v, mark: null })).statusCode,
      ).toBe(200);
      expect(events.published).toHaveLength(0);

      // Первая правка — изменение: события обеим приёмкам документа.
      const first = (
        await putLine(deliveryA, matchA, 'p0', { documentVersion: v, mark: 'painting' })
      ).json() as Written;
      expect(events.published.map((e) => e.entityId).sort()).toEqual([deliveryA, deliveryB].sort());
      const rows1 = await markRows();

      // Та же правка ещё раз — ни строки, ни времени, ни событий.
      events.published.length = 0;
      const again = (
        await putLine(deliveryA, matchA, 'p0', { documentVersion: v, mark: 'painting' })
      ).json() as Written;
      expect(again).toEqual(first);
      expect(await markRows()).toEqual(rows1);
      expect(events.published).toHaveLength(0);

      // «Вся УПД — материалы» дважды: второй раз без изменений.
      await putAll(deliveryA, matchA, { documentVersion: v, action: 'materials' });
      const rows2 = await markRows();
      expect(rows2).toHaveLength(3);
      events.published.length = 0;
      await putAll(deliveryA, matchA, { documentVersion: v, action: 'materials' });
      expect(await markRows()).toEqual(rows2);
      expect(events.published).toHaveLength(0);

      // «Вся УПД — доп. услуги» дважды: второй раз без изменений.
      await putAll(deliveryA, matchA, { documentVersion: v, action: 'expenses', kind: 'delivery' });
      const rows3 = await markRows();
      events.published.length = 0;
      await putAll(deliveryA, matchA, { documentVersion: v, action: 'expenses', kind: 'delivery' });
      expect(await markRows()).toEqual(rows3);
      expect(events.published).toHaveLength(0);

      // «Как автоматически» дважды: второй раз без изменений.
      await putAll(deliveryA, matchA, { documentVersion: v, action: 'auto' });
      events.published.length = 0;
      await putAll(deliveryA, matchA, { documentVersion: v, action: 'auto' });
      expect(await markRows()).toEqual([]);
      expect(events.published).toHaveLength(0);
    });

    it('права как у ②: монитор правит, инспектор — 403', async () => {
      const v = (await getItems(deliveryA, matchA)).documentVersion!;
      currentUser = { id: managerId, role: 'monitor', siteId: null } as unknown as AuthUser;
      try {
        expect(
          (await putAll(deliveryA, matchA, { documentVersion: v, action: 'auto' })).statusCode,
        ).toBe(200);
        currentUser = { id: managerId, role: 'inspector_kpp', siteId } as unknown as AuthUser;
        expect(
          (await putLine(deliveryA, matchA, 'p0', { documentVersion: v, mark: 'painting' }))
            .statusCode,
        ).toBe(403);
      } finally {
        currentUser = manager;
      }
    });

    it('привязка другой приёмки — 404', async () => {
      const res = await putLine(deliveryB, matchA, 'p0', {
        documentVersion: 'a'.repeat(64),
        mark: 'painting',
      });
      expect(res.statusCode).toBe(404);
    });
  },
);
