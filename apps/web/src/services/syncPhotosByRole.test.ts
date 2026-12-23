/**
 * Отправка отложенных фото не зависит от доступа к GET /sync.
 *
 * Монитору сервер отвечает на /sync 403. Проход runSync обрывался на этом
 * отказе, до фото не доходил, а фоновый цикл для монитора не запускался вовсе:
 * фото, добавленные в ручную приёмку до первого «Сохранить», навсегда
 * оставались в браузере (приёмка 31681).
 *
 * База настоящая (fake-indexeddb), путь — полный: capturePhoto → applyLocalEdit
 * → enqueueMutation → flushMutation → runSync. Подменена только сеть.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UserRoleSchema, type UserDto } from '@matcheck/contracts';
import type * as ApiModuleNs from './api';

const mocks = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiDelete: vi.fn(),
  apiUploadPhoto: vi.fn(),
}));

vi.mock('./api', async () => {
  const actual = await vi.importActual<typeof ApiModuleNs>('./api');
  return {
    ...actual,
    api: { get: mocks.apiGet, post: mocks.apiPost, delete: mocks.apiDelete, patch: vi.fn() },
    apiUploadPhoto: mocks.apiUploadPhoto,
  };
});

const { ApiError } = await import('./api');
const { useAuthStore } = await import('../stores/auth');
await import('./localDbOwner');
const { withDb } = await import('../lib/db');
const deliveries = await import('./deliveries');
const shipments = await import('./shipments');
const { flushMutation } = await import('./mutationQueue');
const { capturePhoto } = await import('./photoPipeline');
const { runSync, syncAvailableForRole, syncLoopNeededForRole } = await import('./sync');

const USER_ID = '11111111-1111-4111-8111-111111111111';
const SERVER_PHOTO = 'server-photo';

function loginAs(role: UserDto['role']) {
  useAuthStore.getState().setAuth('token', {
    id: USER_ID,
    email: 'user@test',
    role,
    isActive: true,
    siteId: null,
    siteIds: [],
    contractorCustomerId: null,
    phone: null,
    fullName: null,
    createdAt: '2026-11-17T00:00:00Z',
  } as UserDto);
}

const emptyDelta = {
  deliveries: [],
  shipments: [],
  sourceDocuments: [],
  counterparties: [],
  materials: [],
  sites: [],
  serverNow: '2026-12-23T00:00:00Z',
};

const presignCalls = () => mocks.apiPost.mock.calls.filter(([url]) => url === '/photos/presign');
const allPhotos = () => withDb((dbi) => dbi.getAll('photos'));

/** Фото в форме новой операции — до первого «Сохранить». */
async function addPhotoBeforeSave(kind: 'delivery' | 'shipment', id: string) {
  const blob = new Blob([new Uint8Array([7, 7])], { type: 'image/jpeg' });
  const { uploadPromise } = await capturePhoto(kind, id, blob, 'cargo', 'before', {
    operationIsNew: true,
  });
  expect(await uploadPromise).toEqual({ ok: false, deferred: true });
}

/** «Сохранить» — как persistStatus в карточке, без финального runSync. */
async function save(kind: 'delivery' | 'shipment', id: string) {
  const svc = kind === 'delivery' ? deliveries : shipments;
  await svc.applyLocalEdit(id, { comment: 'ручной внос' });
  await svc.enqueueMutation({
    id: `m-${id}`,
    kind: kind === 'delivery' ? 'delivery_upsert' : 'shipment_upsert',
    entityId: id,
    baseVersion: 0,
    payload: null,
  } as never);
  return flushMutation(`m-${id}`);
}

beforeEach(async () => {
  vi.stubGlobal(
    'Worker',
    class {
      private listeners = new Set<(e: MessageEvent) => void>();
      addEventListener(_: string, fn: (e: MessageEvent) => void) {
        this.listeners.add(fn);
      }
      removeEventListener(_: string, fn: (e: MessageEvent) => void) {
        this.listeners.delete(fn);
      }
      postMessage(data: { id: number; blob: Blob }) {
        queueMicrotask(() => {
          for (const fn of this.listeners) {
            fn({ data: { id: data.id, ok: true, blob: data.blob } } as MessageEvent);
          }
        });
      }
    },
  );
  mocks.apiGet.mockReset().mockResolvedValue(emptyDelta);
  mocks.apiDelete.mockReset().mockResolvedValue(undefined);
  mocks.apiUploadPhoto.mockReset().mockResolvedValue({ ok: true });
  mocks.apiPost
    .mockReset()
    .mockImplementation(async (url: string) =>
      url === '/photos/presign'
        ? { photoId: SERVER_PHOTO, s3Key: 'k', thumbS3Key: 'kt' }
        : { ok: true },
    );
  loginAs('monitor');
  await withDb(async (dbi) => {
    for (const s of ['photos', 'mutations', 'deliveries', 'shipments'] as const) await dbi.clear(s);
  });
});

