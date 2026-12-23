// @vitest-environment jsdom
/**
 * «Склады» (этап Э3):
 *   - учёт не начат: админ видит «Начать учёт с даты», остальные — кто его начинает;
 *   - материалы держателя: карточки объектов, группы по объектам, «Переместить
 *     выбранное» только для позиций одного объекта; форма открывается заполненной
 *     строками со склада, и заявка уходит с ключом позиции и признаком;
 *   - форма: «больше доступного» — на одном объекте — ошибка у строки, между объектами — предупреждение;
 *   - «Объекты»: кто на складе объекта, открытие формы с отправителем;
 *   - меню: «Склады» у админа, менеджера и мониторинга, у инспектора — нет;
 *   - колонка «Учётка» (Э5c): роль, число учёток, не включённые.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserDto, WarehouseHolderResponse, WarehousePosition, WarehouseSiteHolder, WarehouseSiteResponse, WarehouseSitesResponse } from '@matcheck/contracts';
import { useAuthStore } from '../../stores/auth';

const MOL = '11111111-1111-4111-8111-111111111111';
const SA = '22222222-2222-4222-8222-222222222222';
const SB = '33333333-3333-4333-8333-333333333333';
const TODAY = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Moscow' });

const holder = { holder: `mol:${MOL}`, kind: 'mol' as const, id: MOL, name: 'Кенгашев Улмас Аллабердиевич', flag: null };
const pos = (site: { id: string; code: string; name: string }, name: string, patch: Partial<WarehousePosition> = {}): WarehousePosition => ({
  key: `n:${name.toLowerCase()}|шт|`,
  holder,
  site,
  name,
  unit: 'шт',
  itemKind: 'material',
  types: [],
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
  ...patch,
  free: patch.free ?? { qty: patch.qty ?? '10', available: patch.available ?? '10' },
  stored: patch.stored ?? { qty: '0', available: '0' },
});
const siteA = { id: SA, code: 'Д56', name: 'ЖК ДОМ 56' };
const siteB = { id: SB, code: 'ЗИЛ18', name: 'ЖК ЗИЛАРТ' };
const profile = pos(siteA, 'Профиль Т-образный', {
  key: 'n:профиль т-образный|погм|tolling_act',
  unit: 'пог. м',
  types: ['construction_materials'],
  qty: '276',
  reserved: '40',
  available: '236',
  purpose: 'tolling_act',
  inTransit: [
    { transferId: '44444444-4444-4444-8444-444444444444', displayId: 15, counterSite: { id: SB, code: 'ПРИМ14', name: 'Прима' }, qty: '40', arrived: false, shippedAt: null },
  ],
});
const holderResponse = (): WarehouseHolderResponse => ({
  started: true,
  startDate: '2026-01-01',
  date: TODAY,
  from: null,
  to: null,
  holder,
  sites: [
    { ...siteA, positions: 2 },
    { ...siteB, positions: 1 },
  ],
  items: [
    profile,
    pos(siteA, 'Держатель кассет'),
    pos(siteB, 'Уплотнитель', { types: ['office_materials', 'low_value'] }),
  ],
  total: 3,
  typeCounts: [
    { type: 'asset', positions: 1333 },
    { type: 'material', positions: 2 },
    { type: 'low_value', positions: 1 },
    { type: 'none', positions: 1 },
  ],
  unmatched: [],
  anchor: { uploadId: '55555555-5555-4555-8555-555555555555', asOfDate: '2026-01-10' },
});

const KS = 'contractor:cccccccc-0000-4000-8000-000000000001';
const siteHolder = (ref: string, name: string, patch: Partial<WarehouseSiteHolder> = {}): WarehouseSiteHolder => ({
  holder: ref,
  kind: ref.split(':')[0] as WarehouseSiteHolder['kind'],
  id: ref.split(':')[1]!,
  name,
  flag: null,
  positions: 0,
  assets: 0,
  stored: 0,
  siteKind: null,
  ...patch,
});
const sitesResponse = (): WarehouseSitesResponse => ({
  started: true,
  startDate: '2026-01-01',
  date: TODAY,
  items: [
    {
      ...siteA,
      mols: { holders: 1, positions: 2670, assets: 333 },
      contractors: { holders: 1, positions: 3, assets: 0 },
      total: { positions: 2673, assets: 333 },
      inTransitOut: 1,
      inTransitIn: 0,
    },
  ],
} as WarehouseSitesResponse);
const siteResponse = (): WarehouseSiteResponse => ({
  started: true,
  startDate: '2026-01-01',
  date: TODAY,
  site: siteA,
  mols: [siteHolder(`mol:${MOL}`, 'Кенгашев Улмас', { positions: 2670, assets: 333 })],
  contractors: [
    siteHolder(KS, 'ООО "КС"', { positions: 3, stored: 1, siteKind: 'realization' }),
    siteHolder('contractor:cccccccc-0000-4000-8000-000000000003', 'АО "МОНТАЖРЕГИОН"'),
    siteHolder('contractor_op:cccccccc-0000-4000-8000-000000000004', 'ООО "СВ ТИМ"', { positions: 1 }),
  ],
  otherMols: [],
});

const state = vi.hoisted(() => ({ started: true, posts: [] as { path: string; body: unknown }[], holders: [] as unknown[], gets: [] as string[], preview: {} as object }));

vi.mock('../../services/api', () => ({
  api: {
    get: async (path: string) => {
      state.gets.push(path);
      if (path.startsWith('/warehouses/settings')) return { startDate: state.started ? '2026-01-01' : null };
      if (path.startsWith(`/warehouses/holders/${encodeURIComponent(`mol:${MOL}`)}`)) return holderResponse();
      if (path.startsWith('/warehouses/sites/')) return siteResponse();
      if (path.startsWith('/warehouses/sites')) return sitesResponse();
      if (path.startsWith('/warehouses?')) {
        return { started: state.started, startDate: '2026-01-01', date: TODAY, items: state.holders, total: state.holders.length };
      }
      if (path.startsWith('/warehouses')) return { started: state.started, startDate: null, date: TODAY, items: [], total: 0, typeCounts: [], sites: [], unmatched: [] };
      return { items: [], total: 0 };
    },
    post: async (path: string, body: unknown) => {
      if (path.endsWith('/preview')) return { sameSite: false, lines: [], changes: [], ...state.preview };
      state.posts.push({ path, body });
      return { id: (body as { id: string }).id, displayId: 77, items: [] };
    },
    put: async () => ({ startDate: '2026-01-01' }),
    patch: async () => ({}),
    delete: async () => ({}),
  },
  apiDownload: async () => ({ blob: new Blob(), filename: '' }),
  apiUploadFile: async () => ({}),
  saveBlobAsFile: () => undefined,
  ApiError: class extends Error {},
}));
vi.mock('../../shared/hooks/usePermissions', () => ({
  usePermissions: () => ({ can: () => true, canView: () => true }),
}));
vi.mock('../../components/ResponsiblePersonSelect', () => ({
  ResponsiblePersonSelect: ({ placeholder }: { placeholder?: string }) => <span>{placeholder}</span>,
}));

const { default: WarehousesPage } = await import('./WarehousesPage');
const { default: HolderMaterialsPage } = await import('./HolderMaterialsPage');
const { filterByRole } = await import('../../app/layout/navItems');

const user = (role: UserDto['role']) =>
  ({ id: '99999999-9999-4999-8999-999999999999', email: 'u@test', role, fullName: 'Тест', siteId: null, siteIds: [] }) as unknown as UserDto;

function renderAt(path: string) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/warehouses" element={<WarehousesPage />} />
          <Route path="/warehouses/:holder" element={<HolderMaterialsPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  state.started = true;
  state.posts = [];
  state.holders = [];
  state.gets = [];
  state.preview = {};
  useAuthStore.setState({ user: user('manager') } as never);
});
afterEach(() => cleanup());

describe('«Склады»', () => {
  it('учёт не начат: админ видит «Начать учёт с даты», менеджер — кто начинает', async () => {
    state.started = false;
    useAuthStore.setState({ user: user('admin') } as never);
    renderAt('/warehouses');
    expect(await screen.findByText('Начать учёт с даты')).toBeTruthy();
    cleanup();
    useAuthStore.setState({ user: user('manager') } as never);
    renderAt('/warehouses');
    expect(await screen.findByText('Дату начала учёта задаёт администратор.')).toBeTruthy();
    expect(screen.queryByText('Начать учёт с даты')).toBeNull();
  });

  it('материалы держателя: карточки объектов, группы, пометки в пути', async () => {
    renderAt(`/warehouses/mol:${MOL}`);
    expect(await screen.findByText('Кенгашев Улмас Аллабердиевич')).toBeTruthy();
    expect(screen.getByText('Остатки загружены на начало 10.01.2026; дальше — приёмки и перемещения.')).toBeTruthy();
    // Карточки объектов и группы таблицы.
    expect(screen.getAllByText('Д56').length).toBeGreaterThan(0);
    expect(await screen.findByText('Профиль Т-образный')).toBeTruthy();
    expect(screen.getByText('П-15')).toBeTruthy();
    expect(screen.getByText(/в пути 40/)).toBeTruthy();
  });

  it('колонка «Тип»: один, два (позиция на двух счетах) и «—»', async () => {
    renderAt(`/warehouses/mol:${MOL}`);
    const typeCell = (name: string) => {
      const heads = [...document.querySelectorAll('thead th')].map((h) => h.textContent);
      const row = screen.getByText(name).closest('tr')!;
      return [...row.querySelectorAll('td')][heads.indexOf('Тип')]!;
    };
    await screen.findByText('Профиль Т-образный');
    expect(typeCell('Профиль Т-образный').textContent).toBe('Строительные материалы');
    expect([...typeCell('Уплотнитель').querySelectorAll('div')].map((d) => d.textContent)).toEqual([
      'Офисные материалы',
      'МБП',
    ]);
    expect(typeCell('Держатель кассет').textContent).toBe('—');
  });

  it('фильтр «Тип»: группы с числом позиций, выбор уходит на сервер', async () => {
    renderAt(`/warehouses/mol:${MOL}`);
    await screen.findByText('Профиль Т-образный');
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Тип материала' }));
    expect(await screen.findByText(/^Все ОС \(1\s333\)$/)).toBeTruthy();
    expect(screen.getByText('Все материалы (2)')).toBeTruthy();
    expect(screen.getByText('Не указан (1)')).toBeTruthy();
    fireEvent.click(screen.getByText('МБП (1)'));
    await waitFor(() => expect(state.gets.some((p) => /[?&]type=low_value\b/.test(p))).toBe(true));
  });

  it('старая ссылка os=1 — фильтр «Все ОС»; незнакомый тип в адресе не ломает страницу', async () => {
    renderAt(`/warehouses/mol:${MOL}?os=1`);
    await screen.findByText('Профиль Т-образный');
    expect(state.gets.some((p) => /[?&]type=asset\b/.test(p))).toBe(true);
    expect(screen.getByText(/^Все ОС/)).toBeTruthy();
    cleanup();
    state.gets = [];
    renderAt(`/warehouses/mol:${MOL}?mtype=10.08`);
    await screen.findByText('Профиль Т-образный');
    expect(state.gets.some((p) => /[?&]type=/.test(p))).toBe(false);
  });

  it('«Все позиции»: фильтр «Тип» есть и уходит на сервер', async () => {
    renderAt('/warehouses?tab=items&mtype=workwear');
    expect(await screen.findByRole('combobox', { name: 'Тип материала' })).toBeTruthy();
    await waitFor(() =>
      expect(state.gets.some((p) => p.startsWith('/warehouses/items') && /type=workwear/.test(p))).toBe(true),
    );
  });

  it('«Переместить выбранное»: только позиции одного объекта; заявка уходит с ключом и признаком', async () => {
    renderAt(`/warehouses/mol:${MOL}`);
    await screen.findByText('Профиль Т-образный');
    const button = screen.getByRole('button', { name: /Переместить выбранное/ });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    const rowOf = (text: string) => screen.getByText(text).closest('tr')!;
    fireEvent.click(within(rowOf('Профиль Т-образный')).getByRole('checkbox'));
    fireEvent.click(within(rowOf('Уплотнитель')).getByRole('checkbox'));
    // Два объекта — нельзя.
    expect((screen.getByRole('button', { name: /Переместить выбранное/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(rowOf('Уплотнитель')).getByRole('checkbox'));
    const ready = screen.getByRole('button', { name: /Переместить выбранное \(1\)/ });
    expect((ready as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(ready);

    // Форма: объект и отправитель зафиксированы, количество — всё доступное.
    const dialog = await screen.findByRole('dialog');
    const locked = (name: string) => (within(dialog).getByRole('combobox', { name }) as HTMLInputElement).disabled;
    expect([locked('Объект'), locked('От кого'), locked('Кому')]).toEqual([true, true, false]);
    expect((within(dialog).getByRole('spinbutton', { name: 'Передать' }) as HTMLInputElement).value).toBe('236');
  });
});

describe('список ответственных', () => {
  it('понятные заголовки; «1 перемещение» раскрывает маршрут, получателя и позиции; последняя операция с видом', async () => {
    state.holders = [
      {
        ...holder,
        sites: [{ ...siteA, positions: 306 }],
        positions: 306,
        inTransitOut: [
          {
            transferId: '44444444-4444-4444-8444-444444444444',
            displayId: 15,
            fromSite: siteA,
            toSite: { id: SB, code: 'ПРИМ14', name: 'Прима' },
            counterHolder: { holder: 'mol:x', kind: 'mol', id: '77777777-7777-4777-8777-777777777777', name: 'Студзинский Виктор Михайлович', flag: null },
            shippedAt: '2026-12-16T07:20:00.000Z',
            arrived: false,
            positions: 3,
          },
        ],
        inTransitIn: [],
        lastMovementAt: '2026-12-15T21:30:00.000Z',
        lastMovementKind: 'transfer_out',
      },
    ];
    renderAt('/warehouses');
    expect(await screen.findByText('Кенгашев Улмас Аллабердиевич')).toBeTruthy();
    for (const title of ['Ответственный (МОЛ)', 'Позиций на учёте', 'Отправлено (в пути)', 'Ожидается (в пути)', 'Последняя операция']) {
      expect(screen.getAllByText(title).length).toBeGreaterThan(0);
    }
    expect(screen.getByText('Ответственные (МОЛ)')).toBeTruthy();
    // Дата по Москве: 15.12 21:30 UTC — уже 16.12.
    expect(screen.getByText('16.12.2026')).toBeTruthy();
    expect(screen.getByText(/· передано/)).toBeTruthy();
    fireEvent.click(screen.getByText('1 перемещение'));
    expect(await screen.findByText('П-15')).toBeTruthy();
    expect(screen.getByText(/получатель Студзинский Виктор Михайлович/)).toBeTruthy();
    expect(screen.getByText(/3 позиции/)).toBeTruthy();
    expect(screen.getByText('в пути')).toBeTruthy();
  });

  it('«Учётка»: роль одной учётки, число нескольких, не включённые серым; без учёток и без поля — прочерк', async () => {
    const row = (n: number, name: string, accounts?: object) => ({
      ...holder,
      holder: `mol:0000000${n}-0000-4000-8000-000000000000`,
      id: `0000000${n}-0000-4000-8000-000000000000`,
      name,
      sites: [],
      positions: 0,
      inTransitOut: [],
      inTransitIn: [],
      lastMovementAt: null,
      lastMovementKind: null,
      ...(accounts ? { accounts } : {}),
    });
    state.holders = [
      row(1, 'Пользователь Один', { active: 1, inactive: 0, role: 'member' }),
      row(2, 'Менеджер Два', { active: 1, inactive: 0, role: 'manager' }),
      row(3, 'Подрядчик Три', { active: 2, inactive: 1, role: null }),
      row(4, 'Заявки Четыре', { active: 0, inactive: 2, role: null }),
      row(5, 'Заявка Пять', { active: 0, inactive: 1, role: null }),
      row(6, 'Без учётки Шесть', { active: 0, inactive: 0, role: null }),
      row(7, 'Старый API Семь'),
    ];
    renderAt('/warehouses');
    expect(await screen.findByText('Пользователь Один')).toBeTruthy();
    expect(screen.getAllByText('Учётка').length).toBeGreaterThan(0);
    const lastCell = (name: string) => {
      const cells = screen.getByText(name).closest('tr')!.querySelectorAll('td');
      return cells[cells.length - 1]!.textContent;
    };
    expect(lastCell('Пользователь Один')).toBe('Пользователь');
    expect(lastCell('Менеджер Два')).toBe('Менеджер');
    // Не включённые — второй строкой.
    expect(lastCell('Подрядчик Три')).toBe('2 учётки+1 не включена');
    expect(lastCell('Заявки Четыре')).toBe('2 не включены');
    expect(lastCell('Заявка Пять')).toBe('не включена');
    expect(lastCell('Без учётки Шесть')).toBe('—');
    expect(lastCell('Старый API Семь')).toBe('—');
  });

  it('склонение: 1 перемещение, 2 перемещения, 5 перемещений', async () => {
    const { plural } = await import('./shared');
    const f = (n: number) => plural(n, 'перемещение', 'перемещения', 'перемещений');
    expect([1, 2, 4, 5, 11, 12, 21, 22, 25, 111].map(f)).toEqual([
      'перемещение', 'перемещения', 'перемещения', 'перемещений', 'перемещений', 'перемещений',
      'перемещение', 'перемещения', 'перемещений', 'перемещений',
    ]);
  });
});

describe('вкладка «Объекты»', () => {
  const openSite = async () => {
    renderAt('/warehouses?tab=sites');
    fireEvent.click(await screen.findByText('Д56'));
    await screen.findByText(/^Центральный склад Д56/);
  };

  it('склад объекта — материалы МОЛ и подрядчиков; без остатка — одной строкой', async () => {
    await openSite();
    expect(screen.getByText('с объекта 1')).toBeTruthy();
    expect(screen.getByText('Кенгашев Улмас')).toBeTruthy();
    expect(screen.getByText('ООО "КС"')).toBeTruthy();
    expect(screen.getByText('на хранении 1')).toBeTruthy();
    expect(screen.queryByText('АО "МОНТАЖРЕГИОН"')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Ещё без остатка: 1' }));
    expect(screen.getByText('АО "МОНТАЖРЕГИОН"')).toBeTruthy();
    // Нет в справочнике подрядчиков — стороной перемещения быть не может.
    const row = screen.getByText('ООО "СВ ТИМ"').closest('tr')!;
    expect((within(row).getByRole('button', { name: /Переместить/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('«Переместить» у подрядчика — форма с объектом и отправителем', async () => {
    await openSite();
    fireEvent.click(within(screen.getByText('ООО "КС"').closest('tr')!).getByRole('button', { name: /Переместить/ }));
    const dialog = (await screen.findByText('Новое перемещение')).closest<HTMLElement>('.ant-modal')!;
    await waitFor(() => expect(within(dialog).getByText('ООО "КС"')).toBeTruthy());
    expect(within(dialog).getByText('Выберите, кому')).toBeTruthy();
    cleanup();
    await openSite();
    fireEvent.click(screen.getByRole('button', { name: /Переместить со склада/ }));
    const d2 = (await screen.findByText('Новое перемещение')).closest<HTMLElement>('.ant-modal')!;
    expect(within(d2).getByText('Центральный склад')).toBeTruthy();
  });
});

describe('меню', () => {
  it('«Склады» — у админа, менеджера и мониторинга, у инспектора нет', () => {
    const has = (role: UserDto['role']) => filterByRole(role).some((n) => n.key === 'warehouses');
    expect(has('admin')).toBe(true);
    expect(has('manager')).toBe(true);
    expect(has('monitor')).toBe(true);
    expect(has('inspector_kpp')).toBe(false);
    expect(has('contractor')).toBe(false);
  });
});

describe('строка со склада → тело заявки', () => {
  it('больше доступного: на одном объекте отправить нельзя, между объектами — предупреждение', async () => {
    const { TransferFormModal } = await import('../transfers/TransferFormModal');
    const { draftFromPosition } = await import('../transfers/StockPickerModal');
    const show = (sameSite: boolean) =>
      render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <MemoryRouter>
            <TransferFormModal
              editing={null}
              initial={{ fromSiteId: SA, toSiteId: sameSite ? undefined : SB, sameSite, from: `mol:${MOL}`, to: 'mol:66666666-6666-4666-8666-666666666666', items: [{ ...draftFromPosition(profile), qty: '300' }] }}
              onClose={() => undefined}
              onSaved={() => undefined}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    state.preview = {
      changes: [],
      lines: [{ lineNo: 1, status: 'not_enough', available: '236', sourceKey: profile.key, purpose: 'tolling_act', types: [], candidates: [] }],
    };
    const send = () => screen.getByRole('button', { name: 'Отправить на согласование' }) as HTMLButtonElement;
    show(true);
    expect(await screen.findByText('Доступно 236, указано 300')).toBeTruthy();
    expect(send().disabled).toBe(true);
    cleanup();
    show(false);
    expect(await screen.findByText(/Доступно 236, указано 300 — отправить можно/)).toBeTruthy();
    expect(send().disabled).toBe(false);
  });

  it('ключ позиции и признак уходят на сервер', async () => {
    const { TransferFormModal } = await import('../transfers/TransferFormModal');
    const { draftFromPosition } = await import('../transfers/StockPickerModal');
    const saved = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <TransferFormModal
            editing={null}
            lockFrom
            initial={{ fromSiteId: SA, toSiteId: SB, sameSite: false, from: `mol:${MOL}`, to: 'mol:66666666-6666-4666-8666-666666666666', items: [draftFromPosition(profile)] }}
            onClose={() => undefined}
            onSaved={saved}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Отправить на согласование' }));
    await waitFor(() => expect(state.posts.some((p) => p.path === '/transfers')).toBe(true));
    const body = state.posts.find((p) => p.path === '/transfers')!.body as { items: Record<string, unknown>[] };
    expect(body.items[0]).toMatchObject({
      nameRaw: 'Профиль Т-образный',
      unit: 'пог. м',
      qty: '236',
      sourceKey: 'n:профиль т-образный|погм|tolling_act',
      purpose: 'tolling_act',
    });
  });
});
