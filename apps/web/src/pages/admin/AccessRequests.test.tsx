// @vitest-environment jsdom
/**
 * «Администрирование → Заявки на доступ» (единый вход su10).
 *
 *  - при открытии раздела — «Проверить доступы»; ошибки сверки (409 — не
 *    настроена, 503 — su10 не ответил) ненавязчивы, раздел работает;
 *  - строки: ФИО, почта, источник «доступ выдан»/«вход», «ещё не входил(а)»,
 *    похожие пользователи; сводка «связаны N из M»;
 *  - действия по заявке: «Отклонить» с подтверждением, «Создать» → почта
 *    занята → «Привязать к существующему», «Отвязать» у привязанных.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdentityRequestDto, IdentityRequestListResponse } from '@matcheck/contracts';
import type * as ApiModule from '../../services/api';

const apiGet = vi.fn();
const apiPost = vi.fn();
const apiDelete = vi.fn();

vi.mock('../../services/api', async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { get: apiGet, post: apiPost, delete: apiDelete, patch: vi.fn() } };
});

const { default: AdminAccessRequestsPage } = await import('./AccessRequests');
const { ApiError } = await import('../../services/api');

const PENDING: IdentityRequestDto = {
  id: '11111111-1111-4111-8111-111111111111',
  subject: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  email: 'a.petrova@su10.ru',
  fullName: 'Петрова Анна',
  status: 'pending',
  origin: 'kc_sync',
  createdAt: '2026-11-26T08:00:00.000Z',
  firstSeenAt: null,
  lastSeenAt: null,
  decidedAt: null,
  autoLinked: false,
  decidedByName: null,
  linkedUser: null,
  autoLinkBlocked: false,
  similar: [
    {
      id: '22222222-2222-4222-8222-222222222222',
      email: 'apetrova@mstroy.pro',
      fullName: 'Петрова А.',
      role: 'manager',
      isActive: true,
      lastLoginAt: '2026-11-24T09:00:00.000Z',
      match: 'full_name',
    },
  ],
};

const AUTO: IdentityRequestDto = {
  ...PENDING,
  id: '33333333-3333-4333-8333-333333333333',
  email: 'i.ivanova@su10.ru',
  fullName: 'Иванова Ирина',
  status: 'linked',
  origin: 'login',
  firstSeenAt: '2026-11-26T07:42:00.000Z',
  lastSeenAt: '2026-11-26T07:42:00.000Z',
  decidedAt: '2026-11-26T07:42:00.000Z',
  autoLinked: true,
  linkedUser: {
    id: '44444444-4444-4444-8444-444444444444',
    email: 'i.ivanova@su10.ru',
    fullName: 'Иванова Ирина',
    role: 'manager',
  },
  similar: [],
};

function listOf(items: IdentityRequestDto[]): IdentityRequestListResponse {
  return {
    items,
    counts: { pending: 2, auto: 19, rejected: 0, linked: 21 },
    coverage: { linked: 21, total: 25 },
    sync: {
      available: true,
      mode: 'mixed',
      lastRunAt: '2026-11-26T08:00:00.000Z',
      lastResult: null,
      lastError: null,
    },
  };
}

function renderPage(url = '/admin/access-requests') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MemoryRouter initialEntries={[url]}>
      <QueryClientProvider client={client}>
        <AdminAccessRequestsPage />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

const syncOk = {
  result: {
    members: 25,
    created: 1,
    linked: 0,
    updated: 0,
    withdrawn: 0,
    recheck: 0,
    skipped: 0,
    guarded: false,
  },
  ranAt: '2026-11-26T08:01:00.000Z',
  cached: false,
};

beforeEach(() => {
  apiGet.mockReset().mockImplementation(async (url: string) => {
    if (url === '/admin/identity-requests?filter=pending') return listOf([PENDING]);
    if (url === '/admin/identity-requests?filter=auto') return listOf([AUTO]);
    if (url === '/admin/users') {
      return [
        {
          ...PENDING.similar[0],
          sso: null,
          passwordLogin: true,
          siteId: null,
          contractorCustomerId: null,
          phone: null,
          createdAt: '',
        },
      ];
    }
    if (url.startsWith('/sites')) return { items: [], total: 0 };
    if (url.startsWith('/customer-counterparties')) return { items: [], total: 0 };
    throw new Error(`unexpected GET ${url}`);
  });
  apiPost.mockReset().mockImplementation(async (url: string) => {
    if (url === '/admin/identity-requests/sync') return syncOk;
    return { request: PENDING };
  });
  apiDelete.mockReset().mockResolvedValue({ ok: true });
});
afterEach(() => cleanup());

describe('Заявки на доступ', () => {
  it('при открытии — проверка доступов; строка заявки и сводка', async () => {
    renderPage();
    expect(await screen.findByText('Петрова Анна')).toBeTruthy();
    expect(apiPost).toHaveBeenCalledWith('/admin/identity-requests/sync');
    expect(screen.getByText('a.petrova@su10.ru')).toBeTruthy();
    expect(screen.getByText('доступ выдан')).toBeTruthy();
    expect(screen.getByText('ещё не входил(а)')).toBeTruthy();
    expect(screen.getByText('apetrova@mstroy.pro')).toBeTruthy();
    expect(screen.getByText(/Менеджер, вход 24\.11\.2026/)).toBeTruthy();
    expect(screen.getByText(/связаны 21 из 25 офисных пользователей/)).toBeTruthy();
    expect(screen.getByText('Ожидают 2')).toBeTruthy();
    expect(screen.getByText('Привязаны автоматически 19')).toBeTruthy();
  });

  it('сверка не настроена (409) — при открытии без ошибок на экране', async () => {
    apiPost.mockImplementation(async () => {
      throw new ApiError(409, 'kc_sync_unavailable', 'unavailable');
    });
    renderPage();
    expect(await screen.findByText('Петрова Анна')).toBeTruthy();
    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    expect(screen.queryByText(/не настроена/)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('su10 не ответил (503) — предупреждение, список на месте', async () => {
    apiPost.mockImplementation(async () => {
      throw new ApiError(503, 'kc_sync_failed', 'таймаут Admin API');
    });
    renderPage();
    expect(await screen.findByText(/Не удалось получить список доступа из su10/)).toBeTruthy();
    expect(screen.getByText('Петрова Анна')).toBeTruthy();
  });

  it('«Отклонить» — с подтверждением', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Отклонить' }));
    const confirm = await screen.findByText('Отклонить заявку?');
    const pop = confirm.closest('.ant-popover') as HTMLElement;
    fireEvent.click(within(pop).getByRole('button', { name: 'Отклонить' }));
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(`/admin/identity-requests/${PENDING.id}/reject`),
    );
  });

  it('«Создать» → почта занята → «Привязать к существующему»', async () => {
    apiPost.mockImplementation(async (url: string) => {
      if (url === '/admin/identity-requests/sync') return syncOk;
      if (url.endsWith('/create-user')) {
        throw new ApiError(409, 'email_taken', 'taken', {
          error: 'email_taken',
          details: { existingUserId: PENDING.similar[0]!.id },
        });
      }
      return { request: PENDING };
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Создать' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать' }));
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(
        `/admin/identity-requests/${PENDING.id}/create-user`,
        // Роль по умолчанию — «Пользователь» (решение владельца 17.12.2026), привязки — обе пустые.
        expect.objectContaining({
          role: 'member',
          fullName: 'Петрова Анна',
          responsiblePersonId: null,
          contractorCustomerId: null,
        }),
      ),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Привязать к существующему' }));

    const linkDialog = await screen.findByText('Привязать к существующему пользователю');
    const modal = linkDialog.closest('.ant-modal') as HTMLElement;
    fireEvent.click(within(modal).getByRole('button', { name: 'Привязать' }));
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(`/admin/identity-requests/${PENDING.id}/link`, {
        userId: PENDING.similar[0]!.id,
      }),
    );
  });

  it('«Привязаны автоматически» — «Отвязать» снимает связь пользователя', async () => {
    renderPage('/admin/access-requests?filter=auto');
    expect(await screen.findByText('Иванова Ирина')).toBeTruthy();
    expect(screen.getByText(/автоматически по почте/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Отвязать' }));
    const confirm = await screen.findByText('Отвязать единый вход?');
    const pop = confirm.closest('.ant-popover') as HTMLElement;
    fireEvent.click(within(pop).getByRole('button', { name: 'Отвязать' }));
    await waitFor(() =>
      expect(apiDelete).toHaveBeenCalledWith(`/admin/users/${AUTO.linkedUser!.id}/identity`),
    );
  });
});
