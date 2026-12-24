// @vitest-environment jsdom
/**
 * «Операции → Перемещения» (этап 1c):
 *   - подписи статусов и событий не роняют экран на незнакомом значении;
 *   - разница к заявке; внутренние записи перехода на одном объекте не показываются;
 *   - пустая строка формы не ошибка и не уходит на сервер (правила строк — transferForm.test.ts);
 *   - карточка: согласующий (не автор) видит «Согласовать», нажатие уходит на сервер;
 *   - переход на вкладку «Перемещения» и обратно не стирает память вкладки «Приёмка».
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Transfer, UserDto } from '@matcheck/contracts';
import { useAuthStore } from '../../stores/auth';
import { FX, NO_ACTIONS, transferCard } from './transferCard.fixture';
import { useListMemoryRecorder } from '../../shared/hooks/useListMemoryRecorder';

const TID = FX.id;
const ME = '11111111-1111-4111-8111-111111111111';

const card = (patch: Partial<Transfer> = {}): Transfer =>
  transferCard({
    events: [
      {
        id: 1,
        event: 'created',
        source: 'portal',
        actor: { id: FX.author, name: 'Менеджер А' },
        mol: null,
        shipmentId: null,
        deliveryId: null,
        details: {},
        occurredAt: '2026-12-15T10:00:00.000Z',
        recordedAt: '2026-12-15T10:00:00.000Z',
      },
    ],
    allowedActions: { ...NO_ACTIONS, approve: true, reject: true, cancel: true },
    ...patch,
  });
const preview = { sameSite: false, lines: [], changes: [] };

const calls = vi.hoisted(() => ({ post: [] as string[], bodies: [] as unknown[], gets: [] as string[] }));

vi.mock('../../services/api', () => ({
  api: {
    get: async (path: string) => {
      calls.gets.push(path);
      if (path.startsWith(`/transfers/${TID}`)) return card();
      if (path.startsWith('/transfers')) return { items: [], total: 0, awaitingMyApproval: 1 };
      if (path.startsWith('/warehouses/sites/')) {
        return { started: true, startDate: '2026-12-18', date: '2026-12-23', site: FX.siteA, mols: [], contractors: [], otherMols: [] };
      }
      return { items: [], total: 0 };
    },
    post: async (path: string, body?: unknown) => {
      if (path.endsWith('/preview')) return preview;
      calls.post.push(path);
      calls.bodies.push(body);
      return card({ state: 'approved', approvedAt: '2026-12-15T11:00:00.000Z', allowedActions: { ...NO_ACTIONS, cancel: true } });
    },
    delete: async () => card(),
    patch: async () => card(),
  },
  apiDownload: async () => ({ blob: new Blob(), filename: '' }),
  apiUploadFile: async () => card(),
  saveBlobAsFile: () => undefined,
  ApiError: class extends Error {},
}));
vi.mock('../../shared/hooks/usePermissions', () => ({
  usePermissions: () => ({ can: () => true, canView: () => true }),
}));
vi.mock('../../shared/hooks/useOperationsCounters', () => ({
  useOperationsCounters: () => ({ data: undefined }),
}));
vi.mock('../kpp/ExpectedUpds', () => ({ ExpectedUpds: () => null }));
vi.mock('../shipments/ExpectedOutbound', () => ({ ExpectedOutbound: () => null }));
vi.mock('../kpp/DeliveriesHistory', () => ({ DeliveriesHistory: () => null }));
vi.mock('../shipments/ShipmentsHistory', () => ({ ShipmentsHistory: () => null }));

const { default: OperationsPage } = await import('../operations/OperationsPage');
const { eventText, qtyDiff, stateLabel, visibleEvents } = await import('./transferLabels');
const { TransferFormModal } = await import('./TransferFormModal');

let search = '';
function Shell() {
  useListMemoryRecorder();
  search = useLocation().search;
  return <OperationsPage />;
}
function renderPage(initial: string) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[`/operations${initial}`]}>
        <Shell />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  sessionStorage.clear();
  calls.post = [];
  calls.bodies = [];
  calls.gets = [];
  useAuthStore.getState().setUser({ id: ME, email: 'me@test', role: 'manager' } as UserDto);
});
afterEach(() => {
  cleanup();
  useAuthStore.getState().clear();
});

describe('подписи перемещений', () => {
  it('незнакомый статус и событие — подпись само значение, без падения', () => {
    expect(stateLabel('received').label).toBe('Принято');
    expect(stateLabel('something_new')).toEqual({ label: 'something_new', color: 'default' });
    expect(eventText({ event: 'future_event', details: {}, source: 'portal' })).toBe('future_event');
  });

  it('события удаления и «Сделать основной»', () => {
    expect(
      eventText({ event: 'reverted', source: 'system', details: { side: 'shipment', action: 'marked', displayId: 7, auto: true } }),
    ).toBe('отгрузка №7 (по приёмке) помечена на удаление');
    expect(
      eventText({ event: 'primary_changed', source: 'portal', details: { side: 'delivery', displayId: 5 } }),
    ).toBe('сделал основной: приёмка №5');
  });

  it('на одном объекте внутренние приёмка и отгрузка в истории не видны', () => {
    const ev = (event: string, details: Record<string, unknown> = {}) => ({ event, details }) as Transfer['events'][number];
    const list = [
      ev('received'),
      ev('shipped', { auto: true }),
      ev('reverted', { side: 'delivery', action: 'marked' }),
      ev('reverted', { side: 'shipment', action: 'marked', auto: true }),
    ];
    const names = (l: Transfer['events'], same: boolean) => visibleEvents(l, same).map((e) => e.event);
    expect(names(list, false)).toHaveLength(4);
    // Приёмку пометили напрямую, без «Отменить передачу», — это событие нужно видеть.
    expect(names(list, true)).toEqual(['received', 'reverted']);
    expect(names([...list, ev('revoked')], true)).toEqual(['received', 'revoked']);
  });

  it('разница к заявке со знаком', () => {
    expect(qtyDiff('12', '10')).toBe('−2');
    expect(qtyDiff('12', '12')).toBe('0');
    expect(qtyDiff('1', '1.5')).toBe('+0,5');
    expect(qtyDiff('12', null)).toBeNull();
  });
});

describe('форма перемещения', () => {
  const renderForm = (initial?: Parameters<typeof TransferFormModal>[0]['initial']) => {
    const onSaved = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TransferFormModal editing={null} initial={initial} onClose={() => undefined} onSaved={onSaved} />
      </QueryClientProvider>,
    );
    return { onSaved, send: () => screen.getByRole('button', { name: 'Отправить на согласование' }) as HTMLButtonElement };
  };
  const header = {
    fromSiteId: FX.siteA.id,
    toSiteId: FX.siteB.id,
    sameSite: false,
    from: `mol:${FX.molA.id}`,
    to: `mol:${FX.molB.id}`,
  };

  it('новая заявка: пустая строка не красная и не в счётчике; ввод в неё — проверка как раньше', async () => {
    const first = renderForm();
    expect(screen.getAllByText('Выберите объект').length).toBeGreaterThan(0);
    expect(first.send().disabled).toBe(true);
    cleanup();
    const { send } = renderForm(header);
    fireEvent.click(screen.getByRole('button', { name: /Добавить вручную/ }));
    expect(document.querySelectorAll('.ant-table-tbody tr.ant-table-row')).toHaveLength(1);
    expect(screen.queryByText(/строки с ошибками/)).toBeNull();
    expect(document.querySelector('.matcheck-transfer-row-error')).toBeNull();
    expect(send().disabled).toBe(true);

    fireEvent.change(document.querySelector('.ant-table-tbody tr.ant-table-row input')!, { target: { value: 'Труба' } });
    await waitFor(() => expect(screen.getByText('Исправьте строки с ошибками: 1')).toBeTruthy());
    expect(document.querySelector('.matcheck-transfer-row-error')).toBeTruthy();
    expect(screen.getByText('Нет единицы; Количество больше нуля')).toBeTruthy();
  });

  it('шапка заполнена, позиций нет — отправить нельзя; лишняя пустая строка отбрасывается при отправке', async () => {
    const first = renderForm(header);
    expect(first.send().disabled).toBe(true);
    cleanup();

    const filled = { key: 'f', itemKind: 'material' as const, nameRaw: 'Труба', unit: 'шт', qty: '2', inventoryNumber: null, serialNumber: null, comment: null };
    const { send, onSaved } = renderForm({ ...header, items: [filled] });
    fireEvent.click(screen.getByRole('button', { name: /Добавить вручную/ }));
    expect(document.querySelectorAll('.ant-table-tbody tr.ant-table-row')).toHaveLength(2);
    expect(screen.queryByText(/строки с ошибками/)).toBeNull();
    expect(send().disabled).toBe(false);

    fireEvent.click(send());
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(calls.post).toEqual(['/transfers']);
    expect((calls.bodies[0] as { items: { nameRaw: string }[] }).items.map((i) => i.nameRaw)).toEqual(['Труба']);
  });
});

describe('Операции → Перемещения', () => {
  it('согласующий видит «Согласовать» в карточке; нажатие уходит на сервер', async () => {
    renderPage(`?type=transfer&transfer=${TID}`);
    expect(await screen.findByText('Ждут вашего согласования: 1')).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Согласовать' }));
    const dialog = (await screen.findByText('Согласовать П-12')).closest<HTMLElement>('.ant-modal')!;
    expect(calls.post).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Согласовать' }));
    await waitFor(() => expect(calls.post).toEqual([`/transfers/${TID}/approve`]));
    // Без версии сервер не узнает, что заявку изменили, пока окно было открыто.
    expect(calls.bodies[0]).toEqual({ version: 1 });
    expect(await screen.findAllByText('Согласовано')).not.toHaveLength(0);
  });

  it('фильтры из адреса уходят на сервер', async () => {
    renderPage(`?type=transfer&tholder=mol:${FX.molA.id}&titem=кабель&tkind=low_value&tvia=1`);
    const q = () => calls.gets.filter((g) => g.startsWith('/transfers?')).map((g) => new URLSearchParams(g.split('?')[1]));
    await waitFor(() => expect(q().some((x) => x.get('item') === 'кабель')).toBe(true));
    const sent = q().find((x) => x.get('item') === 'кабель')!;
    expect([sent.get('holder'), sent.get('type'), sent.get('viaCentral')]).toEqual([`mol:${FX.molA.id}`, 'low_value', 'true']);
  });

  it('«Кто» — МОЛ и подрядчики: прежний фильтр «Центральный склад» из ссылки не действует', async () => {
    renderPage('?type=transfer&tab=expected&tholder=central&tvia=1');
    const q = () => calls.gets.filter((g) => g.startsWith('/transfers?')).map((g) => new URLSearchParams(g.split('?')[1]));
    await waitFor(() => expect(q().some((x) => x.get('viaCentral') === 'true')).toBe(true));
    expect(q().every((x) => x.get('central') === null && x.get('holder') === null)).toBe(true);
    expect(screen.getByText('Кто: МОЛ, подрядчик')).toBeTruthy();
  });

  it('переход на «Перемещения» и обратно не стирает память вкладки «Приёмка»', async () => {
    renderPage('?type=delivery&tab=accepted&status=filled&page=3');
    fireEvent.click(screen.getByText('Перемещения'));
    await waitFor(() => expect(new URLSearchParams(search).get('type')).toBe('transfer'));
    expect(new URLSearchParams(search).get('status')).toBeNull();
    fireEvent.click(screen.getByText('Приёмка'));
    await waitFor(() => expect(new URLSearchParams(search).get('type')).toBe('delivery'));
    const p = new URLSearchParams(search);
    expect([p.get('tab'), p.get('status'), p.get('page')]).toEqual(['accepted', 'filled', '3']);
  });
});
