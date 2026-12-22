// @vitest-environment jsdom
/**
 * Личный кабинет: выход и пароль при едином входе su10.
 *
 *  - выход не подтверждён — «Выход не завершён — нет связи. [Повторить]», в
 *    su10 не уходим; «Повторить» — с тем же sessionId;
 *  - SSO-сессия после подтверждения уходит на выход из su10;
 *  - режим keycloak: у офиса вместо формы пароля — ссылка в кабинет su10;
 *  - режим password — как раньше: форма, без «Выйти везде»;
 *  - «Мои материалы» (склады Э5c): строка с числом позиций и объектов только у учётки с
 *    «Моими материалами», переход на страницу; без привязки — подсказка; запрос — только
 *    `/warehouses/me`.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthConfigResponse, UserDto } from '@matcheck/contracts';
import type * as ApiModule from '../services/api';
import type * as NavigationModule from '../services/navigation';
import type * as LogoutModule from '../services/logout';

const mocks = vi.hoisted(() => ({
  apiGet: vi.fn(),
  requestLogout: vi.fn(),
  hardNavigate: vi.fn(),
}));

vi.mock('../services/api', async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { ...actual.api, get: mocks.apiGet } };
});
vi.mock('../services/logout', async (importOriginal) => ({
  ...(await importOriginal<typeof LogoutModule>()),
  requestLogout: mocks.requestLogout,
}));
vi.mock('../services/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof NavigationModule>()),
  hardNavigate: mocks.hardNavigate,
}));

const { UserProfileModal } = await import('./UserProfileModal');
const { useAuthStore } = await import('../stores/auth');

function b64url(s: string): string {
  return btoa(s).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}
const SID = '0000aaaa-0000-4000-8000-000000000001';
const TOKEN = `h.${b64url(JSON.stringify({ sub: 'u1', sid: SID, exp: 9_999_999_999 }))}.s`;
const MANAGER = {
  id: 'u1',
  email: 'm@su10.ru',
  role: 'manager',
  fullName: null,
  phone: null,
} as UserDto;

function renderModal(config: AuthConfigResponse, user: UserDto = MANAGER) {
  mocks.apiGet.mockImplementation(async (url: string) => {
    if (url === '/public/auth-config') return config;
    throw new Error(`unexpected GET ${url}`);
  });
  useAuthStore.getState().setAuth(TOKEN, user);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <UserProfileModal open onClose={() => undefined} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function confirmLogout() {
  fireEvent.click(screen.getByRole('button', { name: /Выход/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Выйти' }));
}

const KEYCLOAK: AuthConfigResponse = {
  mode: 'keycloak',
  ssoReady: true,
  accountUrl: 'https://auth.su10.ru/realms/su10/account',
};

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.getState().clear();
});
afterEach(() => cleanup());

describe('выход', () => {
  it('не подтвердился — «Выход не завершён», в su10 не уходим; «Повторить» с тем же sessionId', async () => {
    mocks.requestLogout
      .mockResolvedValueOnce({ kind: 'not_confirmed' })
      .mockResolvedValueOnce({ kind: 'done', endSessionUrl: '/api/auth/oidc/end-session' });
    renderModal(KEYCLOAK);

    await confirmLogout();
    expect(await screen.findByText('Выход не завершён — нет связи.')).toBeTruthy();
    expect(mocks.hardNavigate).not.toHaveBeenCalled();
    expect(useAuthStore.getState().user).not.toBeNull();

    // Пока выход не подтверждён, в соседней вкладке могли войти заново — sid
    // повторов тот же, что в первой попытке.
    useAuthStore
      .getState()
      .setAccessToken(
        `h.${b64url(JSON.stringify({ sub: 'u1', sid: 'other-session', exp: 9_999_999_999 }))}.s`,
      );
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    await waitFor(() =>
      expect(mocks.hardNavigate).toHaveBeenCalledWith('/api/auth/oidc/end-session'),
    );
    expect(mocks.requestLogout.mock.calls.map((c) => c[0].sessionId)).toEqual([SID, SID]);
    expect(useAuthStore.getState().user).toBeNull();
  });

  it('«Выйти везде» — при едином входе', async () => {
    mocks.requestLogout.mockResolvedValueOnce({ kind: 'done' });
    renderModal(KEYCLOAK);
    fireEvent.click(await screen.findByRole('button', { name: 'Выйти везде' }));
    fireEvent.click((await screen.findAllByRole('button', { name: 'Выйти везде' })).at(-1)!);
    await waitFor(() =>
      expect(mocks.requestLogout).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: SID, everywhere: true }),
      ),
    );
  });
});

describe('пароль', () => {
  it('keycloak, офис — ссылка «Сменить пароль» в кабинет su10 вместо формы', async () => {
    renderModal(KEYCLOAK);
    const link = await screen.findByRole('link', { name: /Сменить пароль/ });
    expect(link.getAttribute('href')).toBe(KEYCLOAK.accountUrl);
    expect(screen.queryByLabelText('Текущий пароль')).toBeNull();
  });

  it('keycloak, инспектор КПП — пароль по-прежнему здесь', async () => {
    renderModal(KEYCLOAK, { ...MANAGER, role: 'inspector_kpp' });
    expect(await screen.findByLabelText('Текущий пароль')).toBeTruthy();
  });

  it('password — как раньше: форма, без su10 и без «Выйти везде»', async () => {
    renderModal({ mode: 'password', ssoReady: false, accountUrl: null });
    expect(await screen.findByLabelText('Текущий пароль')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Сменить пароль/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Выйти везде' })).toBeNull();
  });
});

describe('«Мои материалы»', () => {
  const PASSWORD: AuthConfigResponse = { mode: 'password', ssoReady: false, accountUrl: null };
  const MOL = '11111111-1111-4111-8111-111111111111';
  const site = (n: number, positions: number) => ({
    id: `2222222${n}-2222-4222-8222-222222222222`,
    code: `Д${n}`,
    name: `Объект ${n}`,
    positions,
  });
  const meBody = (sites: ReturnType<typeof site>[], started = true) => ({
    started,
    startDate: started ? '2026-12-01' : null,
    date: '2026-12-18',
    from: null,
    to: null,
    sites,
    items: [],
    total: 0,
    unmatched: [],
    holder: { holder: `mol:${MOL}`, kind: 'mol', id: MOL, name: 'Кенгашев', flag: null },
    anchor: null,
  });
  const meCalls = () => mocks.apiGet.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/warehouses/me'));

  function renderWith(user: UserDto, me: () => unknown) {
    mocks.apiGet.mockImplementation(async (url: string) => {
      if (url === '/public/auth-config') return PASSWORD;
      if (url.startsWith('/warehouses/me?')) return me();
      throw new Error(`unexpected GET ${url}`);
    });
    useAuthStore.getState().setAuth(TOKEN, user);
    const onClose = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<UserProfileModal open onClose={onClose} />} />
            <Route path="/my-materials" element={<div>страница моих материалов</div>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return onClose;
  }

  it('Пользователь: позиции и объекты со всех объектов, переход на «Мои материалы»', async () => {
    const onClose = renderWith({ ...MANAGER, role: 'member' }, () => meBody([site(1, 3), site(2, 2)]));
    fireEvent.click(await screen.findByText(/Мои материалы: 5 позиций на 2 объектах →/));
    expect(await screen.findByText('страница моих материалов')).toBeTruthy();
    expect(onClose).toHaveBeenCalled();
    expect(meCalls()).toHaveLength(1);
    expect(meCalls()[0]).toMatch(/[?&]limit=1(&|$)/);
    expect(meCalls()[0]).toMatch(/[?&]date=\d{4}-\d{2}-\d{2}(&|$)/);
  });

  it('менеджер с привязанной записью МОЛ — тоже; «1 позиция на 1 объекте»', async () => {
    renderWith({ ...MANAGER, responsiblePersonId: MOL } as UserDto, () => meBody([site(1, 1)]));
    expect(await screen.findByText(/Мои материалы: 1 позиция на 1 объекте →/)).toBeTruthy();
  });

  it('менеджер без привязки — строки нет и запроса к /warehouses/me нет', async () => {
    renderWith(MANAGER, () => meBody([site(1, 1)]));
    expect(await screen.findByLabelText('Текущий пароль')).toBeTruthy();
    expect(screen.queryByText(/Мои материалы/)).toBeNull();
    expect(meCalls()).toEqual([]);
  });

  it('учёт не начат, ничего не числится, учётка не привязана', async () => {
    renderWith({ ...MANAGER, role: 'member' }, () => meBody([], false));
    expect(await screen.findByText(/Мои материалы: учёт ещё не начат →/)).toBeTruthy();
    cleanup();
    renderWith({ ...MANAGER, role: 'member' }, () => meBody([]));
    expect(await screen.findByText(/Мои материалы: пока ничего не числится →/)).toBeTruthy();
    cleanup();
    const { ApiError } = await import('../services/api');
    renderWith({ ...MANAGER, role: 'member' }, () => {
      throw new ApiError(404, 'not_bound', 'Учётка не привязана');
    });
    expect(
      await screen.findByText(/Мои материалы: учётка не привязана к МОЛ или подрядчику — обратитесь к администратору/),
    ).toBeTruthy();
  });
});
