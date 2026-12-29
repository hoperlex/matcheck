/**
 * Разовый импорт остатков МОЛ из 1С (scripts/import-warehouse-1c.ts, план
 * temp/warehouse-1c/plan-2026-12-22.md) на настоящем PostgreSQL:
 *   - dry-run ничего не пишет; без верного --confirm запись не идёт;
 *   - apply: по загрузке на МОЛ на начало дня, архивный объект можно, копии убраны,
 *     остатки «Складов» — из файла; повторный apply ничего не меняет (идемпотентность);
 *   - база изменилась после dry-run — отказ «fingerprint», ничего не записано;
 *   - второй импорт в то же время — «busy»;
 *   - --cancel отменяет загрузки импорта (снова действует прежняя), повтор — 0 изменений;
 *   - ручная загрузка на архивный объект по-прежнему запрещена;
 *   - есть принятое перемещение, которого 1С ещё не загрузила, — отказ с номером;
 *   - --create-missing: люди не из справочника заводятся выключенными, повтор — 0 изменений,
 *     тёзка после dry-run — отказ; --cancel --added-only не трогает остальных.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<база>
 */
import { createHash, randomUUID } from 'node:crypto';
import XLSX from 'xlsx';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import { mskDayEnd, mskDayStart, mskToday } from '../../src/domain/warehouse/key.js';
import { loadHolders, loadPositions } from '../../src/domain/warehouse/ledger.js';
import { saveUpload, type WarehouseError } from '../../src/domain/warehouse/upload.js';
import { WAREHOUSE_START_KEY } from '../../src/domain/warehouse/member-options.js';
import { ONEC_COLUMNS, readOnecSheet } from '../../src/domain/warehouse/onec-import/parse.js';
import {
  FINGERPRINT_SHOWN,
  NOT_PEOPLE,
  onecMolId,
  OWNER_OBJECT_MAP,
  OWNER_PERSON_MAP,
} from '../../src/domain/warehouse/onec-import/plan.js';
import {
  ONEC_IMPORT_LOCK_KEY,
  OnecImportError,
  runOnecImport,
} from '../../src/domain/warehouse/onec-import/apply.js';
import { runColumnBackfill } from '../../src/domain/warehouse/onec-import/backfill-accounts.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;
const RUN = String(Date.now()).slice(-6);
const START = '2026-02-01';

type Cells = (string | number | null)[];
function xlsxFile(rows: Cells[]): {
  name: string;
  sha256: string;
  sheet: ReturnType<typeof readOnecSheet>;
} {
  const ws = XLSX.utils.aoa_to_sheet([ONEC_COLUMNS.map((c) => c.header), ...rows]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'TDSheet');
  const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  return {
    name: `ostatki-${RUN}.xlsx`,
    sha256: createHash('sha256').update(buffer).digest('hex'),
    sheet: readOnecSheet(buffer),
  };
}

