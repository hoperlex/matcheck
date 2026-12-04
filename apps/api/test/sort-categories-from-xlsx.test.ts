/**
 * Генератор миграции 0167 (scripts/sort-categories-from-xlsx.ts) на маленьком
 * синтетическом xlsx, собранном в тесте через SheetJS. Реальный файл заказчика
 * в репозиторий не попадает.
 */
import * as XLSX from 'xlsx';
import { describe, expect, it } from 'vitest';
import {
  ARCHIVE_COMMENT,
  MAIN_HEADER,
  PARENT_DECISION,
  SHEET_MAIN,
  SHEET_SOURCE,
  SOURCE_HEADER,
  createCodeAllocator,
  generateSortCategoriesSql,
  transliterate,
  truncateCode,
} from '../scripts/sort-categories-from-xlsx.js';

type Cell = string | number | null;

const U = (n: number) => `${n.toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`;

function workbook(main: Cell[][], source: Cell[][] = []): XLSX.WorkBook {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([MAIN_HEADER, ...main]), SHEET_MAIN);
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([SOURCE_HEADER, ...source]),
    SHEET_SOURCE,
  );
  return wb;
}

/** Через настоящий xlsx-буфер: то же чтение, что и в CLI. */
function roundTrip(wb: XLSX.WorkBook): XLSX.WorkBook {
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  return XLSX.read(buf, { type: 'buffer' });
}

