// @vitest-environment jsdom
/**
 * «Группы (бета)» в подвале карточки документа: видна admin и manager на уже распознанном
 * документе с позициями и только при `sortingEnabled`; нет у inspector_kpp (и запроса
 * настроек у него нет). Нажатие — `POST /sorting/run` с `target: source_document` (у admin —
 * `?debug=1`), окно «Группы (бета)» с результатом; ошибка — `message` сервера. Закрытие —
 * результат сброшен, фокус возвращён обёртке карточки (ESC внешнего окна).
 */
import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PageAction, PageId } from '@matcheck/contracts';
import type { ReactElement } from 'react';
import { SORTING_DEBUG, sortingClassification } from '../../components/sorting/sortingTestFixtures';

vi.setConfig({ testTimeout: 30_000 });
configure({ asyncUtilTimeout: 8_000 });

const DOC = '11111111-1111-1111-1111-111111111111';

function makeDetail(status: string, items: unknown[] = [ITEM]) {
  return {
    id: DOC,
    kind: 'upd',
    direction: 'inbound',
    status,
    origin: 'manual_pdf',
    docNumber: '848',
    docDate: '2026-08-18',
    expectedDate: null,
    totalSum: '100.00',
    vatSum: '20.00',
    supplierName: 'ООО «Поставщик»',
    items,
    attachments: [],
    extraFiles: [],
    validation: null,
  };
}
const ITEM = {
  id: 'i1',
  lineNo: 1,
  nameRaw: 'Бетон В25 П4 F150 W6',
  qty: '10',
  unit: 'м3',
  price: '8',
  sum: '100.00',
  vatRate: '20',
  vatSum: '20.00',
};

const state = vi.hoisted(() => ({
  detail: null as unknown,
  role: 'admin',
  settings: { sortingEnabled: true } as Record<string, unknown>,
}));
const apiGet = vi.hoisted(() => vi.fn());
const apiPost = vi.hoisted(() => vi.fn());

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
  return { api: { get: apiGet, post: apiPost, patch: vi.fn() }, apiDownload: vi.fn(), ApiError };
});

vi.mock('../../shared/hooks/usePermissions', () => ({
  usePermissions: () => ({
    can: (_page: PageId, _action: PageAction) => true,
    canView: () => true,
    canViewGroup: () => true,
    hasCapability: () => true,
    enforced: true,
    loading: false,
  }),
}));

vi.mock('../../stores/auth', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { id: 'u1', role: state.role } }),
}));

const { SourceDocumentDetailModal } = await import('./SourceDocumentDetailModal');
const { ApiError } = await import('../../services/api');

const SETTINGS = {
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
};

beforeEach(() => {
  state.settings = { ...SETTINGS };
  apiGet.mockReset().mockImplementation((url: string) => {
    if (url === '/admin/settings') return Promise.resolve(state.settings);
    if (url.includes('/responsible-persons')) return Promise.resolve({ items: [], total: 0 });
    if (url.startsWith('/units')) return Promise.resolve({ items: [], total: 0 });
    if (url.endsWith('/file')) return Promise.reject(new Error('no file'));
    return Promise.resolve(state.detail);
  });
  apiPost.mockReset();
});

afterEach(cleanup);

function wrap(node: ReactElement): ReactElement {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}>{node}</QueryClientProvider>;
}

function open(role: string, detail = makeDetail('parsed')) {
  state.detail = detail;
  state.role = role;
  render(wrap(<SourceDocumentDetailModal id={DOC} open onClose={() => {}} />));
}

/** Подвал отрисован: «Распознать в RD» есть у admin и manager на документе не в обработке. */
const footerReady = () => screen.findByRole('button', { name: 'Распознать в RD' });
const groupsButton = () => screen.queryByRole('button', { name: 'Группы (бета)' });
/** Пауза: проверка «кнопки нет» не должна пройти раньше, чем пришли настройки. */
const settle = () => new Promise((r) => setTimeout(r, 50));

