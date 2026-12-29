/**
 * Разовый импорт остатков МОЛ из 1С (план temp/warehouse-1c/plan-2026-12-22.md):
 * разбор файла и план без базы — копии, вид по счёту, единица из названия, инв. №,
 * количество, сопоставление МОЛ и объектов, статусы загрузок и отпечаток.
 */
import XLSX from 'xlsx';
import { describe, expect, it } from 'vitest';
import { buildUnitResolver } from '../src/domain/transfers/items-import.js';
import {
  ONEC_COLUMNS,
  ONEC_UNIT_ALIASES,
  OnecFileError,
  onecQty,
  parseOnecItem,
  readOnecSheet,
  type OnecRow,
} from '../src/domain/warehouse/onec-import/parse.js';
import {
  buildOnecPlan,
  molMatcher,
  NOT_PEOPLE,
  objectMatcher,
  type OnecImportState,
  onecMolId,
  onecUploadId,
  OWNER_OBJECT_MAP,
  OWNER_PERSON_MAP,
} from '../src/domain/warehouse/onec-import/plan.js';

const UNITS = [
  { code: 'шт', name: 'Штука' },
  { code: 'м', name: 'Метр' },
  { code: 'м²', name: 'Квадратный метр' },
  { code: 'м³', name: 'Кубический метр' },
  { code: 'кг', name: 'Килограмм' },
  { code: 'см', name: 'Сантиметр' },
  { code: 'комп', name: 'Комплект' },
  { code: 'т', name: 'Тонна' },
  { code: 'пар', name: 'Пара' },
  { code: 'пог.м', name: 'Погонный метр' },
  { code: 'упак', name: 'Упаковка' },
  { code: 'л', name: 'Литр' },
];
const resolve = buildUnitResolver(UNITS);

const HEADER = ONEC_COLUMNS.map((c) => c.header);
type Cells = [
  string,
  string,
  string,
  string,
  string | null,
  string | null,
  string | null,
  number | null,
  number | null,
];