describe('генератор категорий 0167: разбор листов', () => {
  it('«В архив» → выключена, пусто → включена; подкатегории по «№»', () => {
    const wb = roundTrip(
      workbook(
        [
          [2, 'БЕТОН', 'АНКЕР', U(3), ARCHIVE_COMMENT],
          [1, 'БЕТОН', 'БЕТОН', U(2), null],
          [3, 'СТАЛЬ', null, U(4), null],
        ],
        [[9, 'БЕТОН', null, U(9), PARENT_DECISION]],
      ),
    );
    const { rows, stats } = generate(wb);
    const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
    expect(byName['АНКЕР']!.isActive).toBe(false);
    expect(byName['БЕТОН']!.isActive).toBe(true);
    expect(byName['СТАЛЬ']!.isActive).toBe(true);
    // «№» 1 идёт раньше «№» 2 (АНКЕР), несмотря на порядок строк на листе.
    const subs = rows.filter((r) => r.parentCode !== null);
    expect(subs.map((r) => r.name)).toEqual(['БЕТОН', 'АНКЕР']);
    expect(subs.map((r) => r.sortOrder)).toEqual([10, 20]);
    expect(stats.activeSortLeaves).toBe(2); // СТАЛЬ + БЕТОН/БЕТОН
  });

  it('категория без подкатегорий — сама вариант выбора, UID со своей строки', () => {
    const wb = workbook([[1, 'АРМАТУРА', null, U(10), null]]);
    const { rows, stats } = generate(wb);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      code: 'armatura',
      parentCode: null,
      name: 'АРМАТУРА',
      sortOrder: 10,
      isActive: true,
      externalUid: U(10),
    });
    expect(stats.activeSortLeaves).toBe(1);
  });

  it('родитель с подкатегориями — UID с листа «исходный», шаг порядка 10 по первому появлению', () => {
    const wb = workbook(
      [
        [1, 'ВЕНТИЛЯЦИЯ', 'КАНАЛЫ', U(11), null],
        [2, 'АРМАТУРА', null, U(12), null],
        [3, 'ВЕНТИЛЯЦИЯ', 'КЛАПАНЫ', U(13), ARCHIVE_COMMENT],
      ],
      [
        [1, 'ВЕНТИЛЯЦИЯ', null, U(90), PARENT_DECISION],
        [2, 'ВЕНТИЛЯЦИЯ', 'КАНАЛЫ', U(91), 'Оставить'],
      ],
    );
    const { rows } = generate(wb);
    const parent = rows.find((r) => r.name === 'ВЕНТИЛЯЦИЯ' && r.parentCode === null)!;
    expect(parent.externalUid).toBe(U(90));
    expect(parent.isActive).toBe(true);
    expect(parent.sortOrder).toBe(10);
    expect(rows.find((r) => r.name === 'АРМАТУРА')!.sortOrder).toBe(20);
    expect(rows.filter((r) => r.parentCode === parent.code).map((r) => r.externalUid)).toEqual([
      U(11),
      U(13),
    ]);
  });

  it('две родительские строки ПИЛОМАТЕРИАЛЫ — выбор по заданному UID', () => {
    const picked = '8d01621b-fbb2-11df-ad1e-f07bcbad1eb9';
    const other = '8d01621c-fbb2-11df-ad1e-f07bcbad1eb9';
    const wb = workbook(
      [[1, 'ПИЛОМАТЕРИАЛЫ', 'ДОСКА', U(20), null]],
      [
        [1, 'ПИЛОМАТЕРИАЛЫ', null, other, PARENT_DECISION],
        [2, 'ПИЛОМАТЕРИАЛЫ', null, picked, PARENT_DECISION],
      ],
    );
    const { rows } = generate(wb);
    expect(rows.find((r) => r.parentCode === null)!.externalUid).toBe(picked);
  });

  it('две родительские строки у другой категории — ошибка генератора', () => {
    const wb = workbook(
      [[1, 'ГАЗ', 'ТРУБЫ', U(30), null]],
      [
        [1, 'ГАЗ', null, U(31), PARENT_DECISION],
        [2, 'ГАЗ', null, U(32), PARENT_DECISION],
      ],
    );
    expect(() => generate(wb)).toThrow(/нужен выбор/);
  });

  it('родитель не найден на листе «исходный» — ошибка', () => {
    const wb = workbook([[1, 'ГАЗ', 'ТРУБЫ', U(30), null]], []);
    expect(() => generate(wb)).toThrow(/родитель не найден/);
  });

  it('неизвестный «Комментарий бух» — ошибка генератора', () => {
    const wb = workbook([[1, 'ГАЗ', null, U(40), 'Удалить']]);
    expect(() => generate(wb)).toThrow(/неизвестный «Комментарий бух»/);
  });

  it('повтор UID на листе — ошибка генератора', () => {
    const wb = workbook([
      [1, 'ГАЗ', null, U(50), null],
      [2, 'СТАЛЬ', null, U(50), null],
    ]);
    expect(() => generate(wb)).toThrow(/повторяет строку/);
  });

  it('повтор имени подкатегории внутри категории — ошибка генератора', () => {
    const wb = workbook(
      [
        [1, 'ГАЗ', 'ТРУБЫ', U(60), null],
        [2, 'ГАЗ', 'ТРУБЫ', U(61), null],
      ],
      [[1, 'ГАЗ', null, U(62), PARENT_DECISION]],
    );
    expect(() => generate(wb)).toThrow(/повтор подкатегории/);
  });

  it('заголовки листа не совпадают — ошибка генератора', () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([
        ['N', 'Cat'],
        [1, 'X'],
      ]),
      SHEET_MAIN,
    );
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([SOURCE_HEADER]), SHEET_SOURCE);
    expect(() => generate(wb)).toThrow(/заголовки должны быть/);
  });
});

