/**
 * Заготовка «На сортировку»: общая функция сборки тела запроса, действующие
 * листья справочника и маршрут `POST /api/v1/admin/sorting/run`.
 *
 * Функции живут в `@matcheck/contracts`, у пакета своего раннера тестов нет —
 * тесты здесь. Связка «тело из окна проходит схему маршрута» проверяется через
 * `app.inject`: тело собирает та же `buildSortingRequest`, что вызывает панель.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SortingRequestSchema,
  activeSortLeaves,
  buildSortingCategories,
  buildSortingCells,
  buildSortingRequest,
  buildSortingRows,
  sortingRowKey,
  type SortLeafSource,
  type SortingSelectedRow,
  type UserRole,
} from '@matcheck/contracts';
import { sortingRoutes } from '../src/routes/admin/sorting.js';
import { collectRoutes } from './helpers/route-inventory.js';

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

describe('buildSortingCells', () => {
  it('повторяющиеся шапки — обе колонки на месте, порядок сохранён', () => {
    expect(buildSortingCells(['Наименование', 'Наименование'], ['Песок', 'Щебень'])).toEqual([
      { index: 0, column: 'Наименование', value: 'Песок' },
      { index: 1, column: 'Наименование', value: 'Щебень' },
    ]);
  });

  it('пустая шапка и шапка из пробелов — column: null', () => {
    expect(buildSortingCells(['№', '', '  '], ['1', 'x', 'y'])).toEqual([
      { index: 0, column: '№', value: '1' },
      { index: 1, column: null, value: 'x' },
      { index: 2, column: null, value: 'y' },
    ]);
  });

  it('строка длиннее шапки: лишние ячейки — column: null, порядок сохранён', () => {
    const cells = buildSortingCells(['№'], ['1', 'Песок', 'лишняя']);
    expect(cells.map((c) => c.index)).toEqual([0, 1, 2]);
    expect(cells.map((c) => c.column)).toEqual(['№', null, null]);
    expect(cells.map((c) => c.value)).toEqual(['1', 'Песок', 'лишняя']);
  });

  it('шапка длиннее строки не рождает лишних ячеек; пустое значение сохраняется', () => {
    expect(buildSortingCells(['а', 'б', 'в'], ['1', ''])).toEqual([
      { index: 0, column: 'а', value: '1' },
      { index: 1, column: 'б', value: '' },
    ]);
  });
});

function selected(over: Partial<SortingSelectedRow> = {}): SortingSelectedRow {
  return {
    tableIndex: 0,
    rowIndex: 0,
    table: { name: 'Товары', pageIndex: 0 },
    columns: ['№', 'Наименование', 'Наименование', ''],
    row: ['1', 'Арматура', 'А500С', '12', 'лишняя'],
    ...over,
  };
}

describe('buildSortingRequest', () => {
  const metal = cat({
    code: 'metal',
    id: 'metal',
    name: 'Металлопрокат',
    description: 'Сталь и сплавы',
  });
  const rebar = cat({ code: 'rebar', parentId: 'metal', name: 'Арматура', description: 'А500С' });
  const wood = cat({ code: 'wood', name: 'Древесина', sortOrder: 5 });
  const off = cat({ code: 'off', isActive: false });
  const catalogue = [metal, rebar, wood, off];

  it('категории — действующие листья с parent, без родителей-«обёрток» и выключенных', () => {
    const body = buildSortingRequest({
      service: 'openrouter',
      categories: catalogue,
      selection: [selected()],
    });
    expect(body.service).toBe('openrouter');
    expect(body.categories).toEqual([
      {
        code: 'rebar',
        name: 'Арматура',
        description: 'А500С',
        parent: { code: 'metal', name: 'Металлопрокат', description: 'Сталь и сплавы' },
      },
      { code: 'wood', name: 'Древесина', description: null, parent: null },
    ]);
  });

  it('две подкатегории «Прочее» в разных категориях различаются в теле своим parent', () => {
    const wood2 = cat({ code: 'wood2', id: 'wood2', name: 'Древесина', sortOrder: 5 });
    const other1 = cat({ code: 'other_m', parentId: 'metal', name: 'Прочее', sortOrder: 9 });
    const other2 = cat({ code: 'other_w', parentId: 'wood2', name: 'Прочее' });
    const cats = buildSortingCategories([metal, rebar, other1, wood2, other2]);
    const others = cats.filter((c) => c.name === 'Прочее');
    expect(others.map((c) => c.parent?.name)).toEqual(['Металлопрокат', 'Древесина']);
    expect(others.map((c) => c.parent?.code)).toEqual(['metal', 'wood2']);
  });

  it('категории строятся без выбора строк и настроек: buildSortingCategories — часть тела', () => {
    const body = buildSortingRequest({
      service: 'rd',
      categories: catalogue,
      selection: [selected()],
    });
    expect(buildSortingCategories(catalogue)).toEqual(body.categories);
  });

  it('строки: rowKey стабилен, ячейки массивом по порядку, название и лист таблицы', () => {
    const body = buildSortingRequest({
      service: 'rd',
      categories: catalogue,
      selection: [selected({ tableIndex: 2, rowIndex: 7, table: { name: null, pageIndex: null } })],
    });
    expect(body.rows).toHaveLength(1);
    const row = body.rows[0]!;
    expect(row.rowKey).toBe('2:7');
    expect(row.rowKey).toBe(sortingRowKey(2, 7));
    expect(row.table).toEqual({ name: null, pageIndex: null });
    expect(row.cells).toEqual([
      { index: 0, column: '№', value: '1' },
      { index: 1, column: 'Наименование', value: 'Арматура' },
      { index: 2, column: 'Наименование', value: 'А500С' },
      { index: 3, column: null, value: '12' },
      { index: 4, column: null, value: 'лишняя' },
    ]);
  });

  it('rowKey не зависит от содержимого строки и от порядка выбора других строк', () => {
    const one = buildSortingRequest({
      service: 'openrouter',
      categories: catalogue,
      selection: [selected({ tableIndex: 1, rowIndex: 3, row: ['a'] })],
    });
    const two = buildSortingRequest({
      service: 'openrouter',
      categories: catalogue,
      selection: [
        selected({ tableIndex: 0, rowIndex: 0 }),
        selected({ tableIndex: 1, rowIndex: 3, row: ['b'] }),
      ],
    });
    expect(one.rows[0]!.rowKey).toBe('1:3');
    expect(two.rows.map((r) => r.rowKey)).toEqual(['0:0', '1:3']);
  });

  it('порядок строк не меняется (окно передаёт по таблице и строке); повтор строки отбрасывается', () => {
    const body = buildSortingRequest({
      service: 'openrouter',
      categories: catalogue,
      selection: [
        selected({ tableIndex: 1, rowIndex: 0 }),
        selected({ tableIndex: 0, rowIndex: 5 }),
        selected({ tableIndex: 1, rowIndex: 0 }),
      ],
    });
    expect(body.rows.map((r) => r.rowKey)).toEqual(['1:0', '0:5']);
  });

  it('номер листа не целый, отрицательный или не число — null: тело всегда проходит схему', () => {
    for (const pageIndex of [1.5, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const body = buildSortingRequest({
        service: 'openrouter',
        categories: catalogue,
        selection: [selected({ table: { name: 'Т', pageIndex } })],
      });
      expect(body.rows[0]!.table.pageIndex, String(pageIndex)).toBeNull();
      expect(SortingRequestSchema.safeParse(body).success, String(pageIndex)).toBe(true);
    }
    const ok = buildSortingRows([selected({ table: { name: null, pageIndex: 3 } })]);
    expect(ok[0]!.table.pageIndex).toBe(3);
  });

  it('buildSortingRows не зависит от справочника и сервиса — это те же строки, что в теле', () => {
    const selection = [selected({ tableIndex: 1, rowIndex: 2 }), selected()];
    expect(buildSortingRows(selection)).toEqual(
      buildSortingRequest({ service: 'openrouter', categories: [], selection }).rows,
    );
    expect(buildSortingRows([])).toEqual([]);
  });

  it('тело проходит схему; пустой выбор — не проходит (min(1))', () => {
    const ok = buildSortingRequest({
      service: 'openrouter',
      categories: catalogue,
      selection: [selected()],
    });
    expect(SortingRequestSchema.safeParse(ok).success).toBe(true);
    const empty = buildSortingRequest({
      service: 'openrouter',
      categories: catalogue,
      selection: [],
    });
    expect(empty.rows).toEqual([]);
    expect(SortingRequestSchema.safeParse(empty).success).toBe(false);
  });

  it('схема: rowKey только «число:число», повтор rowKey — ошибка, пустые категории допустимы', () => {
    const base = buildSortingRequest({
      service: 'openrouter',
      categories: [],
      selection: [selected({ rowIndex: 0 }), selected({ rowIndex: 1 })],
    });
    const withKeys = (keys: string[]) => ({
      ...base,
      rows: keys.map((rowKey) => ({ ...base.rows[0]!, rowKey })),
    });
    expect(SortingRequestSchema.safeParse(withKeys(['0:0', '0:1'])).success).toBe(true);
    for (const bad of ['', 'a:b', '0', '0:', ':1', '-1:0', '1.5:0', '0:0:0', ' 0:0']) {
      expect(SortingRequestSchema.safeParse(withKeys([bad])).success, bad).toBe(false);
    }
    const dup = SortingRequestSchema.safeParse(withKeys(['0:0', '0:1', '0:0']));
    expect(dup.success).toBe(false);
    expect(!dup.success && dup.error.issues[0]?.path).toEqual(['rows', 2, 'rowKey']);
  });

  it('пустой справочник — тело схему проходит, категорий нет (панель не даёт отправить)', () => {
    const body = buildSortingRequest({
      service: 'openrouter',
      categories: [],
      selection: [selected()],
    });
    expect(body.categories).toEqual([]);
    expect(SortingRequestSchema.safeParse(body).success).toBe(true);
  });
});

// ───────────────────────────── маршрут ─────────────────────────────

describe('POST /api/v1/admin/sorting/run', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    // Роль берём из заголовка; страж — как в plugins/auth.ts: чужая роль → 403.
    // Реальный плагин прав и запрет manager «даже строкой в БД» проверяет
    // sort-categories-permissions.test.ts; здесь — что маршрут вообще закрыт authorize('admin').
    app.decorate('authenticate', (async (req: { user?: { role: UserRole } }) => {
      req.user = { role: 'admin' } as never;
    }) as never);
    app.decorate('authorize', ((...roles: UserRole[]) =>
      async (
        req: { user?: { role: UserRole }; headers: Record<string, unknown> },
        reply: { code: (c: number) => { send: (b: unknown) => void } },
      ) => {
        const role = (req.headers['x-test-role'] as UserRole | undefined) ?? 'admin';
        if (!roles.includes(role)) reply.code(403).send({ error: 'forbidden' });
      }) as never);
    await app.register(sortingRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  const url = '/api/v1/admin/sorting/run';
  const validBody = () =>
    buildSortingRequest({
      service: 'openrouter',
      categories: [cat({ code: 'steel', name: 'Сталь' })],
      selection: [selected({ tableIndex: 1, rowIndex: 4 })],
    });

  it('тело, собранное функцией из выбранных строк, проходит схему маршрута → 501', async () => {
    const res = await app.inject({ method: 'POST', url, payload: validBody() });
    expect(res.statusCode).toBe(501);
    expect(res.json()).toEqual({ error: 'sorting_not_implemented' });
  });

  it('строка без номера листа (RD не прислал) — тоже 501, а не 400', async () => {
    const body = buildSortingRequest({
      service: 'openrouter',
      categories: [cat({ code: 'steel' })],
      selection: [selected({ table: { name: null, pageIndex: null } })],
    });
    const res = await app.inject({ method: 'POST', url, payload: body });
    expect(res.statusCode).toBe(501);
  });

  it.each([
    ['пустые строки', { ...validBody(), rows: [] }],
    ['нет сервиса', { categories: [], rows: validBody().rows }],
    ['неизвестный сервис', { ...validBody(), service: 'gpt' }],
    [
      'ячейка без значения',
      {
        ...validBody(),
        rows: [
          {
            rowKey: '0:0',
            table: { name: null, pageIndex: 0 },
            cells: [{ index: 0, column: null }],
          },
        ],
      },
    ],
    [
      'rowKey не «число:число»',
      {
        ...validBody(),
        rows: [{ ...validBody().rows[0]!, rowKey: 'abc' }],
      },
    ],
    [
      'повторяющийся rowKey',
      {
        ...validBody(),
        rows: [validBody().rows[0]!, validBody().rows[0]!],
      },
    ],
    [
      'ячейки объектом, а не массивом',
      {
        ...validBody(),
        rows: [{ rowKey: '0:0', table: { name: null, pageIndex: 0 }, cells: { a: 'b' } }],
      },
    ],
  ])('невалидное тело (%s) → 400', async (_name, payload) => {
    const res = await app.inject({ method: 'POST', url, payload });
    expect(res.statusCode).toBe(400);
  });

  it('manager → 403', async () => {
    const res = await app.inject({
      method: 'POST',
      url,
      headers: { 'x-test-role': 'manager' },
      payload: validBody(),
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('маршрут sorting/run в настоящей регистрации', () => {
  it('аутентификация обязательна, роль — ровно admin', async () => {
    const route = (await collectRoutes()).find(
      (r) => r.method === 'POST' && r.url === '/api/v1/admin/sorting/run',
    );
    expect(route, 'маршрут не зарегистрирован в server.ts').toBeDefined();
    expect(route!.authenticated).toBe(true);
    expect(route!.roles).toEqual(['admin']);
  }, 30_000);
});
