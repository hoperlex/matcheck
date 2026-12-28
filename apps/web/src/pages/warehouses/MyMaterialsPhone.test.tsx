// @vitest-environment jsdom
/**
 * «Пользователь» (МОЛ, подрядчик) с телефона — весь путь в настоящей оболочке портала: нижние
 * вкладки, материалы карточками, «Переместить», отправка и подтверждение получателем. Быстрое
 * двойное касание отправляет запрос один раз.
 */
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserDto, WarehouseHolderResponse, WarehousePosition, WarehouseTransferOptions } from '@matcheck/contracts';
import { useAuthStore } from '../../stores/auth';
import { FX, NO_ACTIONS, conSide, molSide, transferCard } from '../transfers/transferCard.fixture';

const MOL = '11111111-1111-4111-8111-111111111111';
const TO = '12121212-1212-4212-8212-121212121212';
const SA = { id: '22222222-2222-4222-8222-222222222222', code: 'Д56', name: 'ЖК ДОМ 56' };
const SB = { id: '33333333-3333-4333-8333-333333333333', code: 'ПРИМ14', name: 'Приморский' };
const TODAY = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Moscow' });
const holder = { holder: `mol:${MOL}`, kind: 'mol' as const, id: MOL, name: 'Кенгашев Улмас', flag: null };

const position = (name: string, qty: string, available: string): WarehousePosition => ({
  key: `n:${name}|шт|`,
  holder,
  site: SA,
  name,
  unit: 'шт',
  itemKind: 'material',
  types: ['low_value'],
  inventoryNumber: null,
  purpose: null,
  qty,
  opening: null,
  received: null,
  transferIn: null,
  transferOut: null,
  correction: null,
  inTransit: [],
  shortages: [],
  reserved: '0',
  available,
  free: { qty, available },
  stored: { qty: '0', available: '0' },
});
const me: WarehouseHolderResponse = {
  started: true,
  startDate: '2026-01-01',
  date: TODAY,
  from: null,
  to: null,
  holder,
  sites: [
    { ...SA, positions: 3 },
    { ...SB, positions: 0 },
  ],
  items: [position('Профиль', '10', '10'), position('Уголок', '7', '4'), position('Швеллер', '5', '0')],
  total: 3,
  typeCounts: [{ type: 'low_value', positions: 3 }],
  unitCounts: [{ unit: 'шт', positions: 3 }],
  siteTotals: [{ siteId: SA.id, positions: 3 }],
  unmatched: [],
  anchor: null,
};
const options: WarehouseTransferOptions = {
  holder,
  fromSites: [SA],
  toSites: [SA, SB],
  recipients: [{ id: TO, name: 'Доброход Никита' }],
  contractors: [],
  units: [{ code: 'шт', name: 'штука' }],
};

const incoming = transferCard({
  from: conSide(SA, FX.ks),
  to: molSide(SA, { id: MOL, name: 'Кенгашев Улмас' }),
  allowedActions: { ...NO_ACTIONS, confirm: true, reject: true },
});
const row = (id: string, displayId: number) => ({ ...incoming, id, displayId, itemsCount: 1, assetsCount: 0, lastEvent: null });
const WAITING = row(incoming.id, 84);
const OTHER = row('99999999-0000-4000-8000-000000000001', 70);

const net = vi.hoisted(() => ({ gets: [] as string[], posts: [] as { path: string; body: unknown }[] }));

