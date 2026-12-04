// @vitest-environment jsdom
/**
 * «Администрирование → Категории материалов».
 *
 * Дерево: категории раскрыты в подкатегории; подкатегория выключенной категории
 * несёт серый тег «выключена вместе с категорией». Окно создания подкатегории
 * шлёт parentId; код задаётся только при создании; правка шлёт только изменённое;
 * «поднять в категории» — parentId: null; ошибки сервера — текстом в окне.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiGet = vi.fn();
const apiPost = vi.fn();
const apiPatch = vi.fn();

vi.mock('../../services/api', () => {
  class ApiError extends Error {
    constructor(
      public status: number,
      public code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return { ApiError, api: { get: apiGet, post: apiPost, patch: apiPatch, delete: vi.fn() } };
});

const { default: SortCategories } = await import('./SortCategories');
const { ApiError } = await import('../../services/api');

const stamp = {
  description: null,
  sortOrder: 0,
  isActive: true,
  effectiveActive: true,
  createdAt: '2026-11-30T08:00:00.000Z',
  updatedAt: '2026-11-30T08:00:00.000Z',
  updatedBy: null,
};
const STEEL = {
  ...stamp,
  id: '11111111-1111-4111-8111-111111111111',
  parentId: null,
  code: 'steel',
  name: 'Сталь',
  description: 'Металлопрокат',
  sortOrder: 1,
};
const REBAR = {
  ...stamp,
  id: '22222222-2222-4222-8222-222222222222',
  parentId: STEEL.id,
  code: 'rebar',
  name: 'Арматура',
};
const WOOD = {
  ...stamp,
  id: '33333333-3333-4333-8333-333333333333',
  parentId: null,
  code: 'wood',
  name: 'Дерево',
  sortOrder: 2,
  isActive: false,
  effectiveActive: false,
};
const BOARD = {
  ...stamp,
  id: '44444444-4444-4444-8444-444444444444',
  parentId: WOOD.id,
  code: 'board',
  name: 'Доска',
  effectiveActive: false,
};
// Категория без подкатегорий: её можно сделать подкатегорией другой категории.
const GLASS = {
  ...stamp,
  id: '55555555-5555-4555-8555-555555555555',
  parentId: null,
  code: 'glass',
  name: 'Стекло',
  sortOrder: 3,
};
const ALL = [STEEL, REBAR, WOOD, BOARD, GLASS];

let client: QueryClient;

beforeEach(() => {
  apiGet.mockReset().mockImplementation(async (url: string) => {
    if (url === '/admin/sort-categories') return { items: ALL };
    throw new Error(`unexpected GET ${url}`);
  });
  apiPost.mockReset().mockResolvedValue(STEEL);
  apiPatch.mockReset().mockResolvedValue(STEEL);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => cleanup());

function renderPage() {
  return render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <SortCategories />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

const rowOf = (text: string) => screen.getByText(text).closest<HTMLElement>('tr')!;
/** Переключатель «Показывать отключённые»: по умолчанию выключен. */
const showDisabled = () =>
  fireEvent.click(screen.getByRole('switch', { name: 'Показывать отключённые' }));

