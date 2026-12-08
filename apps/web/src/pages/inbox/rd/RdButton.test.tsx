// @vitest-environment jsdom
/**
 * Кнопка «Распознать в RD» в подвале карточки документа: admin и manager (решение владельца
 * 03.12; «Логи распознавания» — только admin), только пока документ не в обработке; нажатие
 * открывает окно.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PageAction, PageId } from '@matcheck/contracts';
import type { ReactElement } from 'react';

vi.setConfig({ testTimeout: 30_000 });

const DOC = '11111111-1111-1111-1111-111111111111';

function makeDetail(status: string) {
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
    items: [],
    attachments: [],
    extraFiles: [],
    validation: {
      hasMismatch: false,
      checkedAt: '2026-08-18T13:00:00.000Z',
      checks: [],
      warnings: [],
    },
  };
}

const state = vi.hoisted(() => ({ detail: null as unknown, role: 'admin' }));
const apiGet = vi.hoisted(() => vi.fn());

vi.mock('../../../services/api', () => ({
  api: { get: apiGet, post: vi.fn(), patch: vi.fn() },
  apiDownload: vi.fn(),
  ApiError: class ApiError extends Error {
    status = 404;
  },
}));

vi.mock('../../../shared/hooks/usePermissions', () => ({
  usePermissions: () => ({
    can: (_page: PageId, _action: PageAction) => true,
    canView: () => true,
    canViewGroup: () => true,
    hasCapability: () => true,
    enforced: true,
    loading: false,
  }),
}));

vi.mock('../../../stores/auth', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { id: 'u1', role: state.role } }),
}));

const { SourceDocumentDetailModal } = await import('../SourceDocumentDetailModal');

beforeEach(() => {
  apiGet.mockReset().mockImplementation((url: string) => {
    // Настройки: сортировка выключена — кнопки «Группы (бета)» нет, подвал как прежде.
    if (url === '/admin/settings') return Promise.resolve({ sortingEnabled: false });
    if (url.startsWith('/admin/rd/')) {
      return Promise.resolve({ configured: false, configError: 'Не задан токен RD', runs: [] });
    }
    if (url.includes('/responsible-persons')) return Promise.resolve({ items: [], total: 0 });
    if (url.endsWith('/file')) return Promise.reject(new Error('no file'));
    return Promise.resolve(state.detail);
  });
});

afterEach(cleanup);

function wrap(node: ReactElement): ReactElement {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}>{node}</QueryClientProvider>;
}

function open(status: string, role: string) {
  state.detail = makeDetail(status);
  state.role = role;
  render(wrap(<SourceDocumentDetailModal id={DOC} open onClose={() => {}} />));
}

describe('кнопка «Распознать в RD» в карточке документа', () => {
  it('админу видна рядом с «Логи распознавания»', async () => {
    open('parsed', 'admin');
    expect(await screen.findByRole('button', { name: 'Распознать в RD' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Логи распознавания' })).toBeTruthy();
  });

  it('менеджеру видна, а «Логи распознавания» — нет', async () => {
    open('parsed', 'manager');
    expect(await screen.findByRole('button', { name: 'Распознать в RD' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Логи распознавания' })).toBeNull();
  });

  it.each(['inspector_kpp', 'contractor', 'monitor', 'observer'])(
    '%s: не видна — как и «Логи распознавания»',
    async (role) => {
      open('parsed', role);
      // подвал отрисован, когда в нём появилась «Сохранить» (её видно и этим ролям)
      await screen.findByRole('button', { name: 'Сохранить' });
      expect(screen.queryByRole('button', { name: 'Распознать в RD' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Логи распознавания' })).toBeNull();
    },
  );

  it('менеджер: нажатие открывает окно RD', async () => {
    open('parsed', 'manager');
    fireEvent.click(await screen.findByRole('button', { name: 'Распознать в RD' }));
    expect(await screen.findByText('RD не настроен')).toBeTruthy();
    expect(apiGet).toHaveBeenCalledWith(`/admin/rd/source-documents/${DOC}/runs`);
  });

  it.each(['queued', 'processing'])(
    'во время обработки (%s) не видна даже админу',
    async (status) => {
      open(status, 'admin');
      // «Логи распознавания» в подвале есть всегда для admin — по ней видно, что подвал готов
      await screen.findByRole('button', { name: 'Логи распознавания' });
      expect(screen.queryByRole('button', { name: 'Распознать в RD' })).toBeNull();
    },
  );

  it('нажатие открывает окно, и запросы идут только после открытия', async () => {
    open('parsed', 'admin');
    const button = await screen.findByRole('button', { name: 'Распознать в RD' });
    expect(apiGet.mock.calls.some((c) => String(c[0]).startsWith('/admin/rd/'))).toBe(false);

    fireEvent.click(button);

    expect(await screen.findByText('RD не настроен')).toBeTruthy();
    expect(apiGet).toHaveBeenCalledWith(`/admin/rd/source-documents/${DOC}/runs`);
  });
});
