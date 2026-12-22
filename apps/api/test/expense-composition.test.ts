/**
 * Состав УПД без базы: единая функция состава, версия правок, ручные УПД по сырым строкам и
 * причина `only_expenses` / предупреждение `uncovered_block`
 * (domain/expenses/marks.ts, composition.ts, domain/dispatcher/stages.ts; план ред. 3, B1).
 */
import { describe, expect, it } from 'vitest';
import type { DocumentComposition, ExpenseMark } from '@matcheck/contracts';
import { dispatcherBlockers, dispatcherWarnings, type DispatcherHeader } from '../src/domain/dispatcher/stages.js';
import type { VerifiedBodyResult, VerifiedUpdInfo } from '../src/domain/dispatcher/verified-body.js';
import {
  exportComposition,
  sourceComposition,
  sourceLineInputs,
  type SourceLineRow,
} from '../src/domain/expenses/composition.js';
import {
  compositionOf,
  compositionOfLines,
  expenseLineKey,
  marksVersionOf,
  viewExpenseLines,
  type ExpenseLineInput,
  type MarkInput,
  type StoredMark,
} from '../src/domain/expenses/marks.js';
import { body, doc, MANUAL_KEY, EDO_KEY } from './helpers/verified-body-fixture.js';

const line = (position: number, nameRaw: string, itemKind: number | null = null): ExpenseLineInput => ({
  position,
  lineNo: position + 1,
  nameRaw,
  unit: 'шт',
  qty: 1,
  sum: 100,
  itemKind,
});
const EXPORT = { kind: 'export', id: 'e1' } as const;
const mark = (lineKey: string, nameRaw: string, m: ExpenseMark): MarkInput => ({
  lineKey,
  nameRaw,
  mark: m,
});
const asMap = (marks: MarkInput[]) => new Map(marks.map((m) => [m.lineKey, m]));

describe('compositionOfLines — единая функция состава', () => {
  const lines = [line(0, 'Воздуховод 200', 1), line(1, 'Доставка', 3)];

  it('нет строк (null) — unknown, никогда не empty; пустой список — empty', () => {
    expect(compositionOfLines(EXPORT, null, new Map())).toBe('unknown');
    expect(compositionOfLines(EXPORT, [], new Map())).toBe('empty');
  });

  it('правило и правки: materials / mixed / expenses_only', () => {
    expect(compositionOfLines(EXPORT, [line(0, 'Воздуховод', 1)], new Map())).toBe('materials');
    expect(compositionOfLines(EXPORT, lines, new Map())).toBe('mixed');
    expect(compositionOfLines(EXPORT, [line(0, 'Доставка', 3)], new Map())).toBe('expenses_only');
    // «Это материал» у доставки; вид у воздуховода.
    expect(compositionOfLines(EXPORT, lines, asMap([mark('p1', 'Доставка', 'material')]))).toBe('materials');
    expect(compositionOfLines(EXPORT, lines, asMap([mark('p0', 'Воздуховод 200', 'other')]))).toBe(
      'expenses_only',
    );
  });

  it('правка с чужим названием не применяется (строка сменилась)', () => {
    expect(compositionOfLines(EXPORT, lines, asMap([mark('p0', 'Другое название', 'other')]))).toBe('mixed');
  });

  it('тот же итог, что у вида строк карточки (viewExpenseLines): одна и та же логика', () => {
    const cases: MarkInput[][] = [
      [],
      [mark('p0', 'Воздуховод 200', 'painting')],
      [mark('p1', 'Доставка', 'material')],
      [mark('p0', 'Воздуховод 200', 'other'), mark('p1', 'Доставка', 'loading')],
      [mark('p0', 'не то', 'other')],
    ];
    for (const marks of cases) {
      const stored = new Map<string, StoredMark>(
        marks.map((m) => [m.lineKey, { ...m, setByUserId: null, setByName: null, setAt: new Date() }]),
      );
      expect(compositionOfLines(EXPORT, lines, asMap(marks))).toBe(
        compositionOf(viewExpenseLines(EXPORT, lines, stored)),
      );
    }
  });
});

describe('marksVersionOf', () => {
  const a = mark('p0', 'Воздуховод', 'other');
  const b = mark('p1', 'Доставка', 'material');

  it('не зависит от порядка; пустой набор — стабильное значение', () => {
    expect(marksVersionOf([a, b])).toBe(marksVersionOf([b, a]));
    expect(marksVersionOf([])).toBe(marksVersionOf(new Map().values()));
    expect(marksVersionOf([])).toMatch(/^[0-9a-f]{64}$/);
  });

  it('меняется от постановки, значения, названия и снятия правки', () => {
    const versions = new Set([
      marksVersionOf([]),
      marksVersionOf([a]),
      marksVersionOf([a, b]),
      marksVersionOf([{ ...a, mark: 'loading' }]),
      marksVersionOf([{ ...a, nameRaw: 'Воздуховод 2' }]),
      marksVersionOf([b]),
    ]);
    expect(versions.size).toBe(6);
    // Снятие возвращает прежнюю версию, а не «новую».
    expect(marksVersionOf([a, b].filter((m) => m !== b))).toBe(marksVersionOf([a]));
  });

  it('время и автор правки в версию не входят', () => {
    const stored = (setAt: Date): StoredMark => ({
      ...a,
      setByUserId: 'u1',
      setByName: 'Кто-то',
      setAt,
    });
    expect(marksVersionOf([stored(new Date(1))])).toBe(marksVersionOf([stored(new Date(2))]));
  });
});

