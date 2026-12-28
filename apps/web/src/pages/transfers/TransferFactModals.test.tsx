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
import { FX, NO_ACTIONS, cardItem, centralSide, conSide, molSide, transferCard } from './transferCard.fixture';

const TID = FX.id;
const TO = FX.siteB.id;
const SHIP = '99999999-9999-4999-8999-999999999999';
const DELIVERY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const card = (patch: Partial<Transfer> = {}): Transfer =>
  transferCard({
    state: 'approved',
    version: 2,
    approvedBy: { id: '12121212-1212-4212-8212-121212121212', name: 'Менеджер Б' },
    approvedAt: '2026-12-15T10:30:00.000Z',
    allowedActions: { ...NO_ACTIONS, cancel: true },
    ...patch,
  });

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
  posts: [] as { path: string; body: unknown }[],
  preview: null as unknown,
  site: null as unknown,
  reject: null as null | { path: string; code: string; message: string },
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
      if (path.startsWith('/warehouses/sites/')) return state.site;
      return state.card;
    },
    post: async (path: string, body: unknown) => {
      if (path.endsWith('/preview')) return state.preview;
      state.posts.push({ path, body });
      if (state.reject && path.endsWith(state.reject.path)) {
        throw Object.assign(new Error(state.reject.message), { code: state.reject.code });
      }
      return state.card;
    },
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

const { ApproveModal, TransferFactModal } = await import('./TransferFactModals');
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
  state.posts = [];
  state.reject = null;
  state.preview = { sameSite: true, lines: [], changes: [] };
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

const client2 = (node: React.ReactNode) =>
  render(<QueryClientProvider client={client()}>{node}</QueryClientProvider>);
const noop = () => undefined;
/** Переход на одном объекте: КС → ФОРТЭКС. */
const handover = (patch: Partial<Transfer> = {}) =>
  card({ from: conSide(FX.siteA, FX.ks), to: conSide(FX.siteA, FX.fx), ...patch });

