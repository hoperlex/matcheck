// @vitest-environment jsdom
/**
 * Локальная база браузера — своя у каждого пользователя (единый вход su10).
 *
 * Раньше одна база `matcheck` была общей для всех, кто входил в браузере:
 * правки и фото не знали владельца, черновики сливались с чужими, курсор был
 * один, а вход наблюдателя стирал всё, включая чужие неотправленные правки.
 *
 * Здесь — по фактическому содержимому fake-indexeddb:
 *  - чтение, запись, слияние черновиков и курсор изолированы;
 *  - вход наблюдателя очищает только его базу;
 *  - смена authzRevision у того же человека сохраняет очередь, черновики и
 *    фото, но сбрасывает кеш и курсор;
 *  - прежняя общая база только читается: счётчик всем, просмотр и перенос —
 *    владельцу её local_access_key и админу, ничего не уходит автоматически;
 *  - сквозной сценарий 1: менеджер → наблюдатель → тот же менеджер.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Delivery, UserDto } from '@matcheck/contracts';
import type * as ApiModuleNs from './api';
import type { DeliveryRecord, MutationRecord, PhotoRecord } from '../lib/db';

const mocks = vi.hoisted(() => ({ apiGet: vi.fn(), apiPost: vi.fn(), apiDelete: vi.fn() }));

vi.mock('./api', async () => {
  const actual = await vi.importActual<typeof ApiModuleNs>('./api');
  return {
    ...actual,
    api: { get: mocks.apiGet, post: mocks.apiPost, delete: mocks.apiDelete, patch: vi.fn() },
  };
});

const { useAuthStore } = await import('../stores/auth');
await import('./localDbOwner');
const { withDb, getSetting, setSetting, openMatcheckDb, LEGACY_DB_NAME, userDbName, getDbOwner } =
  await import('../lib/db');
const deliveries = await import('./deliveries');
const { reconcileLocalAccess, localAccessKeyOf } = await import('./localAccessKey');
const { pushPendingMutations } = await import('./mutationQueue');
const { runSync } = await import('./sync');
const legacy = await import('./legacyQueue');

const SITE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SITE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function userOf(role: UserDto['role'], id: string, over: Partial<UserDto> = {}): UserDto {
  return {
    id,
    email: `${id.slice(0, 4)}@test`,
    role,
    isActive: true,
    siteId: null,
    siteIds: [],
    contractorCustomerId: null,
    phone: null,
    fullName: null,
    createdAt: '2026-11-17T00:00:00Z',
    ...over,
  };
}

const MANAGER = userOf('manager', '11111111-1111-4111-8111-111111111111');
const MANAGER_2 = userOf('manager', '44444444-4444-4444-8444-444444444444');
const OBSERVER = userOf('observer', '22222222-2222-4222-8222-222222222222', { siteIds: [SITE_A] });
const ADMIN = userOf('admin', '33333333-3333-4333-8333-333333333333');

function snapshot(id: string, version = 1): Delivery {
  return {
    id,
    siteId: SITE_A,
    version,
    displayId: 4512,
    status: { code: 'not_filled' },
    items: [],
    sourceDocumentIds: [],
  } as unknown as Delivery;
}

function photo(over: Partial<PhotoRecord> = {}): PhotoRecord {
  return {
    id: 'photo-1',
    deliveryId: 'draft-1',
    operationKind: 'delivery',
    origin: 'local',
    kind: 'cargo',
    stage: 'before',
    contentHash: 'h'.repeat(64),
    idempotencyKey: 'idem-1',
    blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' }),
    takenAt: 1_700_000_000_000,
    uploaded: false,
    ...over,
  };
}

function mutationOf(over: Partial<MutationRecord> = {}): MutationRecord {
  return {
    id: 'm-1',
    kind: 'delivery_upsert',
    entityId: 'draft-1',
    baseVersion: 0,
    payload: null,
    attempts: 0,
    createdAt: Date.parse('2026-11-25T10:00:00Z'),
    ...over,
  };
}

/** Войти «как в приложении»: стор → база пользователя → сверка ключа. */
async function login(user: UserDto) {
  useAuthStore.getState().setAuth('token', user);
  return reconcileLocalAccess(user);
}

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