describe('ручная и импортная УПД: вход правила — сырые строки БД', () => {
  // Номер строки не порядковый, ПрТовРаб = 3: из строк тела 1С (номер = индекс + 1, ПрТовРаб = null)
  // состав вышел бы `materials`, а ключ правки — другим.
  const rows: SourceLineRow[] = [
    { line_no: 5, name_raw: 'Монтаж воздуховодов', qty: '1.0000', unit: 'усл', sum: '600.00', item_kind: 3 },
  ];

  it('ПрТовРаб и номер строки берутся из БД', () => {
    const [input] = sourceLineInputs(rows);
    expect(input).toMatchObject({ lineNo: 5, itemKind: 3, nameRaw: 'Монтаж воздуховодов' });
    expect(sourceComposition('s1', 'parsed', rows, new Map())).toBe('expenses_only');
  });

  it('ключ правки — i<sha> по сырой строке; правка с этим ключом применяется', () => {
    const [input] = sourceLineInputs(rows);
    const key = expenseLineKey({ kind: 'source', id: 's1' }, input!);
    expect(key).toMatch(/^i[0-9a-f]{64}$/);
    // Ключ по строке тела 1С (номер = индекс + 1) был бы другим — правка бы потерялась.
    expect(expenseLineKey({ kind: 'source', id: 's1' }, { ...input!, lineNo: 1, itemKind: null })).not.toBe(key);
    const marks = new Map([['src:s1', asMap([mark(key, 'Монтаж воздуховодов', 'material')])]]);
    expect(sourceComposition('s1', 'parsed', rows, marks)).toBe('materials');
  });

  it('число из БД ("1.0000") и из разбора (1) — один ключ', () => {
    const [fromDb] = sourceLineInputs([{ ...rows[0]!, qty: '1.0000', sum: '600.00' }]);
    const [parsed] = sourceLineInputs([{ ...rows[0]!, qty: 1, sum: 600 }]);
    const ref = { kind: 'source', id: 's1' } as const;
    expect(expenseLineKey(ref, fromDb!)).toBe(expenseLineKey(ref, parsed!));
  });

  it('распознаётся, не распозналась, в архиве или документа нет — unknown, а не empty', () => {
    for (const status of ['queued', 'processing', 'parse_failed', 'archived', undefined]) {
      expect(sourceComposition('s1', status, [], new Map()), String(status)).toBe('unknown');
      expect(sourceComposition('s1', status, rows, new Map()), String(status)).toBe('unknown');
    }
  });

  it('готовая УПД без строк — empty', () => {
    expect(sourceComposition('s1', 'parsed', [], new Map())).toBe('empty');
    expect(sourceComposition('s1', 'parsed', undefined, new Map())).toBe('empty');
    expect(sourceComposition('s1', 'needs_resolution', rows, new Map())).toBe('expenses_only');
  });
});

describe('источник строк реестра', () => {
  const fresh = [line(0, 'Доставка', 3)];
  const indexed = [line(0, 'Воздуховод', 1)];
  const index = new Map([['e1', indexed]]);

  it('свежие строки важнее индекса; нет ни тех, ни других — unknown', () => {
    expect(exportComposition('e1', fresh, index, new Map())).toBe('expenses_only');
    expect(exportComposition('e1', null, index, new Map())).toBe('materials');
    expect(exportComposition('e1', undefined, index, new Map())).toBe('materials');
    expect(exportComposition('e2', undefined, index, new Map())).toBe('unknown');
    expect(exportComposition('e2', null, new Map(), new Map())).toBe('unknown');
  });

  it('индексированный документ с нулём строк — empty; правки учитываются по ключу p<position>', () => {
    expect(exportComposition('e3', undefined, new Map([['e3', []]]), new Map())).toBe('empty');
    const marks = new Map([['edo:e1', asMap([mark('p0', 'Воздуховод', 'other')])]]);
    expect(exportComposition('e1', undefined, index, marks)).toBe('expenses_only');
  });
});

