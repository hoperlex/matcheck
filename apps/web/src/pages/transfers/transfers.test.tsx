// @vitest-environment jsdom
/**
 * «Операции → Перемещения» (этап 1c):
 *   - подписи статусов и событий не роняют экран на незнакомом значении;
 *   - разница к заявке; внутренние записи перехода на одном объекте не показываются;
 *   - пустая строка формы не ошибка и не уходит на сервер (правила строк — transferForm.test.ts);
 *   - карточка: между объектами — «Подтвердить», на одном — сразу «Подтвердить передачу»;
 *     видно, кто подтверждает; самому себе подтверждение не нужно;
 *   - переход на вкладку «Перемещения» и обратно не стирает память вкладки «Приёмка».
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Transfer, UserDto } from '@matcheck/contracts';
import { useAuthStore } from '../../stores/auth';
import { FX, NO_ACTIONS, centralSide, conSide, molSide, transferCard } from './transferCard.fixture';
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

const calls = vi.hoisted(() => ({
  post: [] as string[],
  bodies: [] as unknown[],
  gets: [] as string[],
  /** Чем карточка отличается от обычной; ожидание — ответ сервера ещё не пришёл. */
  patch: null as object | null,
  wait: null as Promise<void> | null,
  list: [] as unknown[],
  /** Чего матрица прав не даёт: «страница:действие». */
  denied: [] as string[],
}));

