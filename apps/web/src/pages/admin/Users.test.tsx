// @vitest-environment jsdom
/**
 * Таблица пользователей следует матрице, а не факту открытия страницы.
 *
 * `admin.users:view` выдать можно, а `admin.users:edit|delete` — нельзя никому
 * (NEVER_GRANTABLE: через PATCH пользователя выдаётся роль admin). Значит
 * «страница открыта, правка закрыта» — не экзотика, а штатное состояние для
 * любой роли, кроме администратора. До этой правки страница рисовала рабочие на
 * вид селект роли, переключатель активности и сброс пароля, каждый из которых
 * отвечал 403.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const can = vi.fn();
vi.mock('../../shared/hooks/usePermissions', () => ({
  usePermissions: () => ({ can, hasCapability: () => true, canView: () => true, loading: false }),
}));

const user = {
  id: '11111111-1111-1111-1111-111111111111',
  email: 'inspector@test.com',
  role: 'inspector_kpp',
  isActive: true,
  siteId: null,
  contractorCustomerId: null,
  phone: null,
  fullName: 'Петров П. П.',
  createdAt: '2026-08-01T10:00:00.000Z',
};

// Пользователи единого входа: связанный менеджер без пароля (режим keycloak).
const ssoManager = {
  ...user,
  id: '22222222-2222-2222-2222-222222222222',
  email: 'a.ivanova@su10.ru',
  role: 'manager',
  fullName: 'Иванова А.',
  sso: {
    source: 'email',
    autoLinked: true,
    linkedAt: '2026-11-26T08:00:00.000Z',
    lastLoginAt: null,
  },
  passwordLogin: false,
};

const users = vi.hoisted(() => ({ list: [] as unknown[] }));
const apiPost = vi.fn(async (..._args: unknown[]) => ({}) as unknown);
const apiDelete = vi.fn(async (..._args: unknown[]) => ({ ok: true }));
const apiPatch = vi.fn(async (..._args: unknown[]) => ({}) as unknown);

vi.mock('../../services/api', () => ({
  ApiError: class extends Error {},
  api: {
    get: async (url: string) => {
      if (url.startsWith('/admin/users')) return users.list;
      if (url.startsWith('/admin/password-resets')) return { items: [] };
      return { items: [], total: 0 };
    },
    patch: (...args: unknown[]) => apiPatch(...args),
    post: (...args: unknown[]) => apiPost(...args),
    delete: (...args: unknown[]) => apiDelete(...args),
  },
}));
vi.mock('./UserEditModal', () => ({ UserEditModal: () => null }));
vi.mock('./PasswordResetLinkModal', () => ({ PasswordResetLinkModal: () => null }));

import AdminUsersPage from './Users';

async function renderPage(): Promise<HTMLElement> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <AdminUsersPage />
      </QueryClientProvider>
    </MemoryRouter>,
  );
  await waitFor(() => expect(screen.getByText('inspector@test.com')).toBeDefined());
  return container;
}

/** Селекты и переключатели antd помечают запрет отдельным классом. */
const disabledSelects = (c: HTMLElement) => c.querySelectorAll('.ant-select-disabled').length;
const disabledSwitches = (c: HTMLElement) => c.querySelectorAll('.ant-switch-disabled').length;

beforeEach(() => {
  can.mockReset();
  users.list = [user];
  apiPost.mockClear();
  apiDelete.mockClear();
  apiPatch.mockClear();
});
afterEach(() => cleanup());

describe('AdminUsersPage: роль в таблице', () => {
  it('в выборе роли есть «Пользователь», выбор шлёт PATCH с role=member', async () => {
    can.mockReturnValue(true);
    await renderPage();
    // Селект роли строки — тот, что показывает текущую роль учётки.
    const current = screen.getByTitle('Инспектор КПП');
    const box = within(current.closest('.ant-select') as HTMLElement).getByRole('combobox');
    fireEvent.mouseDown(box);
    fireEvent.click(await screen.findByTitle('Пользователь'));
    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith(`/admin/users/${user.id}`, { role: 'member' }),
    );
  });
});

