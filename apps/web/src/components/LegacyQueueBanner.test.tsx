// @vitest-environment jsdom
/**
 * Плашка неотправленного из прежней общей базы браузера.
 *
 *  - всем — только счётчик, без «Посмотреть» и «Перенести»;
 *  - тому, чей id в local_access_key общей базы, и админу — просмотр и перенос
 *    в свою очередь, только после подтверждения;
 *  - общая база при этом не меняется.
 */
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserDto } from '@matcheck/contracts';

vi.mock('../services/sync', () => ({ runSync: vi.fn(async () => undefined) }));

const { LegacyQueueBanner, pluralRu } = await import('./LegacyQueueBanner');
const { useAuthStore } = await import('../stores/auth');
await import('../services/localDbOwner');
const { openMatcheckDb, LEGACY_DB_NAME, withDb } = await import('../lib/db');
const { runSync } = await import('../services/sync');

const OWNER = { id: '11111111-1111-4111-8111-111111111111', role: 'manager' } as UserDto;
const OTHER = { id: '22222222-2222-4222-8222-222222222222', role: 'manager' } as UserDto;
const ADMIN = { id: '33333333-3333-4333-8333-333333333333', role: 'admin' } as UserDto;

async function deleteAllDbs() {
  for (const { name } of await indexedDB.databases()) {
    if (!name) continue;
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = () => resolve();
      req.onblocked = () => resolve();
      req.onerror = () => resolve();
    });
  }
}

async function seedLegacy() {
  const dbi = await openMatcheckDb(LEGACY_DB_NAME);
  await dbi.put('settings', { key: 'local_access_key', value: `${OWNER.id}|manager:-:-` });
  for (const [id, entityId, displayId, kind] of [
    ['m-1', 'd-1', 4512, 'delivery_upsert'],
    ['m-2', 's-1', 881, 'shipment_upsert'],
  ] as const) {
    await dbi.put('mutations', {
      id,
      kind,
      entityId,
      baseVersion: 1,
      payload: null,
      attempts: 0,
      createdAt: Date.parse('2026-11-25T10:00:00Z'),
    });
    await dbi.put(kind === 'delivery_upsert' ? 'deliveries' : 'shipments', {
      id: entityId,
      server: { id: entityId, displayId } as never,
      local: { comment: 'правка' } as never,
      tombstone: false,
      version: 1,
      lastSyncedAt: 0,
    });
  }
  dbi.close();
}

function renderBanner(user: UserDto) {
  useAuthStore.getState().setAuth('t', user);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <LegacyQueueBanner />
    </QueryClientProvider>,
  );
}

beforeEach(async () => {
  useAuthStore.getState().clear();
  await deleteAllDbs();
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.mocked(runSync).mockClear();
  await seedLegacy();
});
afterEach(() => cleanup());

describe('LegacyQueueBanner', () => {
  it('склонение', () => {
    expect(pluralRu(1, 'изменение', 'изменения', 'изменений')).toBe('изменение');
    expect(pluralRu(2, 'изменение', 'изменения', 'изменений')).toBe('изменения');
    expect(pluralRu(11, 'изменение', 'изменения', 'изменений')).toBe('изменений');
    expect(pluralRu(22, 'изменение', 'изменения', 'изменений')).toBe('изменения');
  });

  it('другому пользователю — только счётчик', async () => {
    renderBanner(OTHER);
    expect(
      await screen.findByText('В браузере 2 неотправленных изменения, сделанных до обновления.'),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Посмотреть' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Перенести в мою очередь' })).toBeNull();
  });

  it('админу — просмотр списка', async () => {
    renderBanner(ADMIN);
    fireEvent.click(await screen.findByRole('button', { name: 'Посмотреть' }));
    expect(await screen.findByText(/приёмка №4512 от 25\.11\.2026/)).toBeTruthy();
    expect(screen.getByText(/отгрузка №881 от 25\.11\.2026/)).toBeTruthy();
  });

  it('владельцу — перенос в свою очередь только после подтверждения; общая база не меняется', async () => {
    renderBanner(OWNER);
    expect(await screen.findByText('2 неотправленных изменения до обновления')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Перенести в мою очередь' }));
    // До подтверждения ничего не перенесено.
    expect(await withDb((dbi) => dbi.count('mutations'))).toBe(0);
    const pop = (await screen.findByText('Перенести в вашу очередь?')).closest(
      '.ant-popover',
    ) as HTMLElement;
    fireEvent.click(within(pop).getByRole('button', { name: 'Перенести' }));

    await waitFor(async () => expect(await withDb((dbi) => dbi.count('mutations'))).toBe(2));
    await waitFor(() => expect(runSync).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.queryByText('2 неотправленных изменения до обновления')).toBeNull(),
    );
    const legacy = await openMatcheckDb(LEGACY_DB_NAME);
    expect(await legacy.count('mutations')).toBe(2);
    legacy.close();
  });
});