/** Прежняя общая база, наполненная старой сборкой. */
async function seedLegacy(opts: {
  key: string;
  mutations?: MutationRecord[];
  deliveries?: DeliveryRecord[];
  photos?: PhotoRecord[];
  cursor?: string;
}) {
  const dbi = await openMatcheckDb(LEGACY_DB_NAME);
  await dbi.put('settings', { key: 'local_access_key', value: opts.key });
  if (opts.cursor) await dbi.put('settings', { key: 'sync_cursor', value: opts.cursor });
  for (const m of opts.mutations ?? []) await dbi.put('mutations', m);
  for (const d of opts.deliveries ?? []) await dbi.put('deliveries', d);
  for (const p of opts.photos ?? []) await dbi.put('photos', p);
  dbi.close();
}

async function legacyCount(store: 'mutations' | 'photos'): Promise<number> {
  const dbi = await openMatcheckDb(LEGACY_DB_NAME);
  const n = await dbi.count(store);
  dbi.close();
  return n;
}

beforeEach(async () => {
  useAuthStore.getState().clear();
  await deleteAllDbs();
  window.localStorage.clear();
  mocks.apiGet.mockReset();
  mocks.apiPost.mockReset().mockResolvedValue({});
  mocks.apiDelete.mockReset().mockResolvedValue({});
});

describe('базы пользователей изолированы', () => {
  it('черновик, слияние правок и курсор — у каждого свои', async () => {
    await login(MANAGER);
    await deliveries.applyLocalEdit('d-1', { comment: 'правка А' } as Partial<Delivery>);
    await setSetting('sync_cursor', 'A-cursor');

    await login(MANAGER_2);
    // Чужой черновик не виден и не сливается с правкой второго.
    expect(await deliveries.getDelivery('d-1')).toBeUndefined();
    await deliveries.applyLocalEdit('d-1', { vehiclePlate: 'Б001' } as Partial<Delivery>);
    expect((await deliveries.getDelivery('d-1'))?.local).toEqual({ vehiclePlate: 'Б001' });
    expect(await getSetting('sync_cursor')).toBeNull();

    await login(MANAGER);
    expect((await deliveries.getDelivery('d-1'))?.local).toEqual({ comment: 'правка А' });
    expect(await getSetting('sync_cursor')).toBe('A-cursor');
    expect(getDbOwner()).toBe(MANAGER.id);
  });

  it('вход наблюдателя очищает только его базу', async () => {
    await login(MANAGER);
    await deliveries.applyLocalEdit('d-1', { comment: 'правка' } as Partial<Delivery>);

    // Наблюдатель в этой роли раньше был менеджером: его собственная база с
    // прежним ключом очищается целиком.
    const observerWasManager = userOf('manager', OBSERVER.id);
    await login(observerWasManager);
    await deliveries.applyLocalEdit('d-2', { comment: 'его старая правка' } as Partial<Delivery>);
    expect(await login(OBSERVER)).toBe('wiped');
    expect(await withDb((dbi) => dbi.count('deliveries'))).toBe(0);

    // Менеджера это не коснулось.
    await login(MANAGER);
    expect((await deliveries.getDelivery('d-1'))?.local).toEqual({ comment: 'правка' });
  });

  it('смена authzRevision: очередь, черновики и фото целы, кеш и курсор сброшены', async () => {
    const inspector = userOf('inspector_kpp', MANAGER.id, { siteId: SITE_A });
    await login(inspector);
    await deliveries.upsertServerSnapshot([snapshot('cached-1'), snapshot('draft-1')]);
    await deliveries.applyLocalEdit('draft-1', { comment: 'черновик' } as Partial<Delivery>);
    await deliveries.enqueueMutation({
      id: 'm-1',
      kind: 'delivery_upsert',
      entityId: 'draft-1',
      baseVersion: 1,
      payload: null,
    });
    await withDb(async (dbi) => {
      await dbi.put('photos', photo({ deliveryId: 'draft-1' }));
      await dbi.put('source_documents', { id: 'sd-1' } as never);
      await dbi.put('references', { id: 'site-1', kind: 'site' } as never);
    });
    await setSetting('sync_cursor', '2026-11-25T00:00:00Z');

    expect(await login({ ...inspector, siteId: SITE_B })).toBe('cache_reset');

    expect(await deliveries.getDelivery('cached-1')).toBeUndefined();
    expect((await deliveries.getDelivery('draft-1'))?.local).toEqual({ comment: 'черновик' });
    expect(await withDb((dbi) => dbi.count('mutations'))).toBe(1);
    expect(await withDb((dbi) => dbi.get('photos', 'photo-1'))).toMatchObject({ uploaded: false });
    expect(await withDb((dbi) => dbi.count('source_documents'))).toBe(0);
    expect(await withDb((dbi) => dbi.count('references'))).toBe(0);
    expect(await getSetting('sync_cursor')).toBeNull();
    // Новый ключ записан — повторный вход ничего не сбрасывает.
    expect(await login({ ...inspector, siteId: SITE_B })).toBe('none');
  });
});

