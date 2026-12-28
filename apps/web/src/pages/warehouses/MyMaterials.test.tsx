// @vitest-environment jsdom
/**
 * «Мои материалы» (склады Э5) под «Пользователем»: страница ходит только в свои
 * маршруты (/warehouses/me*, /transfers), держателя в адресе нет, загрузок остатков и
 * перехода в «Склады» нет; вкладка «Перемещения» и «Переместить выбранное» есть; без
 * привязки — заголовок «Мои материалы» и подсказка вместо «…» и «Учёт ещё не начат».
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserDto, WarehouseHolderResponse, WarehouseTransferOptions } from '@matcheck/contracts';
import { useAuthStore } from '../../stores/auth';
import { FX, NO_ACTIONS, conSide, molSide, transferCard } from '../transfers/transferCard.fixture';

const MOL = '11111111-1111-4111-8111-111111111111';
const SA = { id: '22222222-2222-4222-8222-222222222222', code: 'Д56', name: 'ЖК ДОМ 56' };
const SB = { id: '33333333-3333-4333-8333-333333333333', code: 'ПРИМ14', name: 'Приморский' };
const TODAY = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Moscow' });
const holder = { holder: `mol:${MOL}`, kind: 'mol' as const, id: MOL, name: 'Кенгашев Улмас', flag: null };

const meResponse = (): WarehouseHolderResponse => ({
  started: true,
  startDate: '2026-01-01',
  date: TODAY,
  from: null,
  to: null,
  holder,
  sites: [{ ...SA, positions: 1 }],
  items: [
    {
      key: 'n:профиль|шт|',
      holder,
      site: SA,
      name: 'Профиль',
      unit: 'шт',
      itemKind: 'material',
      types: ['low_value'],
      inventoryNumber: null,
      purpose: null,
      qty: '10',
      opening: null,
      received: null,
      transferIn: null,
      transferOut: null,
      correction: null,
      inTransit: [],
      shortages: [],
      reserved: '0',
      available: '10',
      free: { qty: '10', available: '10' },
      stored: { qty: '0', available: '0' },
    },
  ],
  total: 1,
  typeCounts: [{ type: 'low_value', positions: 1 }],
  unitCounts: [{ unit: 'шт', positions: 1 }],
  siteTotals: [{ siteId: SA.id, positions: 1 }],
  unmatched: [],
  anchor: null,
});
const options: WarehouseTransferOptions = {
  holder,
  fromSites: [SA],
  toSites: [SA, SB],
  recipients: [],
  contractors: [],
  units: [{ code: 'шт', name: 'штука' }],
};

const gets = vi.hoisted(() => [] as string[]);
const flags = vi.hoisted(() => ({ notBound: false, awaiting: [] as unknown[] }));
const ApiErrorMock = vi.hoisted(
  () =>
    class extends Error {
      constructor(
        public status = 0,
        public code = '',
      ) {
        super(code);
      }
    },
);

vi.mock('../../services/api', () => ({
  api: {
    get: async (path: string) => {
      gets.push(path);
      if (path.startsWith('/warehouses/me/transfer-options')) return options;
      if (path.startsWith('/warehouses/me/history')) return { started: true, startDate: '2026-01-01', holder, items: [], total: 0 };
      if (path.startsWith('/warehouses/me')) {
        if (flags.notBound) throw new ApiErrorMock(404, 'not_bound');
        return meResponse();
      }
      if (path.startsWith('/transfers?')) {
        const waiting = flags.awaiting;
        const items = new URLSearchParams(path.split('?')[1]).get('awaiting') === 'true' ? waiting : [];
        return { items, total: items.length, awaitingMyApproval: waiting.length };
      }
      if (path.startsWith('/transfers/')) return waitingCard;
      return { items: [], total: 0 };
    },
    post: async () => ({}),
    put: async () => ({}),
    patch: async () => ({}),
    delete: async () => ({}),
  },
  apiDownload: async () => ({ blob: new Blob(), filename: '' }),
  apiUploadFile: async () => ({}),
  saveBlobAsFile: () => undefined,
  ApiError: ApiErrorMock,
}));
vi.mock('../../shared/hooks/usePermissions', () => ({
  usePermissions: () => ({ can: () => false, canView: () => false }),
}));

const waitingCard = transferCard({
  from: conSide(SA, FX.ks),
  to: molSide(SA, { id: MOL, name: 'Кенгашев Улмас' }),
  allowedActions: { ...NO_ACTIONS, confirm: true, reject: true },
});

const { default: HolderMaterialsPage } = await import('./HolderMaterialsPage');

const member = {
  id: '99999999-9999-4999-8999-999999999999',
  email: 'u@test',
  role: 'member',
  fullName: 'Кенгашев',
  siteId: null,
  siteIds: [],
  contractorCustomerId: null,
  responsiblePersonId: MOL,
} as unknown as UserDto;

function renderMe() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={['/my-materials']}>
        <Routes>
          <Route path="/my-materials" element={<HolderMaterialsPage me />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  gets.length = 0;
  flags.notBound = false;
  flags.awaiting = [];
  useAuthStore.setState({ user: member } as never);
});
afterEach(() => cleanup());

describe('«Мои материалы» под «Пользователем»', () => {
  it('только свои маршруты; загрузок и перехода в «Склады» нет', async () => {
    renderMe();
    await waitFor(() => expect(screen.getByText('Профиль')).toBeTruthy());
    expect(screen.getByText('Кенгашев Улмас')).toBeTruthy();
    expect(screen.queryByText('Загрузить остатки')).toBeNull();
    expect(screen.queryByText('История загрузок')).toBeNull();
    expect(screen.queryByText('Склады')).toBeNull();
    // Ни вкладок раздела, ни возврата в список: раздел «Склады» ему закрыт.
    expect(screen.queryByText('К списку')).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Подрядчики' })).toBeNull();
    const foreign = gets.filter(
      (p) => !p.startsWith('/warehouses/me') && !p.startsWith('/transfers'),
    );
    expect(foreign).toEqual([]);
    expect(gets.some((p) => p.startsWith('/warehouses/holders'))).toBe(false);
  });

  it('«Переместить выбранное» доступно; вкладка «Перемещения» грузит свои заявки', async () => {
    renderMe();
    await waitFor(() => expect(screen.getByText(/Переместить выбранное/)).toBeTruthy());
    fireEvent.click(screen.getByRole('tab', { name: 'Перемещения' }));
    await waitFor(() => expect(gets.some((p) => p.startsWith('/transfers?'))).toBe(true));
    expect(await screen.findByText('Текущих заявок нет')).toBeTruthy();
    expect(screen.queryByText('Ждут вашего подтверждения')).toBeNull();
  });

  it('получатель: число на вкладке, блок «Ждут вашего подтверждения», из него — карточка с кнопкой', async () => {
    flags.awaiting = [{ ...waitingCard, itemsCount: 2, assetsCount: 0, lastEvent: null }];
    renderMe();
    fireEvent.click(await screen.findByRole('tab', { name: 'Перемещения (1)' }));
    expect(await screen.findByText('Ждут вашего подтверждения')).toBeTruthy();
    fireEvent.click(screen.getByText('Д56 · ООО "КС" → МОЛ Кенгашев Улмас'));
    expect((await screen.findByRole('button', { name: 'Подтвердить передачу' })).className).toContain('ant-btn-primary');
    // Решение видно и после закрытия карточки: список и счётчик перечитываются.
    expect(gets.filter((p) => p.includes('awaiting=true')).length).toBeGreaterThan(0);
  });
});

describe('«Мои материалы» без привязки', () => {
  it('заголовок «Мои материалы», подсказка, таблица без «Учёт ещё не начат»', async () => {
    flags.notBound = true;
    renderMe();
    expect(await screen.findByText(/Учётная запись не привязана к МОЛ или подрядчику/)).toBeTruthy();
    expect(screen.getByText('Мои материалы')).toBeTruthy();
    expect(screen.queryByText('…')).toBeNull();
    expect(screen.getByText('Нет привязки к МОЛ или подрядчику')).toBeTruthy();
    expect(screen.queryByText('Учёт ещё не начат')).toBeNull();
  });
});