describe('дерево', () => {
  it('категории и подкатегории — в одной таблице, подкатегории раскрыты; колонки по брифу', async () => {
    renderPage();
    await screen.findByText('Сталь');
    showDisabled();
    for (const t of ['Сталь', 'Арматура', 'Дерево', 'Доска'])
      expect(screen.getByText(t)).toBeTruthy();
    const head = document.querySelector('.ant-table-thead')!;
    for (const t of ['Код', 'Название', 'Описание', 'Порядок', 'Состояние']) {
      expect(within(head as HTMLElement).getByText(t)).toBeTruthy();
    }
    expect(within(rowOf('Сталь')).getByText('Металлопрокат')).toBeTruthy();
    // Подкатегория идёт сразу за своей категорией и вложена глубже.
    const rows = Array.from(document.querySelectorAll('tbody tr.ant-table-row'));
    const names = rows.map((r) => r.textContent ?? '');
    expect(names[0]).toContain('Сталь');
    expect(names[1]).toContain('Арматура');
    expect(rows[1]!.className).toContain('ant-table-row-level-1');
  });

  it('подкатегория выключенной категории — серый тег «выключена вместе с категорией»', async () => {
    renderPage();
    await screen.findByText('Сталь');
    showDisabled();
    await screen.findByText('Доска');
    expect(within(rowOf('Доска')).getByText('выключена вместе с категорией')).toBeTruthy();
    expect(within(rowOf('Дерево')).getByText('Отключена')).toBeTruthy();
    expect(within(rowOf('Арматура')).queryByText('выключена вместе с категорией')).toBeNull();
    expect(within(rowOf('Арматура')).getByText('Активна')).toBeTruthy();
  });

  it('кнопки: у категории есть «Добавить подкатегорию», у подкатегории нет; включить/отключить по состоянию', async () => {
    renderPage();
    await screen.findByText('Сталь');
    showDisabled();
    expect(
      within(rowOf('Сталь')).getByRole('button', { name: 'Добавить подкатегорию' }),
    ).toBeTruthy();
    expect(
      within(rowOf('Арматура')).queryByRole('button', { name: 'Добавить подкатегорию' }),
    ).toBeNull();
    expect(within(rowOf('Сталь')).getByRole('button', { name: 'Отключить' })).toBeTruthy();
    expect(within(rowOf('Дерево')).getByRole('button', { name: 'Включить' })).toBeTruthy();
  });

  it('«Отключить» и «Включить» шлют isActive', async () => {
    renderPage();
    await screen.findByText('Сталь');
    showDisabled();
    fireEvent.click(within(rowOf('Сталь')).getByRole('button', { name: 'Отключить' }));
    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith(`/admin/sort-categories/${STEEL.id}`, {
        isActive: false,
      }),
    );
    fireEvent.click(within(rowOf('Дерево')).getByRole('button', { name: 'Включить' }));
    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith(`/admin/sort-categories/${WOOD.id}`, {
        isActive: true,
      }),
    );
  });
});

describe('отключённые и шапка', () => {
  it('по умолчанию отключённые скрыты (вместе с выключенной категорией); переключатель их показывает', async () => {
    renderPage();
    await screen.findByText('Сталь');
    expect(screen.queryByText('Дерево')).toBeNull();
    expect(screen.queryByText('Доска')).toBeNull();
    expect(screen.getByText('Стекло')).toBeTruthy();
    showDisabled();
    expect(await screen.findByText('Дерево')).toBeTruthy();
    expect(screen.getByText('Доска')).toBeTruthy();
  });

  it('заголовок «Категории материалов» и число действующих вариантов: арматура и стекло', async () => {
    renderPage();
    await screen.findByText('Сталь');
    expect(screen.getByText('Категории материалов')).toBeTruthy();
    expect(screen.queryByText('Категории сортировки')).toBeNull();
    // Сталь — с подкатегорией, не вариант; Дерево выключено; Доска выключена вместе с ним.
    expect(screen.getByText('Действующих вариантов: 2')).toBeTruthy();
  });

  it('колонки с UID в таблице нет', async () => {
    renderPage();
    await screen.findByText('Сталь');
    expect(screen.queryByText(/uid/i)).toBeNull();
    expect(screen.queryByText(/external/i)).toBeNull();
  });
});