describe('генератор категорий 0167: коды', () => {
  it('транслитерация по таблице заказчика', () => {
    expect(transliterate('Щётка, ЪЬ ЫЭЮЯ')).toBe('shchetka_yeyuya');
    expect(transliterate('Щётка')).toBe('shchetka');
    expect(transliterate('  Ж-Й (тест)  ')).toBe('zh_y_test');
  });

  it('совпадение после транслитерации → суффикс _2, первая запись остаётся как есть', () => {
    const wb = workbook([
      [1, 'Сталь', null, U(70), null],
      [2, 'СТАЛЬ!', null, U(71), null],
      [3, 'сталь ', null, U(72), null],
    ]);
    const { rows, stats } = generate(wb);
    expect(rows.map((r) => r.code)).toEqual(['stal', 'stal_2', 'stal_3']);
    expect(stats.collisions).toEqual([
      { base: 'stal', code: 'stal_2' },
      { base: 'stal', code: 'stal_3' },
    ]);
  });

  it('обрезка до 32 символов по границе «_» и уникальность после обрезки', () => {
    const long = 'Комплектующие для систем вентиляции и кондиционирования воздуха';
    expect(truncateCode(transliterate(long)).length).toBeLessThanOrEqual(32);
    const alloc = createCodeAllocator();
    const a = alloc.allocate(long);
    const b = alloc.allocate(long + ' ещё');
    expect(a.code.length).toBeLessThanOrEqual(32);
    expect(b.code).toBe(`${a.code.slice(0, 30).replace(/_+$/, '')}_2`);
  });
});

describe('генератор категорий 0167: SQL', () => {
  const wb = (): XLSX.WorkBook =>
    workbook(
      [
        [1, 'АРМАТУРА', null, U(80), null],
        [2, 'ГАЗ', 'ТРУБЫ', U(81), ARCHIVE_COMMENT],
        [3, 'ГАЗ', "КЛАПАН 'Л'", U(82), null],
      ],
      [[1, 'ГАЗ', null, U(83), PARENT_DECISION]],
    );

  it('детерминированность: два прогона — одинаковый SQL', () => {
    expect(generateSortCategoriesSql(wb()).sql).toBe(generateSortCategoriesSql(wb()).sql);
  });

  it('блок данных начинается с замка справочника, раньше проверки пустоты и вставок', () => {
    const { sql } = generateSortCategoriesSql(wb());
    const lock = sql.indexOf(
      "SELECT pg_advisory_xact_lock(hashtextextended('sort_categories', 0));",
    );
    const guard = sql.indexOf('sort_categories не пуста');
    const insert = sql.indexOf('INSERT INTO sort_categories');
    expect(lock).toBeGreaterThan(0);
    expect(lock).toBeLessThan(guard);
    expect(guard).toBeLessThan(insert);
    // Между замком и проверкой нет ни одной другой команды блока.
    expect(sql.slice(lock, guard)).not.toMatch(/INSERT|ALTER|DELETE/);
  });

  it('категории вставляются раньше подкатегорий; parent_id — по коду', () => {
    const { sql } = generateSortCategoriesSql(wb());
    const topInsert = sql.indexOf(
      'INSERT INTO sort_categories (code, name, sort_order, is_active, external_uid) VALUES',
    );
    const subInsert = sql.indexOf('INSERT INTO sort_categories (parent_id, code');
    expect(topInsert).toBeGreaterThan(0);
    expect(subInsert).toBeGreaterThan(topInsert);
    expect(sql).toContain("(SELECT id FROM sort_categories WHERE code = 'gaz')");
  });

  it('кавычки в названии экранируются; description не пишется; внешнего UID в SQL нет лишнего', () => {
    const { sql } = generateSortCategoriesSql(wb());
    expect(sql).toContain("'КЛАПАН ''Л'''");
    expect(sql).not.toMatch(/\bdescription\b/);
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS external_uid uuid NULL');
  });

  it('статистика: включённые/архивные и действующие варианты', () => {
    const { stats } = generate(wb());
    expect(stats).toMatchObject({
      mainRows: 3,
      topLevel: 2,
      topWithoutSubs: 1,
      topWithSubs: 1,
      subs: 2,
      subsActive: 1,
      subsArchived: 1,
      activeSortLeaves: 2,
      records: 4,
    });
  });
});

/** Записи и статистика без SQL — для ассертов по строкам. */
function generate(wb: XLSX.WorkBook) {
  const { rows, stats } = generateSortCategoriesSql(wb);
  return { rows, stats };
}
