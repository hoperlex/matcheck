/**
 * Очередь правок и фото при смерти сессии, простое и смене аккаунта.
 *
 * Раньше recordSendFailure удалял мутацию при любом 4xx, включая 401, и проход
 * не прерывался: сессия кончилась — и неотправленные правки пропали. Фото на
 * 401 вставало в `blocked` навсегда. Теперь 401 (любой), 403 sso_no_access,
 * ApiError(0, 'idle') и смена аккаунта оставляют запись в очереди нетронутой
 * (без attempts++ и backoff), а проход прерывается.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiModuleNs from './api';
import type { MutationRecord, PhotoRecord } from '../lib/db';

const mocks = vi.hoisted(() => ({
  apiPost: vi.fn(),
  apiDelete: vi.fn(),
  apiUploadPhoto: vi.fn(),
}));

vi.mock('./api', async () => {
  const actual = await vi.importActual<typeof ApiModuleNs>('./api');
  return {
    ...actual,
    api: { post: mocks.apiPost, delete: mocks.apiDelete },
    apiUploadPhoto: mocks.apiUploadPhoto,
  };
});
vi.mock('./deliveries', () => ({ buildUpsertPayload: (r: { id: string }) => ({ id: r.id }) }));
vi.mock('./shipments', () => ({ buildUpsertPayload: (r: { id: string }) => ({ id: r.id }) }));

const { ApiError } = await import('./api');
const { pushPendingMutations, flushMutation } = await import('./mutationQueue');
const { retryPendingUploads } = await import('./photoPipeline');
const { withDb, setDbOwner, LocalDbOwnerError } = await import('../lib/db');
const { useAuthStore } = await import('../stores/auth');

setDbOwner('u-test');

function mutation(id: string, entityId: string): MutationRecord {
  return {
    id,
    kind: 'delivery_upsert',
    entityId,
    baseVersion: 1,
    payload: null,
    attempts: 2,
    createdAt: Date.now(),
  };
}

function photo(id: string, deliveryId: string): PhotoRecord {
  return {
    id,
    deliveryId,
    operationKind: 'delivery',
    origin: 'local',
    kind: 'cargo',
    stage: 'before',
    contentHash: id.padEnd(64, '0'),
    idempotencyKey: `idem-${id}`,
    blob: new Blob([new Uint8Array([1])], { type: 'image/jpeg' }),
    takenAt: 1,
    uploaded: false,
    uploadAttempts: 1,
  };
}

async function seedQueue() {
  await withDb(async (dbi) => {
    for (const name of ['mutations', 'deliveries', 'photos'] as const) await dbi.clear(name);
    for (const id of ['d-1', 'd-2']) {
      await dbi.put('deliveries', {
        id,
        server: { id } as never,
        local: { comment: 'правка' } as never,
        tombstone: false,
        version: 1,
        lastSyncedAt: null,
      });
    }
    await dbi.put('mutations', mutation('m-1', 'd-1'));
    await dbi.put('mutations', mutation('m-2', 'd-2'));
    await dbi.put('photos', photo('p-1', 'd-1'));
    await dbi.put('photos', photo('p-2', 'd-2'));
  });
}

const HOLDS: [string, () => Error][] = [
  ['401 (сессия кончилась)', () => new ApiError(401, 'unauthorized', 'Session expired')],
  ['401 sso_required', () => new ApiError(401, 'sso_required', 'SSO')],
  ['403 sso_no_access', () => new ApiError(403, 'sso_no_access', 'Нет доступа')],
  ['простой — ApiError(0, idle)', () => new ApiError(0, 'idle', 'Простой')],
  ['смена аккаунта', () => new ApiError(0, 'account_changed', 'Другой пользователь')],
  ['смена аккаунта в базе', () => new LocalDbOwnerError('owner_changed')],
];

beforeEach(async () => {
  vi.clearAllMocks();
  useAuthStore.setState({ accessToken: 'token', idle: false });
  await seedQueue();
});

describe('очередь правок: сессионный отказ', () => {
  it.each(HOLDS)('%s посреди прохода — очередь цела, проход прерван', async (_name, make) => {
    mocks.apiPost.mockRejectedValue(make());

    await pushPendingMutations();

    // Первая правка упёрлась в сессию — вторую даже не пробовали.
    expect(mocks.apiPost).toHaveBeenCalledTimes(1);
    const left = await withDb((dbi) => dbi.getAll('mutations'));
    expect(left.map((m) => [m.id, m.attempts, m.conflictPending ?? false])).toEqual([
      ['m-1', 2, false],
      ['m-2', 2, false],
    ]);
  });

  it('flushMutation на 401 — queued, правка не удалена', async () => {
    mocks.apiPost.mockRejectedValue(new ApiError(401, 'unauthorized', 'Session expired'));
    const r = await flushMutation('m-1');
    expect(r).toMatchObject({ outcome: 'queued', sessionHold: true });
    expect(await withDb((dbi) => dbi.get('mutations', 'm-1'))).toMatchObject({ attempts: 2 });
  });

  it('простой — flushMutation не ходит в сеть', async () => {
    useAuthStore.setState({ idle: true });
    const r = await flushMutation('m-1');
    expect(r.outcome).toBe('queued');
    expect(mocks.apiPost).not.toHaveBeenCalled();
  });

  it('прочие 4xx — как раньше: мутация снята, отказ', async () => {
    mocks.apiPost.mockRejectedValue(new ApiError(403, 'permission_denied', 'Нет права'));
    const r = await flushMutation('m-1');
    expect(r.outcome).toBe('terminal_error');
    expect(await withDb((dbi) => dbi.get('mutations', 'm-1'))).toBeUndefined();
  });
});

describe('фото: сессионный отказ', () => {
  it.each(HOLDS)('%s — фото не заблокировано, без backoff, проход прерван', async (_name, make) => {
    mocks.apiPost.mockRejectedValue(make());

    await retryPendingUploads();

    expect(mocks.apiPost).toHaveBeenCalledTimes(1);
    const photos = await withDb((dbi) => dbi.getAll('photos'));
    for (const p of photos) {
      expect(p.uploadState).toBeUndefined();
      expect(p.nextRetryAt).toBeUndefined();
      expect(p.uploadAttempts).toBe(1);
      expect(p.blob).toBeInstanceOf(Blob);
    }
  });

  it('обычная ошибка сервера — как раньше: backoff и следующее фото', async () => {
    mocks.apiPost.mockRejectedValue(new ApiError(503, 'unavailable', 'HTTP 503'));
    await retryPendingUploads();
    expect(mocks.apiPost).toHaveBeenCalledTimes(2);
    const p = await withDb((dbi) => dbi.get('photos', 'p-1'));
    expect(p?.uploadAttempts).toBe(2);
    expect(p?.nextRetryAt).toBeGreaterThan(Date.now());
  });
});
