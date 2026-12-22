/**
 * Подбор УПД из ЭДО к приёмке — на настоящем PostgreSQL.
 *
 * Обещания, которые проверяются базой, а не чтением кода:
 *   - нужная УПД находится по номеру, даже когда в окне дат сотни чужих;
 *   - битый ИНН бумажной УПД не мешает: поиск идёт по номеру и названию;
 *   - фото-эталон работает без бумажной УПД, «сильное» — только с ИНН и полным номером;
 *   - квоты не молчат: упёрлись — в ответе `truncated`;
 *   - ручной поиск ставит точный номер выше близости даты;
 *   - привязка не меняет ни версии, ни позиций приёмки;
 *   - подбор к блоку материалов сверяет только с его документом (и с накладной);
 *   - привязка к блоку и отвязка документа не мешают друг другу и не теряют связь;
 *   - «ещё в приёмках» считает одну УПД в любом представлении один раз.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/matcheck_test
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
import {
  QUOTA,
  SERVICES_QUOTA,
  findEdoCandidates,
} from '../../src/domain/operations/edo-candidates.js';
import { edoDocumentUsage, edoUsageKey } from '../../src/domain/operations/edo-usage.js';
import { UPD_PDF_MAX_XML_BYTES } from '../../src/domain/edo/upd-review-pdf.js';
import type { AuthUser } from '../../src/plugins/auth.js';
import type * as S3Signer from '../../src/domain/storage/s3.signer.js';

const PREVIEW_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Файл ИдФайл="ON_NSCHFDOPPR" ВерсФорм="5.03">
  <Документ КНД="1115131" Функция="СЧФДОП">
    <СвСчФакт НомерДок="Т31-PREVIEW" ДатаДок="10.03.2031">
      <СвПрод><ИдСв><СвЮЛУч НаимОрг="ООО «Терма Альянс»" ИННЮЛ="5009091604" КПП="500901001"/></ИдСв></СвПрод>
    </СвСчФакт>
    <ТаблСчФакт>
      <СведТов НомСтр="1" НаимТов="Труба ПП 20" НаимЕдИзм="м" КолТов="40" ЦенаТов="50"
               СтТовБезНДС="2000" НалСт="20%" СтТовУчНал="2400">
        <СумНал><СумНал>400</СумНал></СумНал>
        <ДопСведТов ПрТовРаб="1"/>
      </СведТов>
      <ВсегоОпл СтТовБезНДСВсего="2000" СтТовУчНалВсего="2400"><СумНалВсего><СумНал>400</СумНал></СумНалВсего></ВсегоОпл>
    </ТаблСчФакт>
  </Документ>
</Файл>`;

vi.mock('../../src/domain/storage/s3.signer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof S3Signer>()),
  getObject: vi.fn(async () => Buffer.from(PREVIEW_XML, 'utf8')),
  presign: vi.fn(async ({ key }: { key: string }) => `https://s3.test/${key}?signed`),
}));

const { deliveryRoutes } = await import('../../src/routes/deliveries.js');
const { getObject } = await import('../../src/domain/storage/s3.signer.js');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

/** ИНН юрлица с верной контрольной цифрой. */
function inn10(prefix9: string): string {
  const weights = [2, 4, 10, 3, 5, 9, 4, 6, 8];
  const digits = [...prefix9].map(Number);
  return prefix9 + String((weights.reduce((acc, w, i) => acc + w * digits[i]!, 0) % 11) % 10);
}

const RUN = String(Date.now()).slice(-6);
const TERMA_INN = inn10(`31${RUN}1`);
const PHOTO_INN = inn10(`31${RUN}2`);
const BULK_INN = inn10(`31${RUN}3`);
const ABSENT_INN = inn10(`31${RUN}4`);
const FILLER_INN = inn10(`31${RUN}5`);
/** Тот же ИНН с ошибкой в цифре — как у бумажной УПД 19134. */
const BROKEN_INN = `${TERMA_INN.slice(0, 9)}${(Number(TERMA_INN[9]) + 1) % 10}`;
/** Приёмка 19507: свой поставщик и чужой с теми же цифрами номера. */
const OWN_INN = inn10(`31${RUN}6`);
const STRANGER_INN = inn10(`31${RUN}7`);
/** ИНН владельца ящика ЭДО — в графе поставщика это прочитанный ИНН покупателя. */
const ORG_INN = inn10(`31${RUN}8`);
const REAL_INN = inn10(`31${RUN}9`);
// Ноль после RUN: ядро таких номеров не совпадёт с наполнителями «F-RUN-g».
const OWN_NUMBER = `ТК-${RUN}0055`;
const ORG_NUMBER = `Р-${RUN}0066`;
const LATE_NUMBER = `Л-${RUN}0077`;
const LATE_DATE = '2032-01-15';

const NUMBER = `Т31-${RUN}-11`;
const ANCHOR = '2031-03-10';

