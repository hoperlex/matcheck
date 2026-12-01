// @vitest-environment jsdom
/**
 * Панель «На сортировку»: превью запроса из выбранных строк и действующих
 * листьев справочника, «Отправить» → 501 «Сортировщик не подключён», «Назад».
 * Подмена — `services/api`: сервер в тестах не нужен.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SortingRequestSchema,
  buildSortingRequest,
  type AppSettings,
  type SortCategory,
} from '@matcheck/contracts';
import type { RdSelectedRow } from './rdResultParse';
import { RESULT_V2, doneRun } from './rdTestFixtures';

vi.setConfig({ testTimeout: 30_000 });

const { apiGet, apiPost } = vi.hoisted(() => ({ apiGet: vi.fn(), apiPost: vi.fn() }));

vi.mock('../../../services/api', () => {
  class ApiError extends Error {
    constructor(
      public status: number,
      public code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return { ApiError, api: { get: apiGet, post: apiPost } };
});

const { RdSortingPanel } = await import('./RdSortingPanel');
const { RdResultTabs } = await import('./RdResultTabs');
const { ApiError } = await import('../../../services/api');

const SETTINGS: AppSettings = {
  updParseMode: 'llm',
  externalService: 'openrouter',
  rdPromptHint: null,
};

let n = 0;
function category(over: Partial<SortCategory> & { code: string }): SortCategory {
  n += 1;
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    parentId: null,
    name: over.code,
    description: null,
    sortOrder: 0,
    isActive: true,
    effectiveActive: over.isActive ?? true,
    createdAt: '2026-11-30T10:00:00.000Z',
    updatedAt: '2026-11-30T10:00:00.000Z',
    updatedBy: null,
    ...over,
  };
}

const METAL = category({ code: 'metal', name: 'Металлопрокат', description: 'Сталь и сплавы' });
const REBAR = category({
  code: 'rebar',
  name: 'Арматура',
  description: 'А500С, А240',
  parentId: METAL.id,
});
const WOOD = category({ code: 'wood', name: 'Древесина', sortOrder: 5 });
const DISABLED = category({ code: 'old', name: 'Старая', isActive: false, sortOrder: 9 });
const CATALOGUE = [METAL, REBAR, WOOD, DISABLED];

const ROWS: RdSelectedRow[] = [
  {
    tableIndex: 0,
    rowIndex: 1,
    table: { name: null, pageIndex: 0 },
    columns: ['№', 'Наименование', 'Наименование', ''],
    row: ['2', 'Песок', 'Мешок', '', 'лишняя ячейка'],
  },
  {
    tableIndex: 1,
    rowIndex: 0,
    table: { name: 'Итого', pageIndex: 1 },
    columns: ['Всего'],
    row: ['100'],
  },
];

interface World {
  settings: AppSettings | Error;
  categories: SortCategory[] | Error;
}
let world: World;

beforeEach(() => {
  world = { settings: SETTINGS, categories: CATALOGUE };
  apiGet.mockReset().mockImplementation(async (url: string) => {
    const value =
      url === '/admin/settings'
        ? world.settings
        : url === '/admin/sort-categories'
          ? world.categories === undefined
            ? undefined
            : world.categories instanceof Error
              ? world.categories
              : { items: world.categories }
          : new Error(`unexpected GET ${url}`);
    if (value instanceof Error) throw value;
    return value;
  });
  apiPost.mockReset();
});

afterEach(() => {
  cleanup();
});

function renderPanel(rows: RdSelectedRow[] = ROWS, onBack: () => void = () => {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <RdSortingPanel rows={rows} onBack={onBack} />
    </QueryClientProvider>,
  );
}

const send = () => screen.getByRole('button', { name: 'Отправить' }) as HTMLButtonElement;

describe('панель «На сортировку» — превью', () => {
  it('сервис из настроек, категории — действующие листья деревом, строки — таблицей', async () => {
    renderPanel();

    expect(await screen.findByText('OpenRouter')).toBeTruthy();
    expect(screen.getByText('Выбрано строк: 2.')).toBeTruthy();

    // категории — из тела запроса: подкатегория под своей категорией (код, название, описание из `parent`);
    // родитель с активной подкатегорией отдельным листом не идёт, выключенная категория — тоже
    expect(await screen.findByText('rebar')).toBeTruthy();
    expect(screen.getByText('Арматура')).toBeTruthy();
    expect(screen.getByText(/А500С, А240/)).toBeTruthy();
    expect(screen.getByText('Металлопрокат')).toBeTruthy();
    expect(screen.getByText(/Сталь и сплавы/)).toBeTruthy();
    const metalLi = screen.getByText('metal').closest('li')!;
    expect(within(metalLi).getByText('rebar')).toBeTruthy(); // подкатегория вложена в группу
    expect(screen.getByText('wood')).toBeTruthy();
    expect(screen.queryByText('old')).toBeNull();
    expect(screen.getByText('Категории (2)')).toBeTruthy();

    // строки: таблица, лист, ячейки по порядку (пустая шапка и лишняя ячейка — «(без шапки) №k»)
    const body = document.querySelector('.ant-table-tbody') as HTMLElement;
    const trs = body.querySelectorAll('tr');
    expect(trs).toHaveLength(2);
    expect(within(trs[0]! as HTMLElement).getByText('Таблица 1: без названия')).toBeTruthy();
    expect(within(trs[0]! as HTMLElement).getByText('строка 2')).toBeTruthy();
    expect(trs[0]!.textContent).toContain('Песок');
    expect(trs[0]!.textContent).toContain('(без шапки) №4: —');
    expect(trs[0]!.textContent).toContain('(без шапки) №5: лишняя ячейка');
    expect(within(trs[1]! as HTMLElement).getByText('Таблица 2: Итого')).toBeTruthy();
    const head = Array.from(document.querySelectorAll('.ant-table-thead th')).map(
      (th) => th.textContent,
    );
    expect(head).toEqual(['Таблица', 'Лист', 'Ячейки']);
    expect(trs[1]!.textContent).toContain('Всего: 100');

    await waitFor(() => expect(send().disabled).toBe(false));
  });

  it('«Назад» вызывает onBack', async () => {
    const onBack = vi.fn();
    renderPanel(ROWS, onBack);
    fireEvent.click(screen.getByRole('button', { name: 'Назад' }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('справочник пуст — подсказка, «Отправить» недоступна', async () => {
    world.categories = [];
    renderPanel();
    expect(await screen.findByText('Нет действующих категорий: заполните справочник')).toBeTruthy();
    expect(send().disabled).toBe(true);
    fireEvent.click(send());
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('все категории выключены — то же, что пустой справочник', async () => {
    world.categories = [category({ code: 'a', isActive: false })];
    renderPanel();
    expect(await screen.findByText('Нет действующих категорий: заполните справочник')).toBeTruthy();
    expect(send().disabled).toBe(true);
  });

  it('справочник не загрузился — ошибка, «Отправить» недоступна', async () => {
    world.categories = new Error('boom');
    renderPanel();
    expect(await screen.findByText('Не удалось загрузить справочник категорий')).toBeTruthy();
    expect(send().disabled).toBe(true);
    // строки от справочника не зависят
    expect(screen.getByText('Строки (2)')).toBeTruthy();
    expect(document.querySelectorAll('tr.ant-table-row')).toHaveLength(2);
  });

  it('настройки не загрузились — сервис не угадываем, «Отправить» недоступна', async () => {
    world.settings = new Error('boom');
    renderPanel();
    expect(await screen.findByText('Не удалось получить настройки внешнего сервиса')).toBeTruthy();
    await screen.findByText('rebar');
    expect(send().disabled).toBe(true);
    // строки от настроек не зависят
    expect(screen.getByText('Строки (2)')).toBeTruthy();
    expect(document.querySelectorAll('tr.ant-table-row')).toHaveLength(2);
  });

  it('строки видны, пока настройки и справочник ещё грузятся', async () => {
    apiGet.mockImplementation(() => new Promise(() => {}));
    renderPanel();
    expect(screen.getByText('Строки (2)')).toBeTruthy();
    expect(document.querySelectorAll('tr.ant-table-row')).toHaveLength(2);
    expect(send().disabled).toBe(true);
  });
});

describe('панель «На сортировку» — «Отправить»', () => {
  it('шлёт тело из общей функции на /admin/sorting/run; 501 → «Сортировщик не подключён»', async () => {
    apiPost.mockRejectedValue(new ApiError(501, 'sorting_not_implemented', 'HTTP 501'));
    renderPanel();
    await screen.findByText('rebar');
    await waitFor(() => expect(send().disabled).toBe(false));

    fireEvent.click(send());

    expect(await screen.findByText('Сортировщик не подключён')).toBeTruthy();
    expect(apiPost).toHaveBeenCalledTimes(1);
    const [url, body] = apiPost.mock.calls[0]!;
    expect(url).toBe('/admin/sorting/run');
    // то же тело, что собирает общая функция, и оно проходит схему маршрута
    expect(body).toEqual(
      buildSortingRequest({ service: 'openrouter', categories: CATALOGUE, selection: ROWS }),
    );
    expect(SortingRequestSchema.safeParse(body).success).toBe(true);
    expect(body.rows.map((r: { rowKey: string }) => r.rowKey)).toEqual(['0:1', '1:0']);
    expect(body.categories.map((c: { code: string }) => c.code)).toEqual(['rebar', 'wood']);
    // контекст родителя уходит в теле, а не только в превью
    expect(body.categories[0].parent).toEqual({
      code: 'metal',
      name: 'Металлопрокат',
      description: 'Сталь и сплавы',
    });
    // панель остаётся на месте: можно вернуться
    expect(screen.getByRole('button', { name: 'Назад' })).toBeTruthy();
  });

  it('другая ошибка — не «не подключён», а текст ошибки', async () => {
    apiPost.mockRejectedValue(new ApiError(500, 'internal', 'Сервер упал'));
    renderPanel();
    await screen.findByText('rebar');
    await waitFor(() => expect(send().disabled).toBe(false));
    fireEvent.click(send());
    expect(await screen.findByText('Не удалось отправить на сортировку')).toBeTruthy();
    expect(screen.getByText('Сервер упал')).toBeTruthy();
    expect(screen.queryByText('Сортировщик не подключён')).toBeNull();
  });
});

describe('панель в окне результата RD', () => {
  it('«На сортировку (N)» → панель с выбранными строками → «Назад» → таблицы с сохранённым выбором', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <RdResultTabs run={doneRun()} resultRaw={JSON.stringify(RESULT_V2)} />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole('tab', { name: 'Таблицы' }));
    await screen.findByText(/Таблица 1: без названия/);

    const sort = () => screen.getByRole('button', { name: /На сортировку/ }) as HTMLButtonElement;
    const panel = document.querySelector<HTMLElement>('.ant-tabs-tabpane-active')!;
    const tables = panel.querySelectorAll<HTMLElement>('.ant-table-wrapper');
    fireEvent.click(tables[0]!.querySelector<HTMLInputElement>('.ant-table-thead input')!);
    fireEvent.click(tables[1]!.querySelector<HTMLInputElement>('.ant-table-tbody input')!);
    expect(sort().textContent).toBe('На сортировку (3)');

    fireEvent.click(sort());
    expect(await screen.findByText('Выбрано строк: 3.')).toBeTruthy();
    expect(await screen.findByText('rebar')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /На сортировку/ })).toBeNull();
    // три выбранные строки — в превью, с номерами таблицы и строки
    const active = document.querySelector<HTMLElement>('.ant-tabs-tabpane-active')!;
    const previewRows = Array.from(active.querySelectorAll('tr.ant-table-row'));
    expect(previewRows).toHaveLength(3);
    expect(previewRows.map((tr) => tr.querySelector('td')?.textContent)).toEqual([
      'Таблица 1: без названиястрока 1',
      'Таблица 1: без названиястрока 2',
      'Таблица 2: Итогострока 1',
    ]);

    fireEvent.click(screen.getByRole('button', { name: 'Назад' }));
    expect(await screen.findByText(/Таблица 1: без названия/)).toBeTruthy();
    expect(sort().textContent).toBe('На сортировку (3)');
  });
});
