// @vitest-environment jsdom
/**
 * Смена пароля по ссылке администратора: куда человек попадает после сохранения.
 *
 * В режиме keycloak по такой ссылке приходит только инспектор КПП, а страница
 * /login сама уводит на вход su10 — его пароль там не подойдёт. Поэтому портал
 * остаётся на месте и говорит, где пароль вводить.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthConfigResponse } from '@matcheck/contracts';
import type * as ApiModule from '../../services/api';

const mocks = vi.hoisted(() => ({ apiGet: vi.fn(), apiPost: vi.fn() }));

vi.mock('../../services/api', async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { ...actual.api, get: mocks.apiGet, post: mocks.apiPost } };
});

const { default: ResetPasswordPage } = await import('./ResetPassword');
const { ApiError } = await import('../../services/api');

const EMAIL = 'kpp@tt.com';
const SAVED = 'Пароль сохранён';

function configOf(mode: AuthConfigResponse['mode']): AuthConfigResponse {
  return { mode, ssoReady: mode !== 'password', accountUrl: null };
}

async function openAndSave(mode: AuthConfigResponse['mode']) {
  mocks.apiGet.mockImplementation(async (url: string) => {
    if (url === '/public/auth-config') return configOf(mode);
    throw new Error(`unexpected GET ${url}`);
  });
  window.location.hash = '#reset-token';
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/reset-password']}>
        <Routes>
          <Route path="/reset-password" element={<ResetPasswordPage />} />
          <Route path="/login" element={<div>страница входа</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.change(await screen.findByLabelText('Новый пароль'), {
    target: { value: 'Tundra-Wolf-42!' },
  });
  fireEvent.change(screen.getByLabelText('Повторите пароль'), {
    target: { value: 'Tundra-Wolf-42!' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Сохранить пароль' }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.apiPost.mockImplementation(async (url: string) =>
    url === '/public/password-reset/inspect' ? { email: EMAIL } : { ok: true },
  );
});
afterEach(() => {
  cleanup();
  window.location.hash = '';
});

describe('после сохранения пароля', () => {
  it('keycloak — остаётся на странице и отправляет на планшет, а не на вход su10', async () => {
    await openAndSave('keycloak');
    expect(await screen.findByText(SAVED)).toBeTruthy();
    expect(screen.getByText(/в приложение «Матбаланс» на планшете/)).toBeTruthy();
    expect(screen.queryByText('страница входа')).toBeNull();
    // Форма убрана: ссылка одноразовая, второй раз она не сработает.
    expect(screen.queryByRole('button', { name: 'Сохранить пароль' })).toBeNull();
    expect(mocks.apiPost).toHaveBeenCalledWith('/public/password-reset/consume', {
      token: 'reset-token',
      newPassword: 'Tundra-Wolf-42!',
    });
  });

  it.each(['mixed', 'password'] as const)('%s — на страницу входа, как раньше', async (mode) => {
    await openAndSave(mode);
    expect(await screen.findByText('страница входа')).toBeTruthy();
    expect(screen.queryByText(SAVED)).toBeNull();
  });

  it('keycloak, пароль не принят — ошибка, форма на месте', async () => {
    mocks.apiPost.mockImplementation(async (url: string) => {
      if (url === '/public/password-reset/inspect') return { email: EMAIL };
      throw new ApiError(400, 'weak_password', 'Пароль слишком простой');
    });
    await openAndSave('keycloak');
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.queryByText(SAVED)).toBeNull();
    expect(screen.getByRole('button', { name: /Сохранить пароль/ })).toBeTruthy();
  });
});
