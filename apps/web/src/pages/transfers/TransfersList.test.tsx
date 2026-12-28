// @vitest-environment jsdom
/**
 * Список «Операции → Перемещения» — вид как у «Приёмки»:
 *   - порядок столбцов; номер и дата раздельно; стороны — двумя столбцами; жирного нет;
 *   - счёт строк сквозной; «Всего»; пометки статуса под бейджем, важные — красным;
 *   - каждая воронка отправляет свой параметр; «От кого» и «Кому» действуют вместе;
 *   - поиск — при наборе; «Сбросить» снимает всё; статус не переходит между подвкладками;
 *   - на телефоне — карточки.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TransferListItem, UserDto } from '@matcheck/contracts';
import { formatDateTimeRu } from '../../shared/utils/formatRu';
import { useAuthStore } from '../../stores/auth';
import { FX, conSide, molSide, transferCard } from './transferCard.fixture';

const m = vi.hoisted(() => ({ gets: [] as string[], items: [] as unknown[], total: 0 }));
vi.mock('../../services/api', () => ({
  api: {
    get: async (path: string) => {
      m.gets.push(path);
      if (path.startsWith('/transfers')) return { items: m.items, total: m.total, awaitingMyApproval: 0 };
      if (path.startsWith('/sites')) return { items: [FX.siteA, FX.siteB], total: 2 };
      return { items: [], total: 0 };
    },
  },
  ApiError: class extends Error {},
}));
vi.mock('../../shared/hooks/usePermissions', () => ({
  usePermissions: () => ({ can: () => true, canView: () => true }),
}));
vi.mock('../../shared/hooks/useOperationsCounters', () => ({ useOperationsCounters: () => ({ data: undefined }) }));
vi.mock('../kpp/ExpectedUpds', () => ({ ExpectedUpds: () => null }));
vi.mock('../shipments/ExpectedOutbound', () => ({ ExpectedOutbound: () => null }));
vi.mock('../kpp/DeliveriesHistory', () => ({ DeliveriesHistory: () => null }));
vi.mock('../shipments/ShipmentsHistory', () => ({ ShipmentsHistory: () => null }));

const { default: OperationsPage } = await import('../operations/OperationsPage');

const row = (patch: Partial<TransferListItem> = {}): TransferListItem => {
  const { events, allowedActions, items, attachments, movements, ...head } = transferCard();
  void [events, allowedActions, items, attachments, movements];
  return {
    ...head,
    itemsCount: 3,
    assetsCount: 0,
    lastEvent: {
      event: 'created',
      at: '2026-12-15T10:00:00.000Z',
      actor: { id: FX.author, name: 'Менеджер А' },
      auto: false,
    },
    ...patch,
  } as unknown as TransferListItem;
};

let search = '';
function Shell() {
  search = useLocation().search;
  return <OperationsPage />;
}
function show(qs = '') {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[`/operations?type=transfer${qs}`]}>
        <Shell />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
/** Последний запрос списка (без запроса счётчика: у него limit=1). */
const sent = () => {
  const all = m.gets.filter((g) => g.startsWith('/transfers?') && !g.includes('limit=1&') && !g.endsWith('limit=1'));
  return new URLSearchParams(all[all.length - 1]?.split('?')[1]);
};
const url = () => new URLSearchParams(search);
const headers = () =>
  [...document.querySelectorAll<HTMLElement>('.ant-table-thead th')].map((th) => th.textContent).filter(Boolean);
const cells = (n = 0) => [
  ...document.querySelectorAll<HTMLElement>('.ant-table-tbody tr.ant-table-row')[n]!.querySelectorAll('td'),
];
const funnel = async (title: string) => {
  const th = [...document.querySelectorAll<HTMLElement>('.ant-table-thead th')].find((x) => x.textContent === title)!;
  fireEvent.click(th.querySelector('.ant-table-filter-trigger')!);
  return within(await screen.findByRole('dialog', { name: `Фильтр: ${title}` }));
};
const apply = (w: Awaited<ReturnType<typeof funnel>>) => fireEvent.click(w.getByRole('button', { name: 'Применить' }));
const width = (px: number) => {
  Object.defineProperty(window, 'innerWidth', { value: px, configurable: true, writable: true });
};

