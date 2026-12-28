// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ items: [] as unknown[], queries: [] as unknown[] }));
vi.mock('../../services/transfers', () => ({
  transfersKeys: { list: (q: unknown) => ['transfers', 'list', q] },
  transfersApi: {
    list: async (q: unknown) => {
      state.queries.push(q);
      return { items: state.items, total: state.items.length, awaitingMyApproval: 0 };
    },
  },
}));

const { IncomingTransfersBlock } = await import('./IncomingTransfersBlock');

const row = (displayId: number, st: string, sameSite = false) => ({
  id: `00000000-0000-4000-8000-0000000000${displayId}`,
  displayId,
  state: st,
  fromSite: { id: 'a', code: 'ОФИС', name: 'Офис' },
  toSite: { id: 'b', code: 'Д56', name: 'Дом' },
  from: { kind: 'mol', site: { id: 'a', code: 'ОФИС', name: 'Офис' }, mol: { id: 'm', name: 'Бегас' }, contractor: null },
  to: { kind: 'mol', site: { id: 'b', code: 'Д56', name: 'Дом' }, mol: { id: 'n', name: 'Асроров' }, contractor: null },
  sameSite,
  viaCentral: false,
  itemsCount: 2,
  assetsCount: 0,
});

function show(search = '') {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[`/operations${search}`]}>
        <IncomingTransfersBlock />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  state.queries = [];
});

describe('блок входящих перемещений', () => {
  it('в пути — первыми, завершённые не показываются; выбранный объект — входящие на него', async () => {
    state.items = [row(12, 'requested'), row(11, 'shipped'), row(10, 'arrived')];
    show('?type=delivery&site=b');
    expect(await screen.findByText('Ожидаемые перемещения')).toBeTruthy();
    const nums = screen.getAllByText(/^№\s\d+$/).map((e) => e.textContent);
    expect(nums).toEqual(['№\u00a011', '№\u00a012']);
    expect(screen.getByText('не подтверждено — принять можно')).toBeTruthy();
    expect(state.queries[0]).toMatchObject({ siteId: 'b', direction: 'incoming', bucket: 'active' });
  });

  it('переход на одном объекте не показывается: машина не приедет', async () => {
    state.items = [row(13, 'approved', true), row(11, 'shipped')];
    show('?type=delivery&site=b');
    expect(await screen.findByText('№ 11')).toBeTruthy();
    expect(screen.queryByText('№ 13')).toBeNull();
  });

  it('нет входящих — блока нет', async () => {
    state.items = [row(10, 'arrived')];
    show();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText('Ожидаемые перемещения')).toBeNull();
  });
});