describe('монитор: /sync закрыт', () => {
  it.each(['delivery', 'shipment'] as const)(
    '%s: фото до первого «Сохранить» уходит сразу после сохранения',
    async (kind) => {
      // Как на сервере: дельта монитору закрыта.
      mocks.apiGet.mockRejectedValue(new ApiError(403, 'forbidden', 'role_required'));
      await addPhotoBeforeSave(kind, 'op-1');
      expect((await save(kind, 'op-1')).outcome).toBe('server_acked');

      await runSync();

      expect(mocks.apiGet).not.toHaveBeenCalled();
      expect(presignCalls()).toHaveLength(1);
      expect(presignCalls()[0]?.[1]).toMatchObject({ operationKind: kind, operationId: 'op-1' });
      expect(await allPhotos()).toEqual([
        expect.objectContaining({ id: SERVER_PHOTO, uploaded: true }),
      ]);

      // Повторный проход ничего не шлёт второй раз.
      await runSync();
      expect(presignCalls()).toHaveLength(1);
      expect(mocks.apiUploadPhoto).toHaveBeenCalledTimes(1);
    },
  );

  it('фото, застрявшее при старой сборке, уходит фоновым проходом', async () => {
    // Карточку уже открывали: снимок с сервера есть, фото — нет.
    await addPhotoBeforeSave('delivery', 'op-1');
    await deliveries.upsertServerSnapshot([{ id: 'op-1', version: 3 } as never]);

    await runSync();

    expect(await allPhotos()).toEqual([expect.objectContaining({ uploaded: true })]);
  });

  it('приёмка не доехала до сервера — фото ждёт и уходит вместе с ней', async () => {
    await addPhotoBeforeSave('delivery', 'op-1');
    mocks.apiPost.mockRejectedValue(new ApiError(503, 'unavailable', 'HTTP 503'));
    expect((await save('delivery', 'op-1')).outcome).toBe('queued');

    await runSync();
    expect(presignCalls()).toHaveLength(0);

    mocks.apiPost.mockImplementation(async (url: string) =>
      url === '/photos/presign'
        ? { photoId: SERVER_PHOTO, s3Key: 'k', thumbS3Key: 'kt' }
        : { ok: true },
    );
    await runSync();
    expect(await allPhotos()).toEqual([expect.objectContaining({ uploaded: true })]);
  });
});

describe('менеджер: /sync открыт', () => {
  beforeEach(() => loginAs('manager'));

  it('сбой /sync не отменяет отправку фото', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mocks.apiGet.mockRejectedValue(new ApiError(500, 'internal', 'HTTP 500'));
    await addPhotoBeforeSave('delivery', 'op-1');
    await save('delivery', 'op-1');

    await runSync();

    expect(mocks.apiGet).toHaveBeenCalledTimes(1);
    expect(await allPhotos()).toEqual([expect.objectContaining({ uploaded: true })]);
  });

  it('сессия кончилась на /sync — проход прерван, фото ждёт нетронутым', async () => {
    mocks.apiGet.mockRejectedValue(new ApiError(401, 'unauthorized', 'Session expired'));
    await addPhotoBeforeSave('delivery', 'op-1');
    await save('delivery', 'op-1');

    await runSync();

    expect(presignCalls()).toHaveLength(0);
    const [p] = await allPhotos();
    expect(p).toMatchObject({ uploaded: false });
    expect(p?.uploadAttempts).toBeUndefined();
  });
});

describe('кому нужен фоновый проход и дельта', () => {
  it('таблица по всем ролям', () => {
    const table = Object.fromEntries(
      UserRoleSchema.options.map((r) => [r, [syncLoopNeededForRole(r), syncAvailableForRole(r)]]),
    );
    expect(table).toEqual({
      admin: [true, true],
      manager: [true, true],
      inspector_kpp: [true, true],
      contractor: [true, false],
      monitor: [true, false],
      observer: [false, false],
      member: [false, false],
    });
    expect(syncLoopNeededForRole(undefined)).toBe(false);
  });
});
