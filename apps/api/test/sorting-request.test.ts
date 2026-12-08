/**
 * Сортировка строк: действующие листья справочника (`activeSortLeaves`), листья с
 * категорией-родителем (`buildSortingCategories`) и схема тела `POST /api/v1/sorting/run`.
 *
 * Функции и схемы живут в `@matcheck/contracts`, у пакета своего раннера тестов нет —
 * тесты здесь. Маршрут — `test/integration/sorting-run.int.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import {
  SORTING_MAX_ROWS,
  SortingRunRequestSchema,
  activeSortLeaves,
  buildSortingCategories,
  type SortLeafSource,
} from '@matcheck/contracts';

let seq = 0;
function cat(over: Partial<SortLeafSource> & { code: string }): SortLeafSource {
  seq += 1;
  return {
    id: over.id ?? `id-${over.code}-${seq}`,
    parentId: null,
    name: over.code.toUpperCase(),
    description: null,
    sortOrder: 0,
    isActive: true,
    ...over,
  };
}

// ───────────────────────────── действующие листья ─────────────────────────────

describe('activeSortLeaves', () => {
  const codes = (l: SortLeafSource[]) => l.map((c) => c.code);

  it('категория без подкатегорий — лист', () => {
    const steel = cat({ code: 'steel' });
    expect(codes(activeSortLeaves([steel]))).toEqual(['steel']);
  });

  it('категория с активными подкатегориями — не лист, листья — подкатегории', () => {
    const metal = cat({ code: 'metal', id: 'metal' });
    const rebar = cat({ code: 'rebar', parentId: 'metal' });
    const sheet = cat({ code: 'sheet', parentId: 'metal' });
    expect(codes(activeSortLeaves([metal, rebar, sheet]))).toEqual(['rebar', 'sheet']);
  });

  it('категория со всеми выключенными подкатегориями — лист', () => {
    const metal = cat({ code: 'metal', id: 'metal' });
    const rebar = cat({ code: 'rebar', parentId: 'metal', isActive: false });
    const sheet = cat({ code: 'sheet', parentId: 'metal', isActive: false });
    expect(codes(activeSortLeaves([metal, rebar, sheet]))).toEqual(['metal']);
  });

  it('выключенная подкатегория выпадает, остальные остаются; категория не лист', () => {
    const metal = cat({ code: 'metal', id: 'metal' });
    const rebar = cat({ code: 'rebar', parentId: 'metal', isActive: false });
    const sheet = cat({ code: 'sheet', parentId: 'metal' });
    expect(codes(activeSortLeaves([metal, rebar, sheet]))).toEqual(['sheet']);
  });

  it('выключенная категория — не лист, и её подкатегории не листья, даже включённые', () => {
    const metal = cat({ code: 'metal', id: 'metal', isActive: false });
    const rebar = cat({ code: 'rebar', parentId: 'metal' });
    const wood = cat({ code: 'wood' });
    expect(codes(activeSortLeaves([metal, rebar, wood]))).toEqual(['wood']);
  });

  it('подкатегория без категории в списке — не лист', () => {
    const orphan = cat({ code: 'orphan', parentId: 'gone' });
    expect(activeSortLeaves([orphan])).toEqual([]);
  });

  it('порядок — деревом: sortOrder, затем name; подкатегории вслед за своей категорией', () => {
    const b = cat({ code: 'b', id: 'b', name: 'Бетон', sortOrder: 2 });
    const a = cat({ code: 'a', id: 'a', name: 'Арматура', sortOrder: 1 });
    const lone = cat({ code: 'lone', name: 'Аа', sortOrder: 2 });
    const a2 = cat({ code: 'a2', parentId: 'a', name: 'Б-под', sortOrder: 5 });
    const a1 = cat({ code: 'a1', parentId: 'a', name: 'А-под', sortOrder: 5 });
    const a0 = cat({ code: 'a0', parentId: 'a', name: 'Я-под', sortOrder: 1 });
    // На равном sortOrder (2) «Аа» раньше «Бетон»; подкатегории категории «a» — по sortOrder, затем name.
    expect(codes(activeSortLeaves([b, lone, a2, a, a1, a0]))).toEqual([
      'a0',
      'a1',
      'a2',
      'lone',
      'b',
    ]);
  });

  it('не меняет входной массив', () => {
    const list = [cat({ code: 'z', sortOrder: 2 }), cat({ code: 'y', sortOrder: 1 })];
    const copy = [...list];
    activeSortLeaves(list);
    expect(list).toEqual(copy);
  });
});

// ───────────────────────────── ячейки и тело ─────────────────────────────

describe('buildSortingCategories', () => {
  const metal = cat({
    code: 'metal',
    id: 'metal',
    name: 'Металлопрокат',
    description: 'Сталь и сплавы',
  });
  const rebar = cat({ code: 'rebar', parentId: 'metal', name: 'Арматура', description: 'А500С' });
  const wood = cat({ code: 'wood', name: 'Древесина', sortOrder: 5 });
  const off = cat({ code: 'off', isActive: false });

  it('действующие листья с parent, без родителей-«обёрток» и выключенных', () => {
    expect(buildSortingCategories([metal, rebar, wood, off])).toEqual([
      {
        code: 'rebar',
        name: 'Арматура',
        description: 'А500С',
        parent: { code: 'metal', name: 'Металлопрокат', description: 'Сталь и сплавы' },
      },
      { code: 'wood', name: 'Древесина', description: null, parent: null },
    ]);
  });

  it('две подкатегории «Прочее» в разных категориях различаются своим parent', () => {
    const wood2 = cat({ code: 'wood2', id: 'wood2', name: 'Древесина', sortOrder: 5 });
    const other1 = cat({ code: 'other_m', parentId: 'metal', name: 'Прочее', sortOrder: 9 });
    const other2 = cat({ code: 'other_w', parentId: 'wood2', name: 'Прочее' });
    const cats = buildSortingCategories([metal, rebar, other1, wood2, other2]);
    const others = cats.filter((c) => c.name === 'Прочее');
    expect(others.map((c) => c.parent?.name)).toEqual(['Металлопрокат', 'Древесина']);
    expect(others.map((c) => c.parent?.code)).toEqual(['metal', 'wood2']);
  });

  it('порядок и состав — как у activeSortLeaves', () => {
    const catalogue = [wood, off, rebar, metal];
    expect(buildSortingCategories(catalogue).map((c) => c.code)).toEqual(
      activeSortLeaves(catalogue).map((c) => c.code),
    );
  });
});

describe('SortingRunRequestSchema', () => {
  const ID = '00000000-0000-4000-8000-000000000001';
  const ok = (body: unknown) => SortingRunRequestSchema.safeParse(body).success;

  it('target: документ и прогон RD (попытка — по желанию)', () => {
    expect(ok({ target: { kind: 'source_document', id: ID } })).toBe(true);
    expect(ok({ target: { kind: 'rd_run', id: ID } })).toBe(true);
    expect(ok({ target: { kind: 'rd_run', id: ID, attemptNo: 2 } })).toBe(true);
  });

  it('target: неизвестный вид, не uuid, попытка у документа, лишнее поле — отказ', () => {
    expect(ok({ target: { kind: 'delivery', id: ID } })).toBe(false);
    expect(ok({ target: { kind: 'source_document', id: 'x' } })).toBe(false);
    expect(ok({ target: { kind: 'source_document', id: ID, attemptNo: 1 } })).toBe(false);
    expect(ok({ target: { kind: 'rd_run', id: ID, attemptNo: 0 } })).toBe(false);
    expect(ok({ target: { kind: 'source_document', id: ID }, debug: true })).toBe(false);
  });

  it('rows: ключ, наименование, единица (null допустим); пустое наименование допустимо', () => {
    expect(ok({ rows: [{ rowKey: 'a', name: 'Бетон В25', unit: 'м3' }] })).toBe(true);
    expect(ok({ rows: [{ rowKey: 'a', name: '', unit: null }] })).toBe(true);
  });

  it('rows: пусто, больше предела, повтор rowKey, нет единицы — отказ', () => {
    expect(ok({ rows: [] })).toBe(false);
    const many = Array.from({ length: SORTING_MAX_ROWS + 1 }, (_, i) => ({
      rowKey: `r${i}`,
      name: 'x',
      unit: null,
    }));
    expect(ok({ rows: many })).toBe(false);
    expect(ok({ rows: many.slice(0, SORTING_MAX_ROWS) })).toBe(true);
    const dup = SortingRunRequestSchema.safeParse({
      rows: [
        { rowKey: 'a', name: 'x', unit: null },
        { rowKey: 'a', name: 'y', unit: null },
      ],
    });
    expect(dup.success).toBe(false);
    expect(ok({ rows: [{ rowKey: 'a', name: 'x' }] })).toBe(false);
  });

  it('категории от клиента не принимаются; target и rows разом — отказ', () => {
    expect(ok({ rows: [{ rowKey: 'a', name: 'x', unit: null }], categories: [] })).toBe(false);
    expect(
      ok({
        target: { kind: 'source_document', id: ID },
        rows: [{ rowKey: 'a', name: 'x', unit: null }],
      }),
    ).toBe(false);
  });
});