function book(rows: Cells[], header: string[] = HEADER): Buffer {
  const ws = XLSX.utils.aoa_to_sheet([header, ...rows]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'TDSheet');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

const row = (
  account: string,
  name: string,
  qty: number | null,
  extra: Partial<OnecRow> = {},
): OnecRow => ({
  rowNo: 2,
  account,
  name,
  store: 'Склад',
  person: 'Иванов Иван Иванович',
  personId: 'p1',
  object: 'ОБЪЕКТ 1',
  objectId: 'o1',
  sum: 100,
  qty,
  ...extra,
});

const item = (account: string, name: string, qty: number | null = 1) => {
  const r = parseOnecItem(row(account, name, qty), resolve);
  if (!r.ok) throw new Error(`пропуск: ${r.reason}`);
  return r.item;
};

describe('единицы: написания общего разбора', () => {
  it('всё, что понимает импорт из 1С, понимают и загрузка остатков, и позиции заявки', () => {
    for (const [written, code] of Object.entries(ONEC_UNIT_ALIASES)) {
      expect([written, resolve(written)]).toEqual([written, code]);
    }
  });

  it('«уп», «Компл.», «М2» — код справочника; «набор» — нет', () => {
    expect(['уп', 'Уп.', 'Компл.', 'К-т', 'М2', ' пог. м '].map(resolve)).toEqual([
      'упак',
      'упак',
      'комп',
      'комп',
      'м²',
      'пог.м',
    ]);
    expect(resolve('набор')).toBeNull();
    expect(resolve('')).toBeNull();
  });
});

describe('1С-остатки: чтение листа', () => {
  it('колонки по заголовкам в любом порядке; точные копии убираются, пустые строки пропускаются', () => {
    const header = [...HEADER].reverse();
    const r1: Cells = [
      '10.08',
      'Анкер (шт)',
      'Склад А',
      'Иванов И.И.',
      'G1',
      'ОБЪЕКТ',
      'O1',
      10,
      5,
    ];
    const rev = (c: Cells) => [...c].reverse() as unknown as Cells;
    const r2: Cells = [
      '10.08',
      'Анкер (шт)',
      'Склад Б',
      'Иванов И.И.',
      'G1',
      'ОБЪЕКТ',
      'O1',
      10,
      5,
    ];
    const empty = [null, null, null, null, null, null, null, null, null] as unknown as Cells;
    const s = readOnecSheet(book([rev(r1), rev(r1), rev(r1), empty, rev(r2)], header));
    expect(s.totalRows).toBe(4);
    expect(s.duplicates).toBe(2);
    expect(s.rows).toHaveLength(2);
    expect(s.rows[0]).toMatchObject({
      rowNo: 2,
      account: '10.08',
      name: 'Анкер (шт)',
      store: 'Склад А',
      qty: 5,
      personId: 'g1',
      objectId: 'o1',
    });
    expect(s.rows[1]).toMatchObject({ rowNo: 6, store: 'Склад Б' });
  });

  it('без обязательной колонки — ошибка файла', () => {
    expect(() => readOnecSheet(book([], HEADER.slice(0, 8)))).toThrow(OnecFileError);
    expect(() => readOnecSheet(Buffer.from('не excel'))).toThrow(OnecFileError);
  });

  it('пустой объект и код — null; хвостовые пробелы в ФИО убираются', () => {
    const s = readOnecSheet(
      book([
        ['01.08', 'Ноутбук (93643)', 'ОФИС', 'Киличов Шухрат Рустамович ', 'G', null, null, 1, 1],
      ]),
    );
    expect(s.rows[0]).toMatchObject({
      person: 'Киличов Шухрат Рустамович',
      object: null,
      objectId: null,
    });
  });
});

describe('1С-остатки: разбор позиции', () => {
  it('счёт → вид: 10.* — материал, 01.* — ОС, другой — пропуск', () => {
    expect(item('10.08', 'Болт (кг)', 0.28).itemKind).toBe('material');
    expect(item('10.10.3', 'Костюм (шт)', 2).itemKind).toBe('material');
    expect(item('10.М', 'Лом (тн)', 2).itemKind).toBe('material');
    expect(item('01.08', 'Ноутбук (93643)').itemKind).toBe('asset');
    expect(parseOnecItem(row('20.01', 'Работы (шт)', 1), resolve)).toEqual({
      ok: false,
      reason: 'account',
    });
  });

  it('единица — последняя группа-единица; (см) и (смД) — пометки, не сантиметры', () => {
    expect(item('10.05', 'Комплект сварочных проводов 4м (шт) (см)')).toMatchObject({
      nameRaw: 'Комплект сварочных проводов 4м (см)',
      unit: 'шт',
      unitVia: 'directory',
      unitText: 'шт',
    });
    expect(
      item('10.05', 'Кабель «витая пара» FTP cat.5е 4x2x0,5 (м) для грузовых подъемников (см)'),
    ).toMatchObject({
      nameRaw: 'Кабель «витая пара» FTP cat.5е 4x2x0,5 для грузовых подъемников (см)',
      unit: 'м',
    });
    expect(item('10.02', 'Саморез 3,9х16 (шт) (смД)')).toMatchObject({
      nameRaw: 'Саморез 3,9х16 (смД)',
      unit: 'шт',
    });
    expect(item('10.08', 'Шкаф ШУН/В-1,5-01-R3 (шт) уценка на 100%')).toMatchObject({
      nameRaw: 'Шкаф ШУН/В-1,5-01-R3 уценка на 100%',
      unit: 'шт',
    });
    expect(item('10.08', 'Витраж Алютех F50 B-6.1 (м2)ХХХХХ')).toMatchObject({
      nameRaw: 'Витраж Алютех F50 B-6.1 ХХХХХ',
      unit: 'м²',
    });
    expect(item('10.08', 'Анкер забивной М10 (цанга) (шт)')).toMatchObject({
      nameRaw: 'Анкер забивной М10 (цанга)',
      unit: 'шт',
    });
  });

  it('синонимы 1С, единицы «как написано» и единица по умолчанию', () => {
    expect(item('10.08', 'Лом цветных металлов (тн)')).toMatchObject({
      unit: 'т',
      unitVia: 'alias',
    });
    expect(item('10.09', 'Набор ключей (компл.)')).toMatchObject({
      unit: 'комп',
      unitVia: 'alias',
    });
    expect(item('10.09', 'Набор ключей (к-т)')).toMatchObject({ unit: 'комп', unitVia: 'alias' });
    expect(item('10.10.3', 'Перчатки (пара)')).toMatchObject({ unit: 'пар' });
    expect(item('10.08', 'Плинтус (м/п)')).toMatchObject({ unit: 'пог.м', unitVia: 'alias' });
    expect(item('10.08', 'Плинтус ( шт )')).toMatchObject({ nameRaw: 'Плинтус', unit: 'шт' });
    expect(item('10.09', 'Биты (набор)')).toMatchObject({ unit: 'набор', unitVia: 'as_written' });
    // «Набор» добавили в справочник — единица та же: повтор импорта не станет другой загрузкой.
    const withSet = buildUnitResolver([...UNITS, { code: 'набор', name: 'Набор' }]);
    const again = parseOnecItem(row('10.09', 'Биты (набор)', 1), withSet);
    expect(again).toMatchObject({ ok: true, item: { nameRaw: 'Биты', unit: 'набор' } });
    expect(item('10.06', 'Сим-карта МТС (916) 106-2724')).toMatchObject({
      nameRaw: 'Сим-карта МТС (916) 106-2724',
      unit: 'шт',
      unitVia: 'default',
      unitText: null,
    });
    expect(item('10.09', 'Набор головок (111 шт)')).toMatchObject({
      unit: 'шт',
      unitVia: 'default',
    });
  });

  it('ОС: инв. № из последней группы, в т. ч. с «П»; незакрытая скобка; без номера', () => {
    expect(
      item('01.08', 'Мобильный телефон Realme Note 70 6/128Gb сер.№864553082284533 (119785)'),
    ).toMatchObject({
      nameRaw: 'Мобильный телефон Realme Note 70 6/128Gb сер.№864553082284533',
      inventoryNumber: '119785',
      unit: 'шт',
      unitVia: 'asset',
      qty: '1',
    });
    expect(item('01.08', 'Ноутбук Dell Inspiron 3583 (см) (93643)')).toMatchObject({
      nameRaw: 'Ноутбук Dell Inspiron 3583 (см)',
      inventoryNumber: '93643',
    });
    expect(item('01.09', 'Шкаф (10358П)').inventoryNumber).toBe('10358П');
    expect(item('01.01', 'Полуприцеп КЗАП 9370 0425вм77 (317п)').inventoryNumber).toBe('317п');
    expect(item('01.08', 'Монитор 24" ViewSonic сер.№SEL122040900 19479)')).toMatchObject({
      nameRaw: 'Монитор 24" ViewSonic сер.№SEL122040900',
      inventoryNumber: '19479',
    });
    expect(item('01.08', 'Системный блок Intel Core i7 700W ')).toMatchObject({
      nameRaw: 'Системный блок Intel Core i7 700W',
      inventoryNumber: null,
    });
  });

  it('количество: плавающая точка Excel → numeric(18,4); пусто, ноль, минус — пропуск; ОС ≠ 1 — пропуск', () => {
    expect(onecQty(0.28000000000000003)).toBe('0.28');
    expect(onecQty(14.369)).toBe('14.369');
    expect(onecQty(163)).toBe('163');
    expect(item('10.08', 'Болт (кг)', 0.28000000000000003).qty).toBe('0.28');
    expect(parseOnecItem(row('10.08', 'Болт (кг)', null), resolve)).toEqual({
      ok: false,
      reason: 'qty_empty',
    });
    expect(parseOnecItem(row('10.08', 'Болт (кг)', 0), resolve)).toEqual({
      ok: false,
      reason: 'qty_nonpositive',
    });
    expect(parseOnecItem(row('10.08', 'Болт (кг)', -28), resolve)).toEqual({
      ok: false,
      reason: 'qty_nonpositive',
    });
    expect(parseOnecItem(row('10.08', 'Болт (кг)', 0.00001), resolve)).toEqual({
      ok: false,
      reason: 'qty_nonpositive',
    });
    expect(parseOnecItem(row('01.08', 'Ноутбук (1)', 2), resolve)).toEqual({
      ok: false,
      reason: 'asset_qty',
    });
    expect(parseOnecItem(row('10.08', '', 1), resolve)).toEqual({
      ok: false,
      reason: 'name_empty',
    });
  });
});

const site = (id: string, code: string, isActive = true) => ({
  id,
  code,
  name: `Объект ${code}`,
  isActive,
});

function state(over: Partial<OnecImportState> = {}): OnecImportState {
  return {
    start: new Date('2026-12-18T00:00:00+03:00'),
    mols: [
      {
        id: '00000000-0000-4000-8000-000000000001',
        fullName: 'Иванов Иван Иванович',
        isActive: true,
      },
      // Дубль: активная локальная + неактивная ФОТ — берётся активная.
      {
        id: '00000000-0000-4000-8000-000000000002',
        fullName: 'Бегас Дмитрий Федорович',
        isActive: true,
      },
      {
        id: '00000000-0000-4000-8000-000000000003',
        fullName: 'Бегас Дмитрий Федорович',
        isActive: false,
      },
      // Две активные с одним ФИО — неоднозначно.
      { id: '00000000-0000-4000-8000-000000000004', fullName: 'Петров Пётр', isActive: true },
      { id: '00000000-0000-4000-8000-000000000005', fullName: 'Петров Петр', isActive: true },
      // Единственная неактивная — найдена.
      {
        id: '00000000-0000-4000-8000-000000000006',
        fullName: 'Троян Денис Сергеевич',
        isActive: false,
      },
      {
        id: '00000000-0000-4000-8000-000000000007',
        fullName: 'Маматхалилов Д.А.',
        isActive: false,
      },
      {
        id: '00000000-0000-4000-8000-000000000008',
        fullName: 'Жабунин Александр Александрович',
        isActive: true,
      },
    ],
    sites: [
      site('10000000-0000-4000-8000-000000000001', 'Д56'),
      site('10000000-0000-4000-8000-000000000002', 'СБ1', false),
      site('10000000-0000-4000-8000-000000000003', 'ТГЛ'),
      site('10000000-0000-4000-8000-000000000004', 'ГЖТ'),
      site('10000000-0000-4000-8000-000000000005', 'ТОПХ'),
      site('10000000-0000-4000-8000-000000000006', 'СОБ2'),
      site('10000000-0000-4000-8000-000000000007', 'ОГН'),
      site('10000000-0000-4000-8000-000000000008', 'СС3', false),
      site('10000000-0000-4000-8000-000000000009', 'СИП'),
    ],
    objectLinks: [
      {
        onecName: 'ФРИДРИХА ЭНГЕЛЬСА УЛ., З. У. 56/1, ЖК "ДОМ 56"',
        siteId: '10000000-0000-4000-8000-000000000001',
      },
      {
        onecName: 'ВОЛОКОЛАМСКОЕ Ш., ВЛ. 97, ЖК CITY BAY',
        siteId: '10000000-0000-4000-8000-000000000002',
      },
    ],
    units: UNITS,
    actor: null,
    actorFound: null,
    ...over,
  };
}

describe('1С-остатки: сопоставление', () => {
  it('МОЛ: регистр, ё и пробелы не важны; из дубля — активная; две активные — неоднозначно; инициалы — нет', () => {
    const m = molMatcher(state().mols);
    expect(m('  иванов   иван иванович ')).toMatchObject({
      kind: 'matched',
      mol: { id: '00000000-0000-4000-8000-000000000001' },
    });
    expect(m('Бегас Дмитрий Федорович')).toMatchObject({
      kind: 'matched',
      mol: { id: '00000000-0000-4000-8000-000000000002' },
    });
    expect(m('Петров Петр')).toMatchObject({ kind: 'ambiguous' });
    expect(m('Троян Денис Сергеевич')).toMatchObject({ kind: 'matched', mol: { isActive: false } });
    expect(m('Маматхалилов Дилмуроджон Абдурахимович')).toEqual({ kind: 'not_found' });
  });

  it('объект: «Объекты и вид», дополнение владельца, неизвестный — нет; конфликт виден', () => {
    const o = objectMatcher(state());
    expect(o.configErrors).toEqual([]);
    expect(o.match('фридриха энгельса ул., з. у. 56/1, жк "дом 56"')).toMatchObject({
      kind: 'site',
      site: { code: 'Д56' },
      via: 'directory',
    });
    expect(o.match('ТАГИЛЬСКАЯ УЛ., ВЛ. 4, ЭТАП 5, участок 3')).toMatchObject({
      kind: 'site',
      site: { code: 'ТГЛ' },
      via: 'owner',
    });
    expect(o.match('ГЖАТСКАЯ УЛ., ВЛ. 9, ОЧ. 2')).toMatchObject({
      kind: 'site',
      site: { code: 'ГЖТ' },
    });
    expect(o.match('СЛУЖБА МЕХАНИЗАЦИИ')).toEqual({ kind: 'none' });
    expect(o.match(null)).toEqual({ kind: 'none' });
    const conflict = objectMatcher(
      state({
        objectLinks: [
          { onecName: 'X', siteId: '10000000-0000-4000-8000-000000000001' },
          { onecName: 'X', siteId: '10000000-0000-4000-8000-000000000003' },
        ],
      }),
    );
    expect(conflict.match('X').kind).toBe('conflict');
    expect(objectMatcher(state({ sites: [] })).configErrors).toHaveLength(OWNER_OBJECT_MAP.length);
  });

  it('id загрузки детерминирован и в формате UUID', () => {
    const a = onecUploadId('f'.repeat(64), 'mol:1', '2026-12-22');
    expect(a).toBe(onecUploadId('f'.repeat(64), 'mol:1', '2026-12-22'));
    expect(a).not.toBe(onecUploadId('f'.repeat(64), 'mol:1', '2026-12-23'));
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe('1С-остатки: план', () => {
  const D56 = 'ФРИДРИХА ЭНГЕЛЬСА УЛ., З. У. 56/1, ЖК "ДОМ 56"';
  const SB1 = 'ВОЛОКОЛАМСКОЕ Ш., ВЛ. 97, ЖК CITY BAY';
  const rows: OnecRow[] = [
    row('10.08', 'Анкер (шт)', 163, { rowNo: 2, object: D56 }),
    row('01.08', 'Ноутбук (93643)', 1, { rowNo: 3, object: SB1 }),
    row('10.08', 'Труба (м)', 5, { rowNo: 4, object: 'СЛУЖБА МЕХАНИЗАЦИИ' }),
    row('10.08', 'Труба (м)', -3, { rowNo: 5, object: D56 }),
    row('10.08', 'Профиль (м)', 7, {
      rowNo: 6,
      object: 'ТАГИЛЬСКАЯ УЛ., ВЛ. 4, ЭТАП 5, участок 3',
      person: 'Бегас Дмитрий Федорович',
    }),
    row('10.08', 'Профиль (м)', 7, { rowNo: 7, object: D56, person: 'Петров Пётр' }),
    row('10.08', 'Профиль (м)', 7, {
      rowNo: 8,
      object: D56,
      person: 'Тулупов Дмитрий Владимирович',
    }),
    row('10.08', 'Профиль (м)', 1, {
      rowNo: 9,
      object: 'СЛУЖБА МЕХАНИЗАЦИИ',
      person: 'Троян Денис Сергеевич',
    }),
  ];
  const file = {
    name: 'ostatki.xlsx',
    sha256: 'a'.repeat(64),
    sheet: { sheetName: 'TDSheet', totalRows: 10, duplicates: 2, rows },
  };
  const opts = { mode: 'load' as const, asOfDate: '2026-12-22', today: '2026-12-22' };

  it('по МОЛ — одна загрузка: строки в порядке файла, архивный объект можно, остальное — в пропуски и отчёт', () => {
    const p = buildOnecPlan(file, state(), new Map(), opts);
    expect(p.fatal).toEqual([]);
    expect(p.uploads.map((u) => [u.mol.fullName, u.input.rows.length, u.assets, u.status])).toEqual(
      [
        ['Иванов Иван Иванович', 2, 1, 'new'],
        ['Бегас Дмитрий Федорович', 1, 0, 'new'],
      ],
    );
    const ivanov = p.uploads[0]!;
    expect(ivanov.input).toMatchObject({
      asOfDate: '2026-12-22',
      fileName: 'ostatki.xlsx',
      comment: 'Остатки из 1С на 22.12.2026',
    });
    expect(ivanov.input.rows).toEqual([
      {
        siteId: '10000000-0000-4000-8000-000000000001',
        itemKind: 'material',
        nameRaw: 'Анкер',
        unit: 'шт',
        qty: '163',
        inventoryNumber: null,
        serialNumber: null,
        purpose: null,
      },
      {
        siteId: '10000000-0000-4000-8000-000000000002',
        itemKind: 'asset',
        nameRaw: 'Ноутбук',
        unit: 'шт',
        qty: '1',
        inventoryNumber: '93643',
        serialNumber: null,
        purpose: null,
      },
    ]);
    expect(ivanov.sites.map((s) => s.site.code)).toEqual(['Д56', 'СБ1']);
    expect(p.skipped.map((s) => [s.row.rowNo, s.reason])).toEqual([
      [4, 'no_site'],
      [5, 'qty_nonpositive'],
      [7, 'mol_ambiguous'],
      [9, 'no_site'],
    ]);
    expect(p.outside.map((o) => [o.name, o.rows])).toEqual([['Тулупов Дмитрий Владимирович', 1]]);
    expect(p.ambiguous.map((a) => a.name)).toEqual(['Петров Пётр']);
    expect(p.matchedMols.map((m) => m.fullName)).toEqual([
      'Бегас Дмитрий Федорович',
      'Иванов Иван Иванович',
      'Троян Денис Сергеевич',
    ]);
    expect(p.activeMolsAbsent.map((m) => m.fullName)).toEqual([
      'Жабунин Александр Александрович',
      'Петров Петр',
      'Петров Пётр',
    ]);
    expect(p.ops).toBe(2);
    expect(p.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('счета строк — рядом с телом загрузки; счёт вне таблицы типов виден в плане', () => {
    const odd = { ...file, sheet: { ...file.sheet, rows: [...rows, row('10.77', 'Нечто (шт)', 1, { rowNo: 10, object: D56 })] } };
    const p = buildOnecPlan(odd, state(), new Map(), opts);
    expect(p.uploads[0]!.accounts).toEqual(['10.08', '01.08', '10.77']);
    expect(p.uploads[0]!.input.rows[0]).not.toHaveProperty('accountCode');
    expect(p.untypedAccounts).toEqual([{ account: '10.77', rows: 1 }]);
  });

  it('статусы по уже записанным: тот же хеш — «same», отменена — «cancelled», другой хеш — конфликт и ошибка', () => {
    const first = buildOnecPlan(file, state(), new Map(), opts);
    const [a, b] = first.uploads;
    const existing = new Map([
      [a!.input.id, { requestHash: a!.requestHash, cancelled: false }],
      [b!.input.id, { requestHash: b!.requestHash, cancelled: true }],
    ]);
    const again = buildOnecPlan(file, state(), existing, opts);
    expect(again.uploads.map((u) => u.status)).toEqual(['same', 'cancelled']);
    expect(again.ops).toBe(0);
    expect(again.fingerprint).not.toBe(first.fingerprint);
    expect(buildOnecPlan(file, state(), existing, { ...opts, mode: 'cancel' }).ops).toBe(1);
    const conflict = buildOnecPlan(
      file,
      state(),
      new Map([[a!.input.id, { requestHash: 'x', cancelled: false }]]),
      opts,
    );
    expect(conflict.uploads[0]!.status).toBe('conflict');
    expect(conflict.fatal[0]).toContain('другим содержимым');
  });

  it('ошибки плана: учёт не начат, дата раньше начала или в будущем, нет учётки автора', () => {
    expect(buildOnecPlan(file, state({ start: null }), new Map(), opts).fatal[0]).toContain(
      'Учёт не начат',
    );
    expect(
      buildOnecPlan(file, state(), new Map(), { ...opts, asOfDate: '2026-12-17' }).fatal[0],
    ).toContain('раньше начала учёта');
    expect(
      buildOnecPlan(file, state(), new Map(), { ...opts, asOfDate: '2026-12-23' }).fatal[0],
    ).toContain('позже сегодняшней');
    expect(buildOnecPlan(file, state({ actorFound: false }), new Map(), opts).fatal[0]).toContain(
      '--actor-email',
    );
  });
});

describe('1С-остатки: люди не из справочника (догрузка 29.12.2026)', () => {
  const D56 = 'ФРИДРИХА ЭНГЕЛЬСА УЛ., З. У. 56/1, ЖК "ДОМ 56"';
  const NEW = 'Тулупов Дмитрий  Владимирович';
  const mapped = OWNER_PERSON_MAP[1]!;
  const owner = { id: '00000000-0000-4000-8000-0000000000aa', fullName: mapped.fullName, isActive: true };
  const rows: OnecRow[] = [
    row('10.08', 'Анкер (шт)', 163, { rowNo: 2, object: D56 }),
    row('10.08', 'Профиль (м)', 7, { rowNo: 3, object: D56, person: NEW }),
    row('10.08', 'Труба (м)', 5, { rowNo: 4, object: 'СЛУЖБА МЕХАНИЗАЦИИ', person: NEW }),
    row('10.08', 'Труба (м)', 5, { rowNo: 5, object: 'СЛУЖБА МЕХАНИЗАЦИИ', person: 'Чужой Объект Ильич' }),
    row('10.08', 'Труба (м)', 0, { rowNo: 6, object: D56, person: 'Нулевой Остаток Ильич' }),
    row('10.08', 'Труба (м)', 9, { rowNo: 7, object: D56, person: NOT_PEOPLE[0]! }),
    row('10.08', 'Труба (м)', 4, { rowNo: 8, object: D56, person: mapped.onecName }),
  ];
  const file = {
    name: 'ostatki.xlsx',
    sha256: 'b'.repeat(64),
    sheet: { sheetName: 'TDSheet', totalRows: 7, duplicates: 0, rows },
  };
  const load = { mode: 'load' as const, asOfDate: '2026-12-22', today: '2026-12-29' };
  const st = (extra: OnecImportState['mols'] = [owner]) =>
    state({ mols: [...state().mols, ...extra] });
  type Plan = ReturnType<typeof buildOnecPlan>;
  const written = (p: Plan, cancelled = false) =>
    new Map(p.uploads.map((u) => [u.input.id, { requestHash: u.requestHash, cancelled }]));
  const brief = (p: Plan) => p.uploads.map((u) => [u.mol.fullName, u.origin, u.status, u.todo]);
  const created = { id: onecMolId(NEW), fullName: 'Тулупов Дмитрий Владимирович', isActive: false };

  it('без флага человек не из справочника не заводится; причина видна у каждого', () => {
    const p = buildOnecPlan(file, st(), new Map(), load);
    expect(p.newMols).toEqual([]);
    expect(p.outside.map((o) => [o.name, o.reason]).sort()).toEqual(
      [
        [NEW, 'not_in_directory'],
        ['Чужой Объект Ильич', 'no_rows'],
        ['Нулевой Остаток Ильич', 'no_rows'],
        [NOT_PEOPLE[0], 'organization'],
      ].sort(),
    );
  });

  it('с флагом: заводится выключенным только человек со строками; организация и пустые — нет', () => {
    const p = buildOnecPlan(file, st(), new Map(), { ...load, createMissing: true });
    expect(p.fatal).toEqual([]);
    expect(p.newMols).toEqual([{ id: created.id, fullName: created.fullName }]);
    const u = p.uploads.find((x) => x.newMol)!;
    expect(u.mol).toEqual(created);
    expect(u).toMatchObject({ origin: 'created', status: 'new', todo: true });
    expect(u.input.rows.map((r) => [r.nameRaw, r.qty])).toEqual([['Профиль', '7']]);
    expect(p.outside.map((o) => o.reason).sort()).toEqual(['no_rows', 'no_rows', 'organization']);
    expect(p.skipped.map((s) => s.row.rowNo)).toEqual([4]);
    // Три загрузки (Иванов, Игнатьев, новый) и одна новая запись справочника.
    expect(p.ops).toBe(4);
    const plain = buildOnecPlan(file, st(), new Map(), load);
    expect(p.fingerprint).not.toBe(plain.fingerprint);
    // Загрузки людей из справочника от флага не зависят.
    expect(p.uploads.filter((x) => !x.newMol)).toEqual(plain.uploads);
  });

  it('повтор после записи — пусто: по ФИО, после переименования и при активном тёзке из ФОТ', () => {
    const opts = { ...load, createMissing: true };
    const existing = written(buildOnecPlan(file, st(), new Map(), opts));
    const twin = { id: '00000000-0000-4000-8000-0000000000bb', fullName: created.fullName, isActive: true };
    for (const mols of [
      [owner, created],
      [owner, { ...created, isActive: true }],
      [owner, { ...created, fullName: 'Тулупов Дмитрий Викторович' }],
      [owner, created, twin],
      [{ ...owner, isActive: false }, created],
    ]) {
      const again = buildOnecPlan(file, st(mols), existing, opts);
      expect(again.fatal).toEqual([]);
      expect(again.ops).toBe(0);
      expect(again.newMols).toEqual([]);
      expect(again.uploads.map((u) => u.status)).toEqual(['same', 'same', 'same']);
    }
  });

  it('ФИО от владельца: берётся указанная запись; нет её, две или выключена — ошибка плана', () => {
    const p = buildOnecPlan(file, st(), new Map(), load);
    expect(p.uploads.find((u) => u.origin === 'owner')).toMatchObject({
      mol: owner,
      fileNames: [mapped.onecName],
      status: 'new',
    });
    const fatal = (mols: OnecImportState['mols']) =>
      buildOnecPlan(file, st(mols), new Map(), { ...load, createMissing: true });
    expect(fatal([]).fatal).toEqual([expect.stringContaining('такой записи нет')]);
    // Указанного владельцем под файловым ФИО не заводим даже с флагом.
    expect(fatal([]).newMols.map((m) => m.id)).toEqual([created.id]);
    const two = [owner, { ...owner, id: '00000000-0000-4000-8000-0000000000ab' }];
    expect(fatal(two).fatal).toEqual([expect.stringContaining('несколько')]);
    expect(fatal([{ ...owner, isActive: false }]).fatal).toEqual([
      expect.stringContaining('выключена'),
    ]);
    // Этих ФИО в файле нет — справочник без них не ошибка.
    const other = { ...file, sheet: { ...file.sheet, rows: rows.slice(0, 1) } };
    expect(buildOnecPlan(other, st([]), new Map(), load).fatal).toEqual([]);
  });

  it('отмена: вся или только догруженных; отпечатки разные', () => {
    const existing = written(buildOnecPlan(file, st(), new Map(), { ...load, createMissing: true }));
    const cancel = { ...load, mode: 'cancel' as const };
    const mols = st([owner, created]);
    const all = buildOnecPlan(file, mols, existing, cancel);
    expect(all.ops).toBe(3);
    const added = buildOnecPlan(file, mols, existing, { ...cancel, addedOnly: true });
    expect(brief(added).sort()).toEqual(
      [
        ['Иванов Иван Иванович', 'directory', 'same', false],
        [mapped.fullName, 'owner', 'same', true],
        [created.fullName, 'created', 'same', true],
      ].sort(),
    );
    expect(added.ops).toBe(2);
    expect(added.fingerprint).not.toBe(all.fingerprint);
  });

  it('id заведённой записи — от ФИО: регистр, ё и пробелы не важны', () => {
    expect(onecMolId('СЕМЁНОВ  Пётр')).toBe(onecMolId('Семенов Петр'));
    expect(onecMolId('Семенов Пётр')).not.toBe(onecMolId('Семенов Павел'));
    expect(onecMolId(NEW)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