beforeEach(() => {
  sessionStorage.clear();
  width(1880);
  Object.assign(m, { gets: [], items: [row()], total: 1 });
  useAuthStore.getState().setUser({ id: 'u', email: 'me@test', role: 'manager' } as UserDto);
});
afterEach(() => {
  cleanup();
  useAuthStore.getState().clear();
});

describe('список перемещений: вид', () => {
  it('столбцы по порядку; номер, дата и стороны — раздельно; жирного в строке нет', async () => {
    m.items = [
      row({ viaCentral: true, state: 'shipped' }),
      row({ id: 'b', displayId: 7, from: conSide(FX.siteA, FX.ks), to: molSide(FX.siteA, FX.molB), sameSite: true, state: 'requested' }),
    ];
    show();
    await screen.findAllByText('15.12.2026');
    expect(headers()).toEqual(['№', 'Номер', 'Дата', 'Вид', 'От кого', 'Кому', 'Позиций', 'Статус', 'Последнее действие']);
    expect(cells(0).map((c) => c.textContent)).toEqual([
      '1',
      '12',
      '15.12.2026',
      'Между объектамичерез Центральный склад',
      'МОЛ Бегас Д.Ф.САД · Сад',
      'МОЛ Асроров А.А.ПРИМ14 · Приморский',
      '3',
      'В пути\u00a0',
      `Менеджер А — создал заявку${formatDateTimeRu('2026-12-15T10:00:00.000Z')}`,
    ]);
    expect(cells(1).slice(1, 8).map((c) => c.textContent)).toEqual([
      '7',
      '15.12.2026',
      'На объекте\u00a0',
      'ООО "КС"САД · Сад',
      'МОЛ Асроров А.А.САД · Сад',
      '3',
      'Ждёт подтверждения\u00a0',
    ]);
    expect(document.querySelectorAll('.ant-table-tbody b, .ant-table-tbody strong')).toHaveLength(0);
    // Стрелок сортировки нет: на экране одна страница списка с сервера.
    expect(document.querySelectorAll('.ant-table-column-sorter')).toHaveLength(0);
  });

  it('вторая страница: счёт строк с 51, «Всего»', async () => {
    m.total = 60;
    show('&tpage=2');
    expect(await screen.findByText('Всего: 60')).toBeTruthy();
    expect(cells(0)[0]!.textContent).toBe('51');
    expect(sent().get('offset')).toBe('50');
  });

  it('пометки — под бейджем статуса: важные красным и первыми', async () => {
    m.items = [
      row({
        state: 'received',
        flags: {
          withoutPriorApproval: true,
          factAfterClose: false,
          discrepancy: true,
          autoShipment: false,
          hasDuplicate: true,
          stockWarning: true,
        },
      }),
    ];
    show('&tab=accepted');
    await screen.findByText('Принято');
    const status = cells(0)[7]!;
    expect(status.querySelectorAll('.ant-tag')).toHaveLength(1);
    expect(status.textContent).toBe(
      'ПринятоНе хватает остатка — исправьте · С расхождением · Без предварительного согласования · Есть повторное оформление',
    );
    expect([...status.querySelectorAll('.ant-typography-danger')].map((e) => e.textContent)).toEqual([
      'Не хватает остатка — исправьте',
      'С расхождением',
    ]);
  });

  it('согласовано системой — без имени человека', async () => {
    m.items = [row({ state: 'approved', lastEvent: { event: 'approved', at: '2026-12-15T10:00:00.000Z', actor: null, auto: true } })];
    show();
    expect(await screen.findByText('Согласовано без подтверждения')).toBeTruthy();
  });

  it('на телефоне — карточки, а не таблица', async () => {
    width(390);
    m.items = [row({ viaCentral: true })];
    show();
    expect(await screen.findByText('№ 12')).toBeTruthy();
    expect(document.querySelector('.ant-table')).toBeNull();
    expect(screen.getByText('САД · МОЛ Бегас Д.Ф. → ПРИМ14 · МОЛ Асроров А.А.')).toBeTruthy();
    expect(screen.getByText('Между объектами · через Центральный склад · 3 поз.')).toBeTruthy();
    fireEvent.click(screen.getByText('№ 12'));
    await waitFor(() => expect(url().get('transfer')).toBe(FX.id));
  });
});

