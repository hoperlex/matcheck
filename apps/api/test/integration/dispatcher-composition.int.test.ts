/**
 * Состав УПД в ② «Проверено» диспетчера и версия правок — на настоящем PostgreSQL
 * (план temp/upd-additional-expenses, ред. 3, B1: domain/expenses/composition.ts,
 * domain/dispatcher/verified-body.ts, stages.ts).
 *
 * Обещания:
 *   - ② блокируется кодом `only_expenses`, если среди УПД, уходящих в 1С, есть УПД целиком из
 *     доп. услуг и нет ни одной с материалами; два текста — ③ (все УПД приёмки — доп. услуги) и
 *     ③′ (есть УПД с исключённым признаком, в 1С ушли бы только доп. услуги);
 *   - `unknown` (реестр не индексирован, ручная УПД распознаётся, сбой чтения общей УПД) и
 *     `empty` (готовая ручная УПД без строк) не блокируют;
 *   - карточка считает состав по индексу строк (лёгкий режим), ② — по только что прочитанным
 *     строкам XML: сбой записи индекса ② не обходит, а проход под блокировкой берёт те же строки
 *     и свежие правки;
 *   - ручная УПД: вход правила — сырые строки БД (номер строки, ПрТовРаб), состав в карточке и
 *     на ② один и тот же;
 *   - правка — свойство документа: метка в приёмке A меняет блокировку приёмки B (в том числе при
 *     `linesIn`) и версию правок `marksVersion`;
 *   - блок скана УПД не закрывается УПД доп. услуг;
 *   - правка после ② не делает её устаревшей, хеш снимка и тело для 1С те же;
 *   - список приёмок и API 1С состав не считают, а при подсчёте запросов столько же, сколько
 *     документов нет: индекс и правки — по одному запросу на всё множество.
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
const { buildVerifiedBodies, onecBody, snapshotHash, verificationFingerprint } = await import(
  '../../src/domain/dispatcher/verified-body.js'
);
const { DispatcherVerifyError, dispatcherState, verificationStaleness, verifyDelivery } =
  await import('../../src/domain/dispatcher/stages.js');
const { readExportItems } = await import('../../src/domain/edo/linked-edo-items.js');
const { readDeliveriesV3 } = await import('../../src/domain/onec/v3.js');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;
const RUN = String(Date.now()).slice(-6);

const TEXT_ALL =
  'У приёмки только УПД с доп. услугами (доставка, работы, услуги) — привяжите УПД на материалы; если это материалы — отметьте строки «Это материал»';
const TEXT_EXCLUDED =
  'В 1С ушла бы только УПД доп. услуг — если она к материалам подрядчика, поставьте и ей признак «Материалы подрядчика»';

type XmlLine = { name: string; kind?: number; sum?: number };
const MATERIAL: XmlLine = { name: 'Воздуховод оцинкованный 200', kind: 1, sum: 1000 };
const DELIVERY: XmlLine = { name: 'Доставка', kind: 3, sum: 500 };

function xmlOf(number: string, lines: readonly XmlLine[]): string {
  const rows = lines
    .map((l, i) => {
      const sum = l.sum ?? 100;
      return `<СведТов НомСтр="${i + 1}" НаимТов="${l.name}" НаимЕдИзм="усл" КолТов="1" ЦенаТов="${sum}"
               СтТовБезНДС="${sum}" НалСт="20%" СтТовУчНал="${(sum * 1.2).toFixed(2)}"><СумНал><СумНал>${(sum * 0.2).toFixed(2)}</СумНал></СумНал>${
                 l.kind ? `<ДопСведТов ПрТовРаб="${l.kind}"/>` : ''
               }</СведТов>`;
    })
    .join('\n');
  const total = lines.reduce((acc, l) => acc + (l.sum ?? 100), 0);
  return `<?xml version="1.0" encoding="UTF-8"?>
<Файл ИдФайл="ON_NSCHFDOPPR_CMP_${RUN}" ВерсФорм="5.03">
  <Документ КНД="1115131" Функция="СЧФДОП">
    <СвСчФакт НомерДок="${number}" ДатаДок="26.11.2031">
      <СвПрод><ИдСв><СвЮЛУч НаимОрг="ООО «Первый вентиляционный»" ИННЮЛ="7743429410" КПП="774301001"/></ИдСв></СвПрод>
    </СвСчФакт>
    <ТаблСчФакт>
${rows}
      <ВсегоОпл СтТовБезНДСВсего="${total}" СтТовУчНалВсего="${(total * 1.2).toFixed(2)}"><СумНалВсего><СумНал>${(total * 0.2).toFixed(2)}</СумНал></СумНалВсего></ВсегоОпл>
    </ТаблСчФакт>
  </Документ>
</Файл>`;
}

type State = {
  stage2: { at: string; stale: boolean } | null;
  fingerprint: string;
  blockers: { code: string; message: string }[];
  warnings: { code: string }[];
  legalUpds: { key: string; matchId: string; marksVersion: string; state: string }[];
};
type Items = {
  items: { nameRaw: string; expense: { key: string } }[];
  documentVersion: string | null;
  composition: string;
  marksVersion: string;
};
type Written = { composition: string; marksVersion: string; documentVersion: string };

suite('состав УПД в ② и версия правок (реальный PostgreSQL)', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;
  /** Отдельный пул: держит блокировку приёмки, пока запросы приложения становятся в очередь. */
  let locker: ReturnType<typeof postgres>;
  let db: Db;
  const queries: string[] = [];
  const APP_NAME = `cmp-${RUN}`;

  const siteId = randomUUID();
  const managerId = randomUUID();
  const accountId = randomUUID();
  const molId = randomUUID();
  const manager = { id: managerId, role: 'manager', siteId: null } as unknown as AuthUser;

  const state = async (id: string): Promise<State> => {
    const res = await app.inject({ method: 'GET', url: `/api/v1/deliveries/${id}/dispatcher` });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as State;
  };
  const verify = (id: string, fingerprint: string) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/deliveries/${id}/dispatcher-verify`,
      payload: { expectedFingerprint: fingerprint },
    });
  const items = async (delivery: string, match: string): Promise<Items> => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/deliveries/${delivery}/edo-matches/${match}/items`,
    });
    expect(res.statusCode, res.body).toBe(200);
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
  const compositions = async (id: string, opts: { full?: boolean } = {}) => {
    const result = (
      await buildVerifiedBodies(db, [id], {
        withComposition: true,
        ...(opts.full ? { readExport: readerOf() } : {}),
      })
    ).get(id)!;
    return result.upds.map((u) => u.composition);
  };

  /** Чтение строк реестра как у маршрута ②, но БЕЗ записи индекса (сбой записи индекса). */
  function readerOf(hook?: () => Promise<void>) {
    return async (edo: { exportDocumentId: string | null }) => {
      const [doc] = await sql<{ id: string; status: string; s3_key: string; size_bytes: number }[]>`
        SELECT id, status, s3_key, size_bytes FROM edo_export_documents WHERE id = ${edo.exportDocumentId!}`;
      const result = await readExportItems(
        { id: doc!.id, status: doc!.status, s3Key: doc!.s3_key, sizeBytes: doc!.size_bytes },
        { log: { warn: () => {}, error: () => {} } as never },
      );
      await hook?.();
      return result;
    };
  }

  const statusIds = new Map<string, string>();
  async function statusId(code: string) {
    if (!statusIds.has(code)) {
      statusIds.set(
        code,
        (
          await sql<{ id: string }[]>`
            SELECT id FROM statuses WHERE entity_type = 'delivery' AND code = ${code} LIMIT 1`
        )[0]!.id,
      );
    }
    return statusIds.get(code)!;
  }

  const created = { deliveries: [] as string[], exports: [] as string[], sources: [] as string[] };

  /** Подтверждённая приёмка с ① «УПД есть», признаком и получателем — ② ей доступна. */
  async function delivery(): Promise<string> {
    const id = randomUUID();
    await sql`INSERT INTO deliveries
        (id, site_id, inspector_id, status_id, arrived_at, confirmed_by_mol_at, purpose, recipient_mol_id,
         dispatcher_checked_at, dispatcher_checked_by_user_id, version)
      VALUES (${id}, ${siteId}, ${managerId}, ${await statusId('confirmed_mol')}, '2031-11-27T07:00:00Z',
              '2031-11-27T09:00:00Z', 'tolling_act', ${molId}, now(), ${managerId}, 1)`;
    created.deliveries.push(id);
    return id;
  }

  /** УПД реестра с XML в «хранилище». */
  async function exportDoc(number: string, lines: readonly XmlLine[]): Promise<string> {
    const id = randomUUID();
    const xml = xmlOf(number, lines);
    const s3Key = `edo-export/cmp/${id}.xml`;
    s3.files.set(s3Key, Buffer.from(xml, 'utf8'));
    await sql`INSERT INTO edo_export_documents
        (id, edo_account_id, message_id, entity_id, document_type, document_number, document_date,
         supplier_inn, supplier_name, total_sum, vat_sum, content_category, status, s3_key, content_sha256,
         size_bytes, received_at)
      VALUES (${id}, ${accountId}, ${`m-${id}`}, ${`e-${id}`}, 'UniversalTransferDocument',
              ${number}, '2031-11-26', '7743429410', 'ООО «Первый вентиляционный»', 1200, 200,
              'materials', 'stored', ${s3Key}, ${id.replace(/-/g, '').padEnd(64, '0')},
              ${Buffer.byteLength(xml)}, '2031-11-26T09:00:00Z')`;
    created.exports.push(id);
    return id;
  }

  async function link(
    deliveryId: string,
    exportId: string,
    over: { section?: string; excluded?: boolean } = {},
  ): Promise<string> {
    const id = randomUUID();
    await sql`INSERT INTO delivery_edo_matches
        (id, delivery_id, export_document_id, section_document_id, own_purpose, purpose, linked_by_user_id)
      VALUES (${id}, ${deliveryId}, ${exportId}, ${over.section ?? null}, ${over.excluded === true},
              ${over.excluded ? 'contractor_materials' : null}, ${managerId})`;
    return id;
  }

  /** УПД, загруженная вручную (0165): позиции — сырые строки БД. */
  async function manualDoc(
    deliveryId: string,
    status: string,
    rows: { lineNo: number; name: string; kind: number | null }[],
  ): Promise<{ id: string; matchId: string }> {
    const id = randomUUID();
    await sql`INSERT INTO source_documents
        (id, kind, direction, status, origin, site_id, legal_upload_delivery_id, doc_number, doc_date)
      VALUES (${id}, 'upd', 'inbound', ${status}, 'manual_pdf', ${siteId}, ${deliveryId},
              ${`РУЧ-${RUN}-${id.slice(0, 4)}`}, '2031-11-26')`;
    for (const r of rows) {
      await sql`INSERT INTO source_document_items (id, source_document_id, line_no, name_raw, qty, unit, sum, item_kind)
        VALUES (${randomUUID()}, ${id}, ${r.lineNo}, ${r.name}, '1.0000', 'усл', '600.00', ${r.kind})`;
    }
    const matchId = randomUUID();
    await sql`INSERT INTO delivery_edo_matches (id, delivery_id, source_document_id, linked_by_user_id)
      VALUES (${matchId}, ${deliveryId}, ${id}, ${managerId})`;
    created.sources.push(id);
    return { id, matchId };
  }

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, {
      max: 6,
      // Имя соединений приложения — по нему тест гонки видит, какие из них ждут блокировку.
      connection: { application_name: APP_NAME },
      debug: (_connection, query) => {
        queries.push(String(query));
      },
    });
    locker = postgres(TEST_DATABASE_URL!, {
      max: 2,
      connection: { application_name: `${APP_NAME}-locker` },
    });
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
      req.user = manager;
    });
    app.decorate('authorize', () => async () => undefined);
    await app.register(deliveryRoutes);
    await app.ready();

    await sql`INSERT INTO sites (id, code, name) VALUES (${siteId}, ${`CP${RUN}`}, 'Состав УПД')`;
    await sql`INSERT INTO users (id, email, password_hash, role, full_name)
              VALUES (${managerId}, ${`cmp-${managerId}@test`}, 'x', 'manager', 'Диспетчер Д.')`;
    await sql`INSERT INTO responsible_persons (id, full_name) VALUES (${molId}, 'МОЛ состава')`;
    await sql`INSERT INTO edo_accounts (id, provider, auth_mode, name, credentials_encrypted, box_id)
              VALUES (${accountId}, 'sbis', 'sbis_service_key', ${`СБИС ${RUN}`}, '{}', ${`sbis-c-${RUN}`})`;
  });

  afterAll(async () => {
    if (!sql) return;
    await app.close();
    const ids = created.deliveries;
    await sql`DELETE FROM delivery_edo_matches WHERE delivery_id = ANY(${ids})`;
    await sql`UPDATE deliveries SET dispatcher_verification_id = NULL, dispatcher_verified_at = NULL WHERE id = ANY(${ids})`;
    await sql`DELETE FROM delivery_dispatcher_events WHERE delivery_id = ANY(${ids})`;
    await sql`DELETE FROM delivery_dispatcher_verifications WHERE delivery_id = ANY(${ids})`;
    await sql`DELETE FROM deliveries WHERE id = ANY(${ids})`;
    await sql`DELETE FROM edo_export_documents WHERE edo_account_id = ${accountId}`;
    await sql`DELETE FROM source_documents WHERE site_id = ${siteId}`;
    await sql`DELETE FROM responsible_persons WHERE id = ${molId}`;
    await sql`DELETE FROM edo_accounts WHERE id = ${accountId}`;
    await sql`DELETE FROM users WHERE id = ${managerId}`;
    await sql`DELETE FROM sites WHERE id = ${siteId}`;
    await locker.end({ timeout: 5 });
    await sql.end({ timeout: 5 });
  });

  describe('причина only_expenses', () => {
    it('③: у приёмки только УПД доп. услуг — карточка без индекса не знает (unknown), ② отказывает по свежим строкам', async () => {
      const d = await delivery();
      const e = await exportDoc(`ДОС-${RUN}-1`, [DELIVERY]);
      const match = await link(d, e);

      // Лёгкий режим: реестр не индексирован — состав неизвестен, причины нет.
      const before = await state(d);
      expect(before.blockers).toEqual([]);
      expect(await compositions(d)).toEqual(['unknown']);
      expect(before.legalUpds).toEqual([
        expect.objectContaining({ key: `edo:${e}`, matchId: match, state: 'ready' }),
      ]);

      // ② читает строки XML и откажет: индекс не нужен.
      const refused = await verify(d, before.fingerprint);
      expect(refused.statusCode).toBe(422);
      expect(refused.json()).toMatchObject({ error: 'only_expenses', message: TEXT_ALL });

      // Маршрут записал индекс лениво — теперь карточка тоже видит причину; отпечаток прежний.
      const after = await state(d);
      expect(after.blockers).toEqual([{ code: 'only_expenses', message: TEXT_ALL }]);
      expect(after.fingerprint).toBe(before.fingerprint);
      expect(await compositions(d)).toEqual(['expenses_only']);
    });

    it('③′: материалы подрядчика (в 1С не уходят) + «Доставка» — в 1С ушла бы одна доставка; свой текст', async () => {
      const d = await delivery();
      const material = await exportDoc(`МАТ-${RUN}-2`, [MATERIAL]);
      const delivery2 = await exportDoc(`ДОС-${RUN}-2`, [DELIVERY]);
      const mMaterial = await link(d, material, { excluded: true });
      const mDelivery = await link(d, delivery2);
      await items(d, mMaterial);
      await items(d, mDelivery);

      const s = await state(d);
      expect(s.blockers).toEqual([{ code: 'only_expenses', message: TEXT_EXCLUDED }]);
      const refused = await verify(d, s.fingerprint);
      expect(refused.statusCode).toBe(422);
      expect(refused.json()).toMatchObject({ error: 'only_expenses', message: TEXT_EXCLUDED });

      // Доставке — тоже «Материалы подрядчика»: в 1С не уходит ничего, причины нет.
      await sql`UPDATE delivery_edo_matches SET own_purpose = true, purpose = 'contractor_materials' WHERE id = ${mDelivery}`;
      const ok = await state(d);
      expect(ok.blockers).toEqual([]);
      expect((await verify(d, ok.fingerprint)).statusCode).toBe(200);
    });

    it('материалы рядом с доставкой (mixed в одной УПД или две УПД) — ② доступна', async () => {
      const d = await delivery();
      const mixed = await exportDoc(`СМЕШ-${RUN}-3`, [MATERIAL, DELIVERY]);
      const m = await link(d, mixed);
      await items(d, m);
      expect(await compositions(d)).toEqual(['mixed']);
      const s = await state(d);
      expect(s.blockers).toEqual([]);
      expect((await verify(d, s.fingerprint)).statusCode).toBe(200);

      const d2 = await delivery();
      const mat = await exportDoc(`МАТ-${RUN}-3`, [MATERIAL]);
      const del = await exportDoc(`ДОС-${RUN}-3`, [DELIVERY]);
      const mMat = await link(d2, mat);
      const mDel = await link(d2, del);
      await items(d2, mMat);
      await items(d2, mDel);
      expect(await compositions(d2)).toEqual(expect.arrayContaining(['materials', 'expenses_only']));
      const s2 = await state(d2);
      expect(s2.blockers).toEqual([]);
      expect((await verify(d2, s2.fingerprint)).statusCode).toBe(200);
    });

    it('пустая готовая ручная УПД + «Доставка» — ② проходит (empty не блокирует; сознательно)', async () => {
      const d = await delivery();
      const e = await exportDoc(`ДОС-${RUN}-4`, [DELIVERY]);
      const m = await link(d, e);
      await items(d, m);
      await manualDoc(d, 'parsed', []);
      const comps = await compositions(d);
      expect(comps).toHaveLength(2);
      expect(comps).toEqual(expect.arrayContaining(['empty', 'expenses_only']));
      const s = await state(d);
      expect(s.blockers).toEqual([]);
      expect((await verify(d, s.fingerprint)).statusCode).toBe(200);
    });

    it('ручная УПД в распознавании — unknown, а не empty/блокировка: мешает только upd_not_ready', async () => {
      const d = await delivery();
      await manualDoc(d, 'processing', [{ lineNo: 1, name: 'Доставка', kind: 3 }]);
      expect(await compositions(d)).toEqual(['unknown']);
      const s = await state(d);
      expect(s.blockers.map((b) => b.code)).toEqual(['upd_not_ready']);
      const refused = await verify(d, s.fingerprint);
      expect(refused.json()).toMatchObject({ error: 'upd_not_ready' });
      // Не распозналась — тоже unknown.
      const d2 = await delivery();
      await manualDoc(d2, 'parse_failed', [{ lineNo: 1, name: 'Доставка', kind: 3 }]);
      expect(await compositions(d2)).toEqual(['unknown']);
    });

    it('ручная УПД: ПрТовРаб и номер строки — из БД; состав в карточке и на ② один и тот же, правка «Это материал» снимает причину', async () => {
      const d = await delivery();
      // Номер строки не порядковый (5), ПрТовРаб = 3: из UpdRow (index+1, itemKind = null) состав вышел бы `materials`.
      const manual = await manualDoc(d, 'parsed', [{ lineNo: 5, name: 'Монтаж воздуховодов', kind: 3 }]);
      const card = await items(d, manual.matchId);
      expect(card.composition).toBe('expenses_only');
      expect(await compositions(d)).toEqual(['expenses_only']);
      expect(await compositions(d, { full: true })).toEqual(['expenses_only']);
      const s = await state(d);
      expect(s.blockers).toEqual([{ code: 'only_expenses', message: TEXT_ALL }]);
      expect((await verify(d, s.fingerprint)).statusCode).toBe(422);

      // «Это материал» — ключ `i<sha>` считается по сырой строке, и в карточке, и на ②.
      const put = await putLine(d, manual.matchId, card.items[0]!.expense.key, {
        documentVersion: card.documentVersion,
        mark: 'material',
      });
      expect(put.statusCode, put.body).toBe(200);
      expect((put.json() as Written).composition).toBe('materials');
      expect(await compositions(d)).toEqual(['materials']);
      expect(await compositions(d, { full: true })).toEqual(['materials']);
      const ok = await state(d);
      expect(ok.blockers).toEqual([]);
      expect((await verify(d, ok.fingerprint)).statusCode).toBe(200);
    });
  });

  describe('сбой индекса и чтения', () => {
    it('сбой записи индекса: ② всё равно отказывает (422), индекс остаётся пустым', async () => {
      const d = await delivery();
      const e = await exportDoc(`ДОС-${RUN}-5`, [DELIVERY]);
      await link(d, e);
      const fingerprint = (await state(d)).fingerprint;
      let error: unknown;
      try {
        await verifyDelivery(db, {
          deliveryId: d,
          expectedFingerprint: fingerprint,
          actorUserId: managerId,
          readExport: readerOf() as never,
        });
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(DispatcherVerifyError);
      expect(error).toMatchObject({ status: 422, code: 'only_expenses' });
      const [row] = await sql<{ indexed: Date | null }[]>`
        SELECT lines_indexed_at AS indexed FROM edo_export_documents WHERE id = ${e}`;
      expect(row!.indexed).toBeNull();
    });

    it('правка между полным проходом и блокировкой: проход под блокировкой видит её (строки — те же, индекса нет)', async () => {
      const d = await delivery();
      const e = await exportDoc(`СМЕШ-${RUN}-6`, [MATERIAL, DELIVERY]);
      await link(d, e);
      const fingerprint = (await state(d)).fingerprint;
      // Правка «материал → доставка» появляется, пока полный проход читает XML: он её не видит
      // (правки загружены до чтения), проход под блокировкой — видит.
      const reader = readerOf(async () => {
        await sql`INSERT INTO upd_line_expense_marks (export_document_id, line_key, name_raw, mark)
                  VALUES (${e}, 'p0', ${MATERIAL.name}, 'other')`;
      });
      await expect(
        verifyDelivery(db, {
          deliveryId: d,
          expectedFingerprint: fingerprint,
          actorUserId: managerId,
          readExport: reader as never,
        }),
      ).rejects.toMatchObject({ status: 422, code: 'only_expenses' });
      const [row] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM delivery_dispatcher_verifications WHERE delivery_id = ${d}`;
      expect(row!.n).toBe(0);
    });

    it('общая УПД: сбой чтения у приёмки с linesIn — состав unknown, ② не блокируется; у владельца — 503', async () => {
      const owner = await delivery();
      const shared = await delivery(); // номер выше — строки у owner, у этой linesIn
      const e = await exportDoc(`ДОС-${RUN}-7`, [DELIVERY]);
      await link(owner, e);
      await link(shared, e);
      const fingerprint = (await state(shared)).fingerprint;
      const key = [...s3.files.keys()].find((k) => k.includes(e))!;
      const file = s3.files.get(key)!;
      s3.files.delete(key);
      try {
        expect(await compositions(shared, { full: true })).toEqual(['unknown']);
        const ok = await verify(shared, fingerprint);
        expect(ok.statusCode, ok.body).toBe(200);
        const failed = await verify(owner, (await state(owner)).fingerprint);
        expect(failed.statusCode).toBe(503);
      } finally {
        s3.files.set(key, file);
      }
    });
  });

  describe('общая УПД и версия правок', () => {
    it('метка в приёмке A меняет причину и marksVersion приёмки B (linesIn); снятие возвращает', async () => {
      const a = await delivery();
      const b = await delivery();
      const e = await exportDoc(`ОБЩ-${RUN}-8`, [MATERIAL, DELIVERY]);
      const mA = await link(a, e);
      const mB = await link(b, e);
      const base = await items(a, mA);
      expect(base.composition).toBe('mixed');
      expect((await items(b, mB)).marksVersion).toBe(base.marksVersion);
      const stateB0 = await state(b);
      expect(stateB0.blockers).toEqual([]);
      expect(stateB0.legalUpds[0]).toMatchObject({ matchId: mB, marksVersion: base.marksVersion });
      // У B строки у владельца A (linesIn), состав всё равно считается.
      const bodyB = (await buildVerifiedBodies(db, [b])).get(b)!.body;
      expect(bodyB.documents[0]!.linesIn).not.toBeNull();

      // «Вся УПД — доп. услуги» из A.
      const written = (
        await putAll(a, mA, { documentVersion: base.documentVersion, action: 'expenses', kind: 'loading' })
      ).json() as Written;
      expect(written.composition).toBe('expenses_only');
      expect(written.marksVersion).not.toBe(base.marksVersion);
      const stateB1 = await state(b);
      expect(stateB1.blockers.map((x) => x.code)).toEqual(['only_expenses']);
      expect(stateB1.legalUpds[0]!.marksVersion).toBe(written.marksVersion);
      expect(stateB1.fingerprint).toBe(stateB0.fingerprint);
      // Полный проход у B (linesIn, XML читается ради состава): тоже отказ.
      const refused = await verify(b, stateB1.fingerprint);
      expect(refused.json()).toMatchObject({ error: 'only_expenses' });

      // Снять правки: причина уходит, версия возвращается к исходной, ② встаёт.
      const auto = (
        await putAll(a, mA, { documentVersion: base.documentVersion, action: 'auto' })
      ).json() as Written;
      expect(auto.marksVersion).toBe(base.marksVersion);
      const stateB2 = await state(b);
      expect(stateB2.blockers).toEqual([]);
      expect((await verify(b, stateB2.fingerprint)).statusCode).toBe(200);
    });

    it('marksVersion: ставится, меняется, снимается; один и тот же в карточке, ответе записи и состоянии ②', async () => {
      const d = await delivery();
      const e = await exportDoc(`ВЕР-${RUN}-9`, [MATERIAL, DELIVERY]);
      const m = await link(d, e);
      const v0 = await items(d, m);
      const version = v0.documentVersion;
      const stateVersion = async () => (await state(d)).legalUpds[0]!.marksVersion;
      expect(await stateVersion()).toBe(v0.marksVersion);

      const first = (
        await putLine(d, m, 'p0', { documentVersion: version, mark: 'painting' })
      ).json() as Written;
      expect(first.marksVersion).not.toBe(v0.marksVersion);
      expect((await items(d, m)).marksVersion).toBe(first.marksVersion);
      expect(await stateVersion()).toBe(first.marksVersion);

      // Другое значение той же правки — другая версия.
      const second = (
        await putLine(d, m, 'p0', { documentVersion: version, mark: 'loading' })
      ).json() as Written;
      expect(second.marksVersion).not.toBe(first.marksVersion);

      // Вторая правка — ещё одна.
      const third = (
        await putLine(d, m, 'p1', { documentVersion: version, mark: 'material' })
      ).json() as Written;
      expect(third.marksVersion).not.toBe(second.marksVersion);

      // Снятие правки меняет версию (а не остаётся прежней, как у max(set_at)).
      const cleared = (
        await putLine(d, m, 'p1', { documentVersion: version, mark: null })
      ).json() as Written;
      expect(cleared.marksVersion).toBe(second.marksVersion);
      expect(cleared.marksVersion).not.toBe(third.marksVersion);

      // «Как определено автоматически» — версия пустого набора, как до правок.
      const auto = (await putAll(d, m, { documentVersion: version, action: 'auto' })).json() as Written;
      expect(auto.marksVersion).toBe(v0.marksVersion);

      // Повтор той же правки — версия та же.
      const again = (
        await putLine(d, m, 'p0', { documentVersion: version, mark: 'painting' })
      ).json() as Written;
      const repeated = (
        await putLine(d, m, 'p0', { documentVersion: version, mark: 'painting' })
      ).json() as Written;
      expect(repeated.marksVersion).toBe(again.marksVersion);
    });
  });

  describe('блок скана УПД', () => {
    async function scanBlock(deliveryId: string, number: string): Promise<string> {
      const id = randomUUID();
      await sql`INSERT INTO source_documents (id, kind, direction, status, origin, site_id, doc_number, doc_date)
                VALUES (${id}, 'upd', 'inbound', 'parsed', 'manual_pdf', ${siteId}, ${number}, '2031-11-26')`;
      await sql`INSERT INTO delivery_sources (delivery_id, source_document_id) VALUES (${deliveryId}, ${id})`;
      created.sources.push(id);
      return id;
    }
    const uncovered = async (d: string) =>
      (await state(d)).warnings.filter((w) => w.code === 'uncovered_block').length;

    it('УПД доп. услуг блок не закрывает — ни привязанная к нему, ни с тем же номером; УПД на материалы — закрывает', async () => {
      // Привязана к блоку.
      const d1 = await delivery();
      const block1 = await scanBlock(d1, `БЛ-${RUN}-1`);
      const del1 = await exportDoc(`ДОС-${RUN}-10`, [DELIVERY]);
      const m1 = await link(d1, del1, { section: block1 });
      await items(d1, m1);
      expect(await uncovered(d1)).toBe(1);

      // Тот же номер, без блока.
      const d2 = await delivery();
      const number = `БЛ-${RUN}-2`;
      await scanBlock(d2, number);
      const del2 = await exportDoc(number, [DELIVERY]);
      const m2 = await link(d2, del2);
      await items(d2, m2);
      expect(await uncovered(d2)).toBe(1);

      // Материалы — блок закрыт (как и раньше).
      const d3 = await delivery();
      const block3 = await scanBlock(d3, `БЛ-${RUN}-3`);
      const mat3 = await exportDoc(`МАТ-${RUN}-10`, [MATERIAL]);
      const m3 = await link(d3, mat3, { section: block3 });
      await items(d3, m3);
      expect(await uncovered(d3)).toBe(0);
    });
  });

  describe('правка после ②', () => {
    it('PUT метки не делает ② устаревшей: отпечаток, хеш снимка и тело для 1С прежние', async () => {
      const d = await delivery();
      const e = await exportDoc(`ПОС-${RUN}-11`, [MATERIAL, DELIVERY]);
      const m = await link(d, e);
      const card = await items(d, m);
      const before = await state(d);
      expect((await verify(d, before.fingerprint)).statusCode).toBe(200);
      const stored = async () =>
        (
          await sql<{ snapshot_hash: string; snapshot: unknown }[]>`
            SELECT v.snapshot_hash, v.snapshot FROM deliveries x
              JOIN delivery_dispatcher_verifications v ON v.id = x.dispatcher_verification_id
             WHERE x.id = ${d}`
        )[0]!;
      const hash0 = (await stored()).snapshot_hash;
      const snapshot0 = JSON.stringify((await stored()).snapshot);
      const hashNow = async () => {
        const full = (await buildVerifiedBodies(db, [d], { readExport: readerOf() as never })).get(d)!;
        return snapshotHash(onecBody(full.body));
      };
      expect(await hashNow()).toBe(hash0);

      // Метка делает УПД «только доп. услуги» — ② стоит, не устарела, хеш тот же.
      const marked = await putAll(d, m, { documentVersion: card.documentVersion, action: 'expenses' });
      expect(marked.statusCode, marked.body).toBe(200);
      const after = await state(d);
      expect(after.stage2).toMatchObject({ stale: false });
      expect(after.fingerprint).toBe(before.fingerprint);
      expect((await stored()).snapshot_hash).toBe(hash0);
      expect(JSON.stringify((await stored()).snapshot)).toBe(snapshot0);
      expect(await hashNow()).toBe(hash0);
      // Причина видна, но уже стоящую ② не отзывает (решение ① ред. 3).
      expect(after.blockers.map((b) => b.code)).toEqual(['only_expenses']);

      // Снятие метки — тоже.
      await putAll(d, m, { documentVersion: card.documentVersion, action: 'auto' });
      expect((await state(d)).stage2).toMatchObject({ stale: false });
      expect(await hashNow()).toBe(hash0);
    });

    it('тело и отпечаток от состава не зависят: с withComposition и без — те же', async () => {
      const d = await delivery();
      const e = await exportDoc(`ТЕЛО-${RUN}-12`, [MATERIAL, DELIVERY]);
      const m = await link(d, e);
      await items(d, m);
      const plain = (await buildVerifiedBodies(db, [d])).get(d)!;
      const withComposition = (await buildVerifiedBodies(db, [d], { withComposition: true })).get(d)!;
      expect(JSON.stringify(withComposition.body)).toBe(JSON.stringify(plain.body));
      expect(verificationFingerprint(withComposition.body)).toBe(verificationFingerprint(plain.body));
      expect(plain.upds[0]).not.toHaveProperty('composition');
      expect(plain.upds[0]).not.toHaveProperty('marksVersion');
      expect(withComposition.upds[0]).toMatchObject({ composition: 'mixed' });
    });
  });

  describe('гонка правки и ②', () => {
    /**
     * Детерминированная очередь за блокировку приёмки: `locker` держит её в своей транзакции,
     * запросы приложения стартуют по одному — следующий только когда предыдущий встал в очередь
     * (соединение приложения ждёт `Lock`), — затем блокировка отпускается. Порядок очереди — порядок
     * старта, поэтому каждый исход получается именно тот, что задан, а не «как повезёт».
     */
    async function queued<T>(deliveryId: string, starts: (() => PromiseLike<T>)[]): Promise<T[]> {
      const waiting = async () =>
        (
          await locker<{ n: number }[]>`
            SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE application_name = ${APP_NAME} AND wait_event_type = 'Lock'`
        )[0]!.n;
      const pending: Promise<T>[] = [];
      await locker.begin(async (tx) => {
        await tx`SELECT id FROM deliveries WHERE id = ${deliveryId} FOR UPDATE`;
        for (const [index, start] of starts.entries()) {
          pending.push((async () => start())());
          const deadline = Date.now() + 10_000;
          while ((await waiting()) < index + 1) {
            if (Date.now() > deadline) throw new Error(`запрос ${index + 1} не встал в очередь`);
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        }
      });
      return Promise.all(pending);
    }

    async function prepared(tag: string) {
      const d = await delivery();
      const e = await exportDoc(`ГОН-${RUN}-${tag}`, [MATERIAL, DELIVERY]);
      const m = await link(d, e);
      const card = await items(d, m);
      const fingerprint = (await state(d)).fingerprint;
      return { d, e, m, card, fingerprint };
    }

    it('② первой: ② стоит и не устарела, правка записана позже, причина only_expenses видна, но ② не отзывает', async () => {
      const { d, m, card, fingerprint } = await prepared('1');
      const [verified, marked] = await queued(d, [
        () => verify(d, fingerprint),
        () => putAll(d, m, { documentVersion: card.documentVersion, action: 'expenses' }),
      ]);
      expect(verified.statusCode, verified.body).toBe(200);
      expect(marked.statusCode, marked.body).toBe(200);
      expect((marked.json() as Written).composition).toBe('expenses_only');
      const after = await state(d);
      expect(after.stage2).toMatchObject({ stale: false });
      expect(after.blockers.map((b) => b.code)).toEqual(['only_expenses']);
      const [row] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM delivery_dispatcher_verifications WHERE delivery_id = ${d}`;
      expect(row!.n).toBe(1);
    });

    it('правка первой: ② отказывает 422 only_expenses, ② не записана, правка записана', async () => {
      const { d, e, m, card, fingerprint } = await prepared('2');
      const [marked, verified] = await queued(d, [
        () => putAll(d, m, { documentVersion: card.documentVersion, action: 'expenses' }),
        () => verify(d, fingerprint),
      ]);
      expect(marked.statusCode, marked.body).toBe(200);
      expect((marked.json() as Written).composition).toBe('expenses_only');
      expect(verified.statusCode, verified.body).toBe(422);
      expect(verified.json()).toMatchObject({ error: 'only_expenses' });
      const after = await state(d);
      expect(after.stage2).toBeNull();
      const [row] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM delivery_dispatcher_verifications WHERE delivery_id = ${d}`;
      expect(row!.n).toBe(0);
      const [marks] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM upd_line_expense_marks WHERE export_document_id = ${e}`;
      expect(marks!.n).toBeGreaterThan(0);
    });
  });

  describe('запросы', () => {
    const touching = (pattern: RegExp) => queries.filter((q) => pattern.test(q)).length;
    const MARKS = /upd_line_expense_marks/;
    const INDEX = /edo_export_document_lines/;

    it('список и API 1С состав не считают; карточка и ② — по одному запросу на индекс и правки, сколько бы УПД ни было', async () => {
      // Приёмки с ② (staleness считается только у них): три приёмки, по две УПД у каждой.
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        const d = await delivery();
        const e1 = await exportDoc(`ЗАПР-${RUN}-${i}a`, [MATERIAL, DELIVERY]);
        const e2 = await exportDoc(`ЗАПР-${RUN}-${i}b`, [MATERIAL]);
        const m1 = await link(d, e1);
        const m2 = await link(d, e2);
        await items(d, m1);
        await items(d, m2);
        expect((await verify(d, (await state(d)).fingerprint)).statusCode).toBe(200);
        ids.push(d);
      }

      queries.length = 0;
      const staleness = await verificationStaleness(db, ids);
      expect([...staleness.values()]).toEqual([false, false, false]);
      await buildVerifiedBodies(db, ids);
      await readDeliveriesV3(db, ids);
      expect(touching(MARKS)).toBe(0);
      expect(touching(INDEX)).toBe(0);

      queries.length = 0;
      const all = await buildVerifiedBodies(db, ids, { withComposition: true });
      expect([...all.values()].flatMap((r) => r.upds.map((u) => u.composition))).toEqual(
        expect.arrayContaining(['mixed', 'materials']),
      );
      expect(touching(MARKS)).toBe(1);
      expect(touching(INDEX)).toBe(1);

      queries.length = 0;
      await buildVerifiedBodies(db, [ids[0]!], { withComposition: true });
      expect(touching(MARKS)).toBe(1);
      expect(touching(INDEX)).toBe(1);

      queries.length = 0;
      await dispatcherState(db, ids[1]!);
      expect(touching(MARKS)).toBe(1);
      expect(touching(INDEX)).toBe(1);
    });
  });
});