describe('создание', () => {
  it('«Добавить подкатегорию» — окно с категорией; в запросе parentId', async () => {
    renderPage();
    await screen.findByText('Сталь');
    fireEvent.click(within(rowOf('Сталь')).getByRole('button', { name: 'Добавить подкатегорию' }));
    const dialog = await screen.findByRole('dialog', { name: 'Новая подкатегория: Сталь' });
    fireEvent.change(within(dialog).getByLabelText('Код'), { target: { value: 'sheet' } });
    fireEvent.change(within(dialog).getByLabelText('Название'), {
      target: { value: 'Листовой прокат' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith('/admin/sort-categories', {
        parentId: STEEL.id,
        code: 'sheet',
        name: 'Листовой прокат',
        description: null,
        sortOrder: 0,
        isActive: true,
      }),
    );
  });

  it('«Добавить категорию» — без parentId', async () => {
    renderPage();
    await screen.findByText('Сталь');
    fireEvent.click(screen.getByRole('button', { name: 'Добавить категорию' }));
    const dialog = await screen.findByRole('dialog', { name: 'Новая категория' });
    fireEvent.change(within(dialog).getByLabelText('Код'), { target: { value: 'glass' } });
    fireEvent.change(within(dialog).getByLabelText('Название'), { target: { value: 'Стекло' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    const body = apiPost.mock.calls[0]![1] as Record<string, unknown>;
    expect(body).toMatchObject({ code: 'glass', name: 'Стекло' });
    expect('parentId' in body).toBe(false);
  });

  it('неверный код не уходит на сервер — подсказка у поля', async () => {
    renderPage();
    await screen.findByText('Сталь');
    fireEvent.click(screen.getByRole('button', { name: 'Добавить категорию' }));
    const dialog = await screen.findByRole('dialog', { name: 'Новая категория' });
    fireEvent.change(within(dialog).getByLabelText('Код'), { target: { value: 'Плохой-Код' } });
    fireEvent.change(within(dialog).getByLabelText('Название'), { target: { value: 'Что-то' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(await within(dialog).findByText(/Только строчные латинские буквы/)).toBeTruthy();
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('409 «код занят» — понятным текстом в окне, окно остаётся', async () => {
    apiPost.mockRejectedValue(new ApiError(409, 'sort_category_code_taken', 'Conflict'));
    renderPage();
    await screen.findByText('Сталь');
    fireEvent.click(screen.getByRole('button', { name: 'Добавить категорию' }));
    const dialog = await screen.findByRole('dialog', { name: 'Новая категория' });
    fireEvent.change(within(dialog).getByLabelText('Код'), { target: { value: 'steel' } });
    fireEvent.change(within(dialog).getByLabelText('Название'), { target: { value: 'Дубль' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(await within(dialog).findByText('Такой код уже занят — выберите другой.')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Новая категория' })).toBeTruthy();
  });
});

describe('правка', () => {
  it('код не редактируется; шлётся только изменённое', async () => {
    renderPage();
    await screen.findByText('Сталь');
    fireEvent.click(within(rowOf('Сталь')).getByRole('button', { name: 'Изменить' }));
    const dialog = await screen.findByRole('dialog', { name: 'Изменить категорию' });
    expect(within(dialog).queryByLabelText('Код')).toBeNull();
    expect(within(dialog).getByText('steel')).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('Название'), {
      target: { value: 'Сталь и чугун' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith(`/admin/sort-categories/${STEEL.id}`, {
        name: 'Сталь и чугун',
      }),
    );
  });

  it('без изменений запрос не уходит, окно закрывается', async () => {
    renderPage();
    await screen.findByText('Сталь');
    fireEvent.click(within(rowOf('Сталь')).getByRole('button', { name: 'Изменить' }));
    const dialog = await screen.findByRole('dialog', { name: 'Изменить категорию' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(apiPatch).not.toHaveBeenCalled();
  });

  it('подкатегория: выбор категории — только верхнего уровня; перенос шлёт parentId', async () => {
    renderPage();
    await screen.findByText('Арматура');
    fireEvent.click(within(rowOf('Арматура')).getByRole('button', { name: 'Изменить' }));
    const dialog = await screen.findByRole('dialog', { name: 'Изменить подкатегорию' });
    fireEvent.mouseDown(within(dialog).getByRole('combobox', { name: 'Категория' }));
    // Подкатегорий среди вариантов нет.
    expect(screen.queryByTitle('Доска')).toBeNull();
    expect(screen.queryByTitle('Арматура')).toBeNull();
    fireEvent.click(await screen.findByTitle('Дерево'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith(`/admin/sort-categories/${REBAR.id}`, {
        parentId: WOOD.id,
      }),
    );
  });

  it('«Сделать категорией» — parentId: null', async () => {
    renderPage();
    await screen.findByText('Арматура');
    fireEvent.click(within(rowOf('Арматура')).getByRole('button', { name: 'Изменить' }));
    const dialog = await screen.findByRole('dialog', { name: 'Изменить подкатегорию' });
    fireEvent.mouseDown(within(dialog).getByRole('combobox', { name: 'Категория' }));
    fireEvent.click(await screen.findByTitle('Сделать категорией (верхний уровень)'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith(`/admin/sort-categories/${REBAR.id}`, {
        parentId: null,
      }),
    );
  });

  it('категория без подкатегорий: выбор родителя доступен — «в подкатегории» шлёт parentId', async () => {
    renderPage();
    await screen.findByText('Стекло');
    fireEvent.click(within(rowOf('Стекло')).getByRole('button', { name: 'Изменить' }));
    const dialog = await screen.findByRole('dialog', { name: 'Изменить категорию' });
    const select = within(dialog).getByRole('combobox', { name: 'Категория' });
    expect(dialog.querySelector('.ant-select-disabled')).toBeNull();
    expect(within(dialog).queryByText(/У категории есть подкатегории/)).toBeNull();
    fireEvent.mouseDown(select);
    // Варианты: верхний уровень (текущий) и другие категории; себя и подкатегорий нет.
    expect((await screen.findAllByTitle('Верхний уровень (категория)')).length).toBeGreaterThan(0);
    expect(screen.getByTitle('Сталь')).toBeTruthy();
    expect(screen.getByTitle('Дерево')).toBeTruthy();
    expect(screen.queryByTitle('Стекло')).toBeNull();
    expect(screen.queryByTitle('Арматура')).toBeNull();
    expect(screen.queryByTitle('Доска')).toBeNull();
    fireEvent.click(screen.getByTitle('Сталь'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith(`/admin/sort-categories/${GLASS.id}`, {
        parentId: STEEL.id,
      }),
    );
  });

  it('категория без подкатегорий, родителя не меняли: parentId в запрос не попадает', async () => {
    renderPage();
    await screen.findByText('Стекло');
    fireEvent.click(within(rowOf('Стекло')).getByRole('button', { name: 'Изменить' }));
    const dialog = await screen.findByRole('dialog', { name: 'Изменить категорию' });
    fireEvent.change(within(dialog).getByLabelText('Порядок'), { target: { value: '7' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith(`/admin/sort-categories/${GLASS.id}`, {
        sortOrder: 7,
      }),
    );
  });

  it('категория с подкатегориями: выбор родителя выключен, подсказка', async () => {
    renderPage();
    await screen.findByText('Сталь');
    fireEvent.click(within(rowOf('Сталь')).getByRole('button', { name: 'Изменить' }));
    const dialog = await screen.findByRole('dialog', { name: 'Изменить категорию' });
    expect(within(dialog).getByRole('combobox', { name: 'Категория' })).toBeTruthy();
    expect(dialog.querySelector('.ant-select-disabled')).not.toBeNull();
    expect(within(dialog).getByText(/У категории есть подкатегории/)).toBeTruthy();
    // Остальные поля правятся как обычно; parentId в запрос не уходит.
    fireEvent.change(within(dialog).getByLabelText('Порядок'), { target: { value: '7' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith(`/admin/sort-categories/${STEEL.id}`, {
        sortOrder: 7,
      }),
    );
  });

  it('422 has_children при переносе: подкатегорию успели добавить в другом окне — текст в окне', async () => {
    // Список в окне устарел: у «Стекла» уже есть подкатегория, а окно этого не знает.
    apiPatch.mockRejectedValue(new ApiError(422, 'has_children', 'x'));
    renderPage();
    await screen.findByText('Стекло');
    fireEvent.click(within(rowOf('Стекло')).getByRole('button', { name: 'Изменить' }));
    const dialog = await screen.findByRole('dialog', { name: 'Изменить категорию' });
    fireEvent.mouseDown(within(dialog).getByRole('combobox', { name: 'Категория' }));
    fireEvent.click(await screen.findByTitle('Сталь'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(
      await within(dialog).findByText(
        'У категории есть подкатегории: сначала перенесите их в другую категорию.',
      ),
    ).toBeTruthy();
    // Окно остаётся открытым, список перечитан.
    expect(screen.getByRole('dialog', { name: 'Изменить категорию' })).toBeTruthy();
    await waitFor(() => expect(apiGet.mock.calls.length).toBeGreaterThan(1));
  });

  it('404: запись пропала — текст в окне и список перечитывается', async () => {
    apiPatch.mockRejectedValue(new ApiError(404, 'sort_category_not_found', 'x'));
    renderPage();
    await screen.findByText('Сталь');
    fireEvent.click(within(rowOf('Сталь')).getByRole('button', { name: 'Изменить' }));
    const dialog = await screen.findByRole('dialog', { name: 'Изменить категорию' });
    fireEvent.change(within(dialog).getByLabelText('Название'), { target: { value: 'Сталь 2' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(await within(dialog).findByText('Запись не найдена — обновите страницу.')).toBeTruthy();
    await waitFor(() => expect(apiGet.mock.calls.length).toBeGreaterThan(1));
  });
});
