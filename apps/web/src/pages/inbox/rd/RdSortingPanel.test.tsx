// @vitest-environment jsdom
/**
 * Сортировка позиций в окне RD: панель «На сортировку» (число позиций, «Назад», «Сортировать» →
 * `POST /sorting/run` с `{ rows }`, результат прямо в панели) и кнопки вкладки «Документ»
 * («Сортировать строки» — все позиции сразу, «На сортировку (N)» — отмеченные; обе — только
 * при `sortingEnabled` и только у admin: у manager окно RD есть, а сортировки в нём нет).
 * Подмена — `services/api`: сервер в тестах не нужен. Сама панель роль не проверяет — вход в неё
 * закрыт во вкладке «Документ»; не-admin роль в тестах панели нужна, чтобы проверить, что
 * `debug` не запрашивается.
 */
import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SORTING_MAX_ROWS,
  SortingRunRequestSchema,
  type AppSettings,
  type SortingInputRow,
} from '@matcheck/contracts';
import {
  SORTING_DEBUG,
  sortingClassification,
} from '../../../components/sorting/sortingTestFixtures';
import { itemsToSortingRows, parseDocumentResult } from './rdResultParse';
import { DOC_RESULT, attempt, doneRun, resultResponse } from './rdTestFixtures';

vi.setConfig({ testTimeout: 30_000 });
configure({ asyncUtilTimeout: 8_000 });

const { apiGet, apiPost, state } = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  state: { role: 'observer' },
}));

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

vi.mock('../../../stores/auth', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { id: 'u1', role: state.role } }),
}));

const { RdSortingPanel } = await import('./RdSortingPanel');
const { RdResultTabs } = await import('./RdResultTabs');
const { ApiError } = await import('../../../services/api');

const SETTINGS: AppSettings = {
  updParseMode: 'llm',
  externalService: 'openrouter',
  rdOrModel: null,
  rdOrModelDefault: 'google/gemini-3-flash-preview',
  sortingEnabled: true,
  sortingDecisionModel: 'perplexity/pplx-decider-v1.2',
  sortingCategoryFloor: 0.02,
  sortingCategoryThreshold: 0.6,
  sortingSubcategoryFloor: 0.02,
  sortingSubcategoryThreshold: 0.6,
  sortingConcurrency: 2,
  autoUpdEnabled: false,
  autoUpdSince: null,
};

/** Две позиции из ответа модели: наименование и единица, ключи — номер позиции в ответе. */
const ROWS: SortingInputRow[] = itemsToSortingRows(
  parseDocumentResult(DOC_RESULT)!.items!,
  [0, 1],
  1,
);

let settings: AppSettings;

beforeEach(() => {
  state.role = 'observer';
  settings = SETTINGS;
  apiGet.mockReset().mockImplementation(async (url: string) => {
    if (url === '/admin/settings') return settings;
    throw new Error(`unexpected GET ${url}`);
  });
  apiPost.mockReset().mockResolvedValue({ classification: sortingClassification() });
});

afterEach(() => {
  cleanup();
});

function renderPanel(
  props: Partial<{ rows: SortingInputRow[]; scope: 'all' | 'selected'; onBack: () => void }> = {},
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <RdSortingPanel
        rows={props.rows ?? ROWS}
        scope={props.scope ?? 'selected'}
        onBack={props.onBack ?? (() => {})}
      />
    </QueryClientProvider>,
  );
}

const sortButton = () =>
  screen.getByRole('button', { name: /^Сортировать( заново)?$/ }) as HTMLButtonElement;