describe('«Подтвердить передачу» на одном объекте', () => {
  it('заявленное подставлено, машины нет, планшетных отгрузок не ищем; уходит версия', async () => {
    const onDone = vi.fn();
    client2(<TransferFactModal kind="receive" transfer={handover()} onClose={noop} onDone={onDone} />);
    const qty = screen.getByRole('spinbutton', { name: 'Передать: Труба' }) as HTMLInputElement;
    expect(qty.value).toBe('12');
    expect(screen.queryByPlaceholderText('Госномер')).toBeNull();
    fireEvent.change(qty, { target: { value: '9' } });
    expect(await screen.findByText(/Труба: 12 → 9/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Подтвердить' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(state.posts).toHaveLength(1);
    expect(state.posts[0]!.body).toMatchObject({ version: 2, items: [{ qty: '9' }] });
    expect(state.gets.some((p) => p.includes('link-candidates'))).toBe(false);
  });

  it('заявку изменили — понятное сообщение, повтор идёт с тем же id приёмки', async () => {
    state.reject = { path: '/receive', code: 'version_conflict', message: 'version_conflict' };
    client2(<TransferFactModal kind="receive" transfer={handover()} onClose={noop} onDone={noop} />);
    fireEvent.click(screen.getByRole('button', { name: 'Подтвердить' }));
    expect(await screen.findByText(/Заявку изменили, пока окно было открыто/)).toBeTruthy();
    state.reject = null;
    // Сообщение появляется раньше, чем кнопка выходит из «загрузки».
    fireEvent.click(await screen.findByRole('button', { name: 'Подтвердить' }));
    await waitFor(() => expect(state.posts).toHaveLength(2));
    const ids = state.posts.map((p) => (p.body as { deliveryId: string }).deliveryId);
    expect(ids[0]).toBe(ids[1]);
  });
});

describe('таблица количества на телефоне', () => {
  const was = window.innerWidth;
  const width = (w: number) => Object.defineProperty(window, 'innerWidth', { value: w, configurable: true, writable: true });
  afterEach(() => width(was));
  const heads = () => [...document.querySelectorAll('.ant-table-thead th')].map((th) => th.textContent);

  it('два столбца без прокрутки вбок: заявленное — под наименованием, поле количества на виду', async () => {
    width(390);
    const onDone = vi.fn();
    client2(<TransferFactModal kind="receive" transfer={handover()} onClose={noop} onDone={onDone} />);
    expect(heads()).toEqual(['Позиция', 'Передать']);
    expect(document.querySelector('.ant-table-content[style*="overflow"]')).toBeNull();
    expect(screen.getByText('№ 1 · заявлено 12 шт')).toBeTruthy();
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Передать: Труба' }), { target: { value: '9' } });
    fireEvent.click(screen.getByRole('button', { name: 'Подтвердить' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(state.posts[0]!.body).toMatchObject({ items: [{ transferItemId: cardItem().id, qty: '9' }] });
  });

  it('между объектами: отгруженное тоже под наименованием, несверенное — прочерк', () => {
    width(390);
    const items = [cardItem({ shippedQty: '10' }), cardItem({ id: '88888888-8888-4888-8888-888888888889', lineNo: 2, nameRaw: 'Кабель', unit: 'м' })];
    renderFact('receive', card({ items }));
    expect(heads()).toEqual(['Позиция', 'Факт']);
    expect(screen.getByText('№ 1 · заявлено 12 шт · отгружено 10')).toBeTruthy();
    expect(screen.getByText('№ 2 · заявлено 12 м · отгружено —')).toBeTruthy();
  });

  it('на компьютере — прежние столбцы', () => {
    width(1366);
    renderFact('receive', card({ items: [cardItem({ shippedQty: '10' })] }));
    expect(heads()).toEqual(['#', 'Позиция', 'Ед.', 'Заявлено', 'Отгружено', 'Факт']);
    expect(screen.queryByText(/заявлено 12/)).toBeNull();
  });
});

describe('«Подтвердить передачу» одной кнопкой (kind = confirm)', () => {
  const waiting = (patch: Partial<Transfer> = {}) => handover({ state: 'requested', approvedAt: null, approvedBy: null, ...patch });
  const ok = () => screen.getByRole('button', { name: /Подтвердить$/ }) as HTMLButtonElement;
  const line = (lineNo: number, status: string, available: string | null) => ({
    lineNo, status, available, sourceKey: null, purpose: null, types: [], candidates: [],
  });

  it('уходит одним запросом: приёмка, версия, количество; повтор после отказа — с тем же id приёмки', async () => {
    state.reject = { path: '/confirm', code: 'version_conflict', message: 'version_conflict' };
    const onDone = vi.fn();
    client2(<TransferFactModal kind="confirm" transfer={waiting()} onClose={noop} onDone={onDone} />);
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Передать: Труба' }), { target: { value: '9' } });
    fireEvent.click(ok());
    expect(await screen.findByText(/Заявку изменили, пока окно было открыто/)).toBeTruthy();
    // Введённое осталось: человек видит новые данные и подтверждает ещё раз.
    expect((screen.getByRole('spinbutton', { name: 'Передать: Труба' }) as HTMLInputElement).value).toBe('9');
    state.reject = null;
    await waitFor(() => expect(ok().className).not.toContain('loading'));
    fireEvent.click(ok());
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(state.posts.map((p) => p.path)).toEqual([`/transfers/${TID}/confirm`, `/transfers/${TID}/confirm`]);
    expect(state.posts[1]).toEqual(state.posts[0]);
    expect(state.posts[0]!.body).toEqual({
      deliveryId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      version: 2,
      comment: null,
      items: [{ transferItemId: cardItem().id, qty: '9' }],
    });
  });

  it('ноль по всем строкам или пустое количество — подтвердить нельзя, подсказка про «Отклонить»', () => {
    client2(<TransferFactModal kind="confirm" transfer={waiting()} onClose={noop} onDone={noop} />);
    const qty = screen.getByRole('spinbutton', { name: 'Передать: Труба' });
    expect(ok().disabled).toBe(false);
    fireEvent.change(qty, { target: { value: '0' } });
    expect(ok().disabled).toBe(true);
    expect(screen.getByText(/Чтобы ничего не принимать, закройте окно и нажмите «Отклонить»/)).toBeTruthy();
    fireEvent.change(qty, { target: { value: '' } });
    expect(ok().disabled).toBe(true);
  });

  it('получателю — предупреждение без чисел; тому, кому остаток открыт, — с числом', async () => {
    const change = (holder: string, qty: object) => ({
      holder: { kind: 'mol', id: holder, name: holder }, site: { id: 's', code: 'САД', name: 'Сад' },
      name: 'Труба', unit: 'м', purpose: null, stored: null, qty,
    });
    state.preview = {
      sameSite: true,
      changes: [
        change('Бегас', { before: null, after: null, delta: '-1207' }),
        change('Асроров', { before: '3', after: '1210', delta: '1207' }),
      ],
      lines: [line(1, 'not_enough', null), line(2, 'unknown', null)],
    };
    client2(<TransferFactModal kind="confirm" transfer={waiting()} onClose={noop} onDone={noop} />);
    const short = (await screen.findByText(/У отправителя числится меньше, чем указано/)).closest('.ant-alert')!;
    expect(short.textContent).toBe('У отправителя числится меньше, чем указано — столько передать нельзястрока 1');
    const absent = screen.getByText('У отправителя эта позиция не числится').closest('.ant-alert')!;
    expect(absent.textContent).toContain('строка 2');
    // Остаток отправителя скрыт: «−1 207» в столбце остатков читалось бы как минус.
    const changes = screen.getByTestId('transfer-changes').textContent!.replace(/\s/g, ' ');
    expect(changes).toContain('МОЛ Бегас: спишется 1 207');
    expect(changes).toContain('МОЛ Асроров: 3 → 1 210');
    cleanup();

    state.preview = { sameSite: false, changes: [], lines: [line(1, 'not_enough', '60')] };
    client2(<ApproveModal transfer={card()} onClose={noop} onDone={noop} />);
    const between = (await screen.findByText(/после приёмки у него может остаться минус/)).closest('.ant-alert')!;
    expect(between.textContent).toContain('доступно 60');
  });
});

describe('«Подтвердить»: МОЛ склада оставлен подтверждающему', () => {
  it('без выбора МОЛ кнопка закрыта; отправителя в списке нет; выбор уходит в toMolId', async () => {
    const site = FX.siteA;
    const holderOf = (m: { id: string; name: string }) => ({
      holder: `mol:${m.id}`, kind: 'mol', id: m.id, name: m.name, flag: null, positions: 1, assets: 0, stored: 0, siteKind: null,
    });
    state.site = { started: true, startDate: '2026-12-18', date: '2026-12-23', site, mols: [holderOf(FX.molA), holderOf(FX.molB)], contractors: [], otherMols: [] };
    const t = card({
      from: molSide(site, FX.molA),
      to: centralSide(site),
      movements: [
        {
          kind: 'move',
          from: { holder: holderOf(FX.molA), site, stored: false },
          to: { holder: null, site, stored: false },
        },
      ] as unknown as Transfer['movements'],
    });
    client2(<ApproveModal transfer={t} onClose={noop} onDone={noop} />);
    const ok = () => screen.getByRole('button', { name: 'Подтвердить' }) as HTMLButtonElement;
    expect(ok().disabled).toBe(true);
    await waitFor(() => expect(state.gets.some((p) => p.startsWith(`/warehouses/sites/${site.id}`))).toBe(true));
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'МОЛ склада' }));
    fireEvent.click(await screen.findByText(FX.molB.name, { selector: '.ant-select-item-option *' }));
    expect(screen.queryByText(FX.molA.name, { selector: '.ant-select-item-option *' })).toBeNull();
    expect(ok().disabled).toBe(false);
    fireEvent.click(ok());
    await waitFor(() => expect(state.posts).toHaveLength(1));
    expect(state.posts[0]).toEqual({ path: `/transfers/${TID}/approve`, body: { toMolId: FX.molB.id, version: 2 } });
  });
});

describe('исправление и отмена передачи', () => {
  const done = () =>
    handover({
      state: 'received',
      items: [cardItem({ receivedQty: '12' })],
      allowedActions: { ...NO_ACTIONS, correct: true, revoke: true },
    });
  const openMenu = async (item: string) => {
    renderCard();
    fireEvent.mouseEnter(await screen.findByRole('button', { name: /Ещё/ }));
    fireEvent.click(screen.getByRole('button', { name: /Ещё/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: item }));
  };

  it('«Исправить количество»: нужны новое количество и причина', async () => {
    state.card = done();
    await openMenu('Исправить количество');
    const ok = () => screen.getByRole('button', { name: 'Исправить' }) as HTMLButtonElement;
    await waitFor(() => expect(ok().disabled).toBe(true));
    fireEvent.change(screen.getByRole('textbox', { name: 'Причина' }), { target: { value: 'пересчитали' } });
    expect(ok().disabled).toBe(true);
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Передано: Труба' }), { target: { value: '10' } });
    expect(ok().disabled).toBe(false);
    fireEvent.click(ok());
    await waitFor(() => expect(state.posts).toHaveLength(1));
    expect(state.posts[0]).toMatchObject({
      path: `/transfers/${TID}/correct`,
      body: { version: 2, reason: 'пересчитали', items: [{ qty: '10' }] },
    });
  });

  it('«Отменить передачу»: материал уже передан дальше — отказ сервера виден в окне', async () => {
    state.card = done();
    state.reject = { path: '/revoke', code: 'dependent_movements', message: 'Сначала исправьте перемещение № 15: материал уже передан дальше' };
    await openMenu('Отменить передачу');
    const input = await screen.findByPlaceholderText('Причина (обязательно)');
    const ok = screen.getByRole('button', { name: 'Отменить передачу' }) as HTMLButtonElement;
    expect(ok.disabled).toBe(true);
    fireEvent.change(input, { target: { value: 'не тому' } });
    fireEvent.click(ok);
    expect(await screen.findByText(/Сначала исправьте перемещение № 15/)).toBeTruthy();
    expect(state.posts[0]).toEqual({ path: `/transfers/${TID}/revoke`, body: { version: 2, reason: 'не тому' } });
  });
});
