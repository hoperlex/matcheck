// @vitest-environment jsdom
/**
 * Подсказка «сначала привяжите отгрузку с планшета» (переходный период до 1.0.43):
 * приёмка заявки без отгрузки заставит сервер оформить отгрузку по приёмке, и рейс,
 * отгруженный с планшета 1.0.42 (тип «Перемещение на объект», без связи с заявкой),
 * задвоится. Проверяем, когда подсказка есть и когда её нет, переход к привязке и
 * вид КПП объекта-получателя, у которого нет права привязать отгрузку отправителя.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Transfer, TransferLinkCandidate, UserDto } from '@matcheck/contracts';
import { useAuthStore } from '../../stores/auth';

const TID = '22222222-2222-4222-8222-222222222222';
const FROM = '44444444-4444-4444-8444-444444444444';
const TO = '55555555-5555-4555-8555-555555555555';
const SHIP = '99999999-9999-4999-8999-999999999999';
const DELIVERY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const card = (patch: Partial<Transfer> = {}): Transfer =>
  ({
    id: TID,
    displayId: 12,
    ownerKind: 'mol',
    state: 'approved',
    flags: {
      withoutPriorApproval: false,
      factAfterClose: false,
      discrepancy: false,
      autoShipment: false,
      hasDuplicate: false,
    },
    fromSite: { id: FROM, code: 'САД', name: 'Сад' },
    toSite: { id: TO, code: 'ПРИМ14', name: 'Приморский' },
    fromMol: { id: '66666666-6666-4666-8666-666666666666', name: 'Бегас Д.Ф.' },
    toMol: { id: '77777777-7777-4777-8777-777777777777', name: 'Асроров А.А.' },
    contractor: null,
    comment: null,
    createdBy: { id: '33333333-3333-4333-8333-333333333333', name: 'Менеджер А' },
    createdAt: '2026-12-15T10:00:00.000Z',
    updatedAt: '2026-12-15T10:00:00.000Z',
    version: 2,
    approvedBy: { id: '12121212-1212-4212-8212-121212121212', name: 'Менеджер Б' },
    approvedAt: '2026-12-15T10:30:00.000Z',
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
    events: [],
    allowedActions: { edit: false, approve: false, reject: false, cancel: true },
    ...patch,
  }) as Transfer;

const candidate = (patch: Partial<TransferLinkCandidate> = {}): TransferLinkCandidate => ({
  id: SHIP,
  displayId: 7856,
  statusCode: 'confirmed_mol',
  at: '2026-12-15T09:02:00.000Z',
  vehiclePlate: null,
  purpose: 'Перемещение на объект',
  itemsCount: 1,
  sameVehicle: false,
  ...patch,
});

const state = vi.hoisted(() => ({
  card: null as unknown,
  shipmentCandidates: [] as unknown[] | Error,
  gets: [] as string[],
}));

vi.mock('../../services/api', () => ({
  api: {
    get: async (path: string) => {
      state.gets.push(path);
      if (path.includes('/link-candidates?side=shipment')) {
        if (state.shipmentCandidates instanceof Error) throw state.shipmentCandidates;
        return { items: state.shipmentCandidates };
      }
      if (path.includes('/link-candidates')) return { items: [] };
      return state.card;
    },
    post: async () => state.card,
    delete: async () => state.card,
    patch: async () => state.card,
  },
  apiDownload: async () => ({ blob: new Blob(), filename: '' }),
  apiUploadFile: async () => state.card,
  saveBlobAsFile: () => undefined,
  ApiError: class extends Error {},
}));
vi.mock('../../shared/hooks/usePermissions', () => ({
  usePermissions: () => ({ can: () => true, canView: () => true }),
}));

const { TransferFactModal } = await import('./TransferFactModals');
const { TransferCardModal } = await import('./TransferCardModal');
const { likelyTripShipments } = await import('./transferLabels');

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

function renderFact(kind: 'receive' | 'link-delivery' | 'arrive', transfer: Transfer, onLinkShipment?: (id: string | null) => void) {
  render(
    <QueryClientProvider client={client()}>
      <TransferFactModal kind={kind} transfer={transfer} onClose={() => undefined} onDone={() => undefined} onLinkShipment={onLinkShipment} />
    </QueryClientProvider>,
  );
}

function renderCard() {
  render(
    <QueryClientProvider client={client()}>
      <TransferCardModal transferId={TID} onClose={() => undefined} onEdit={() => undefined} onRepeat={() => undefined} />
    </QueryClientProvider>,
  );
}

const HINT = /есть отгрузк[аи] с планшета/;

beforeEach(() => {
  state.card = card();
  state.shipmentCandidates = [];
  state.gets = [];
  useAuthStore.getState().setUser({ id: '11111111-1111-4111-8111-111111111111', email: 'me@test', role: 'manager' } as UserDto);
});
afterEach(() => {
  cleanup();
  useAuthStore.getState().clear();
});

describe('подсказка: сначала отгрузка с планшета', () => {
  it('фильтр: тип «Перемещение на объект» или тот же госномер; вывоз мусора и без типа — нет', () => {
    const items = [
      candidate({ id: 'a', purpose: 'Перемещение на объект' }),
      candidate({ id: 'b', purpose: 'Вывоз мусора' }),
      candidate({ id: 'c', purpose: null }),
      candidate({ id: 'd', purpose: null, sameVehicle: true }),
    ];
    expect(likelyTripShipments(items).map((c) => c.id)).toEqual(['a', 'd']);
  });

  it('приёмка без отгрузки и отгрузка «Перемещение на объект» у отправителя — подсказка с номером и кнопкой', async () => {
    state.shipmentCandidates = [candidate()];
    const onLink = vi.fn();
    renderFact('receive', card(), onLink);
    expect(await screen.findByText(HINT)).toBeTruthy();
    expect(screen.getByText(/№7856 от/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Привязать отгрузку №7856' }));
    expect(onLink).toHaveBeenCalledWith(SHIP);
  });

  it('«Привязать оформленную приёмку» — та же подсказка', async () => {
    state.shipmentCandidates = [candidate()];
    renderFact('link-delivery', card(), () => undefined);
    expect(await screen.findByText(HINT)).toBeTruthy();
  });

  it('только вывоз мусора и отгрузки без типа — подсказки нет', async () => {
    state.shipmentCandidates = [candidate({ purpose: 'Вывоз мусора' }), candidate({ id: 'x', displayId: 7857, purpose: null })];
    renderFact('receive', card(), () => undefined);
    await waitFor(() => expect(state.gets.some((p) => p.includes('side=shipment'))).toBe(true));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText(HINT)).toBeNull();
  });

  it('отгрузка у заявки уже есть — подбор не запрашивается, подсказки нет', async () => {
    state.shipmentCandidates = [candidate()];
    renderFact('receive', card({ state: 'shipped', shipment: { id: SHIP, displayId: 7856, statusCode: 'shipped', auto: false } }), () => undefined);
    expect(await screen.findByRole('button', { name: 'Подтвердить' })).toBeTruthy();
    expect(state.gets.some((p) => p.includes('side=shipment'))).toBe(false);
    expect(screen.queryByText(HINT)).toBeNull();
  });

  it('«Отметить прибытие» — подбор не запрашивается', async () => {
    state.shipmentCandidates = [candidate()];
    renderFact('arrive', card(), () => undefined);
    expect(await screen.findByRole('button', { name: 'Сохранить' })).toBeTruthy();
    expect(state.gets.some((p) => p.includes('side=shipment'))).toBe(false);
  });

  it('ошибка подбора — окно работает без подсказки', async () => {
    state.shipmentCandidates = new Error('boom');
    renderFact('receive', card(), () => undefined);
    await waitFor(() => expect(state.gets.some((p) => p.includes('side=shipment'))).toBe(true));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText(HINT)).toBeNull();
    expect(screen.getByRole('button', { name: 'Подтвердить' })).toBeTruthy();
  });

  it('несколько похожих отгрузок — кнопка выбора без отметки', async () => {
    state.shipmentCandidates = [candidate(), candidate({ id: 'y', displayId: 7860 })];
    const onLink = vi.fn();
    renderFact('receive', card(), onLink);
    fireEvent.click(await screen.findByRole('button', { name: 'Выбрать отгрузку для привязки' }));
    expect(onLink).toHaveBeenCalledWith(null);
  });

  it('карточка: из «Подтвердить приёмку» кнопка ведёт в привязку отгрузки с отмеченной строкой', async () => {
    state.card = card({
      state: 'arrived',
      delivery: { id: DELIVERY, displayId: 23510, statusCode: 'filled' },
    });
    state.shipmentCandidates = [candidate()];
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Подтвердить приёмку' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Привязать отгрузку №7856' }));
    // Окно привязки отгрузки: подбор объекта-отправителя (у приёмки было бы «ПРИМ14»).
    expect(await screen.findByText(/Операции объекта САД за 7 дней/)).toBeTruthy();
    expect(screen.queryByText(HINT)).toBeNull();
    const radio = await screen.findByRole('radio');
    await waitFor(() => expect((radio as HTMLInputElement).checked).toBe(true));
  });

  it('КПП объекта-получателя: подсказка без кнопки — просит привязать менеджера или КПП отправителя', async () => {
    useAuthStore.getState().setUser({ id: '11111111-1111-4111-8111-111111111111', email: 'kpp@test', role: 'inspector_kpp', siteId: TO } as UserDto);
    state.card = card({
      state: 'arrived',
      delivery: { id: DELIVERY, displayId: 23510, statusCode: 'filled' },
    });
    state.shipmentCandidates = [candidate()];
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Подтвердить приёмку' }));
    expect(await screen.findByText('Попросите менеджера или КПП САД привязать её.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Привязать отгрузку №7856' })).toBeNull();
  });
});