suite('подбор УПД из ЭДО к приёмке (реальный PostgreSQL)', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;
  let db: Db;

  const siteId = randomUUID();
  const managerId = randomUUID();
  const accountId = randomUUID();
  const brokenDirectoryId = randomUUID();
  const photoSupplierId = randomUUID();
  const bulkSupplierId = randomUUID();
  const absentSupplierId = randomUUID();
  const paperDocId = randomUUID();

  const paperDelivery = randomUUID(); // бумажная УПД с битым ИНН
  const photoDelivery = randomUUID(); // только фото, поставщик у приёмки
  const bulkDelivery = randomUUID(); // ИНН без номера, документов больше квоты
  const absentDelivery = randomUUID(); // ИНН, которого нет в реестре
  const bareDelivery = randomUUID(); // ни номера, ни поставщика
  const strangerDelivery = randomUUID(); // в реестре — чужой поставщик с теми же цифрами
  const orgDelivery = randomUUID(); // в графе поставщика ИНН владельца ящика
  const lateDelivery = randomUUID(); // УПД датирована позже реестра
  const ownDocId = randomUUID();
  const orgDocId = randomUUID();
  const lateDocId = randomUUID();

  const targetId = randomUUID();
  const ownExactId = randomUUID();
  const strangerId = randomUUID();
  const orgTargetId = randomUUID();
  const photoExactId = randomUUID();
  const photoCoreId = randomUUID();
  const searchExactId = randomUUID();

  const manager = { id: managerId, role: 'manager', siteId: null } as unknown as AuthUser;
  /** Кем представляется запрос к маршрутам; по умолчанию — менеджер. */
  let currentUser: AuthUser = manager;

  async function exportDoc(o: {
    id?: string;
    number: string;
    date: string;
    inn: string;
    name: string;
    sum: string;
    category?: string | null;
    sizeBytes?: number | null;
    failed?: boolean;
  }): Promise<string> {
    const id = o.id ?? randomUUID();
    const category = o.category === undefined ? 'materials' : o.category;
    await sql`INSERT INTO edo_export_documents
        (id, edo_account_id, message_id, entity_id, document_type, document_number, document_date,
         supplier_inn, supplier_name, total_sum, content_category, status, s3_key, content_sha256,
         size_bytes, received_at)
      VALUES (${id}, ${accountId}, ${`m-${id}`}, ${`e-${id}`}, 'UniversalTransferDocument',
              ${o.number}, ${o.date}, ${o.inn}, ${o.name}, ${o.sum}, ${category},
              ${o.failed ? 'failed' : 'stored'},
              ${o.failed ? null : `edo-export/test/${id}.xml`},
              ${o.failed ? null : id.replace(/-/g, '').padEnd(64, '0')},
              ${o.sizeBytes ?? null}, ${`${o.date}T09:00:00Z`})`;
    return id;
  }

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
    await app.register(deliveryRoutes);
    await app.ready();

    await sql`INSERT INTO sites (id, code, name) VALUES (${siteId}, ${`EDO${RUN}`}, 'Подбор ЭДО')`;
    await sql`INSERT INTO users (id, email, password_hash, role, site_id)
              VALUES (${managerId}, ${`edo-${managerId}@test`}, 'x', 'manager', NULL)`;
    await sql`INSERT INTO edo_accounts (id, name, credentials_encrypted, box_id, org_inn)
              VALUES (${accountId}, ${`ЭДО ${RUN}`}, '{}', ${`box-${RUN}`}, ${ORG_INN})`;
    await sql`INSERT INTO suppliers (id, inn, name) VALUES (${brokenDirectoryId}, ${BROKEN_INN}, 'Терма Альянс')`;
    for (const [id, inn, name] of [
      [photoSupplierId, PHOTO_INN, 'ООО «Фото-поставщик»'],
      [bulkSupplierId, BULK_INN, 'ООО «Оптовик»'],
      [absentSupplierId, ABSENT_INN, 'ООО «Без ЭДО»'],
    ] as const) {
      await sql`INSERT INTO counterparties (id, inn, name, is_supplier) VALUES (${id}, ${inn}, ${name}, true)`;
    }

    const statusId = (
      await sql<{ id: string }[]>`
        SELECT id FROM statuses WHERE entity_type = 'delivery' AND code = 'filled' LIMIT 1`
    )[0]!.id;
    const seed = async (id: string, supplier: string | null) => {
      await sql`INSERT INTO deliveries (id, site_id, inspector_id, status_id, supplier_id, arrived_at, version)
                VALUES (${id}, ${siteId}, ${managerId}, ${statusId}, ${supplier},
                        ${`${ANCHOR}T07:00:00Z`}, 3)`;
    };
    await seed(paperDelivery, null);
    await seed(photoDelivery, photoSupplierId);
    await seed(bulkDelivery, bulkSupplierId);
    await seed(absentDelivery, absentSupplierId);
    await seed(bareDelivery, null);
    await sql`INSERT INTO delivery_items (id, delivery_id, name_raw, qty_actual, unit, line_no)
              VALUES (${randomUUID()}, ${paperDelivery}, 'Труба ПП 20', 40, 'м', 1)`;

    // Бумажная УПД 19134: верный номер, битый ИНН и такая же запись справочника.
    await sql`INSERT INTO source_documents
                (id, kind, direction, status, origin, site_id, doc_number, doc_date, total_sum,
                 supplier_inn_raw, supplier_directory_id)
              VALUES (${paperDocId}, 'upd', 'inbound', 'parsed', 'manual_pdf', ${siteId},
                      ${NUMBER}, ${ANCHOR}, 100.00, ${BROKEN_INN}, ${brokenDirectoryId})`;
    await sql`INSERT INTO delivery_sources (delivery_id, source_document_id)
              VALUES (${paperDelivery}, ${paperDocId})`;

    // Нужная УПД и соседи по серии того же поставщика.
    await exportDoc({ id: targetId, number: NUMBER, date: ANCHOR, inn: TERMA_INN, name: 'ООО «Терма Альянс»', sum: '100.00' });
    for (const suffix of ['1', '10']) {
      await exportDoc({ number: `Т31-${RUN}-${suffix}`, date: ANCHOR, inn: TERMA_INN, name: 'ООО «Терма Альянс»', sum: '200.00' });
    }
    // 520 чужих УПД позже нужной — прежний LIMIT 500 по дате убыв. её отсекал.
    await sql`INSERT INTO edo_export_documents
        (edo_account_id, message_id, entity_id, document_type, document_number, document_date,
         supplier_inn, supplier_name, total_sum, content_category, status, s3_key, content_sha256,
         received_at)
      SELECT ${accountId}, 'fill-' || ${RUN} || '-' || g, 'e', 'UniversalTransferDocument',
             'F-' || ${RUN} || '-' || g, (date '2031-03-11' + (g % 25))::timestamp,
             ${FILLER_INN}, 'ООО «Чужой»', 999.00, 'materials', 'stored',
             'edo-export/test/fill-' || g, lpad(g::text, 64, '0'), now()
        FROM generate_series(1, 520) g`;

    // Фото-приёмка: две страницы одной УПД; в реестре — тот же номер и номер по цифрам.
    for (const page of ['111.00', '222.00']) {
      const photoId = randomUUID();
      await sql`INSERT INTO delivery_photos (id, delivery_id, kind, stage, s3_key, content_hash)
                VALUES (${photoId}, ${photoDelivery}, 'document', 'before', ${`test/${photoId}.jpg`},
                        ${randomUUID().replace(/-/g, '')})`;
      await sql`INSERT INTO photo_recognized_items (id, delivery_photo_id, parser, doc_number, doc_date, total_sum)
                VALUES (${randomUUID()}, ${photoId}, 'upd_vision', ${`УТ-${RUN}7`}, ${ANCHOR}, ${page})`;
    }
    await exportDoc({ id: photoExactId, number: `УТ-${RUN}7`, date: ANCHOR, inn: PHOTO_INN, name: 'ООО «Фото-поставщик»', sum: '333.00' });
    await exportDoc({ id: photoCoreId, number: `${RUN}7`, date: ANCHOR, inn: PHOTO_INN, name: 'ООО «Фото-поставщик»', sum: '333.00' });

    // ИНН без номера, документов больше квоты.
    await sql`INSERT INTO edo_export_documents
        (edo_account_id, message_id, entity_id, document_type, document_number, document_date,
         supplier_inn, supplier_name, total_sum, content_category, status, s3_key, content_sha256,
         received_at)
      SELECT ${accountId}, 'bulk-' || ${RUN} || '-' || g, 'e', 'UniversalTransferDocument',
             'B-' || ${RUN} || '-' || g, (date '2031-03-01' + (g % 20))::timestamp,
             ${BULK_INN}, 'ООО «Оптовик»', 10.00, 'materials', 'stored',
             'edo-export/test/bulk-' || g, lpad(g::text, 64, '0'), now()
        FROM generate_series(1, ${QUOTA.inn + 20}) g`;

    // Ручной поиск: 210 похожих номеров рядом с датой и один точный — далеко.
    await sql`INSERT INTO edo_export_documents
        (edo_account_id, message_id, entity_id, document_type, document_number, document_date,
         supplier_inn, supplier_name, total_sum, content_category, status, s3_key, content_sha256,
         received_at)
      SELECT ${accountId}, 'q-' || ${RUN} || '-' || g, 'e', 'UniversalTransferDocument',
             'Q' || ${RUN} || '-' || g, ${ANCHOR}::timestamp,
             ${FILLER_INN}, 'ООО «Чужой»', 1.00, 'materials', 'stored',
             'edo-export/test/q-' || g, lpad(g::text, 64, '0'), now()
        FROM generate_series(1, 210) g`;
    await exportDoc({ id: searchExactId, number: `Q${RUN}`, date: '2030-06-01', inn: FILLER_INN, name: 'ООО «Чужой»', sum: '1.00' });

    // Бумажные УПД для проверки «чужого поставщика», ИНН владельца ящика и даты позже реестра.
    await seed(strangerDelivery, null);
    await seed(orgDelivery, null);
    await seed(lateDelivery, null);
    for (const [docId, deliveryId, number, date, inn] of [
      [ownDocId, strangerDelivery, OWN_NUMBER, ANCHOR, OWN_INN],
      [orgDocId, orgDelivery, ORG_NUMBER, ANCHOR, ORG_INN],
      [lateDocId, lateDelivery, LATE_NUMBER, LATE_DATE, OWN_INN],
    ] as const) {
      await sql`INSERT INTO source_documents
                  (id, kind, direction, status, origin, site_id, doc_number, doc_date, total_sum, supplier_inn_raw)
                VALUES (${docId}, 'upd', 'inbound', 'parsed', 'manual_pdf', ${siteId},
                        ${number}, ${date}, 500.00, ${inn})`;
      await sql`INSERT INTO delivery_sources (delivery_id, source_document_id)
                VALUES (${deliveryId}, ${docId})`;
    }
    await exportDoc({ id: ownExactId, number: OWN_NUMBER, date: ANCHOR, inn: OWN_INN, name: 'ООО «Свой»', sum: '500.00' });
    await exportDoc({ id: strangerId, number: `УТ-${RUN}0055`, date: '2031-03-01', inn: STRANGER_INN, name: 'ООО «Чужой с тем же номером»', sum: '77.00' });
    await exportDoc({ id: orgTargetId, number: ORG_NUMBER, date: ANCHOR, inn: REAL_INN, name: 'ООО «Настоящий»', sum: '500.00' });
  });

  afterAll(async () => {
    if (!sql) return;
    await app.close();
    await sql`DELETE FROM delivery_edo_matches WHERE delivery_id IN (SELECT id FROM deliveries WHERE site_id = ${siteId})`;
    await sql`DELETE FROM edo_export_documents WHERE edo_account_id = ${accountId}`;
    const docIds = [paperDocId, ownDocId, orgDocId, lateDocId];
    await sql`DELETE FROM delivery_sources WHERE source_document_id IN ${sql(docIds)}`;
    await sql`DELETE FROM deliveries WHERE site_id = ${siteId}`;
    await sql`DELETE FROM source_documents WHERE id IN ${sql(docIds)}`;
    await sql`DELETE FROM counterparties WHERE id IN (${photoSupplierId}, ${bulkSupplierId}, ${absentSupplierId})`;
    await sql`DELETE FROM suppliers WHERE id = ${brokenDirectoryId}`;
    await sql`DELETE FROM edo_accounts WHERE id = ${accountId}`;
    await sql`DELETE FROM users WHERE id = ${managerId}`;
    await sql`DELETE FROM sites WHERE id = ${siteId}`;
    await sql.end({ timeout: 5 });
  });

  it('битый ИНН бумажной УПД: нужная УПД первой по номеру и названию, среди сотен чужих', async () => {
    const result = (await findEdoCandidates(db, paperDelivery))!;
    const [first] = result.items;
    expect(first?.id).toBe(targetId);
    expect(first?.foundBy).toEqual(expect.arrayContaining(['number', 'name']));
    expect(first?.level).toBe('possible'); // без проверенного ИНН — не «сильное»
    expect(first?.matches).toEqual(expect.arrayContaining(['номер УПД', 'дата документа', 'название поставщика', 'сумма']));
    // Соседи по серии — ниже и с расхождением номера; чужие 520 не набежали.
    const neighbours = result.items.slice(1);
    expect(neighbours).toHaveLength(2);
    for (const item of neighbours) expect(item.conflicts).toContain('номер УПД отличается');
    expect(result.diagnostics.innUnreadable).toBe(true);
    expect(result.referenceMissing).toContain('ИНН поставщика (не проходит проверку)');
    expect(result.truncated).toEqual([]);
  });

  it('фото-приёмка: полный номер + ИНН + дата — «сильное», совпадение по цифрам — «проверьте»', async () => {
    const result = (await findEdoCandidates(db, photoDelivery))!;
    const exact = result.items.find((item) => item.id === photoExactId);
    const core = result.items.find((item) => item.id === photoCoreId);
    expect(result.items[0]?.id).toBe(photoExactId);
    expect(exact?.level).toBe('high');
    expect(exact?.reference.origin).toBe('photo');
    expect(core?.level).toBe('possible');
    expect(core?.matches).toContain('номер совпал по цифрам');
  });

  it('квота по ИНН: показано не больше квоты и признак усечения в ответе', async () => {
    const result = (await findEdoCandidates(db, bulkDelivery))!;
    expect(result.items).toHaveLength(QUOTA.inn);
    expect(result.truncated).toContain('inn');
  });

  it('ручной поиск: точный номер выше двухсот похожих рядом по дате', async () => {
    const result = (await findEdoCandidates(db, paperDelivery, { q: `Q${RUN}` }))!;
    expect(result.items[0]?.id).toBe(searchExactId);
    expect(result.items).toHaveLength(QUOTA.search);
    expect(result.truncated).toContain('search');
  });

  it('чужой поставщик с теми же цифрами номера — «мало совпадений» и признак в ответе', async () => {
    const result = (await findEdoCandidates(db, strangerDelivery))!;
    const own = result.items.find((item) => item.id === ownExactId);
    const stranger = result.items.find((item) => item.id === strangerId);
    expect(result.items[0]?.id).toBe(ownExactId);
    expect(own).toMatchObject({ level: 'high', otherSupplier: false });
    expect(own?.supplierCheck.matchedInn).toBe(OWN_INN);
    expect(stranger).toMatchObject({ level: 'weak', otherSupplier: true });
    expect(stranger?.supplierCheck).toEqual({
      documentInns: [STRANGER_INN],
      referenceInns: [OWN_INN],
      matchedInn: null,
    });
  });

  it('ИНН владельца ящика в графе поставщика — не ИНН поставщика', async () => {
    const result = (await findEdoCandidates(db, orgDelivery))!;
    const target = result.items.find((item) => item.id === orgTargetId);
    // С ИНН владельца в эталоне правильная УПД стала бы «чужой».
    expect(target).toMatchObject({ otherSupplier: false, level: 'possible' });
    expect(target?.supplierCheck.referenceInns).toEqual([]);
    expect(result.diagnostics.innUnreadable).toBe(true);
    expect(result.diagnostics.innsAbsentInRegistry).toEqual([]);
  });

  it('эталон позже последнего получения в реестре — в диагностике, ровесники — нет', async () => {
    const late = (await findEdoCandidates(db, lateDelivery))!;
    expect(late.diagnostics.referencesAfterRegistry).toEqual([
      { label: LATE_NUMBER, date: LATE_DATE },
    ]);
    // УПД реестра получены 10.03.2031 — бумажная того же дня могла успеть.
    const sameDay = (await findEdoCandidates(db, paperDelivery))!;
    expect(sameDay.diagnostics.referencesAfterRegistry).toEqual([]);
  });

  it('состояние реестра: проверен только полным проходом; список, давность, догон и сбои', async () => {
    const stateOf = async () =>
      (await findEdoCandidates(db, strangerDelivery))!.diagnostics.registry.find(
        (account) => account.accountId === accountId,
      )!;
    try {
      expect(await stateOf()).toMatchObject({ state: 'never', checkedAt: null });

      // Выгрузка по списку ленту читает, но за полноту реестра не отвечает.
      await sql`INSERT INTO edo_export_runs (edo_account_id, scope, trigger, outcome, feed_completed_at, finished_at)
                VALUES (${accountId}, 'list', 'script', 'completed', now(), now())`;
      expect(await stateOf()).toMatchObject({ state: 'never' });

      const [full] = await sql<{ id: string }[]>`
        INSERT INTO edo_export_runs (edo_account_id, scope, trigger, outcome, started_at, feed_completed_at, finished_at)
        VALUES (${accountId}, 'all', 'auto', 'completed', now() - interval '1 minute', now(), now())
        RETURNING id`;
      const ok = await stateOf();
      expect(ok.state).toBe('ok');
      expect(ok.checkedAt).not.toBeNull();

      await sql`UPDATE edo_export_runs SET feed_completed_at = now() - interval '2 days' WHERE id = ${full!.id}`;
      expect(await stateOf()).toMatchObject({ state: 'stale' });

      // Последний полный проход упёрся в предел — реестр догоняет ленту, а не сломан.
      await sql`INSERT INTO edo_export_runs (edo_account_id, scope, trigger, outcome, truncate_reason, finished_at)
                VALUES (${accountId}, 'all', 'auto', 'truncated', 'limit', now())`;
      expect(await stateOf()).toMatchObject({ state: 'catching_up' });

      const before = await stateOf();
      const failedId = await exportDoc({ number: `FAIL-${RUN}`, date: ANCHOR, inn: OWN_INN, name: 'ООО «Свой»', sum: '1.00', failed: true });
      await sql`UPDATE edo_export_documents SET next_retry_at = now() + interval '1 hour' WHERE id = ${failedId}`;
      const after = await stateOf();
      expect(after.failedPending).toBe(before.failedPending + 1);
      expect(after.nextRetryAt).not.toBeNull();
      await sql`DELETE FROM edo_export_documents WHERE id = ${failedId}`;
    } finally {
      await sql`DELETE FROM edo_export_runs WHERE edo_account_id = ${accountId}`;
    }
  });

  it('перепись: сканы поставщика по его ящику и по названию; общий ящик и даты вне окна — нет', async () => {
    const box = `cbox-${RUN}`;
    const shared = `cbox-shared-${RUN}`;
    // Ящик, через который в реестре приходил только свой ИНН, и общий ящик двух ИНН.
    await sql`UPDATE edo_export_documents SET counteragent_box_id = ${box} WHERE id = ${ownExactId}`;
    const sharedIds = [
      await exportDoc({ number: `SH-1-${RUN}`, date: '2030-01-01', inn: OWN_INN, name: 'ООО «Свой»', sum: '1.00' }),
      await exportDoc({ number: `SH-2-${RUN}`, date: '2030-01-01', inn: FILLER_INN, name: 'ООО «Чужой»', sum: '1.00' }),
    ];
    await sql`UPDATE edo_export_documents SET counteragent_box_id = ${shared} WHERE id IN ${sql(sharedIds)}`;
    const census = async (o: { box: string; title: string; at: string; hasUtd?: boolean; category?: string }) =>
      sql`INSERT INTO edo_export_census
            (edo_account_id, message_id, entity_id, document_type, category, counteragent_box_id, from_title,
             message_has_utd, received_at)
          VALUES (${accountId}, ${randomUUID()}, ${randomUUID()}, 'Nonformalized', ${o.category ?? 'scan'},
                  ${o.box}, ${o.title}, ${o.hasUtd ?? false}, ${o.at})`;
    await census({ box, title: 'ООО «Название ящика»', at: '2031-03-09T10:00:00Z' });
    await census({ box, title: 'ООО «Название ящика»', at: '2031-03-08T10:00:00Z', hasUtd: true, category: 'invoice' });
    await census({ box, title: 'ООО «Название ящика»', at: '2031-07-01T10:00:00Z' }); // вне ±30 дней
    await census({ box: shared, title: 'ООО «Общий»', at: '2031-03-09T10:00:00Z' }); // общий ящик — не наш
    // По названию: у фото-приёмки ИНН поставщика есть, но ящик в реестре неизвестен.
    await census({ box: `cbox-other-${RUN}`, title: 'ФОТО-ПОСТАВЩИК', at: '2031-03-09T11:00:00Z' });

    const byBox = (await findEdoCandidates(db, strangerDelivery))!.diagnostics.census;
    expect(byBox).toMatchObject({
      count: 2,
      withoutUtd: 1,
      categories: expect.arrayContaining(['scan', 'invoice']),
      lastReceivedAt: '2031-03-09T10:00:00.000Z',
    });

    const byName = (await findEdoCandidates(db, photoDelivery))!.diagnostics.census;
    expect(byName).toMatchObject({ count: 1, fromTitle: 'ФОТО-ПОСТАВЩИК' });

    // Без поставщика сопоставлять не с чем.
    expect((await findEdoCandidates(db, bareDelivery))!.diagnostics.census).toBeNull();
  });

  it('диагностика: ИНН, которого нет в реестре, и подбор только по дате', async () => {
    const absent = (await findEdoCandidates(db, absentDelivery))!;
    expect(absent.diagnostics.innsAbsentInRegistry).toEqual([ABSENT_INN]);
    expect(absent.diagnostics.registryReceivedUntil).not.toBeNull();
    expect(absent.diagnostics.dateFallback).toBe(true);
    expect(absent.items.length).toBeGreaterThan(0);
    expect(absent.items.every((item) => item.foundBy.includes('date'))).toBe(true);
    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/deliveries/${absentDelivery}/edo-candidates`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().diagnostics.dateFallback).toBe(true);
    const bare = (await findEdoCandidates(db, bareDelivery))!;
    expect(bare.diagnostics.dateOnly).toBe(true);
    expect(bare.diagnostics.dateFallback).toBe(false);
    expect(bare.items.length).toBeLessThanOrEqual(QUOTA.date);
  });

  it('бумажная УПД с номером и ИНН без совпадений всё равно даёт список для выбора', async () => {
    const paperId = randomUUID();
    await sql`INSERT INTO source_documents
                (id, kind, direction, status, origin, site_id, doc_number, doc_date, supplier_inn_raw)
              VALUES (${paperId}, 'upd', 'inbound', 'parsed', 'manual_pdf', ${siteId},
                      '1589', ${ANCHOR}, ${ABSENT_INN})`;
    await sql`INSERT INTO delivery_sources (delivery_id, source_document_id)
              VALUES (${absentDelivery}, ${paperId})`;
    try {
      const result = (await findEdoCandidates(db, absentDelivery))!;
      expect(result.diagnostics.dateOnly).toBe(false);
      expect(result.diagnostics.dateFallback).toBe(true);
      expect(result.items.length).toBeGreaterThan(0);
      expect(result.items.every((item) => item.foundBy.includes('date'))).toBe(true);
    } finally {
      await sql`DELETE FROM delivery_sources WHERE source_document_id = ${paperId}`;
      await sql`DELETE FROM source_documents WHERE id = ${paperId}`;
    }
  });

  it('короткий номер в ручном поиске находит только этот номер, в том числе с префиксом', async () => {
    const unrelated = await exportDoc({
      number: '3420', date: ANCHOR, inn: '5047158987', name: 'ООО «ДЕЛАЙТ»', sum: '1.00',
    });
    const partial = await exportDoc({
      number: '31589', date: ANCHOR, inn: FILLER_INN, name: 'ООО «Чужой»', sum: '1.00',
    });
    const exact = await exportDoc({
      number: 'УТ-1589', date: ANCHOR, inn: ABSENT_INN, name: 'ООО «Без ЭДО»', sum: '1.00',
    });
    try {
      const result = (await findEdoCandidates(db, absentDelivery, { q: '1589' }))!;
      expect(result.items.map((item) => item.id)).toEqual([exact]);
    } finally {
      await sql`DELETE FROM edo_export_documents WHERE id IN (${unrelated}, ${partial}, ${exact})`;
    }
  });

  it('номер из одних цифр находит УПД с префиксом по целой группе цифр: «…088» → «201/…088-1»', async () => {
    // Ноль после RUN: ядро наполнителей «B-RUN-g» с запросом не совпадёт.
    const prefixed = await exportDoc({
      number: `201/${RUN}088-1`, date: ANCHOR, inn: FILLER_INN, name: 'ООО «Чужой»', sum: '1.00',
    });
    const slashed = await exportDoc({
      number: `057/${RUN}089`, date: ANCHOR, inn: FILLER_INN, name: 'ООО «Чужой»', sum: '1.00',
    });
    try {
      const ids = async (q: string) =>
        (await findEdoCandidates(db, absentDelivery, { q }))!.items.map((item) => item.id);
      // Раньше короткий цифровой запрос сравнивался с номером целиком и не находил ничего.
      expect(await ids(`${RUN}088`)).toEqual([prefixed]);
      expect(await ids(`${RUN}089`)).toEqual([slashed]);
      // Только целая группа: часть группы — не совпадение.
      expect(await ids(`${RUN}08`)).not.toContain(prefixed);
      // Короткая группа («201») по группе не ищется — иначе пришли бы все УПД с этим префиксом.
      expect(await ids('201')).not.toContain(prefixed);
    } finally {
      await sql`DELETE FROM edo_export_documents WHERE id IN (${prefixed}, ${slashed})`;
    }
  });

  it('УПД «только услуги»: своя квота по ИНН, материалы не вытесняются, «только счёт-фактура» закрыта', async () => {
    // Услуги ближе к дате приёмки, чем материалы: в общей квоте они бы вытеснили часть материальных.
    await sql`INSERT INTO edo_export_documents
        (edo_account_id, message_id, entity_id, document_type, document_number, document_date,
         supplier_inn, supplier_name, total_sum, content_category, status, s3_key, content_sha256,
         received_at)
      SELECT ${accountId}, 'srv-' || ${RUN} || '-' || g, 'e', 'UniversalTransferDocument',
             'S-' || ${RUN} || '-' || g, ${ANCHOR}::timestamp,
             ${BULK_INN}, 'ООО «Оптовик»', 1800.00, 'services', 'stored',
             'edo-export/test/srv-' || g, lpad(g::text, 64, '0'), now()
        FROM generate_series(1, ${SERVICES_QUOTA.inn + 5}) g`;
    const invoiceOnly = await exportDoc({
      number: `I-${RUN}-1`, date: ANCHOR, inn: BULK_INN, name: 'ООО «Оптовик»', sum: '5.00', category: 'invoice_only',
    });
    try {
      const result = (await findEdoCandidates(db, bulkDelivery))!;
      const services = result.items.filter((item) => item.contentCategory === 'services');
      const materials = result.items.filter((item) => item.contentCategory !== 'services');
      expect(materials).toHaveLength(QUOTA.inn);
      expect(services).toHaveLength(SERVICES_QUOTA.inn);
      expect(result.truncated).toContain('inn');
      expect(result.items.map((item) => item.id)).not.toContain(invoiceOnly);
      // Состав у «только услуги» определён: «тип содержимого» в недостающее не попадает.
      for (const item of services) expect(item.missing).not.toContain('тип содержимого УПД');
      // Ручной поиск по номеру находит УПД с услугами — и по полному номеру, и по цифрам.
      const byNumber = (await findEdoCandidates(db, paperDelivery, { q: `S-${RUN}-7` }))!;
      expect(byNumber.items[0]).toMatchObject({ docNumber: `S-${RUN}-7`, contentCategory: 'services' });
      const invoice = (await findEdoCandidates(db, paperDelivery, { q: `I-${RUN}-1` }))!;
      expect(invoice.items.map((item) => item.id)).not.toContain(invoiceOnly);
    } finally {
      await sql`DELETE FROM edo_export_documents WHERE edo_account_id = ${accountId}
                  AND (message_id LIKE ${`srv-${RUN}-%`} OR id = ${invoiceOnly})`;
    }
  });

  it('найденные только «услуги» не отменяют запасной список УПД рядом с датой', async () => {
    const services = await exportDoc({
      number: `SV-${RUN}-1`, date: ANCHOR, inn: ABSENT_INN, name: 'ООО «Без ЭДО»', sum: '1800.00', category: 'services',
    });
    try {
      const result = (await findEdoCandidates(db, absentDelivery))!;
      expect(result.items.map((item) => item.id)).toContain(services);
      expect(result.diagnostics.dateFallback).toBe(true);
      expect(result.items.some((item) => item.contentCategory !== 'services')).toBe(true);
    } finally {
      await sql`DELETE FROM edo_export_documents WHERE id = ${services}`;
    }
  });

  it('привязка: УПД «только услуги» — можно, «только счёт-фактура» — 404', async () => {
    const doc = { date: ANCHOR, inn: FILLER_INN, name: 'ООО «Чужой»', sum: '1800.00' };
    const services = await exportDoc({ ...doc, number: `L-${RUN}-S`, category: 'services' });
    const invoiceOnly = await exportDoc({ ...doc, number: `L-${RUN}-I`, category: 'invoice_only' });
    const link = (documentId: string) =>
      app.inject({
        method: 'POST',
        url: `/api/v1/deliveries/${bareDelivery}/edo-matches`,
        payload: { documentId, source: 'export' },
      });
    try {
      expect((await link(services)).statusCode).toBe(200);
      const refused = await link(invoiceOnly);
      expect(refused.statusCode).toBe(404);
      expect((refused.json() as { error: string }).error).toBe('invalid_document');
    } finally {
      await sql`DELETE FROM delivery_edo_matches WHERE export_document_id IN (${services}, ${invoiceOnly})`;
      await sql`DELETE FROM edo_export_documents WHERE id IN (${services}, ${invoiceOnly})`;
    }
  });

  it('маршрут: подбор, просмотр, привязка и отвязка не трогают приёмку', async () => {
    const before = await sql<{ version: number; items: number }[]>`
      SELECT version, (SELECT count(*)::int FROM delivery_items WHERE delivery_id = ${paperDelivery}) AS items
        FROM deliveries WHERE id = ${paperDelivery}`;

    const list = await app.inject({ method: 'GET', url: `/api/v1/deliveries/${paperDelivery}/edo-candidates` });
    expect(list.statusCode).toBe(200);
    expect((list.json() as { items: { id: string }[] }).items[0]?.id).toBe(targetId);

    const preview = await app.inject({
      method: 'GET',
      url: `/api/v1/deliveries/${paperDelivery}/edo-candidates/export/${targetId}/preview`,
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({
      docNumber: 'Т31-PREVIEW',
      docDate: '2031-03-10',
      items: [{ lineNo: 1, nameRaw: 'Труба ПП 20', qty: 40 }],
    });

    const link = await app.inject({
      method: 'POST',
      url: `/api/v1/deliveries/${paperDelivery}/edo-matches`,
      payload: { documentId: targetId, source: 'export' },
    });
    expect(link.statusCode).toBe(200);
    const again = await app.inject({ method: 'GET', url: `/api/v1/deliveries/${paperDelivery}/edo-candidates` });
    expect((again.json() as { items: { id: string }[] }).items.map((i) => i.id)).not.toContain(targetId);

    const linked = await app.inject({ method: 'GET', url: `/api/v1/deliveries/${paperDelivery}/edo-matches` });
    const [match] = (linked.json() as { items: { id: string; documentId: string }[] }).items;
    expect(match?.documentId).toBe(targetId);
    const unlink = await app.inject({
      method: 'DELETE',
      url: `/api/v1/deliveries/${paperDelivery}/edo-matches/${match!.id}`,
    });
    expect(unlink.statusCode).toBe(200);

    const after = await sql<{ version: number; items: number }[]>`
      SELECT version, (SELECT count(*)::int FROM delivery_items WHERE delivery_id = ${paperDelivery}) AS items
        FROM deliveries WHERE id = ${paperDelivery}`;
    expect(after).toEqual(before);
  });

  it('файл из реестра (/file): ссылка на XML; «только услуги» — тоже; нехранимый, «только счёт-фактура» и неизвестный — 404', async () => {
    const fileUrl = (id: string, delivery = paperDelivery) =>
      `/api/v1/deliveries/${delivery}/edo-candidates/export/${id}/file`;
    const ok = await app.inject({ method: 'GET', url: fileUrl(targetId) });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({
      url: `https://s3.test/edo-export/test/${targetId}.xml?signed`,
      filename: `${targetId}.xml`,
      mimeType: 'application/xml',
    });

    const doc = { date: ANCHOR, inn: FILLER_INN, name: 'ООО «Чужой»', sum: '1.00' };
    const undetermined = await exportDoc({
      ...doc,
      number: `X-${RUN}-U`,
      category: 'undetermined',
    });
    const uncategorized = await exportDoc({ ...doc, number: `X-${RUN}-N`, category: null });
    for (const id of [undetermined, uncategorized]) {
      expect((await app.inject({ method: 'GET', url: fileUrl(id) })).statusCode).toBe(200);
    }

    // УПД «только услуги» открывается, как и привязывается (решение 21.12.2026).
    const services = await exportDoc({ ...doc, number: `X-${RUN}-S`, category: 'services' });
    expect((await app.inject({ method: 'GET', url: fileUrl(services) })).statusCode).toBe(200);

    const failed = await exportDoc({ ...doc, number: `X-${RUN}-F`, failed: true });
    const invoiceOnly = await exportDoc({ ...doc, number: `X-${RUN}-I`, category: 'invoice_only' });
    for (const id of [failed, invoiceOnly, randomUUID()]) {
      const res = await app.inject({ method: 'GET', url: fileUrl(id) });
      expect(res.statusCode).toBe(404);
    }
    const noDelivery = await app.inject({ method: 'GET', url: fileUrl(targetId, randomUUID()) });
    expect(noDelivery.statusCode).toBe(404);
  });

  it('PDF из реестра (/pdf): доступ как у /file, лимиты до чтения S3, у каждой ошибки есть текст', async () => {
    const pdfUrl = (id: string, delivery = paperDelivery) =>
      `/api/v1/deliveries/${delivery}/edo-candidates/export/${id}/pdf`;
    const get = (id: string, delivery?: string) =>
      app.inject({ method: 'GET', url: pdfUrl(id, delivery) });
    const doc = { date: ANCHOR, inn: FILLER_INN, name: 'ООО «Чужой»', sum: '1.00' };
    const sized = await exportDoc({ ...doc, number: `P-${RUN}-1`, sizeBytes: 2048 });

    const ok = await get(sized);
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toBe('application/pdf');
    expect(ok.headers['content-disposition']).toBe(
      `inline; filename*=UTF-8''${encodeURIComponent('УПД_Т31-PREVIEW.pdf')}`,
    );
    expect(ok.headers['cache-control']).toBe('private, max-age=600');
    expect(ok.rawPayload.subarray(0, 5).toString('latin1')).toBe('%PDF-');

    // Привязана к другой приёмке: подбор её больше не покажет, но открыть можно —
    // правила выбора кандидата не ограничивают чтение.
    const link = await app.inject({
      method: 'POST',
      url: `/api/v1/deliveries/${bareDelivery}/edo-matches`,
      payload: { documentId: sized, source: 'export' },
    });
    expect(link.statusCode).toBe(200);
    expect((await get(sized)).statusCode).toBe(200);

    const servicesPdf = await exportDoc({ ...doc, number: `P-${RUN}-S`, category: 'services', sizeBytes: 2048 });
    expect((await get(servicesPdf)).statusCode).toBe(200);

    const failed = await exportDoc({ ...doc, number: `P-${RUN}-F`, failed: true });
    const invoiceOnly = await exportDoc({
      ...doc,
      number: `P-${RUN}-I`,
      category: 'invoice_only',
      sizeBytes: 2048,
    });
    for (const [id, delivery] of [
      [failed, paperDelivery],
      [invoiceOnly, paperDelivery],
      [randomUUID(), paperDelivery],
      [sized, randomUUID()],
    ] as const) {
      const res = await get(id, delivery);
      expect(res.statusCode).toBe(404);
      expect((res.json() as { message?: string }).message).toBeTruthy();
    }

    // Размер из реестра проверяется ДО чтения: S3 не трогаем вовсе.
    vi.mocked(getObject).mockClear();
    const unknownSize = await exportDoc({ ...doc, number: `P-${RUN}-0` });
    const huge = await exportDoc({
      ...doc,
      number: `P-${RUN}-H`,
      sizeBytes: UPD_PDF_MAX_XML_BYTES + 1,
    });
    const noSize = await get(unknownSize);
    expect(noSize.statusCode).toBe(413);
    expect(noSize.json()).toMatchObject({ error: 'size_unknown' });
    const tooBig = await get(huge);
    expect(tooBig.statusCode).toBe(413);
    expect(tooBig.json()).toMatchObject({ error: 'too_large' });
    expect(getObject).not.toHaveBeenCalled();

    // Сбой S3, не разобранный XML и объект больше, чем записано в реестре.
    vi.mocked(getObject).mockRejectedValueOnce(new Error('S3 недоступен'));
    const storage = await get(sized);
    expect(storage.statusCode).toBe(502);
    expect(storage.json()).toMatchObject({ error: 'storage_failed' });

    vi.mocked(getObject).mockResolvedValueOnce(
      Buffer.from('<?xml version="1.0"?><Другое/>', 'utf8'),
    );
    const parse = await get(sized);
    expect(parse.statusCode).toBe(422);
    expect(parse.json()).toMatchObject({ error: 'parse_failed' });

    vi.mocked(getObject).mockResolvedValueOnce(Buffer.alloc(UPD_PDF_MAX_XML_BYTES + 1, 0x20));
    const grown = await get(sized);
    expect(grown.statusCode).toBe(413);
    expect(grown.json()).toMatchObject({ error: 'too_large' });

    for (const res of [noSize, tooBig, storage, parse, grown]) {
      expect((res.json() as { message?: string }).message).toBeTruthy();
    }

    currentUser = { ...manager, role: 'inspector_kpp' } as AuthUser;
    try {
      expect((await get(sized)).statusCode).toBe(403);
    } finally {
      currentUser = manager;
    }
  });
  describe('блоки материалов и другие приёмки', () => {
    // Приёмка 21072: бумажная УПД с ошибкой в номере (557 вместо 057) и
    // накладная со своим ИНН; в реестре — четыре УПД поставщика за тот же день.
    const RS_INN = inn10(`32${RUN}1`);
    const WAYBILL_INN = inn10(`32${RUN}2`);
    const DAY = '2031-04-21';
    const MISREAD_NUMBER = `557/${RUN}26`;
    const WAYBILL_NUMBER = `057/${RUN}25`;
    const rsSupplierId = randomUUID();
    const site2Id = randomUUID();
    const blockDelivery = randomUUID();
    const neighbourDelivery = randomUUID(); // тот же объект, та же УПД
    const thirdDelivery = randomUUID(); // привязка из реестра до импорта
    const foreignDelivery = randomUUID(); // другой объект
    const misreadDocId = randomUUID();
    const waybillDocId = randomUUID();
    const raceDocId = randomUUID();
    const importedDocId = randomUUID();
    const edo: Record<string, string> = {};
    const blockDocs = [misreadDocId, waybillDocId, raceDocId, importedDocId];
    const blockDeliveries = [blockDelivery, neighbourDelivery, thirdDelivery, foreignDelivery];

    type Linked = {
      id: string;
      documentId: string;
      sectionDocumentId: string | null;
      alsoIn: { deliveryId: string; displayId: number }[];
      alsoInCount: number;
    };
    const matchesOf = async (deliveryId: string): Promise<Linked[]> => {
      const res = await app.inject({ method: 'GET', url: `/api/v1/deliveries/${deliveryId}/edo-matches` });
      expect(res.statusCode).toBe(200);
      return (res.json() as { items: Linked[] }).items;
    };
    const link = (deliveryId: string, documentId: string, sectionDocumentId?: string | null) =>
      app.inject({
        method: 'POST',
        url: `/api/v1/deliveries/${deliveryId}/edo-matches`,
        payload: { documentId, source: 'export', sectionDocumentId },
      });
    const displayIdOf = async (deliveryId: string) =>
      Number((await sql<{ d: string }[]>`SELECT display_id AS d FROM deliveries WHERE id = ${deliveryId}`)[0]!.d);

    beforeAll(async () => {
      const statusId = (
        await sql<{ id: string }[]>`
          SELECT id FROM statuses WHERE entity_type = 'delivery' AND code = 'filled' LIMIT 1`
      )[0]!.id;
      await sql`INSERT INTO sites (id, code, name) VALUES (${site2Id}, ${`EDO2${RUN}`}, 'Подбор ЭДО, другой объект')`;
      await sql`INSERT INTO counterparties (id, inn, name, is_supplier)
                VALUES (${rsSupplierId}, ${RS_INN}, 'ООО «РС»', true)`;
      for (const [id, site] of [
        [blockDelivery, siteId],
        [neighbourDelivery, siteId],
        [thirdDelivery, siteId],
        [foreignDelivery, site2Id],
      ] as const) {
        await sql`INSERT INTO deliveries (id, site_id, inspector_id, status_id, supplier_id, arrived_at, version)
                  VALUES (${id}, ${site}, ${managerId}, ${statusId}, ${rsSupplierId}, ${`${DAY}T07:00:00Z`}, 1)`;
      }
      for (const [id, kind, number, sum, inn] of [
        [misreadDocId, 'upd', MISREAD_NUMBER, '140158.16', RS_INN],
        [waybillDocId, 'transport_waybill', WAYBILL_NUMBER, '58325.76', WAYBILL_INN],
        [raceDocId, 'transport_waybill', `057/${RUN}99`, '1.00', RS_INN],
      ] as const) {
        await sql`INSERT INTO source_documents
                    (id, kind, direction, status, origin, site_id, doc_number, doc_date, total_sum, supplier_inn_raw)
                  VALUES (${id}, ${kind}, 'inbound', 'parsed', 'manual_pdf', ${siteId},
                          ${number}, ${DAY}, ${sum}, ${inn})`;
        await sql`INSERT INTO delivery_sources (delivery_id, source_document_id) VALUES (${blockDelivery}, ${id})`;
      }
      // Фото с номером другого документа: в подборе к блоку его быть не должно.
      const photoId = randomUUID();
      await sql`INSERT INTO delivery_photos (id, delivery_id, kind, stage, s3_key, content_hash)
                VALUES (${photoId}, ${blockDelivery}, 'document', 'before', ${`test/${photoId}.jpg`},
                        ${randomUUID().replace(/-/g, '')})`;
      await sql`INSERT INTO photo_recognized_items (id, delivery_photo_id, parser, doc_number, doc_date, total_sum)
                VALUES (${randomUUID()}, ${photoId}, 'upd_vision', ${`ФОТО-${RUN}`}, ${DAY}, '5.00')`;
      await exportDoc({ number: `ФОТО-${RUN}`, date: DAY, inn: RS_INN, name: 'ООО «РС»', sum: '5.00' });

      for (const [key, sum] of [
        ['23', '1000.00'],
        ['24', '2000.00'],
        ['25', '58325.76'],
        ['26', '263224.31'],
      ] as const) {
        edo[key] = await exportDoc({ number: `057/${RUN}${key}`, date: DAY, inn: RS_INN, name: 'ООО «РС»', sum });
      }
    });

    afterAll(async () => {
      await sql`DELETE FROM delivery_edo_matches WHERE delivery_id IN ${sql(blockDeliveries)}`;
      await sql`DELETE FROM delivery_sources WHERE delivery_id IN ${sql(blockDeliveries)}`;
      await sql`DELETE FROM deliveries WHERE id IN ${sql(blockDeliveries)}`;
      await sql`DELETE FROM source_documents WHERE id IN ${sql(blockDocs)}`;
      await sql`DELETE FROM counterparties WHERE id = ${rsSupplierId}`;
      await sql`DELETE FROM sites WHERE id = ${site2Id}`;
    });

    it('блок накладной: эталон — только её документ, свой ИНН накладной не мешает', async () => {
      const result = (await findEdoCandidates(db, blockDelivery, { sectionDocumentId: waybillDocId }))!;
      expect(result.items[0]).toMatchObject({
        id: edo['25'],
        level: 'high',
        otherSupplier: false,
        reference: { origin: 'paper', label: WAYBILL_NUMBER },
      });
      expect(result.items[0]!.supplierCheck.matchedInn).toBe(RS_INN);
      // Ни фото, ни бумажная УПД соседнего блока эталонами не стали.
      expect(result.items.every((item) => item.reference.label === WAYBILL_NUMBER)).toBe(true);

      // Без блока накладная эталоном не служит — общий подбор прежний.
      const whole = (await findEdoCandidates(db, blockDelivery))!;
      expect(whole.items.some((item) => item.reference.label === WAYBILL_NUMBER)).toBe(false);
      expect(whole.items.some((item) => item.reference.origin === 'photo')).toBe(true);
    });

    it('блок УПД с ошибкой в номере: нужная УПД в списке по ИНН, но не «сильное»', async () => {
      // 557/…26 против 057/…26: ни полный номер, ни цифровое ядро не совпадают,
      // суммы тоже. Первое место здесь не обещается — только присутствие.
      const result = (await findEdoCandidates(db, blockDelivery, { sectionDocumentId: misreadDocId }))!;
      const target = result.items.find((item) => item.id === edo['26']);
      expect(target).toBeDefined();
      expect(target!.foundBy).toContain('inn');
      expect(target!.level).not.toBe('high');
      expect(result.items.every((item) => item.reference.label === MISREAD_NUMBER)).toBe(true);
    });

    it('маршруты: документ не из этой приёмки — 409; блок в ответе; отвязка документа переносит УПД в шапку', async () => {
      const foreignSection = await app.inject({
        method: 'GET',
        url: `/api/v1/deliveries/${blockDelivery}/edo-candidates?sectionDocumentId=${paperDocId}`,
      });
      expect(foreignSection.statusCode).toBe(409);
      expect(foreignSection.json()).toMatchObject({ error: 'section_not_linked' });
      const wrongLink = await link(blockDelivery, edo['25']!, paperDocId);
      expect(wrongLink.statusCode).toBe(409);
      expect(wrongLink.json()).toMatchObject({ error: 'section_not_linked' });

      const ok = await app.inject({
        method: 'GET',
        url: `/api/v1/deliveries/${blockDelivery}/edo-candidates?sectionDocumentId=${waybillDocId}`,
      });
      expect(ok.statusCode).toBe(200);
      expect((ok.json() as { items: { id: string }[] }).items[0]?.id).toBe(edo['25']);

      expect((await link(blockDelivery, edo['25']!, waybillDocId)).statusCode).toBe(200);
      expect(await matchesOf(blockDelivery)).toEqual([
        expect.objectContaining({ documentId: edo['25'], sectionDocumentId: waybillDocId }),
      ]);

      const unlink = await app.inject({
        method: 'POST',
        url: `/api/v1/deliveries/${blockDelivery}/unlink-source`,
        payload: { sourceDocumentId: waybillDocId },
      });
      expect(unlink.statusCode).toBe(200);
      expect(await matchesOf(blockDelivery)).toEqual([
        expect.objectContaining({ documentId: edo['25'], sectionDocumentId: null }),
      ]);

      // Отвязанный документ больше не блок: привязать к нему нельзя.
      expect((await link(blockDelivery, edo['24']!, waybillDocId)).statusCode).toBe(409);
      await sql`DELETE FROM delivery_edo_matches WHERE delivery_id = ${blockDelivery}`;
      await sql`INSERT INTO delivery_sources (delivery_id, source_document_id) VALUES (${blockDelivery}, ${waybillDocId})`;
    });

    it('привязка к блоку и отвязка его документа одновременно: без 500 и без висящего блока', async () => {
      for (let round = 0; round < 20; round += 1) {
        await sql`INSERT INTO delivery_sources (delivery_id, source_document_id)
                  VALUES (${blockDelivery}, ${raceDocId}) ON CONFLICT DO NOTHING`;
        const [linked, unlinked] = await Promise.all([
          link(blockDelivery, edo['23']!, raceDocId),
          app.inject({
            method: 'POST',
            url: `/api/v1/deliveries/${blockDelivery}/unlink-source`,
            payload: { sourceDocumentId: raceDocId },
          }),
        ]);
        expect(unlinked.statusCode).toBe(200);
        expect([200, 409]).toContain(linked.statusCode);
        const rows = await sql<{ section: string | null }[]>`
          SELECT section_document_id AS section FROM delivery_edo_matches
           WHERE delivery_id = ${blockDelivery} AND export_document_id = ${edo['23']!}`;
        if (linked.statusCode === 200) expect(rows).toEqual([{ section: null }]);
        else {
          expect(linked.json()).toMatchObject({ error: 'section_not_linked' });
          expect(rows).toEqual([]);
        }
        await sql`DELETE FROM delivery_edo_matches WHERE delivery_id = ${blockDelivery}`;
      }
    });

    it('одна УПД в двух приёмках: номера другой приёмки, без своей и без повторов', async () => {
      const neighbourNo = await displayIdOf(neighbourDelivery);
      const blockNo = await displayIdOf(blockDelivery);
      expect((await link(neighbourDelivery, edo['26']!)).statusCode).toBe(200);

      const result = (await findEdoCandidates(db, blockDelivery, { sectionDocumentId: misreadDocId }))!;
      expect(result.items.find((item) => item.id === edo['26'])).toMatchObject({
        usedElsewhere: 1,
        usedIn: [{ deliveryId: neighbourDelivery, displayId: neighbourNo }],
      });

      expect((await link(blockDelivery, edo['26']!, misreadDocId)).statusCode).toBe(200);
      expect(await matchesOf(blockDelivery)).toEqual([
        expect.objectContaining({
          documentId: edo['26'],
          sectionDocumentId: misreadDocId,
          alsoIn: [{ deliveryId: neighbourDelivery, displayId: neighbourNo }],
          alsoInCount: 1,
        }),
      ]);
      expect(await matchesOf(neighbourDelivery)).toEqual([
        expect.objectContaining({
          sectionDocumentId: null,
          alsoIn: [{ deliveryId: blockDelivery, displayId: blockNo }],
          alsoInCount: 1,
        }),
      ]);
    });

    it('УПД привязана из реестра, потом импортирована: импортная копия видит ту приёмку один раз', async () => {
      const thirdNo = await displayIdOf(thirdDelivery);
      expect((await link(thirdDelivery, edo['24']!)).statusCode).toBe(200);
      await sql`INSERT INTO source_documents
                  (id, kind, direction, status, origin, site_id, doc_number, doc_date, total_sum,
                   edo_account_id, provider_message_id, provider_entity_id)
                VALUES (${importedDocId}, 'upd', 'inbound', 'parsed', 'edo_diadoc', ${siteId},
                        ${`057/${RUN}24`}, ${DAY}, 2000.00, ${accountId},
                        ${`m-${edo['24']}`}, ${`e-${edo['24']}`})`;
      // Второй путь к той же приёмке — сама импортная копия как документ.
      await sql`INSERT INTO delivery_sources (delivery_id, source_document_id) VALUES (${thirdDelivery}, ${importedDocId})`;

      const usage = await edoDocumentUsage(
        db,
        [
          { source: 'import', id: importedDocId },
          { source: 'export', id: edo['24']! },
        ],
        blockDelivery,
      );
      const expected = { count: 1, deliveries: [{ deliveryId: thirdDelivery, displayId: thirdNo }] };
      expect(usage.get(edoUsageKey({ source: 'import', id: importedDocId }))).toEqual(expected);
      expect(usage.get(edoUsageKey({ source: 'export', id: edo['24']! }))).toEqual(expected);
      // Своя приёмка исключается.
      const own = await edoDocumentUsage(db, [{ source: 'import', id: importedDocId }], thirdDelivery);
      expect(own.size).toBe(0);
    });

    it('УПД, привязанная на другом объекте, — 409 foreign_site', async () => {
      expect((await link(foreignDelivery, edo['23']!)).statusCode).toBe(200);
      const res = await link(blockDelivery, edo['23']!, misreadDocId);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: 'foreign_site' });
    });
  });
});