describe('список перемещений: фильтры', () => {
  it('«От кого» и «Кому» — два независимых объекта', async () => {
    show();
    await screen.findByText('Всего: 1');
    let w = await funnel('От кого');
    fireEvent.click(await w.findByText('САД · Сад'));
    apply(w);
    await waitFor(() => expect(sent().get('fromSiteId')).toBe(FX.siteA.id));
    w = await funnel('Кому');
    fireEvent.click(await w.findByText('ПРИМ14 · Приморский'));
    apply(w);
    await waitFor(() => expect([sent().get('fromSiteId'), sent().get('toSiteId')]).toEqual([FX.siteA.id, FX.siteB.id]));
    // Поле «Объект» над таблицей — другой фильтр.
    expect(sent().get('siteId')).toBeNull();
  });

  it('«Номер» — точный номер, а не общий поиск; буквы не вводятся', async () => {
    show('&tpage=3');
    await screen.findByText('Всего: 1');
    const w = await funnel('Номер');
    const input = w.getByRole('textbox') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '№ 012' } });
    expect(input.value).toBe('12');
    apply(w);
    await waitFor(() => expect(sent().get('number')).toBe('12'));
    // Новый фильтр — с первой страницы.
    expect([sent().get('q'), sent().get('offset'), url().get('tpage')]).toEqual([null, '0', null]);
  });

  it('«Вид» и «Статус»; статусы — только своей подвкладки', async () => {
    show();
    await screen.findByText('Всего: 1');
    let w = await funnel('Вид');
    fireEvent.click(w.getByText('Через Центральный склад'));
    apply(w);
    await waitFor(() => expect(sent().get('viaCentral')).toBe('true'));
    expect((screen.getByRole('checkbox', { name: 'Через склад' }) as HTMLInputElement).checked).toBe(true);
    w = await funnel('Статус');
    for (const s of ['Ждёт подтверждения', 'Согласовано', 'В пути', 'На сверке']) expect(w.getByText(s)).toBeTruthy();
    expect(w.queryByText('Отклонено')).toBeNull();
    fireEvent.click(w.getByText('В пути'));
    apply(w);
    await waitFor(() => expect([sent().get('state'), sent().get('viaCentral')]).toEqual(['shipped', 'true']));
  });

  it('статус не переходит на другую подвкладку, остальные фильтры — переходят; уход с «Перемещений» снимает все', async () => {
    show(`&tstate=shipped&tfrom=${FX.siteA.id}&titem=кабель`);
    await waitFor(() => expect(sent().get('state')).toBe('shipped'));
    fireEvent.click(screen.getByText('Завершённые'));
    await waitFor(() => expect(sent().get('bucket')).toBe('closed'));
    expect([sent().get('state'), sent().get('fromSiteId'), sent().get('item')]).toEqual([null, FX.siteA.id, 'кабель']);
    fireEvent.click(screen.getByText('Приёмка'));
    await waitFor(() => expect(url().get('type')).toBe('delivery'));
    expect([...url().keys()].filter((k) => k !== 'type' && k !== 'tab')).toEqual([]);
  });

  it('чужой статус и мусор в ссылке не действуют: список, а не ошибка сервера', async () => {
    show('&tstate=rejected&tfrom=xxx&tno=abc&tsite=1');
    await screen.findByText('Всего: 1');
    expect([sent().get('state'), sent().get('fromSiteId'), sent().get('number'), sent().get('siteId')]).toEqual([null, null, null, null]);
  });

  it('поиск срабатывает при наборе; «Сбросить» снимает всё разом', async () => {
    show(`&tsite=${FX.siteA.id}&tdir=incoming&tholder=mol:${FX.molA.id}&titem=кабель&tkind=low_value&tvia=1&tno=5&tfrom=${FX.siteA.id}&tto=${FX.siteB.id}&tstate=shipped`);
    await screen.findByText('Всего: 1');
    fireEvent.change(screen.getByPlaceholderText('Номер, объект, кто'), { target: { value: 'Асроров' } });
    await waitFor(() => expect(sent().get('q')).toBe('Асроров'));
    const reset = screen.getByRole('button', { name: /Сбросить/ }) as HTMLButtonElement;
    fireEvent.click(reset);
    await waitFor(() => expect(sent().get('q')).toBeNull());
    expect([...sent().keys()].sort()).toEqual(['bucket', 'direction', 'limit', 'offset']);
    expect([...url().keys()]).toEqual(['type']);
    await waitFor(() => expect((screen.getByRole('button', { name: /Сбросить/ }) as HTMLButtonElement).disabled).toBe(true));
  });
});