describe('прежняя общая база — только чтение', () => {
  const LEGACY_DRAFT: DeliveryRecord = {
    id: 'draft-1',
    server: snapshot('draft-1', 3),
    local: { comment: 'до обновления' } as Partial<Delivery>,
    tombstone: false,
    version: 3,
    lastSyncedAt: 0,
  };

  it('открытие не создаёт её, если её нет', async () => {
    expect(await legacy.openLegacyDb()).toBeNull();
    expect((await indexedDB.databases()).map((d) => d.name)).not.toContain(LEGACY_DB_NAME);
    expect(await legacy.inspectLegacyQueue()).toBeNull();
  });

  it('счётчик — всем; посмотреть и перенести — владельцу её ключа и админу', async () => {
    await seedLegacy({
      key: `${MANAGER.id}|manager:-:-`,
      mutations: [mutationOf()],
      deliveries: [LEGACY_DRAFT],
      photos: [photo(), photo({ id: 'photo-sent', uploaded: true })],
    });
    const info = await legacy.inspectLegacyQueue();
    expect(info).toMatchObject({ ownerUserId: MANAGER.id, mutations: 1, photos: 1 });
    expect(info?.items).toEqual([
      expect.objectContaining({ kind: 'delivery', action: 'upsert', displayId: 4512 }),
    ]);
    expect(legacy.canManageLegacyQueue(info!, MANAGER)).toBe(true);
    expect(legacy.canManageLegacyQueue(info!, ADMIN)).toBe(true);
    expect(legacy.canManageLegacyQueue(info!, MANAGER_2)).toBe(false);
    expect(legacy.canManageLegacyQueue(info!, OBSERVER)).toBe(false);
  });

  it('ничего не уходит автоматически: синхронизация работает только с базой пользователя', async () => {
    await seedLegacy({
      key: `${MANAGER.id}|manager:-:-`,
      mutations: [mutationOf()],
      deliveries: [LEGACY_DRAFT],
    });
    await login(MANAGER);
    mocks.apiGet.mockResolvedValue({
      deliveries: [],
      shipments: [],
      sourceDocuments: [],
      counterparties: [],
      materials: [],
      sites: [],
      serverNow: '2026-11-26T00:00:00Z',
    });
    await runSync();
    expect(mocks.apiPost).not.toHaveBeenCalled();
    expect(await legacyCount('mutations')).toBe(1);
  });

  it('перенос по подтверждению: правка, черновик и фото — в очередь пользователя; общая база не меняется', async () => {
    await seedLegacy({
      key: `${MANAGER.id}|manager:-:-`,
      mutations: [mutationOf({ attempts: 4 })],
      deliveries: [LEGACY_DRAFT],
      photos: [photo()],
    });
    await login(MANAGER);
    const r = await legacy.transferLegacyQueue(MANAGER.id);
    expect(r).toEqual({ mutations: 1, photos: 1 });

    expect(await withDb((dbi) => dbi.get('mutations', 'm-1'))).toMatchObject({ attempts: 0 });
    expect((await deliveries.getDelivery('draft-1'))?.local).toEqual({ comment: 'до обновления' });
    expect(await withDb((dbi) => dbi.get('photos', 'photo-1'))).toMatchObject({ uploaded: false });
    // Общая база не тронута, но перенесённое больше не считается.
    expect(await legacyCount('mutations')).toBe(1);
    expect(await legacy.inspectLegacyQueue()).toBeNull();

    // Перенесённое уходит обычным проходом — от имени переносящего.
    await pushPendingMutations();
    expect(mocks.apiPost).toHaveBeenCalledWith('/deliveries', expect.anything(), {
      asUser: MANAGER.id,
    });
  });

  it('кеш переносится молча, только если общая база наполнялась под тем же ключом', async () => {
    const cached: DeliveryRecord = {
      id: 'cached-1',
      server: snapshot('cached-1'),
      local: null,
      tombstone: false,
      version: 1,
      lastSyncedAt: 0,
    };
    await seedLegacy({
      key: localAccessKeyOf(MANAGER),
      mutations: [mutationOf()],
      deliveries: [cached, LEGACY_DRAFT],
      cursor: '2026-11-25T08:00:00Z',
    });

    // Другой человек: холодный старт, ничего не перенесено.
    expect(await login(MANAGER_2)).toBe('initialized');
    expect(await withDb((dbi) => dbi.count('deliveries'))).toBe(0);
    expect(await getSetting('sync_cursor')).toBeNull();

    // Тот же человек: снимки и курсор — да, очередь и черновик — нет.
    expect(await login(MANAGER)).toBe('initialized');
    expect(await deliveries.getDelivery('cached-1')).toMatchObject({ local: null });
    expect(await deliveries.getDelivery('draft-1')).toMatchObject({ local: null });
    expect(await withDb((dbi) => dbi.count('mutations'))).toBe(0);
    expect(await getSetting('sync_cursor')).toBe('2026-11-25T08:00:00Z');
  });
});

