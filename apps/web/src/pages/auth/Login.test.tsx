// @vitest-environment jsdom
/**
 * Страница входа и единый вход su10.
 *
 *  - password — прежняя форма, кнопки su10 нет;
 *  - mixed — кнопка «Войти через единый вход su10» над формой;
 *  - keycloak — автопереход в su10 с возвратом на исходный адрес, защита от
 *    петли (два автоперехода за две минуты — дальше только кнопка), без
 *    автоперехода после ошибки su10 и после выхода;
 *  - живая сессия — сразу туда, откуда пришли.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthConfigResponse, UserDto } from '@matcheck/contracts';
import type * as ApiModule from '../../services/api';
import type * as NavigationModule from '../../services/navigation';

const mocks = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  hardNavigate: vi.fn(),
}));

vi.mock('../../services/api', async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { ...actual.api, get: mocks.apiGet, post: mocks.apiPost } };
});
vi.mock('../../services/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof NavigationModule>()),
  hardNavigate: mocks.hardNavigate,
}));
vi.mock('../../services/permissionsSync', () => ({ syncPermissions: vi.fn() }));

const { default: LoginPage } = await import('./Login');
const { useAuthStore } = await import('../../stores/auth');
const { ApiError } = await import('../../services/api');

const SSO_BUTTON = /Войти через единый вход su10/;

function withConfig(config: AuthConfigResponse) {
  mocks.apiGet.mockImplementation(async (url: string) => {
    if (url === '/public/auth-config') return config;
    throw new Error(`unexpected GET ${url}`);
  });
}

function Where() {
  const loc = useLocation();
  return <div>портал {`${loc.pathname}${loc.search}`}</div>;
}

function renderLogin(url: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const KEYCLOAK: AuthConfigResponse = {
  mode: 'keycloak',
  ssoReady: true,
  accountUrl: 'https://auth.su10.ru/realms/su10/account',
};

beforeEach(() => {
  vi.clearAllMocks();
  window.sessionStorage.clear();
  useAuthStore.getState().clear();
});
afterEach(() => cleanup());

describe('режимы входа', () => {
  it('password — прежняя форма, без su10', async () => {
    withConfig({ mode: 'password', ssoReady: false, accountUrl: null });
    renderLogin('/login');
    expect(await screen.findByLabelText('Email')).toBeTruthy();
    expect(screen.getByLabelText('Пароль')).toBeTruthy();
    expect(screen.queryByRole('button', { name: SSO_BUTTON })).toBeNull();
    expect(screen.getByText('Зарегистрироваться')).toBeTruthy();
    expect(mocks.hardNavigate).not.toHaveBeenCalled();
  });

  it('сервер не ответил на auth-config — как в режиме password', async () => {
    mocks.apiGet.mockRejectedValue(new ApiError(502, 'http_error', 'HTTP 502'));
    renderLogin('/login');
    expect(await screen.findByLabelText('Пароль')).toBeTruthy();
    expect(screen.queryByRole('button', { name: SSO_BUTTON })).toBeNull();
  });

  it('mixed — кнопка su10 над формой, возврат на исходный адрес', async () => {
    withConfig({ mode: 'mixed', ssoReady: true, accountUrl: null });
    renderLogin('/login?returnUrl=%2Foperations%3Ftype%3Ddelivery');
    fireEvent.click(await screen.findByRole('button', { name: SSO_BUTTON }));
    expect(screen.getByLabelText('Пароль')).toBeTruthy();
    expect(mocks.hardNavigate).toHaveBeenCalledWith(
      '/api/auth/oidc/login?returnUrl=%2Foperations%3Ftype%3Ddelivery',
    );
  });

  it('keycloak — сразу на su10 с returnUrl', async () => {
    withConfig(KEYCLOAK);
    renderLogin('/login?returnUrl=%2Fdocuments');
    await waitFor(() =>
      expect(mocks.hardNavigate).toHaveBeenCalledWith(
        '/api/auth/oidc/login?returnUrl=%2Fdocuments',
        { replace: true },
      ),
    );
    expect(mocks.hardNavigate).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText('Пароль')).toBeNull();
  });

  it('keycloak — чужой адрес возврата не принимается', async () => {
    withConfig(KEYCLOAK);
    renderLogin('/login?returnUrl=%2F%2Fevil.example%2F');
    await waitFor(() =>
      expect(mocks.hardNavigate).toHaveBeenCalledWith('/api/auth/oidc/login', { replace: true }),
    );
  });

  it('keycloak — петля: третий автопереход за 2 минуты не делается, остаётся кнопка', async () => {
    withConfig(KEYCLOAK);
    for (let i = 0; i < 2; i += 1) {
      const view = renderLogin('/login');
      await waitFor(() => expect(mocks.hardNavigate).toHaveBeenCalledTimes(i + 1));
      view.unmount();
    }
    renderLogin('/login');
    expect(await screen.findByText(/Не удалось войти автоматически/)).toBeTruthy();
    expect(mocks.hardNavigate).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: SSO_BUTTON }));
    expect(mocks.hardNavigate).toHaveBeenLastCalledWith('/api/auth/oidc/login');
  });

  it('keycloak + ошибка su10 — текст и кнопка, без автоперехода', async () => {
    withConfig(KEYCLOAK);
    renderLogin('/login?sso_error=state');
    expect(await screen.findByText(/Вход прерван/)).toBeTruthy();
    expect(screen.getByRole('button', { name: SSO_BUTTON })).toBeTruthy();
    expect(mocks.hardNavigate).not.toHaveBeenCalled();
  });

  it('неизвестный код ошибки — общий текст', async () => {
    withConfig(KEYCLOAK);
    renderLogin('/login?sso_error=<script>');
    expect(await screen.findByText('Не удалось войти. Попробуйте ещё раз.')).toBeTruthy();
    expect(mocks.hardNavigate).not.toHaveBeenCalled();
  });

  it('keycloak после выхода — «Вы вышли», без автоперехода', async () => {
    withConfig(KEYCLOAK);
    renderLogin('/login?state=logged_out');
    expect(await screen.findByText('Вы вышли из Матбаланса')).toBeTruthy();
    expect(mocks.hardNavigate).not.toHaveBeenCalled();
  });

  it('пароль офиса закрыт (410 sso_only) — показываем вход через su10', async () => {
    withConfig({ mode: 'password', ssoReady: false, accountUrl: null });
    mocks.apiPost.mockRejectedValue(new ApiError(410, 'sso_only', 'Gone'));
    renderLogin('/login');
    fireEvent.change(await screen.findByLabelText('Email'), { target: { value: 'a@su10.ru' } });
    fireEvent.change(screen.getByLabelText('Пароль'), { target: { value: 'secret123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Войти' }));
    expect(await screen.findByText('Вход и смена пароля — через единый вход su10')).toBeTruthy();
    expect(screen.getByRole('button', { name: SSO_BUTTON })).toBeTruthy();
  });
});

describe('живая сессия', () => {
  it('уже вошли — сразу на returnUrl, без su10', async () => {
    withConfig(KEYCLOAK);
    useAuthStore.getState().setAuth('t', { id: 'u1', role: 'manager' } as UserDto);
    renderLogin('/login?returnUrl=%2Fmaterials%3Fq%3D1');
    expect(await screen.findByText('портал /materials?q=1')).toBeTruthy();
    expect(mocks.hardNavigate).not.toHaveBeenCalled();
  });
});