describe('only_expenses и uncovered_block', () => {
  const header: DispatcherHeader = {
    id: 'd1',
    displayId: 28903,
    siteId: 's1',
    statusCode: 'confirmed_mol',
    pendingDeletion: false,
    transfer: false,
    stage1At: '2026-12-04T08:00:00.000Z',
    stage1By: null,
    stage2At: null,
    stage2By: null,
    verificationId: null,
    verificationFingerprint: null,
    verificationSnapshotHash: null,
    verificationSnapshotExcluded: false,
  };
  type Spec = { key: string; composition?: DocumentComposition; purpose?: string; section?: string | null; number?: string };
  const result = (specs: Spec[]): VerifiedBodyResult => {
    const documents = specs.map((s, i) =>
      doc({
        key: s.key,
        matchId: `m${i}`,
        number: s.number ?? `${100 + i}`,
        purpose: s.purpose ?? 'tolling_act',
        sectionDocumentId: s.section ?? null,
      }),
    );
    return {
      body: body({ documents }),
      upds: documents.map(
        (d, i): VerifiedUpdInfo => ({
          key: d.key,
          matchId: d.matchId,
          operator: d.operator,
          label: `УПД № ${d.number}`,
          state: 'ready',
          number: d.number,
          sectionDocumentId: d.sectionDocumentId,
          ...(specs[i]!.composition ? { composition: specs[i]!.composition } : {}),
        }),
      ),
    };
  };
  const only = (specs: Spec[]) =>
    dispatcherBlockers(header, result(specs)).filter((b) => b.code === 'only_expenses');

  it('③: все УПД приёмки — доп. услуги — первый текст', () => {
    expect(only([{ key: MANUAL_KEY, composition: 'expenses_only' }])).toEqual([
      {
        code: 'only_expenses',
        message:
          'У приёмки только УПД с доп. услугами (доставка, работы, услуги) — привяжите УПД на материалы; если это материалы — отметьте строки «Это материал»',
      },
    ]);
    // Две УПД доп. услуг — одна причина.
    expect(
      only([
        { key: MANUAL_KEY, composition: 'expenses_only' },
        { key: EDO_KEY, composition: 'expenses_only' },
      ]),
    ).toHaveLength(1);
  });

  it('③′: УПД с исключённым признаком + только доп. услуги в 1С — второй текст', () => {
    const blockers = only([
      { key: MANUAL_KEY, composition: 'materials', purpose: 'contractor_materials' },
      { key: EDO_KEY, composition: 'expenses_only' },
    ]);
    expect(blockers).toEqual([
      {
        code: 'only_expenses',
        message:
          'В 1С ушла бы только УПД доп. услуг — если она к материалам подрядчика, поставьте и ей признак «Материалы подрядчика»',
      },
    ]);
  });

  it('материалы, mixed, unknown, empty или состав не считался — не блокируют', () => {
    for (const other of ['materials', 'mixed', 'unknown', 'empty'] as const) {
      expect(only([{ key: MANUAL_KEY, composition: 'expenses_only' }, { key: EDO_KEY, composition: other }]), other).toEqual([]);
    }
    // Состав не считался (лёгкая сборка для списка и 1С) — как unknown.
    expect(only([{ key: MANUAL_KEY }])).toEqual([]);
    expect(only([{ key: MANUAL_KEY, composition: 'expenses_only' }, { key: EDO_KEY }])).toEqual([]);
    for (const alone of ['materials', 'mixed', 'unknown', 'empty'] as const) {
      expect(only([{ key: MANUAL_KEY, composition: alone }]), alone).toEqual([]);
    }
  });

  it('УПД с исключённым признаком в расчёт не идут: одни «Материалы подрядчика» не блокируют', () => {
    expect(only([{ key: MANUAL_KEY, composition: 'expenses_only', purpose: 'contractor_materials' }])).toEqual([]);
    expect(
      only([
        { key: MANUAL_KEY, composition: 'expenses_only', purpose: 'contractor_materials' },
        { key: EDO_KEY, composition: 'materials' },
      ]),
    ).toEqual([]);
  });

  it('УПД доп. услуг блок скана не закрывает: ни по блоку, ни по номеру', () => {
    const blocks = [{ id: 'scan-1', number: '153' }];
    const covered = (specs: Spec[]) =>
      dispatcherWarnings(result(specs), blocks).filter((w) => w.code === 'uncovered_block').length === 0;
    // По блоку.
    expect(covered([{ key: EDO_KEY, composition: 'materials', section: 'scan-1' }])).toBe(true);
    expect(covered([{ key: EDO_KEY, composition: 'expenses_only', section: 'scan-1' }])).toBe(false);
    // По номеру (без блока).
    expect(covered([{ key: EDO_KEY, composition: 'mixed', number: '153' }])).toBe(true);
    expect(covered([{ key: EDO_KEY, composition: 'expenses_only', number: '153' }])).toBe(false);
    // Нет состава (лёгкая сборка) или unknown — закрывает, как раньше.
    expect(covered([{ key: EDO_KEY, section: 'scan-1' }])).toBe(true);
    expect(covered([{ key: EDO_KEY, composition: 'unknown', section: 'scan-1' }])).toBe(true);
    // Рядом материалы — блок закрыт ими.
    expect(
      covered([
        { key: EDO_KEY, composition: 'expenses_only', section: 'scan-1' },
        { key: MANUAL_KEY, composition: 'materials', section: 'scan-1' },
      ]),
    ).toBe(true);
  });
});