describe('панель «На сортировку»', () => {
  it('число позиций, «Назад», «Сортировать»; запрос — только по нажатию', async () => {
    renderPanel();
    expect(screen.getByText('Выбрано позиций: 2.')).toBeTruthy();
    expect(sortButton().disabled).toBe(false);
    await new Promise((r) => setTimeout(r, 30));
    expect(apiPost).not.toHaveBeenCalled();
    // ни превью справочника, ни «не подключён» больше нет
    expect(screen.queryByText(/Превью запроса/)).toBeNull();
    expect(screen.queryByText(/не подключён/)).toBeNull();
  });

  it('«Сортировать» → POST /sorting/run с { rows }; результат — в панели (JSON и таблица)', async () => {
    renderPanel();
    fireEvent.click(sortButton());

    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    const [url, body, opts] = apiPost.mock.calls[0]!;
    expect(url).toBe('/sorting/run');
    expect(body).toEqual({
      rows: [
        { rowKey: 'rd:1:0', name: 'Цемент М500', unit: 'меш' },
        { rowKey: 'rd:1:1', name: 'Песок', unit: 'шт' },
      ],
    });
    expect(SortingRunRequestSchema.safeParse(body).success).toBe(true);
    expect(opts).toEqual({ timeoutMs: 300_000 });

    expect(await screen.findByLabelText('JSON ответа сортировки')).toBeTruthy();
    expect(screen.getByText('Бетон В25 П4 F150 W6')).toBeTruthy();
    // у не-admin вкладок нет
    expect(screen.queryByRole('tab', { name: 'Отладка' })).toBeNull();
    // можно отсортировать заново и вернуться
    expect(sortButton().textContent).toBe('Сортировать заново');
    expect(screen.getByRole('button', { name: 'Назад' })).toBeTruthy();
  });

  it('admin: запрос с debug=1, у результата вкладка «Отладка»', async () => {
    state.role = 'admin';
    apiPost.mockResolvedValue({ classification: sortingClassification({ debug: SORTING_DEBUG }) });
    renderPanel();
    fireEvent.click(sortButton());
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    expect(apiPost.mock.calls[0]![0]).toBe('/sorting/run?debug=1');
    expect(await screen.findByRole('tab', { name: 'Отладка' })).toBeTruthy();
  });

  it('ошибка сервера — его сообщение; повторного запроса без нажатия нет', async () => {
    apiPost.mockRejectedValue(
      new ApiError(409, 'sorting_disabled', 'Сортировка строк выключена в «Настройках»'),
    );
    renderPanel();
    fireEvent.click(sortButton());
    expect(await screen.findByText('Не удалось отсортировать строки')).toBeTruthy();
    expect(screen.getByText('Сортировка строк выключена в «Настройках»')).toBeTruthy();
    await new Promise((r) => setTimeout(r, 50));
    expect(apiPost).toHaveBeenCalledTimes(1);
  });

  it('«Все позиции» (scope=all): сортировка сразу, ровно один запрос', async () => {
    renderPanel({ scope: 'all' });
    expect(screen.getByText('Все позиции документа: 2.')).toBeTruthy();
    expect(await screen.findByLabelText('JSON ответа сортировки')).toBeTruthy();
    await new Promise((r) => setTimeout(r, 50));
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(apiPost.mock.calls[0]![1]).toEqual({ rows: ROWS });
  });

  it(`больше ${SORTING_MAX_ROWS} позиций — предупреждение, сортировки нет`, async () => {
    const many = Array.from({ length: SORTING_MAX_ROWS + 1 }, (_, i) => ({
      rowKey: `rd:1:${i}`,
      name: `Позиция ${i}`,
      unit: null,
    }));
    renderPanel({ rows: many, scope: 'all' });
    expect(screen.getByText(`За один раз — не больше ${SORTING_MAX_ROWS} позиций`)).toBeTruthy();
    expect(sortButton().disabled).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('«Назад» вызывает onBack', () => {
    const onBack = vi.fn();
    renderPanel({ onBack });
    fireEvent.click(screen.getByRole('button', { name: 'Назад' }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});

describe('вкладка «Документ» окна RD', () => {
  beforeEach(() => {
    state.role = 'admin';
  });

  function renderTabs() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const run = doneRun({ extractions: [attempt(1)] });
    render(
      <QueryClientProvider client={client}>
        <RdResultTabs
          run={run}
          result={resultResponse([], [{ attemptNo: 1, responseRaw: JSON.stringify(DOC_RESULT) }])}
        />
      </QueryClientProvider>,
    );
  }
  const active = () => document.querySelector<HTMLElement>('.ant-tabs-tabpane-active')!;

  it('«Сортировать строки» — все позиции разом, результат в панели', async () => {
    renderTabs();
    fireEvent.click(await screen.findByRole('tab', { name: 'Документ' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Сортировать строки' }));

    expect(await screen.findByText('Все позиции документа: 2.')).toBeTruthy();
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    expect(apiPost.mock.calls[0]![1]).toEqual({ rows: ROWS });
    expect(await screen.findByLabelText('JSON ответа сортировки')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Сортировать строки' })).toBeNull();
  });

  it('«На сортировку (N)» → панель с отмеченными → «Сортировать» → «Назад» — выбор сохранён', async () => {
    renderTabs();
    fireEvent.click(await screen.findByRole('tab', { name: 'Документ' }));
    await screen.findByText('Цемент М500');

    const toPanel = () =>
      screen.getByRole('button', { name: /На сортировку/ }) as HTMLButtonElement;
    await waitFor(() => expect(toPanel().disabled).toBe(true));
    // отметили только вторую позицию; строки данных — `tr[data-row-key]`: в tbody есть ещё
    // скрытая строка замера колонок (scroll.x), и в ней тоже есть чекбокс
    const rowChecks = active().querySelectorAll<HTMLInputElement>(
      'tr[data-row-key] input[type=checkbox]',
    );
    fireEvent.click(rowChecks[1]!);
    expect(toPanel().textContent).toBe('На сортировку (1)');

    fireEvent.click(toPanel());
    expect(await screen.findByText('Выбрано позиций: 1.')).toBeTruthy();
    expect(apiPost).not.toHaveBeenCalled();
    fireEvent.click(sortButton());
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    expect(apiPost.mock.calls[0]![1]).toEqual({
      rows: [{ rowKey: 'rd:1:1', name: 'Песок', unit: 'шт' }],
    });
    expect(await screen.findByLabelText('JSON ответа сортировки')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Назад' }));
    expect(await screen.findByText('Цемент М500')).toBeTruthy();
    expect(toPanel().textContent).toBe('На сортировку (1)');
  });

  it.each(['manager', 'monitor', 'observer'])(
    '%s: окно RD есть, а кнопок сортировки и отметок нет — и настройки не запрашиваются',
    async (role) => {
      state.role = role;
      renderTabs();
      fireEvent.click(await screen.findByRole('tab', { name: 'Документ' }));
      await screen.findByText('Цемент М500');
      await new Promise((r) => setTimeout(r, 50));
      expect(screen.queryByRole('button', { name: 'Сортировать строки' })).toBeNull();
      expect(screen.queryByRole('button', { name: /На сортировку/ })).toBeNull();
      expect(active().querySelector('input[type=checkbox]')).toBeNull();
      expect(apiGet).not.toHaveBeenCalledWith('/admin/settings');
      expect(apiPost).not.toHaveBeenCalled();
    },
  );

  it('сортировка выключена в настройках — кнопок и отметок нет', async () => {
    settings = { ...SETTINGS, sortingEnabled: false };
    renderTabs();
    fireEvent.click(await screen.findByRole('tab', { name: 'Документ' }));
    await screen.findByText('Цемент М500');
    await waitFor(() => expect(apiGet).toHaveBeenCalledWith('/admin/settings'));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('button', { name: 'Сортировать строки' })).toBeNull();
    expect(screen.queryByRole('button', { name: /На сортировку/ })).toBeNull();
    expect(active().querySelector('input[type=checkbox]')).toBeNull();
  });
});