describe('кнопка «Группы (бета)» — кому и когда', () => {
  it.each(['admin', 'manager'])('%s: видна на распознанном документе', async (role) => {
    open(role);
    expect(await screen.findByRole('button', { name: 'Группы (бета)' })).toBeTruthy();
  });

  it('inspector_kpp: нет, и настройки не запрашиваются', async () => {
    open('inspector_kpp');
    await screen.findByRole('button', { name: 'Сохранить' });
    await settle();
    expect(groupsButton()).toBeNull();
    expect(apiGet.mock.calls.some((c) => c[0] === '/admin/settings')).toBe(false);
  });

  it.each(['contractor', 'monitor', 'observer'])('%s: нет', async (role) => {
    open(role);
    await screen.findByRole('button', { name: 'Сохранить' });
    await settle();
    expect(groupsButton()).toBeNull();
  });

  it('сортировка выключена в настройках — нет даже у admin', async () => {
    state.settings = { ...SETTINGS, sortingEnabled: false };
    open('admin');
    await footerReady();
    await waitFor(() =>
      expect(apiGet.mock.calls.some((c) => c[0] === '/admin/settings')).toBe(true),
    );
    await settle();
    expect(groupsButton()).toBeNull();
  });

  it('настройки не загрузились — кнопки нет', async () => {
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation((url: string) =>
      url === '/admin/settings' ? Promise.reject(new Error('boom')) : base(url),
    );
    open('admin');
    await footerReady();
    await settle();
    expect(groupsButton()).toBeNull();
  });

  it.each(['queued', 'processing', 'parse_failed'])('документ %s — нет', async (status) => {
    open('admin', makeDetail(status));
    await screen.findByRole('button', { name: 'Логи распознавания' });
    await settle();
    expect(groupsButton()).toBeNull();
  });

  it('распознан, но позиций нет — нет', async () => {
    open('admin', makeDetail('parsed', []));
    await footerReady();
    await settle();
    expect(groupsButton()).toBeNull();
  });

  it.each(['needs_resolution', 'archived'])('распознан и %s — есть', async (status) => {
    open('manager', makeDetail(status));
    expect(await screen.findByRole('button', { name: 'Группы (бета)' })).toBeTruthy();
  });
});

describe('окно «Группы (бета)»', () => {
  it('admin: запрос с debug=1 и target документа; окно с результатом и вкладкой «Отладка»', async () => {
    apiPost.mockResolvedValue({
      classification: sortingClassification({ debug: SORTING_DEBUG }),
    });
    open('admin');
    expect(apiPost).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Группы (бета)' }));

    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    const [url, body, opts] = apiPost.mock.calls[0]!;
    expect(url).toBe('/sorting/run?debug=1');
    expect(body).toEqual({ target: { kind: 'source_document', id: DOC } });
    expect(opts).toEqual({ timeoutMs: 300_000 });

    const dialog = await waitFor(() => {
      const d = Array.from(document.querySelectorAll<HTMLElement>('.ant-modal')).find(
        (m) => m.querySelector('.ant-modal-title')?.textContent === 'Группы (бета)',
      );
      if (!d) throw new Error('окна нет');
      return d;
    });
    await waitFor(() =>
      expect(dialog.querySelector('[aria-label="JSON ответа сортировки"]')).toBeTruthy(),
    );
    expect(dialog.textContent).toContain('Бетон В25 П4 F150 W6');
    expect(screen.getByRole('tab', { name: 'Отладка' })).toBeTruthy();
  });

  it('manager: без debug, вкладок нет', async () => {
    apiPost.mockResolvedValue({ classification: sortingClassification() });
    open('manager');
    fireEvent.click(await screen.findByRole('button', { name: 'Группы (бета)' }));
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    expect(apiPost.mock.calls[0]![0]).toBe('/sorting/run');
    expect(await screen.findByLabelText('JSON ответа сортировки')).toBeTruthy();
    expect(screen.queryByRole('tab', { name: 'Отладка' })).toBeNull();
  });

  it('ошибка сервера — Alert с его сообщением; «Повторить» шлёт тот же запрос', async () => {
    apiPost.mockRejectedValueOnce(
      new ApiError(409, 'sorting_disabled', 'Сортировка строк выключена в настройках'),
    );
    open('manager');
    fireEvent.click(await screen.findByRole('button', { name: 'Группы (бета)' }));
    expect(await screen.findByText('Не удалось отсортировать строки')).toBeTruthy();
    expect(screen.getByText('Сортировка строк выключена в настройках')).toBeTruthy();

    apiPost.mockResolvedValueOnce({ classification: sortingClassification() });
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByLabelText('JSON ответа сортировки')).toBeTruthy();
    expect(apiPost).toHaveBeenCalledTimes(2);
    expect(apiPost.mock.calls[1]![1]).toEqual({ target: { kind: 'source_document', id: DOC } });
  });

  it('закрытие: фокус возвращается обёртке карточки, повторное открытие — новый запрос', async () => {
    apiPost.mockResolvedValue({ classification: sortingClassification() });
    open('manager');
    fireEvent.click(await screen.findByRole('button', { name: 'Группы (бета)' }));
    await screen.findByLabelText('JSON ответа сортировки');

    const wraps = Array.from(document.querySelectorAll<HTMLElement>('.ant-modal-wrap'));
    const outer = wraps.find(
      (w) => w.querySelector('.ant-modal-title')?.textContent !== 'Группы (бета)',
    )!;
    const inner = wraps.find((w) => w !== outer)!;
    fireEvent.click(inner.querySelector<HTMLElement>('.ant-modal-close')!);

    await waitFor(() => expect(document.activeElement).toBe(outer));
    // результат не хранится: окно закрыто, тело убрано
    await waitFor(() => expect(screen.queryByLabelText('JSON ответа сортировки')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'Группы (бета)' }));
    await screen.findByLabelText('JSON ответа сортировки');
    expect(apiPost).toHaveBeenCalledTimes(2);
  });
});