vi.mock('../../services/api', () => ({
  api: {
    get: async (path: string) => {
      net.gets.push(path);
      if (path.startsWith('/warehouses/me/transfer-options')) return options;
      if (path.startsWith('/warehouses/me/trail'))
        return {
          name: 'Профиль',
          unit: 'шт',
          purpose: null,
          now: [{ holder, site: SA, qty: '10' }],
          entries: [
            { key: 'n:профиль|шт|', at: '2026-12-25T10:00:00.000Z', kind: 'transfer_in', name: 'Профиль', unit: 'шт', purpose: null, qty: '10', storedQty: null, balanceAfter: '10', holder, site: SA, counterHolder: null, counterSite: SA, transferId: incoming.id, transferDisplayId: 84, deliveryId: null, deliveryDisplayId: null, uploadId: null, vehiclePlate: null, viaCentral: false },
          ],
        };
      if (path.startsWith('/warehouses/me/history')) return { started: true, startDate: '2026-01-01', holder, items: [], total: 0 };
      if (path.startsWith('/warehouses/me')) return me;
      if (path.startsWith('/transfers?')) {
        const items = new URLSearchParams(path.split('?')[1]).get('awaiting') === 'true' ? [WAITING] : [WAITING, OTHER];
        return { items, total: items.length, awaitingMyApproval: 1 };
      }
      if (path.startsWith('/transfers/')) return incoming;
      return { items: [], total: 0 };
    },
    post: async (path: string, body: unknown) => {
      net.posts.push({ path, body });
      if (path.includes('/preview')) return { lines: [], changes: [] };
      return transferCard({ allowedActions: NO_ACTIONS });
    },
    put: async () => ({}),
    patch: async () => ({}),
    delete: async () => ({}),
  },
  apiDownload: async () => ({ blob: new Blob(), filename: '' }),
  apiUploadFile: async () => ({}),
  saveBlobAsFile: () => undefined,
  ApiError: class extends Error {},
}));
vi.mock('../../shared/hooks/usePermissions', () => ({
  usePermissions: () => ({ can: () => false, canView: () => false, hasCapability: () => false }),
}));

const { default: HolderMaterialsPage } = await import('./HolderMaterialsPage');
const { MobileLayout } = await import('../../app/layout/MobileLayout');

