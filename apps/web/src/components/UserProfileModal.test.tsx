// @vitest-environment jsdom
/**
 * Личный кабинет: выход и пароль при едином входе su10.
 *
 *  - выход не подтверждён — «Выход не завершён — нет связи. [Повторить]», в
 *    su10 не уходим; «Повторить» — с тем же sessionId;
 *  - SSO-сессия после подтверждения уходит на выход из su10;
 *  - режим keycloak: у офиса вместо формы пароля — ссылка в кабинет su10;
 *  - режим password — как раньше: форма, без «Выйти везде».
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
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