describe('AdminUsersPage: правка по матрице', () => {
  it('право есть — контролы активны, кнопки действий на месте', async () => {
    can.mockReturnValue(true);
    const c = await renderPage();
    expect(disabledSelects(c)).toBe(0);
    expect(disabledSwitches(c)).toBe(0);
    expect(c.querySelector('.anticon-edit')).not.toBeNull();
    expect(c.querySelector('.anticon-link')).not.toBeNull();
    expect(can).toHaveBeenCalledWith('admin.users', 'edit');
  });

  it('права нет — таблица полностью read-only', async () => {
    can.mockReturnValue(false);
    const c = await renderPage();
    // Роль и объект — селекты; оба обязаны быть заперты.
    expect(disabledSelects(c)).toBeGreaterThan(0);
    expect(c.querySelectorAll('.ant-select:not(.ant-select-disabled)').length).toBe(0);
    // Переключатель активности.
    expect(disabledSwitches(c)).toBeGreaterThan(0);
    // Обе кнопки ведут к правке: сброс пароля — тоже POST.
    expect(c.querySelector('.anticon-edit')).toBeNull();
    expect(c.querySelector('.anticon-link')).toBeNull();
  });

  it('данные при этом видны — просмотр не отбирается', async () => {
    can.mockReturnValue(false);
    await renderPage();
    expect(screen.getByText('inspector@test.com')).toBeDefined();
    expect(screen.getByText('Петров П. П.')).toBeDefined();
  });
});

describe('AdminUsersPage: единый вход su10', () => {
  it('связанный — «✓ связан», без ссылки на пароль; планшетный — со ссылкой', async () => {
    can.mockReturnValue(true);
    users.list = [{ ...user, sso: null, passwordLogin: true }, ssoManager];
    const c = await renderPage();
    expect(screen.getByText(/✓ связан \(авто по почте 26\.11\.2026\)/)).toBeDefined();
    // Ссылка на пароль — только у того, кто входит по паролю (инспектор).
    expect(c.querySelectorAll('.anticon-link').length).toBe(1);
    expect(screen.getByText('планшет, пароль')).toBeDefined();
  });

  it('«Отвязать» — DELETE /admin/users/:id/identity после подтверждения', async () => {
    can.mockReturnValue(true);
    users.list = [user, ssoManager];
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Отвязать' }));
    const pop = (await screen.findByText('Отвязать единый вход?')).closest(
      '.ant-popover',
    ) as HTMLElement;
    fireEvent.click(within(pop).getByRole('button', { name: 'Отвязать' }));
    await waitFor(() =>
      expect(apiDelete).toHaveBeenCalledWith(`/admin/users/${ssoManager.id}/identity`),
    );
  });

  it('«Пользователь планшета» — роль инспектора, без пароля', async () => {
    can.mockReturnValue(true);
    apiPost.mockResolvedValueOnce({ ...user, id: '33333333-3333-3333-3333-333333333333' });
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: /Пользователь планшета/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Email'), {
      target: { value: 'KPP7@test.com' },
    });
    fireEvent.change(within(dialog).getByLabelText('ФИО'), { target: { value: 'Сидоров О.' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать' }));
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith('/admin/users', {
        email: 'kpp7@test.com',
        fullName: 'Сидоров О.',
        role: 'inspector_kpp',
        siteId: null,
        phone: null,
      }),
    );
  });

  it('без права правки — ни «Отвязать», ни «Пользователь планшета»', async () => {
    can.mockReturnValue(false);
    users.list = [user, ssoManager];
    await renderPage();
    expect(screen.queryByRole('button', { name: 'Отвязать' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Пользователь планшета/ })).toBeNull();
  });
});