let address = '';
function Address() {
  const l = useLocation();
  address = l.pathname + l.search;
  return null;
}
function open(path = '/my-materials') {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[path]}>
        <Address />
        <Routes>
          <Route element={<MobileLayout />}>
            <Route path="/my-materials" element={<HolderMaterialsPage me />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
/** Второе касание приходит раньше, чем экран перерисован и кнопка погасла. */
const doubleTap = (el: HTMLElement) =>
  act(() => {
    fireEvent.click(el);
    fireEvent.click(el);
  });
const nav = () => within(screen.getByRole('navigation', { name: 'Разделы' }));
const commands = () => net.posts.filter((p) => !p.path.includes('/preview'));

// Оболочка портала с окнами рисуется долго: под полным прогоном секунды по умолчанию мало.
configure({ asyncUtilTimeout: 8000 });

const was = window.innerWidth;
const width = (px: number) => Object.defineProperty(window, 'innerWidth', { value: px, configurable: true, writable: true });
beforeEach(() => {
  width(390);
  net.gets.length = 0;
  net.posts.length = 0;
  useAuthStore.setState({
    user: { id: '99999999-9999-4999-8999-999999999999', email: 'u@test', role: 'member', fullName: 'Кенгашев', siteId: null, siteIds: [], contractorCustomerId: null, responsiblePersonId: MOL } as unknown as UserDto,
  } as never);
});
afterEach(() => {
  cleanup();
  width(was);
});

describe('«Пользователь» с телефона', () => {
  it('три раздела внизу, бокового меню нет; объект при переходе остаётся', async () => {
    open(`/my-materials?site=${SA.id}`);
    expect(await screen.findByText('Профиль')).toBeTruthy();
    expect(document.querySelector('.anticon-menu')).toBeNull();
    expect(nav().getAllByRole('button').map((b) => b.textContent)).toEqual(['Материалы', expect.stringContaining('Перемещения'), 'История']);
    // Те же разделы вкладками над списком не повторяются.
    expect(screen.queryByRole('tab')).toBeNull();
    fireEvent.click(nav().getByRole('button', { name: 'История' }));
    expect(address).toBe(`/my-materials?site=${SA.id}&tab=history`);
    fireEvent.click(nav().getByRole('button', { name: 'Материалы' }));
    expect(address).toBe(`/my-materials?site=${SA.id}`);
  });

  it('материалы — карточками: количество видно; то, что уже в заявках, не отмечается', async () => {
    open();
    const free = (await screen.findByRole('checkbox', { name: /Профиль/ })) as HTMLInputElement;
    expect(document.querySelector('table')).toBeNull();
    expect(free.closest('label')!.textContent).toBe('Профиль10 шт');
    expect(screen.getByText('Можно передать 4 шт: остальное в заявках или в пути')).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: /Швеллер/ }) as HTMLInputElement).disabled).toBe(true);
    // Кнопки нет, пока ничего не отмечено.
    expect(screen.queryByRole('button', { name: /Переместить/ })).toBeNull();
  });

  it('отметил → «Переместить» → кому → «Отправить»: двойное касание — одна заявка', async () => {
    open();
    fireEvent.click(await screen.findByRole('checkbox', { name: /Уголок/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Переместить \(1\)/ }));
    const line = within(await screen.findByTestId('transfer-line'));
    expect(line.getByText('Уголок')).toBeTruthy();
    expect((line.getByRole('spinbutton') as HTMLInputElement).value).toBe('4');
    // Необязательное свёрнуто, отправитель — он сам.
    expect(screen.queryByText('От кого')).toBeNull();
    expect(screen.queryByPlaceholderText('Необязательно')).toBeNull();
    const send = () => screen.getByRole('button', { name: 'Отправить' }) as HTMLButtonElement;
    expect(send().disabled).toBe(true);
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Кому' }));
    const recipient = () => [...document.querySelectorAll('.ant-select-item-option')].find((o) => o.textContent === 'Доброход Никита');
    await waitFor(() => expect(recipient()).toBeTruthy());
    fireEvent.click(recipient()!);
    await waitFor(() => expect(send().disabled).toBe(false));
    const button = send();
    doubleTap(button);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Отправить' })).toBeNull());
    expect(commands()).toHaveLength(1);
    expect(commands()[0]).toMatchObject({
      path: '/transfers',
      body: {
        from: { kind: 'mol', siteId: SA.id, molId: MOL },
        to: { kind: 'mol', siteId: SA.id, molId: TO },
        viaCentral: false,
        items: [{ nameRaw: 'Уголок', unit: 'шт', qty: '4' }],
      },
    });
  });

  it('получатель: ждущая заявка — один раз, с кнопкой; подтверждение — один запрос', async () => {
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Перемещения, ждут подтверждения: 1' }));
    expect(await screen.findByText('Ждут вашего подтверждения: 1')).toBeTruthy();
    expect(await screen.findByText('Остальные')).toBeTruthy();
    expect(screen.getAllByText(/№\s*84/)).toHaveLength(1);
    expect(screen.getAllByText(/№\s*70/)).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /Посмотреть и подтвердить/ }));
    const main = await screen.findByRole('button', { name: 'Подтвердить передачу' });
    // Материалы и количество — на том же экране, что и решение; «Отклонить» — не в меню.
    expect(screen.getByText('Труба')).toBeTruthy();
    expect(screen.getByText('Ждёт вашего подтверждения')).toBeTruthy();
    expect(main.closest('.ant-modal-footer')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Отклонить' })).toBeTruthy();
    fireEvent.click(main);
    const ok = await screen.findByRole('button', { name: 'Подтвердить' });
    doubleTap(ok);
    await waitFor(() => expect(commands().length).toBeGreaterThan(0));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Подтвердить' })).toBeNull());
    expect(commands().map((c) => c.path)).toEqual([`/transfers/${incoming.id}/confirm`]);
  });

  it('путь материала: перемещение открывается здесь же, а не в закрытых «Операциях»', async () => {
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Путь материала: Профиль' }));
    fireEvent.click(await screen.findByText(/перемещение №\s*84/));
    expect(await screen.findByRole('button', { name: 'Подтвердить передачу' })).toBeTruthy();
    expect(address).toBe('/my-materials');
  });

  it('на компьютере — прежняя таблица и вкладки', async () => {
    width(1366);
    open();
    expect(await screen.findByRole('tab', { name: /Перемещения/ })).toBeTruthy();
    expect(document.querySelector('table')).toBeTruthy();
    expect(await screen.findByText(/Переместить выбранное/)).toBeTruthy();
  });
});