vi.mock('../../services/api', () => ({
  api: {
    get: async (path: string) => {
      calls.gets.push(path);
      if (path.startsWith(`/transfers/${TID}`)) {
        await calls.wait;
        return card(calls.patch ?? {});
      }
      if (path.startsWith('/transfers')) return { items: calls.list, total: calls.list.length, awaitingMyApproval: 1 };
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
  usePermissions: () => ({
    can: (page: string, action: string) => !calls.denied.includes(`${page}:${action}`),
    canView: () => true,
  }),
}));
vi.mock('../../shared/hooks/useOperationsCounters', () => ({
  useOperationsCounters: () => ({ data: undefined }),
}));
vi.mock('../kpp/ExpectedUpds', () => ({ ExpectedUpds: () => null }));
vi.mock('../shipments/ExpectedOutbound', () => ({ ExpectedOutbound: () => null }));
vi.mock('../kpp/DeliveriesHistory', () => ({ DeliveriesHistory: () => null }));
vi.mock('../shipments/ShipmentsHistory', () => ({ ShipmentsHistory: () => null }));

const { default: OperationsPage } = await import('../operations/OperationsPage');
const { eventText, qtyDiff, sentText, stateLabel, transferNo, transferNoDate, visibleEvents, whoConfirms } =
  await import('./transferLabels');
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
  calls.patch = null;
  calls.wait = null;
  calls.list = [];
  calls.denied = [];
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

  it('подтверждение одной кнопкой — одна запись в истории, хотя сервер пишет две', () => {
    const ev = (event: string, details: Record<string, unknown> = {}) => ({ event, details }) as Transfer['events'][number];
    const names = (l: Transfer['events']) => visibleEvents(l, true).map((e) => e.event);
    expect(names([ev('created'), ev('approved', { withReceipt: true }), ev('shipped', { auto: true }), ev('received')])).toEqual([
      'created',
      'received',
    ]);
    // Согласовали отдельно (прежний порядок) — запись остаётся.
    expect(names([ev('created'), ev('approved'), ev('received')])).toEqual(['created', 'approved', 'received']);
  });

  it('кто подтверждает: получатель или менеджер; склад и «самому себе» — менеджер', () => {
    const { siteA, siteB, molA, molB, ks } = FX;
    expect(whoConfirms({ from: molSide(siteA, molA), to: molSide(siteB, molB) })).toBe('Асроров А.А. или менеджер');
    expect(whoConfirms({ from: molSide(siteA, molA), to: conSide(siteA, ks) })).toBe('ООО "КС" или менеджер');
    expect(whoConfirms({ from: molSide(siteA, molA), to: molSide(siteB, molA) })).toBe('менеджер');
    expect(whoConfirms({ from: molSide(siteA, molA), to: centralSide(siteA, molB) })).toBe('менеджер');
    const waits = { allowedActions: NO_ACTIONS };
    expect(sentText(card(waits))).toBe('Отправлено, подтверждает Асроров А.А. или менеджер');
    expect(sentText(card({ approvedAt: '2026-12-15T10:00:00.000Z' }))).toBe('Согласовано, можно везти');
    expect(sentText(card(waits), true)).toBe('Заявка сохранена, подтверждает Асроров А.А. или менеджер');
  });

  it('автор может подтвердить сам: после сохранения — «подтвердите её»', () => {
    const own = (a: Partial<Transfer['allowedActions']>) => card({ allowedActions: { ...NO_ACTIONS, ...a } });
    expect(sentText(own({ approve: true }))).toBe('Заявка создана, подтвердите её');
    expect(sentText(own({ approve: true, confirm: true }), true)).toBe('Заявка сохранена, подтвердите её');
    expect(sentText(own({ confirm: true }))).toBe('Заявка создана, подтвердите её');
    // Отклонить или отменить — ещё не подтвердить.
    expect(sentText(own({ reject: true, cancel: true, edit: true }))).toMatch(/^Отправлено, подтверждает/);
  });

  it('номер — как у документа; дата заявки по Москве, а не по UTC', () => {
    expect(transferNo(6)).toBe('№\u00a06');
    // 25.12 00:30 по Москве — в UTC ещё 24.12.
    expect(transferNoDate({ displayId: 6, createdAt: '2026-12-24T21:30:00.000Z' })).toBe('№\u00a06 от 25.12.2026');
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
    return { onSaved, send: () => screen.getByRole('button', { name: 'Отправить' }) as HTMLButtonElement };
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

describe('«Создать заново на других объектах» — отменяет заявку и создаёт новую', () => {
  const renderEdit = (allowed: Partial<Transfer['allowedActions']>, denied: string[] = []) => {
    calls.denied = denied;
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TransferFormModal
          editing={card({ allowedActions: { ...NO_ACTIONS, edit: true, ...allowed } })}
          onClose={() => undefined}
          onSaved={() => undefined}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByText(/Объекты у созданной заявки не меняются/)).toBeTruthy();
    return screen.queryByRole('button', { name: 'Создать заново на других объектах' });
  };

  it('нужны оба права: и отменить, и создать', () => {
    expect(renderEdit({ cancel: true })).toBeTruthy();
    cleanup();
    expect(renderEdit({ cancel: false })).toBeNull();
    cleanup();
    expect(renderEdit({ cancel: true }, ['operations.transfers:create'])).toBeNull();
  });
});

describe('Операции → Перемещения', () => {
  it('между объектами: «Подтвердить» в карточке; нажатие уходит на сервер', async () => {
    renderPage(`?type=transfer&transfer=${TID}`);
    expect(await screen.findByText('Ждут вашего подтверждения: 1')).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Подтвердить' }));
    const dialog = (await screen.findByText('Подтвердить перемещение № 12 от 15.12.2026')).closest<HTMLElement>('.ant-modal')!;
    expect(calls.post).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Подтвердить' }));
    await waitFor(() => expect(calls.post).toEqual([`/transfers/${TID}/approve`]));
    // Без версии сервер не узнает, что заявку изменили, пока окно было открыто.
    expect(calls.bodies[0]).toEqual({ version: 1 });
    expect(await screen.findAllByText('Согласовано')).not.toHaveLength(0);
  });

  const buttons = () => within(document.querySelector<HTMLElement>('.ant-modal')!).getAllByRole('button').map((b) => b.textContent);
  const more = async () => {
    fireEvent.click(await screen.findByRole('button', { name: /Ещё/ }));
    await waitFor(() => expect(document.querySelectorAll('.ant-dropdown-menu-item').length).toBeGreaterThan(0));
    return [...document.querySelectorAll('.ant-dropdown-menu-item')].map((e) => e.textContent);
  };

  it('заявка ждёт подтверждения: автору крупно «Править», отгрузка и приёмка — в «Ещё»', async () => {
    calls.patch = { allowedActions: { ...NO_ACTIONS, edit: true, cancel: true } };
    renderPage(`?type=transfer&transfer=${TID}`);
    const main = await screen.findByRole('button', { name: 'Править' });
    expect(main.className).toContain('ant-btn-primary');
    expect(buttons()).not.toContain('Отметить отгрузку');
    expect(screen.getByText('Ждёт подтверждения: Асроров А.А. или менеджер')).toBeTruthy();
    // Ни одно действие не пропало.
    expect(await more()).toEqual([
      'Отметить отгрузку',
      'Отметить прибытие',
      'Принять сразу',
      'Привязать оформленную отгрузку',
      'Привязать оформленную приёмку',
      'Отменить заявку',
    ]);
  });

  it('администратор — автор: крупно «Подтвердить», править и отклонить — в «Ещё»', async () => {
    calls.patch = { allowedActions: { ...NO_ACTIONS, approve: true, reject: true, edit: true, cancel: true } };
    renderPage(`?type=transfer&transfer=${TID}`);
    expect((await screen.findByRole('button', { name: 'Подтвердить' })).className).toContain('ant-btn-primary');
    expect(await more()).toEqual(expect.arrayContaining(['Отметить отгрузку', 'Править', 'Отклонить', 'Отменить заявку']));
  });

  it('«Решение»: может подтвердить сам — «Ждёт вашего подтверждения», иначе — кто подтверждает', async () => {
    renderPage(`?type=transfer&transfer=${TID}`);
    expect(await screen.findByText('Ждёт вашего подтверждения')).toBeTruthy();
    expect(screen.queryByText(/^Ждёт подтверждения:/)).toBeNull();
    cleanup();
    calls.patch = { allowedActions: { ...NO_ACTIONS, reject: true } };
    renderPage(`?type=transfer&transfer=${TID}`);
    expect(await screen.findByText('Ждёт подтверждения: Асроров А.А. или менеджер')).toBeTruthy();
    expect(screen.queryByText('Ждёт вашего подтверждения')).toBeNull();
  });

  it('согласованная заявка: крупно — следующий шаг рейса, как прежде', async () => {
    calls.patch = { state: 'approved', approvedAt: '2026-12-15T11:00:00.000Z', allowedActions: { ...NO_ACTIONS, edit: true, cancel: true } };
    renderPage(`?type=transfer&transfer=${TID}`);
    expect((await screen.findByRole('button', { name: 'Отметить отгрузку' })).className).toContain('ant-btn-primary');
    expect(await more()).toContain('Править');
  });

  it('на одном объекте — сразу «Подтвердить передачу», отдельного согласования нет', async () => {
    calls.patch = {
      to: molSide(FX.siteA, FX.molB),
      sameSite: true,
      allowedActions: { ...NO_ACTIONS, approve: true, confirm: true, reject: true },
    };
    renderPage(`?type=transfer&transfer=${TID}`);
    expect((await screen.findByRole('button', { name: 'Подтвердить передачу' })).className).toContain('ant-btn-primary');
    expect(buttons()).not.toContain('Подтвердить');
    expect(await more()).toEqual(['Отклонить']);
  });

  it('самому себе на другой объект: подтверждение не требуется, можно править', async () => {
    // Сервер пишет событие от имени автора: согласовал не он, а система.
    const approved = {
      ...card().events[0]!,
      id: 2,
      event: 'approved',
      source: 'system' as const,
      details: { auto: true },
    };
    calls.patch = {
      state: 'approved',
      to: molSide(FX.siteB, FX.molA),
      approvedAt: '2026-12-15T10:00:00.000Z',
      approvedBy: { id: FX.author, name: 'Менеджер А' },
      events: [...card().events, approved],
      allowedActions: { ...NO_ACTIONS, edit: true, cancel: true },
    };
    renderPage(`?type=transfer&transfer=${TID}`);
    expect(await screen.findByText('Подтверждение не требуется — перемещает сам себе')).toBeTruthy();
    expect(screen.getByText(/согласовано без подтверждения: перемещает сам себе/).textContent).toMatch(/^Система — /);
    expect(await more()).toContain('Править');
  });

  it('карточка: рамка при загрузке та же, что после неё; номер с датой в заголовке', async () => {
    let done = () => {};
    calls.wait = new Promise<void>((r) => (done = r));
    renderPage(`?type=transfer&transfer=${TID}`);
    const frame = () => {
      const m = document.querySelector<HTMLElement>('.ant-modal')!;
      return [m.style.width, m.closest('.ant-modal-root')!.className];
    };
    await waitFor(() => expect(document.querySelector('.ant-modal .ant-spin')).toBeTruthy());
    const before = frame();
    expect(before[0]).toBe('1400px');
    expect(before[1]).toContain('mc-modal-fill');
    done();
    expect(await screen.findByText(/^Перемещение № 12 от 15\.12\.2026/)).toBeTruthy();
    expect(frame()).toEqual(before);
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