describe('сквозной сценарий 1: менеджер → наблюдатель → тот же менеджер', () => {
  it('черновик и фото менеджера на месте, наблюдатель их не видит и не стирает, отправка — от имени менеджера', async () => {
    // Менеджер офлайн создаёт черновик приёмки с фото, не отправляя.
    await login(MANAGER);
    await deliveries.applyLocalEdit('draft-1', { comment: 'черновик офлайн' } as Partial<Delivery>);
    await deliveries.enqueueMutation({
      id: 'm-1',
      kind: 'delivery_upsert',
      entityId: 'draft-1',
      baseVersion: 0,
      payload: null,
    });
    await withDb((dbi) => dbi.put('photos', photo()));

    // Входит наблюдатель: черновика не видит, его вход ничего не стирает.
    expect(await login(OBSERVER)).toBe('initialized');
    expect(getDbOwner()).toBe(OBSERVER.id);
    expect(await deliveries.listLocalDeliveries()).toEqual([]);
    expect(await withDb((dbi) => dbi.count('mutations'))).toBe(0);
    expect(await withDb((dbi) => dbi.count('photos'))).toBe(0);

    // Снова менеджер: черновик и фото на месте.
    expect(await login(MANAGER)).toBe('none');
    expect((await deliveries.getDelivery('draft-1'))?.local).toEqual({
      comment: 'черновик офлайн',
    });
    expect(await withDb((dbi) => dbi.get('photos', 'photo-1'))).toMatchObject({ uploaded: false });

    // Отправляются от его имени.
    await pushPendingMutations();
    expect(mocks.apiPost).toHaveBeenCalledWith('/deliveries', expect.anything(), {
      asUser: MANAGER.id,
    });
    expect(await withDb((dbi) => dbi.count('mutations'))).toBe(0);
    // База наблюдателя так и осталась пустой — его вход создал свою.
    const names = (await indexedDB.databases()).map((d) => d.name);
    expect(names).toEqual(
      expect.arrayContaining([userDbName(MANAGER.id), userDbName(OBSERVER.id)]),
    );
  });
});
