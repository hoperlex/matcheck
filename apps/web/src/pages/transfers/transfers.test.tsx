// @vitest-environment jsdom
/**
 * «Операции → Перемещения» (этап 1c):
 *   - подписи статусов и событий не роняют экран на незнакомом значении;
 *   - разница к заявке и довоз по недостаче;
 *   - проверка строк формы — те же правила, что у сервера; пустая строка не ошибка и не уходит на сервер;
 *   - карточка: согласующий (не автор) видит «Согласовать», нажатие уходит на сервер;
 *   - переход на вкладку «Перемещения» и обратно не стирает память вкладки «Приёмка».
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Transfer, UserDto } from '@matcheck/contracts';
import { useAuthStore } from '../../stores/auth';
import { useListMemoryRecorder } from '../../shared/hooks/useListMemoryRecorder';

const TID = '22222222-2222-4222-8222-222222222222';
const AUTHOR = '33333333-3333-4333-8333-333333333333';
const ME = '11111111-1111-4111-8111-111111111111';

const card = (patch: Partial<Transfer> = {}): Transfer =>
  ({
    id: TID,
    displayId: 12,
    ownerKind: 'mol',
    state: 'requested',
    flags: {
      withoutPriorApproval: false,
      factAfterClose: false,
      discrepancy: false,
      autoShipment: false,
      hasDuplicate: false,
    },
    fromSite: { id: '44444444-4444-4444-8444-444444444444', code: 'БХИМ', name: 'Химки' },
    toSite: { id: '55555555-5555-4555-8555-555555555555', code: 'СОБ61', name: 'Событие' },
    fromMol: { id: '66666666-6666-4666-8666-666666666666', name: 'Бегас Д.Ф.' },
    toMol: { id: '77777777-7777-4777-8777-777777777777', name: 'Асроров А.А.' },
    contractor: null,
    comment: null,
    createdBy: { id: AUTHOR, name: 'Менеджер А' },
    createdAt: '2026-12-15T10:00:00.000Z',
    updatedAt: '2026-12-15T10:00:00.000Z',
    version: 1,
    approvedBy: null,
    approvedAt: null,
    rejectedBy: null,
    rejectedAt: null,
    rejectedReason: null,
    cancelledBy: null,
    cancelledAt: null,
    cancelledReason: null,
    shipment: null,
    delivery: null,
    duplicates: [],
    items: [
      {
        id: '88888888-8888-4888-8888-888888888888',
        lineNo: 1,
        itemKind: 'material',
        materialId: null,
        assetId: null,
        inventoryNumber: null,
        serialNumber: null,
        nameRaw: 'Труба',
        unit: 'шт',
        qty: '12',
        comment: null,
        shippedQty: null,
        receivedQty: null,
      },
    ],
    attachments: [],
    events: [
      {
        id: 1,
        event: 'created',
        source: 'portal',
        actor: { id: AUTHOR, name: 'Менеджер А' },
        mol: null,
        shipmentId: null,
        deliveryId: null,
        details: {},
        occurredAt: '2026-12-15T10:00:00.000Z',
        recordedAt: '2026-12-15T10:00:00.000Z',
      },
    ],
    allowedActions: { edit: false, approve: true, reject: true, cancel: true },
    ...patch,
  }) as Transfer;

const calls = vi.hoisted(() => ({ post: [] as string[], bodies: [] as unknown[] }));

vi.mock('../../services/api', () => ({
  api: {
    get: async (path: string) => {
      if (path.startsWith(`/transfers/${TID}`)) return card();
      if (path.startsWith('/transfers')) return { items: [], total: 0, awaitingMyApproval: 1 };
      return { items: [], total: 0 };
    },
    post: async (path: string, body?: unknown) => {
      calls.post.push(path);
      calls.bodies.push(body);
      return card({ state: 'approved', approvedAt: '2026-12-15T11:00:00.000Z', allowedActions: { edit: false, approve: false, reject: false, cancel: true } });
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
const { eventText, qtyDiff, stateLabel } = await import('./transferLabels');
const { TransferFormModal, draftItemErrors, isBlankDraft, shortageInitial } = await import('./TransferFormModal');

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

  it('разница к заявке со знаком', () => {
    expect(qtyDiff('12', '10')).toBe('−2');
    expect(qtyDiff('12', '12')).toBe('0');
    expect(qtyDiff('1', '1.5')).toBe('+0,5');
    expect(qtyDiff('12', null)).toBeNull();
  });
});

describe('форма перемещения', () => {
  it('строка: наименование, единица, количество > 0, ОС — 1', () => {
    const base = { key: 'k', itemKind: 'material' as const, nameRaw: 'Труба', unit: 'шт', qty: '2', inventoryNumber: null, serialNumber: null, comment: null };
    expect(draftItemErrors(base)).toEqual([]);
    expect(draftItemErrors({ ...base, nameRaw: ' ', unit: null, qty: '0' })).toEqual([
      'Нет наименования',
      'Нет единицы',
      'Количество больше нуля',
    ]);
    expect(draftItemErrors({ ...base, itemKind: 'asset', qty: '2' })).toEqual(['ОС — количество 1']);
  });

  it('довоз — недостача по строкам тем же маршрутом', () => {
    const c = card({
      state: 'received',
      items: [
        { ...card().items[0]!, qty: '12', receivedQty: '10' },
        { ...card().items[0]!, id: '99999999-9999-4999-8999-999999999999', lineNo: 2, nameRaw: 'Опалубка', qty: '4', receivedQty: '4' },
      ],
    });
    const init = shortageInitial(c);
    expect(init.fromSiteId).toBe(c.fromSite.id);
    expect(init.items!.map((i) => [i.nameRaw, i.qty, i.id])).toEqual([['Труба', '2', undefined]]);
  });

  it('пустая строка — только если в ней ничего не введено', () => {
    const blank = { key: 'k', itemKind: 'material' as const, nameRaw: ' ', unit: null, qty: null, inventoryNumber: null, serialNumber: null, comment: null };
    expect(isBlankDraft(blank)).toBe(true);
    expect(isBlankDraft({ ...blank, qty: '' })).toBe(true);
    expect(isBlankDraft({ ...blank, nameRaw: 'Труба' })).toBe(false);
    expect(isBlankDraft({ ...blank, unit: 'шт' })).toBe(false);
    expect(isBlankDraft({ ...blank, qty: '1' })).toBe(false);
    expect(isBlankDraft({ ...blank, comment: 'с объекта' })).toBe(false);
    expect(isBlankDraft({ ...blank, inventoryNumber: '0042' })).toBe(false);
    expect(isBlankDraft({ ...blank, importErrors: ['Строка 3: Нет наименования'] })).toBe(false);
  });

  const renderForm = (initial?: Parameters<typeof TransferFormModal>[0]['initial']) => {
    const onSaved = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TransferFormModal editing={null} initial={initial} onClose={() => undefined} onSaved={onSaved} />
      </QueryClientProvider>,
    );
    return { onSaved, send: () => screen.getByRole('button', { name: 'Отправить на согласование' }) as HTMLButtonElement };
  };
  const header = { fromSiteId: 'site-a', toSiteId: 'site-b', fromMolId: 'mol-a', toMolId: 'mol-b' };

  it('новая заявка: пустая строка не красная и не в счётчике; ввод в неё — проверка как раньше', async () => {
    const { send } = renderForm();
    expect(screen.getByText('Новое перемещение')).toBeTruthy();
    expect(document.querySelectorAll('.ant-table-tbody tr.ant-table-row')).toHaveLength(1);
    expect(screen.queryByText(/Строк с ошибками/)).toBeNull();
    expect(document.querySelector('.matcheck-transfer-row-error')).toBeNull();
    expect(send().disabled).toBe(true);

    fireEvent.change(document.querySelector('.ant-table-tbody tr.ant-table-row input')!, { target: { value: 'Труба' } });
    await waitFor(() => expect(screen.getByText('Строк с ошибками: 1')).toBeTruthy());
    expect(document.querySelector('.matcheck-transfer-row-error')).toBeTruthy();
    expect(screen.getByText('Нет единицы; Количество больше нуля')).toBeTruthy();
  });

  it('шапка заполнена, позиций нет — отправить нельзя; лишняя пустая строка отбрасывается при отправке', async () => {
    const first = renderForm(header);
    expect(first.send().disabled).toBe(true);
    cleanup();

    const filled = { key: 'f', itemKind: 'material' as const, nameRaw: 'Труба', unit: 'шт', qty: '2', inventoryNumber: null, serialNumber: null, comment: null };
    const { send, onSaved } = renderForm({ ...header, items: [filled] });
    fireEvent.click(screen.getByText('Строка').closest('button')!);
    expect(document.querySelectorAll('.ant-table-tbody tr.ant-table-row')).toHaveLength(2);
    expect(screen.queryByText(/Строк с ошибками/)).toBeNull();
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
    const approve = await screen.findByRole('button', { name: 'Согласовать' });
    fireEvent.click(approve);
    await waitFor(() => expect(calls.post).toEqual([`/transfers/${TID}/approve`]));
    expect(await screen.findAllByText('Согласовано')).not.toHaveLength(0);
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