suite(
  'склады: разовый импорт остатков МОЛ из 1С (реальный PostgreSQL)',
  { timeout: 120_000 },
  () => {
    let sql: ReturnType<typeof postgres>;
    let db: Db;
    const today = mskToday();
    const siteActive = randomUUID();
    const siteArchived = randomUUID();
    const molA = randomUUID();
    const molBLocal = randomUUID();
    const molBFot = randomUUID();
    const cc = randomUUID();
    const admin = randomUUID();
    const createdOwnerSites: string[] = [];
    const P = (s: string) => `${s} ${RUN}`;
    const objActive = P('ОБЪЕКТ 1С АКТИВНЫЙ');
    const objArchived = P('ОБЪЕКТ 1С АРХИВНЫЙ');
    const nameA = P('Импортов Иван Иванович');
    const nameB = P('Дублев Пётр Петрович');
    const outsider = P('Посторонний Сидор Сидорович');
    const tgl = OWNER_OBJECT_MAP.find((o) => o.code === 'ТГЛ')!.onecName;

    // Файл: копии строк, ОС на архивном объекте, объект не из MatCheck, количество ≤ 0,
    // человек не из справочника, ФИО с другим регистром и «ё».
    const rows: Cells[] = [
      ['10.08', P('Анкер забивной (шт)'), 'Склад 1', nameA, 'g-a', objActive, 'o-1', 100, 163],
      ['10.08', P('Анкер забивной (шт)'), 'Склад 1', nameA, 'g-a', objActive, 'o-1', 100, 163],
      ['10.08', P('Анкер забивной (шт)'), 'Склад 2', nameA, 'g-a', objActive, 'o-1', 50, 7],
      [
        '10.08',
        P('Болт М10х40 (кг) (см)'),
        'Склад 1',
        nameA,
        'g-a',
        objActive,
        'o-1',
        1,
        0.28000000000000003,
      ],
      [
        '01.08',
        `${RUN} Ноутбук Dell (см) (93643)`,
        'Склад 1',
        nameA,
        'g-a',
        objArchived,
        'o-2',
        1,
        1,
      ],
      ['10.08', P('Труба (м)'), 'СМ', nameA, 'g-a', 'СЛУЖБА МЕХАНИЗАЦИИ', 'o-3', 1, 5],
      ['10.09', P('Противовес (шт)'), 'Склад 1', nameA, 'g-a', objActive, 'o-1', -10, -28],
      [
        '10.08',
        P('Профиль (м)'),
        'Склад',
        nameB.toUpperCase().replace('Ё', 'Е'),
        'g-b',
        tgl,
        'o-4',
        1,
        12.5,
      ],
      // Единицы нет в справочнике: импорт пишет её как в 1С, ручная загрузка — нет.
      ['10.08', P('Биты (набор)'), 'Склад', nameB, 'g-b', tgl, 'o-4', 1, 2],
      ['10.08', P('Профиль (м)'), 'Склад', outsider, 'g-c', objActive, 'o-1', 1, 3],
    ];
    const file = xlsxFile(rows);
    const load = (over: Partial<Parameters<typeof runOnecImport>[2]> = {}, f = file) =>
      runOnecImport(db, f, {
        mode: 'load',
        asOfDate: today,
        apply: false,
        // Чужие перемещения базы не мешают: нужный номер задаёт свой тест.
        transfers: { fromNumber: 2_000_000_000, skipSites: [] },
        ...over,
      });
    const uploadsOf = (mol: string) =>
      sql<
        {
          id: string;
          as_of: Date;
          rows_count: number;
          file_name: string;
          comment: string;
          cancelled_at: Date | null;
          uploaded_by_user_id: string | null;
        }[]
      >`
      SELECT id, as_of, rows_count, file_name, comment, cancelled_at, uploaded_by_user_id
        FROM warehouse_uploads WHERE mol_id = ${mol} ORDER BY created_at`;
    const positions = async (mol: string) => {
      const res = await loadPositions(db, {
        start: mskDayStart(START),
        end: mskDayEnd(today),
        holder: { kind: 'mol', id: mol },
        current: false,
        limit: 100,
        offset: 0,
      });
      return res.items
        .map((i) => [i.site.code, i.name, i.unit, i.qty, i.itemKind, i.inventoryNumber])
        .sort((a, b) => String(a[1]).localeCompare(String(b[1])));
    };

    beforeAll(async () => {
      sql = postgres(TEST_DATABASE_URL!, { max: 4, prepare: false });
      db = drizzle(sql, { schema, casing: 'snake_case' }) as unknown as Db;
      await sql`DELETE FROM settings WHERE key = ${WAREHOUSE_START_KEY}`;
      await sql`INSERT INTO settings (key, value) VALUES (${WAREHOUSE_START_KEY}, ${JSON.stringify(START)}::jsonb)`;
      await sql`INSERT INTO sites (id, code, name, is_active) VALUES
      (${siteActive}, ${`1СА${RUN}`}, 'Импорт 1С активный', true),
      (${siteArchived}, ${`1СБ${RUN}`}, 'Импорт 1С архивный', false)`;
      // Объекты дополнения владельца должны быть в базе, иначе план с ошибкой.
      for (const o of OWNER_OBJECT_MAP) {
        const made = await sql<{ id: string }[]>`
        INSERT INTO sites (id, code, name) SELECT ${randomUUID()}, ${o.code}, ${`Тест ${o.code}`}
         WHERE NOT EXISTS (SELECT 1 FROM sites WHERE lower(code) = lower(${o.code})) RETURNING id`;
        createdOwnerSites.push(...made.map((m) => m.id));
      }
      await sql`INSERT INTO responsible_persons (id, full_name, is_active) VALUES
      (${molA}, ${nameA.toLowerCase()}, true),
      (${molBLocal}, ${nameB}, true),
      (${molBFot}, ${nameB}, false)`;
      await sql`INSERT INTO customer_counterparties (id, inn, name) VALUES (${cc}, ${`77${RUN}0001`}, ${P('Подрядчик 1С')})`;
      await sql`INSERT INTO customer_counterparty_sites
      (customer_counterparty_id, site_id, onec_kind, onec_realization_docs, onec_realization_sum,
       onec_tolling_docs, onec_tolling_sum, onec_objects, onec_loaded_at)
      VALUES (${cc}, ${siteActive}, 'realization', 1, 0, 0, 0, ${sql.array([objActive])}, now()),
             (${cc}, ${siteArchived}, 'realization', 1, 0, 0, 0, ${sql.array([objArchived])}, now())`;
      await sql`INSERT INTO users (id, email, password_hash, role, full_name)
      VALUES (${admin}, ${`wh1c-${admin}@test`}, 'x', 'admin', 'Админ Импорта')`;
      // Прежние остатки МОЛ А — ручная загрузка на начало учёта.
      await saveUpload(
        db,
        { kind: 'mol', id: molA },
        {
          id: randomUUID(),
          asOfDate: START,
          rows: [
            {
              siteId: siteActive,
              itemKind: 'material',
              nameRaw: P('Старая труба'),
              unit: 'шт',
              qty: '10',
            },
          ],
        },
        admin,
        mskDayStart(START),
      );
    });

    afterAll(async () => {
      if (!sql) return;
      await sql`DELETE FROM warehouse_uploads WHERE mol_id IN (${molA}, ${molBLocal}, ${molBFot})`;
      await sql`DELETE FROM settings WHERE key = ${WAREHOUSE_START_KEY}`;
      await sql`DELETE FROM customer_counterparties WHERE id = ${cc}`;
      await sql`DELETE FROM users WHERE id = ${admin}`;
      await sql`DELETE FROM responsible_persons WHERE id IN (${molA}, ${molBLocal}, ${molBFot}) OR full_name = ${outsider}`;
      await sql`DELETE FROM sites WHERE id IN (${siteActive}, ${siteArchived})`;
      if (createdOwnerSites.length)
        await sql`DELETE FROM sites WHERE id IN ${sql(createdOwnerSites)}`;
      await sql.end();
    });

    it('dry-run: план без записи — копии убраны, люди и строки разобраны', async () => {
      const before = (await uploadsOf(molA)).length;
      const r = await load();
      expect(r.applied).toBe(false);
      const p = r.plan;
      expect(p.fatal).toEqual([]);
      expect(p.sheet).toMatchObject({ totalRows: 10, duplicates: 1, uniqueRows: 9 });
      const mine = p.uploads.filter((u) => [molA, molBLocal].includes(u.mol.id));
      expect(mine.map((u) => [u.mol.id, u.input.rows.length, u.status])).toEqual(
        expect.arrayContaining([
          [molA, 4, 'new'],
          [molBLocal, 2, 'new'],
        ]),
      );
      expect(p.outside.map((o) => o.name)).toContain(outsider);
      const skippedA = p.skipped
        .filter((s) => s.row.person === nameA)
        .map((s) => s.reason)
        .sort();
      expect(skippedA).toEqual(['no_site', 'qty_nonpositive']);
      expect(p.ops).toBe(p.uploads.length);
      expect((await uploadsOf(molA)).length).toBe(before);
    });

    it('без --confirm или с чужим отпечатком — ничего не пишется', async () => {
      await expect(load({ apply: true })).rejects.toMatchObject({ code: 'fingerprint' });
      await expect(
        load({ apply: true, confirm: '0'.repeat(FINGERPRINT_SHOWN) }),
      ).rejects.toBeInstanceOf(OnecImportError);
      expect((await uploadsOf(molA)).length).toBe(1);
    });

    it('база изменилась после dry-run (новый МОЛ) — отказ «fingerprint», откат', async () => {
      const dry = await load();
      const extra = randomUUID();
      await sql`INSERT INTO responsible_persons (id, full_name, is_active) VALUES (${extra}, ${outsider}, true)`;
      try {
        await expect(
          load({ apply: true, confirm: dry.plan.fingerprint.slice(0, FINGERPRINT_SHOWN) }),
        ).rejects.toMatchObject({
          code: 'fingerprint',
        });
        expect(await sql`SELECT 1 FROM warehouse_uploads WHERE mol_id = ${extra}`).toHaveLength(0);
        expect((await uploadsOf(molA)).length).toBe(1);
      } finally {
        await sql`DELETE FROM responsible_persons WHERE id = ${extra}`;
      }
    });

    it('второй импорт в то же время — «busy»', async () => {
      const dry = await load();
      const reserved = await sql.reserve();
      try {
        await reserved`SELECT pg_advisory_lock(hashtext(${ONEC_IMPORT_LOCK_KEY}))`;
        await expect(
          load({ apply: true, confirm: dry.plan.fingerprint.slice(0, FINGERPRINT_SHOWN) }),
        ).rejects.toMatchObject({
          code: 'busy',
        });
      } finally {
        await reserved`SELECT pg_advisory_unlock(hashtext(${ONEC_IMPORT_LOCK_KEY}))`;
        reserved.release();
      }
    });

    it('принятое перемещение ещё не в 1С — отказ с номером, ничего не записано; подтвердила — можно', async () => {
      const transferId = randomUUID();
      const deliveryId = randomUUID();
      const itemId = randomUUID();
      // Принято вчера: остатки на начало сегодняшнего дня его уже должны учитывать.
      const at = new Date(mskDayStart(today).getTime() - 3_600_000).toISOString();
      const [t] = await sql<{ display_id: string }[]>`
        INSERT INTO transfers (id, from_kind, to_kind, from_site_id, to_site_id, from_mol_id, to_mol_id, create_request_hash, state)
        VALUES (${transferId}, 'mol', 'mol', ${siteActive}, ${siteActive}, ${molA}, ${molBLocal}, ${transferId}, 'received')
        RETURNING display_id::text`;
      const number = Number(t!.display_id);
      await sql`INSERT INTO transfer_items (id, transfer_id, line_no, name_raw, unit, qty)
        VALUES (${itemId}, ${transferId}, 1, ${P('Анкер забивной')}, 'шт', 5)`;
      await sql`INSERT INTO deliveries (id, site_id, status_id, transfer_id, confirmed_by_mol_at, arrived_at)
        SELECT ${deliveryId}, ${siteActive}, id, ${transferId}, ${at}, ${at} FROM statuses
         WHERE entity_type = 'delivery' AND code = 'confirmed_mol' LIMIT 1`;
      await sql`INSERT INTO delivery_items (delivery_id, transfer_item_id, line_no, name_raw, unit, qty_actual)
        VALUES (${deliveryId}, ${itemId}, 1, ${P('Анкер забивной')}, 'шт', 5)`;
      const transfers = { fromNumber: number, skipSites: [] };
      try {
        const dry = await load({ transfers });
        expect(dry.unsettled).toEqual([{ displayId: number, reason: 'not_loaded' }]);
        const confirm = dry.plan.fingerprint.slice(0, FINGERPRINT_SHOWN);
        await expect(load({ transfers, apply: true, confirm })).rejects.toMatchObject({
          code: 'unsettled_transfers',
          message: expect.stringContaining(`№ ${number} — 1С ещё не загрузила`) as string,
        });
        expect(await uploadsOf(molA)).toHaveLength(1);
        // Остатки на более раннюю дату его и не обязаны учитывать; отмена импорта не проверяет.
        const day = (n: number) =>
          new Date(mskDayStart(today).getTime() + n * 86_400_000 + 3_600_000).toLocaleDateString('en-CA', {
            timeZone: 'Europe/Moscow',
          });
        expect((await load({ transfers, asOfDate: day(-1) })).unsettled).toEqual([]);
        expect((await load({ transfers, mode: 'cancel' })).unsettled).toEqual([]);
        // Пробный объект и номер до начального — не задерживают.
        expect((await load({ transfers: { ...transfers, skipSites: [`1са${RUN}`] } })).unsettled).toEqual([]);
        expect((await load({ transfers: { ...transfers, fromNumber: number + 1 } })).unsettled).toEqual([]);
      } finally {
        await sql`DELETE FROM deliveries WHERE id = ${deliveryId}`;
        await sql`DELETE FROM transfers WHERE id = ${transferId}`;
      }
    });

    it('apply: загрузка на начало дня, архивный объект, остатки из файла; повтор — 0 изменений', async () => {
      const dry = await load({ actorEmail: `WH1C-${admin}@test` });
      const r = await load({
        apply: true,
        confirm: dry.plan.fingerprint.slice(0, FINGERPRINT_SHOWN),
        actorEmail: `wh1c-${admin}@test`,
      });
      expect(r.applied).toBe(true);
      expect(r.changed).toBe(dry.plan.ops);

      const ups = await uploadsOf(molA);
      expect(ups).toHaveLength(2);
      const imported = ups[1]!;
      expect(new Date(imported.as_of).toISOString()).toBe(mskDayStart(today).toISOString());
      expect(imported).toMatchObject({
        rows_count: 4,
        file_name: file.name,
        uploaded_by_user_id: admin,
        cancelled_at: null,
      });
      expect(imported.comment).toContain('Остатки из 1С');
      // Дубль ФИО: загрузка — на активную локальную запись, не на неактивную ФОТ.
      expect(await uploadsOf(molBLocal)).toHaveLength(1);
      expect(await uploadsOf(molBFot)).toHaveLength(0);
      expect((await positions(molBLocal)).map((p) => [p[1], p[2], p[3]])).toEqual([
        [P('Биты'), 'набор', '2'],
        [P('Профиль'), 'м', '12.5'],
      ]);

      expect(await positions(molA)).toEqual([
        ['1СБ' + RUN, `${RUN} Ноутбук Dell (см)`, 'шт', '1', 'asset', '93643'],
        ['1СА' + RUN, P('Анкер забивной'), 'шт', '170', 'material', null],
        ['1СА' + RUN, P('Болт М10х40 (см)'), 'кг', '0.28', 'material', null],
      ]);
      const holders = await loadHolders(db, {
        start: mskDayStart(START),
        end: mskDayEnd(today),
        kind: 'mol',
        q: RUN,
        limit: 50,
        offset: 0,
      });
      const rowA = holders.items.find((h) => h.id === molA)!;
      expect(rowA).toMatchObject({ positions: 3, lastMovementKind: 'upload' });
      expect(rowA.sites.map((s) => s.code).sort()).toEqual(['1СА' + RUN, '1СБ' + RUN]);

      // Повтор: план пуст, запись ничего не меняет.
      const again = await load();
      expect(again.plan.ops).toBe(0);
      expect(again.plan.uploads.every((u) => u.status === 'same')).toBe(true);
      const r2 = await load({
        apply: true,
        confirm: again.plan.fingerprint.slice(0, FINGERPRINT_SHOWN),
      });
      expect(r2.changed).toBe(0);
      expect(await uploadsOf(molA)).toHaveLength(2);
    });

    it('счёт 1С пишется при импорте; в хеш загрузки не входит', async () => {
      const [imported] = (await uploadsOf(molA)).slice(-1);
      const got = await sql<{ name_raw: string; account_code: string }[]>`
        SELECT name_raw, account_code FROM warehouse_upload_items WHERE upload_id = ${imported!.id} ORDER BY row_no`;
      expect(got.map((r) => r.account_code)).toEqual(['10.08', '10.08', '10.08', '01.08']);
    });

    it('исходное название 1С пишется при импорте как в файле; у ручной загрузки пусто', async () => {
      const ups = await uploadsOf(molA);
      const got = await sql<{ name_raw: string; onec_name: string | null }[]>`
        SELECT name_raw, onec_name FROM warehouse_upload_items WHERE upload_id = ${ups.slice(-1)[0]!.id} ORDER BY row_no`;
      expect(got.map((r) => ({ ...r }))).toEqual([
        { name_raw: P('Анкер забивной'), onec_name: P('Анкер забивной (шт)') },
        { name_raw: P('Анкер забивной'), onec_name: P('Анкер забивной (шт)') },
        { name_raw: P('Болт М10х40 (см)'), onec_name: P('Болт М10х40 (кг) (см)') },
        { name_raw: `${RUN} Ноутбук Dell (см)`, onec_name: `${RUN} Ноутбук Dell (см) (93643)` },
      ]);
      expect(await sql`SELECT onec_name FROM warehouse_upload_items WHERE upload_id = ${ups[0]!.id}`).toEqual([
        { onec_name: null },
      ]);
    });

    it('дозаполнение исходных названий: dry-run, запись, повтор; остальное не меняется', async () => {
      const run = (over: Partial<Parameters<typeof runColumnBackfill>[2]> = {}) =>
        runColumnBackfill(db, file, { asOfDate: today, apply: false, column: 'onec_name', ...over });
      const all = () => sql`
        SELECT i.*, u.request_hash FROM warehouse_upload_items i JOIN warehouse_uploads u ON u.id = i.upload_id
         WHERE u.mol_id IN (${molA}, ${molBLocal}) ORDER BY i.id`;
      const before = (await all()).map((r) => ({ ...r }));
      expect((await run()).plan).toMatchObject({ ops: 0, problems: [], uncovered: 0 });
      const imported = [(await uploadsOf(molA)).slice(-1)[0]!.id, (await uploadsOf(molBLocal))[0]!.id];
      await sql`UPDATE warehouse_upload_items SET onec_name = NULL WHERE upload_id = ANY(${imported})`;

      const dry = await run();
      expect(dry.plan).toMatchObject({ ops: 6, rows: 6, problems: [], uncovered: 0 });
      // Отпечаток счетов к названиям не подходит: перепутать ключи нельзя.
      const other = (await run({ column: 'account_code' })).plan.fingerprint.slice(0, FINGERPRINT_SHOWN);
      await expect(run({ apply: true, confirm: other })).rejects.toMatchObject({ code: 'fingerprint' });
      const done = await run({ apply: true, confirm: dry.plan.fingerprint.slice(0, FINGERPRINT_SHOWN) });
      expect(done.changed).toBe(6);
      expect((await all()).map((r) => ({ ...r }))).toEqual(before);
      const again = await run();
      expect(again.plan.ops).toBe(0);

      // МОЛ переименовали после загрузки: его строк план не найдёт — это видно в отчёте.
      await sql`UPDATE responsible_persons SET full_name = full_name || ' новое' WHERE id = ${molBLocal}`;
      await sql`UPDATE responsible_persons SET full_name = full_name || ' новое' WHERE id = ${molBFot}`;
      try {
        expect((await run()).plan.uncovered).toBe(2);
      } finally {
        await sql`UPDATE responsible_persons SET full_name = ${nameB} WHERE id IN (${molBLocal}, ${molBFot})`;
      }
    });

    describe('заполнение счетов у загрузок, записанных без счёта', () => {
      const run = (over: Partial<Parameters<typeof runColumnBackfill>[2]> = {}) =>
        runColumnBackfill(db, file, { asOfDate: today, apply: false, ...over });
      const fp = async () => (await run()).plan.fingerprint.slice(0, FINGERPRINT_SHOWN);
      const ids = async () =>
        [...(await uploadsOf(molA)).slice(-1), ...(await uploadsOf(molBLocal))].map((u) => u.id);
      const snapshot = async () => sql`
        SELECT i.id, i.row_no, i.name_raw, i.unit, i.qty, i.item_kind, i.inventory_number, i.site_id, u.request_hash
          FROM warehouse_upload_items i JOIN warehouse_uploads u ON u.id = i.upload_id
         WHERE u.mol_id IN (${molA}, ${molBLocal}) ORDER BY i.id`;
      const accounts = async () =>
        (
          await sql<{ account_code: string | null }[]>`
            SELECT account_code FROM warehouse_upload_items WHERE upload_id = ANY(${await ids()})
             ORDER BY account_code NULLS LAST`
        ).map((r) => r.account_code);

      it('dry-run не пишет; без confirm — отказ; расхождение хоть в одной строке — отказ целиком', async () => {
        await sql`UPDATE warehouse_upload_items SET account_code = NULL WHERE upload_id = ANY(${await ids()})`;
        const dry = await run();
        expect(dry.plan).toMatchObject({ ops: 6, rows: 6, problems: [] });
        expect(dry.plan.accounts).toEqual([
          { account: '01.08', typed: true, rows: 1 },
          { account: '10.08', typed: true, rows: 5 },
        ]);
        await expect(run({ apply: true })).rejects.toMatchObject({ code: 'fingerprint' });

        for (const [col, bad, good] of [
          ['qty', '171', '163'],
          ['unit', 'кг', 'шт'],
          ['name_raw', 'Другое', P('Анкер забивной')],
        ] as const) {
          const [r] = await sql<{ id: string }[]>`
            UPDATE warehouse_upload_items SET ${sql({ [col]: bad })}
             WHERE upload_id = ${(await ids())[0]!} AND row_no = 1 RETURNING id`;
          const p = (await run()).plan;
          expect(p.problems).toHaveLength(1);
          await expect(
            run({ apply: true, confirm: p.fingerprint.slice(0, FINGERPRINT_SHOWN) }),
          ).rejects.toMatchObject({ code: 'plan_fatal' });
          await sql`UPDATE warehouse_upload_items SET ${sql({ [col]: good })} WHERE id = ${r!.id}`;
        }
        // Другой счёт уже записан — не перезаписываем.
        await sql`UPDATE warehouse_upload_items SET account_code = '10.09'
                   WHERE upload_id = ${(await ids())[0]!} AND row_no = 1`;
        expect((await run()).plan.problems[0]).toMatch(/счёт уже записан и другой/);
        await sql`UPDATE warehouse_upload_items SET account_code = NULL WHERE upload_id = ANY(${await ids()})`;
        expect(await accounts()).toEqual([null, null, null, null, null, null]);
      });

      it('запись: меняется только счёт; остатки и хеши прежние; повтор — 0 строк', async () => {
        const before = await snapshot();
        const stock = await positions(molA);
        const r = await run({ apply: true, confirm: await fp() });
        expect(r.changed).toBe(6);
        expect(await accounts()).toEqual(['01.08', '10.08', '10.08', '10.08', '10.08', '10.08']);
        expect(await snapshot()).toEqual(before);
        expect(await positions(molA)).toEqual(stock);
        // Прежняя ручная загрузка счёта не получила.
        const [manual] = await uploadsOf(molA);
        expect(
          await sql`SELECT account_code FROM warehouse_upload_items WHERE upload_id = ${manual!.id}`,
        ).toEqual([{ account_code: null }]);

        const again = await run({ apply: true, confirm: await fp() });
        expect(again.changed).toBe(0);
        expect((await load()).plan.ops).toBe(0);
      });

      it('другая дата или файл — нечего заполнять, запись невозможна', async () => {
        const other = await runColumnBackfill(
          db,
          { ...file, sha256: 'f'.repeat(64) },
          { asOfDate: today, apply: false },
        );
        expect(other.plan.ops).toBe(0);
        expect(other.plan.problems.join()).toMatch(/нет действующих загрузок/);
      });
    });

    it('--cancel: загрузки импорта отменены, снова действует прежняя; повтор — 0 изменений', async () => {
      const dry = await load({ mode: 'cancel' });
      expect(dry.plan.ops).toBe(dry.plan.uploads.length);
      const r = await load({
        mode: 'cancel',
        apply: true,
        confirm: dry.plan.fingerprint.slice(0, FINGERPRINT_SHOWN),
      });
      expect(r.changed).toBe(dry.plan.ops);
      const ups = await uploadsOf(molA);
      expect(ups[0]!.cancelled_at).toBeNull();
      expect(ups[1]!.cancelled_at).not.toBeNull();
      expect(await positions(molA)).toEqual([
        ['1СА' + RUN, P('Старая труба'), 'шт', '10', 'material', null],
      ]);

      const again = await load({ mode: 'cancel' });
      expect(again.plan.ops).toBe(0);
      const r2 = await load({
        mode: 'cancel',
        apply: true,
        confirm: again.plan.fingerprint.slice(0, FINGERPRINT_SHOWN),
      });
      expect(r2.changed).toBe(0);
      // Загрузка после отмены — «записана и отменена», сама не восстанавливается.
      expect((await load()).plan.uploads.find((u) => u.mol.id === molA)!.status).toBe('cancelled');
    });

    describe('--create-missing: люди, которых нет в справочнике', () => {
      const newName = P('Новый Семён Семёнович');
      const newId = onecMolId(newName);
      const nowhere = P('Безобъектный Лев Львович');
      const mapped = OWNER_PERSON_MAP[1]!;
      const ownerMol = randomUUID();
      const file2 = xlsxFile([
        ['10.08', P('Анкер (шт)'), 'Склад 1', nameA, 'g-a', objActive, 'o-1', 100, 11],
        ['10.08', P('Кабель (м)'), 'Склад 1', newName, 'g-n', objActive, 'o-1', 1, 25],
        ['01.08', `${RUN} Дрель (77001)`, 'Склад 1', newName, 'g-n', objArchived, 'o-2', 1, 1],
        ['10.08', P('Труба (м)'), 'СМ', newName, 'g-n', 'СЛУЖБА МЕХАНИЗАЦИИ', 'o-3', 1, 5],
        ['10.08', P('Труба (м)'), 'СМ', nowhere, 'g-x', 'СЛУЖБА МЕХАНИЗАЦИИ', 'o-3', 1, 5],
        ['10.08', P('Труба (м)'), 'Склад', NOT_PEOPLE[0]!, 'g-o', objActive, 'o-1', 1, 9],
        ['10.08', P('Щит (шт)'), 'Склад', mapped.onecName, 'g-i', objActive, 'o-1', 1, 4],
      ]);
      const run = (over: Partial<Parameters<typeof runOnecImport>[2]> = {}) => load(over, file2);
      const fp = (r: Awaited<ReturnType<typeof run>>) =>
        r.plan.fingerprint.slice(0, FINGERPRINT_SHOWN);
      const people = () => sql<{ id: string; full_name: string; is_active: boolean }[]>`
        SELECT id, full_name, is_active FROM responsible_persons ORDER BY id`;
      const live = async (mol: string) =>
        (await uploadsOf(mol)).filter((u) => u.cancelled_at === null).length;

      beforeAll(async () => {
        await sql`INSERT INTO responsible_persons (id, full_name, is_active)
          VALUES (${ownerMol}, ${mapped.fullName}, true)`;
      });
      afterAll(async () => {
        const ids = [ownerMol, newId];
        await sql`DELETE FROM warehouse_uploads WHERE mol_id = ANY(${ids}) OR (mol_id = ${molA} AND sha256 = ${file2.sha256})`;
        await sql`DELETE FROM responsible_persons WHERE id = ANY(${ids})`;
      });

      it('dry-run не пишет; без флага человек остаётся в «не загружены»', async () => {
        const before = await people();
        const plain = await run();
        expect(plain.plan.newMols).toEqual([]);
        expect(plain.plan.outside.map((o) => [o.name, o.reason]).sort()).toEqual(
          [
            [newName, 'not_in_directory'],
            [nowhere, 'no_rows'],
            [NOT_PEOPLE[0], 'organization'],
          ].sort(),
        );
        const dry = await run({ createMissing: true });
        expect(dry.plan.fatal).toEqual([]);
        expect(dry.plan.newMols).toEqual([{ id: newId, fullName: newName }]);
        expect(dry).toMatchObject({ applied: false, changed: 0, createdMols: 0 });
        // Подтверждение от запуска без флага не подходит к запуску с флагом.
        await expect(
          run({ createMissing: true, apply: true, confirm: fp(plain) }),
        ).rejects.toMatchObject({ code: 'fingerprint' });
        expect(await people()).toEqual(before);
        expect(await uploadsOf(ownerMol)).toHaveLength(0);
      });

      it('тёзка появился после dry-run — отказ, ничего не записано', async () => {
        const dry = await run({ createMissing: true });
        const twin = randomUUID();
        await sql`INSERT INTO responsible_persons (id, full_name) VALUES (${twin}, ${newName.toUpperCase()})`;
        try {
          await expect(
            run({ createMissing: true, apply: true, confirm: fp(dry) }),
          ).rejects.toMatchObject({ code: 'fingerprint' });
          expect((await people()).some((p) => p.id === newId)).toBe(false);
          expect(await uploadsOf(twin)).toHaveLength(0);
        } finally {
          await sql`DELETE FROM responsible_persons WHERE id = ${twin}`;
        }
      });

      it('тёзку заводят во время записи: импорт ждёт блокировку ФИО и отказывается', async () => {
        const dry = await run({ createMissing: true });
        const twin = randomUUID();
        const other = await sql.reserve();
        let open = false;
        try {
          // Как POST «Справочники → МОЛ»: блокировка ФИО и вставка в незавершённой транзакции.
          await other`BEGIN`;
          open = true;
          await other`SELECT pg_advisory_xact_lock(hashtext(${`responsible_person:${newName.toLowerCase()}`}))`;
          await other`INSERT INTO responsible_persons (id, full_name) VALUES (${twin}, ${newName})`;
          const applying = run({ createMissing: true, apply: true, confirm: fp(dry) });
          const outcome = expect(applying).rejects.toMatchObject({
            code: 'fingerprint',
            message: expect.stringContaining('уже появились') as string,
          });
          await expect
            .poll(
              async () =>
                (
                  await sql`SELECT 1 FROM pg_locks l JOIN pg_database d ON d.oid = l.database
                             WHERE l.locktype = 'advisory' AND NOT l.granted AND d.datname = current_database()`
                ).length,
              { timeout: 8_000 },
            )
            .toBe(1);
          await other`COMMIT`;
          open = false;
          await outcome;
          expect((await people()).some((p) => p.id === newId)).toBe(false);
          expect(await uploadsOf(ownerMol)).toHaveLength(0);
        } finally {
          if (open) await other`ROLLBACK`;
          other.release();
          await sql`DELETE FROM responsible_persons WHERE id = ${twin}`;
        }
      });

      it('apply: МОЛ заведён выключенным, остатки легли; повтор — 0 изменений', async () => {
        const count = (await people()).length;
        const dry = await run({ createMissing: true });
        const r = await run({ createMissing: true, apply: true, confirm: fp(dry) });
        expect(r).toMatchObject({ createdMols: 1, changed: 3 });
        const after = await people();
        expect(after).toHaveLength(count + 1);
        expect(after.find((p) => p.id === newId)).toEqual({
          id: newId,
          full_name: newName,
          is_active: false,
        });
        expect((await positions(newId)).map((p) => [p[0], p[1], p[2], p[3], p[4], p[5]])).toEqual([
          ['1СБ' + RUN, `${RUN} Дрель`, 'шт', '1', 'asset', '77001'],
          ['1СА' + RUN, P('Кабель'), 'м', '25', 'material', null],
        ]);
        expect((await positions(ownerMol)).map((p) => [p[1], p[3]])).toEqual([[P('Щит'), '4']]);
        // Выключенный МОЛ виден в списке «Складов».
        const holders = await loadHolders(db, {
          start: mskDayStart(START),
          end: mskDayEnd(today),
          kind: 'mol',
          q: newName,
          limit: 50,
          offset: 0,
        });
        expect(holders.items.map((h) => [h.id, h.positions])).toEqual([[newId, 2]]);

        for (const createMissing of [true, false]) {
          const again = await run({ createMissing });
          expect(again.plan.ops).toBe(0);
          expect(again.plan.newMols).toEqual([]);
          const r2 = await run({ createMissing, apply: true, confirm: fp(again) });
          expect(r2).toMatchObject({ createdMols: 0, changed: 0 });
        }
        expect(await people()).toHaveLength(count + 1);
      });

      it('позже ФОТ добавил тёзку, запись переименовали — второй раз остатки не ложатся', async () => {
        const twin = randomUUID();
        await sql`INSERT INTO responsible_persons (id, full_name, is_active) VALUES (${twin}, ${newName}, true)`;
        await sql`UPDATE responsible_persons SET full_name = ${P('Другое Имя')} WHERE id = ${newId}`;
        try {
          const again = await run({ createMissing: true });
          expect(again.plan.ops).toBe(0);
          expect(again.plan.uploads.find((u) => u.origin === 'created')).toMatchObject({
            mol: { id: newId },
            status: 'same',
          });
        } finally {
          await sql`UPDATE responsible_persons SET full_name = ${newName} WHERE id = ${newId}`;
          await sql`DELETE FROM responsible_persons WHERE id = ${twin}`;
        }
      });

      it('--cancel --added-only: догруженные отменены, остальные и записи МОЛ на месте', async () => {
        await expect(run({ addedOnly: true })).rejects.toMatchObject({ code: 'bad_option' });
        await expect(run({ mode: 'cancel', createMissing: true })).rejects.toMatchObject({
          code: 'bad_option',
        });
        const all = await run({ mode: 'cancel' });
        expect(all.plan.ops).toBe(3);
        const dry = await run({ mode: 'cancel', addedOnly: true });
        expect(dry.plan.ops).toBe(2);
        // Подтверждение полной отмены к «только догруженным» не подходит, и наоборот.
        await expect(
          run({ mode: 'cancel', apply: true, confirm: fp(dry) }),
        ).rejects.toMatchObject({ code: 'fingerprint' });
        const count = (await people()).length;
        const liveA = await live(molA);
        const r = await run({ mode: 'cancel', addedOnly: true, apply: true, confirm: fp(dry) });
        expect(r.changed).toBe(2);
        expect(await live(newId)).toBe(0);
        expect(await live(ownerMol)).toBe(0);
        expect(await live(molA)).toBe(liveA);
        expect(await people()).toHaveLength(count);
        expect((await run({ mode: 'cancel', addedOnly: true })).plan.ops).toBe(0);
        expect((await run({ mode: 'cancel' })).plan.ops).toBe(1);
      });
    });

    it('ручная загрузка с единицей не из справочника запрещена, хотя импорт её пишет', async () => {
      await expect(
        saveUpload(
          db,
          { kind: 'mol', id: molBLocal },
          {
            id: randomUUID(),
            asOfDate: today,
            rows: [
              { siteId: siteActive, itemKind: 'material', nameRaw: 'X', unit: 'набор', qty: '1' },
            ],
          },
          admin,
          mskDayStart(START),
        ),
      ).rejects.toMatchObject({ code: 'unknown_unit' } satisfies Partial<WarehouseError>);
    });

    it('ручная загрузка на архивный объект по-прежнему запрещена', async () => {
      await expect(
        saveUpload(
          db,
          { kind: 'mol', id: molA },
          {
            id: randomUUID(),
            asOfDate: today,
            rows: [
              { siteId: siteArchived, itemKind: 'material', nameRaw: 'X', unit: 'шт', qty: '1' },
            ],
          },
          admin,
          mskDayStart(START),
        ),
      ).rejects.toMatchObject({ code: 'site_not_found' } satisfies Partial<WarehouseError>);
    });
  },
);
