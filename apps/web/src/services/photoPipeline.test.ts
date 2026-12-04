/**
 * Отправка фото с портала идёт через API-прокси (POST /photos/:id/content), а
 * не прямым PUT в S3: у бакета нет CORS-правила для origin портала, поэтому
 * браузерный PUT не проходит preflight и файл до S3 не доезжает.
 *
 * Тест стережёт именно это: что прямого обращения к S3 не осталось, что
 * отдельный /confirm больше не нужен (его делает сам эндпоинт), и что об исходе
 * попытки узнаёт UI — раньше ошибка глохла и пользователь видел «Фото
 * добавлено» на потерянном фото.
 *
 * Локальная база здесь настоящая (fake-indexeddb), а не набор моков: правки
 * про закрытое соединение и удаление полноразмерного blob проверяются только
 * по фактическому содержимому хранилища.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PhotoRecord } from '../lib/db';
import type * as ApiModuleNs from './api';

const mocks = vi.hoisted(() => ({
  apiPost: vi.fn(),
  apiDelete: vi.fn(),
  apiUploadPhoto: vi.fn(),
}));

vi.mock('./api', async () => ({
  api: { post: mocks.apiPost, delete: mocks.apiDelete },
  apiUploadPhoto: mocks.apiUploadPhoto,
  // Разбор отказов (sessionHold.ts) сверяет класс ошибки.
  ApiError: (await vi.importActual<typeof ApiModuleNs>('./api')).ApiError,
}));

const {
  capturePhoto,
  sha256Hex,
  uploadPhoto,
  onPhotoUploadSettled,
  pruneUploadedPhotoBlobs,
  retryPendingUploads,
} = await import('./photoPipeline');
const { db } = await import('../lib/db');
// Локальная база — своя у каждого пользователя (lib/db.ts): тест работает в базе одного.
(await import('../lib/db')).setDbOwner('u-test');

const LOCAL_ID = 'local-uuid';
const SERVER_ID = 'server-uuid';

function photoRecord(over: Partial<PhotoRecord> = {}): PhotoRecord {
  return {
    id: LOCAL_ID,
    deliveryId: 'delivery-1',
    operationKind: 'delivery' as const,
    origin: 'local' as const,
    kind: 'cargo' as const,
    stage: 'before' as const,
    contentHash: 'a'.repeat(64),
    idempotencyKey: 'idem-1',
    blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' }),
    thumbBlob: new Blob([new Uint8Array([4, 5])], { type: 'image/jpeg' }),
    takenAt: 1_700_000_000_000,
    uploaded: false,
    ...over,
  };
}

async function putPhoto(over: Partial<PhotoRecord> = {}): Promise<void> {
  const dbi = await db();
  await dbi.put('photos', photoRecord(over));
}

async function readPhoto(id: string) {
  const dbi = await db();
  return await dbi.get('photos', id);
}

const presignResponse = {
  photoId: SERVER_ID,
  s3Key: 'site/cp/deliveries/delivery-1/server-uuid.jpg',
  thumbS3Key: 'site/cp/deliveries/delivery-1/server-uuid-thumb.jpg',
  uploadUrl: 'https://s3.cloud.ru/matcheck/…?X-Amz-Signature=deadbeef',
  thumbUploadUrl: 'https://s3.cloud.ru/matcheck/…thumb?X-Amz-Signature=deadbeef',
  expiresIn: 900,
  alreadyExists: false,
};

beforeEach(async () => {
  vi.restoreAllMocks();
  mocks.apiPost.mockReset().mockResolvedValue(presignResponse);
  mocks.apiDelete.mockReset().mockResolvedValue(undefined);
  mocks.apiUploadPhoto.mockReset().mockResolvedValue({ ok: true, uploadedAt: 'now' });
  const dbi = await db();
  await dbi.clear('photos');
  await putPhoto();
});

describe('uploadPhoto — отправка через API-прокси', () => {
  it('шлёт кадр и миниатюру на /photos/:id/content серверным id', async () => {
    await uploadPhoto(LOCAL_ID);

    expect(mocks.apiUploadPhoto).toHaveBeenCalledTimes(1);
    const [path, main, thumb] = mocks.apiUploadPhoto.mock.calls[0]!;
    expect(path).toBe(`/photos/${SERVER_ID}/content`);
    expect(main).toBeInstanceOf(Blob);
    expect(thumb).toBeInstanceOf(Blob);
  });

  it('не ходит в S3 напрямую — иначе снова упрёмся в CORS бакета', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await uploadPhoto(LOCAL_ID);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('не зовёт отдельный /confirm — uploaded_at ставит сам эндпоинт загрузки', async () => {
    await uploadPhoto(LOCAL_ID);
    const posted = mocks.apiPost.mock.calls.map((c) => c[0] as string);
    expect(posted).toEqual(['/photos/presign']);
  });

  it('на успехе меняет локальный id на серверный и помечает uploaded', async () => {
    await uploadPhoto(LOCAL_ID);

    expect(await readPhoto(LOCAL_ID)).toBeUndefined();
    expect(await readPhoto(SERVER_ID)).toMatchObject({
      id: SERVER_ID,
      uploaded: true,
      s3Key: presignResponse.s3Key,
    });
    expect((await readPhoto(SERVER_ID))?.lastUploadError).toBeUndefined();
  });

  it('ошибка отправки доходит до вызывающего и фиксируется в записи', async () => {
    // Раньше провал глох в .catch(() => undefined) внутри capturePhoto, и UI
    // показывал успех на фото, которое осталось только в браузере.
    const failure = Object.assign(new Error('нет сети'), { status: 0, code: 'network' });
    mocks.apiUploadPhoto.mockRejectedValue(failure);

    await expect(uploadPhoto(LOCAL_ID)).rejects.toThrow('нет сети');
    const rec = await readPhoto(LOCAL_ID);
    expect(rec).toMatchObject({ uploaded: false });
    expect(rec?.lastUploadError).toMatchObject({ code: 'network' });
    // Локальная копия — единственная, пока файл не на сервере.
    expect(rec?.blob).toBeInstanceOf(Blob);
  });

  it('сообщает подписчикам об исходе — и на успехе, и на ошибке', async () => {
    // Единственный способ для фонового retryPendingUploads сказать галерее, что
    // кэш ['photos-local', …] устарел: id-swap проходит мимо react-query.
    const seen: Array<[string, string]> = [];
    const off = onPhotoUploadSettled((kind, id) => seen.push([kind, id]));

    await uploadPhoto(LOCAL_ID);
    await putPhoto();
    mocks.apiUploadPhoto.mockRejectedValue(new Error('boom'));
    await expect(uploadPhoto(LOCAL_ID)).rejects.toThrow('boom');
    off();

    expect(seen).toEqual([
      ['delivery', 'delivery-1'],
      ['delivery', 'delivery-1'],
    ]);
  });

  it('этап отгрузки уходит на сервер — иначе фото «2 этапа» ложилось в 1-й', async () => {
    await putPhoto({ operationKind: 'shipment', deliveryId: 'shipment-1', stage: 'after' });
    await uploadPhoto(LOCAL_ID);

    expect(mocks.apiPost).toHaveBeenCalledWith(
      '/photos/presign',
      expect.objectContaining({
        operationKind: 'shipment',
        operationId: 'shipment-1',
        stage: 'after',
      }),
      { asUser: 'u-test' },
    );
  });

  it('уже загруженное фото не трогает сеть', async () => {
    await putPhoto({ uploaded: true });
    await uploadPhoto(LOCAL_ID);
    expect(mocks.apiPost).not.toHaveBeenCalled();
    expect(mocks.apiUploadPhoto).not.toHaveBeenCalled();
  });

  it('после успеха оригинал в браузере не хранится, миниатюра остаётся', async () => {
    // Полноразмерный кадр (1–5 МБ) уже на сервере; вторая копия только
    // приближала эвикт по квоте. Миниатюра нужна галерее приёмки.
    await uploadPhoto(LOCAL_ID);
    const rec = await readPhoto(SERVER_ID);
    expect(rec?.blob).toBeUndefined();
    expect(rec?.thumbBlob).toBeInstanceOf(Blob);
  });

  it('доводит запись до конца, если соединение закрылось на финализации', async () => {
    // Файл уже ушёл на сервер, а запись результата падала на закрытом
    // соединении — фото повисало «незагруженным» при успешной отправке.
    const proto = IDBDatabase.prototype as unknown as {
      transaction: (...args: unknown[]) => unknown;
    };
    const original = proto.transaction;
    let thrown = false;
    proto.transaction = function patched(this: unknown, ...args: unknown[]) {
      if (!thrown && args[1] === 'readwrite') {
        thrown = true;
        throw Object.assign(
          new Error(
            "Failed to execute 'transaction' on 'IDBDatabase': The database connection is closing.",
          ),
          { name: 'InvalidStateError' },
        );
      }
      return original.apply(this, args as never);
    } as typeof original;

    try {
      await uploadPhoto(LOCAL_ID);
    } finally {
      proto.transaction = original;
    }

    expect(thrown).toBe(true);
    expect(mocks.apiDelete).not.toHaveBeenCalled();
    expect(await readPhoto(SERVER_ID)).toMatchObject({ uploaded: true });
    expect(await readPhoto(LOCAL_ID)).toBeUndefined();
  });
});

describe('capturePhoto — этап операции', () => {
  // Заранее сохранённая запись обязана принадлежать ТОЙ ЖЕ операции: с
  // умолчаниями photoRecord() (приёмка delivery-1) кейс отгрузки не нашёл бы
  // совпадения по хешу и прошёл бы вхолостую.
  it.each([
    ['delivery', 'delivery-1'],
    ['shipment', 'shipment-1'],
  ] as const)(
    '%s: тот же файл добавляется в другой этап, а внутри этапа не дублируется',
    async (operationKind, operationId) => {
      vi.stubGlobal(
        'Worker',
        class {
          private listeners = new Set<(event: MessageEvent) => void>();

          addEventListener(_type: string, listener: (event: MessageEvent) => void) {
            this.listeners.add(listener);
          }

          removeEventListener(_type: string, listener: (event: MessageEvent) => void) {
            this.listeners.delete(listener);
          }

          postMessage(data: { id: number; blob: Blob }) {
            queueMicrotask(() => {
              for (const listener of this.listeners) {
                listener({ data: { id: data.id, ok: true, blob: data.blob } } as MessageEvent);
              }
            });
          }
        },
      );

      const dbi = await db();
      await dbi.clear('photos');
      const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' });
      await putPhoto({
        id: 'after-photo',
        operationKind,
        deliveryId: operationId,
        stage: 'after',
        contentHash: await sha256Hex(blob),
        uploaded: true,
        blob: undefined,
      });

      const firstStage = await capturePhoto(operationKind, operationId, blob, 'cargo', 'before');
      expect(firstStage.id).not.toBe('after-photo');
      expect(await firstStage.uploadPromise).toEqual({ ok: true });
      expect(mocks.apiPost).toHaveBeenCalledWith(
        '/photos/presign',
        expect.objectContaining({ operationKind, stage: 'before' }),
        { asUser: 'u-test' },
      );
      expect(await readPhoto('after-photo')).toMatchObject({ stage: 'after' });
      expect(await readPhoto(SERVER_ID)).toMatchObject({ stage: 'before', uploaded: true });

      const sameStageAgain = await capturePhoto(
        operationKind,
        operationId,
        blob,
        'cargo',
        'before',
      );
      expect(sameStageAgain.id).toBe(SERVER_ID);
      expect(mocks.apiPost).toHaveBeenCalledTimes(1);
    },
  );
});

describe('pruneUploadedPhotoBlobs', () => {
  it('освобождает место у подтверждённых и не трогает неотправленные', async () => {
    const dbi = await db();
    await dbi.clear('photos');
    await putPhoto({ id: 'sent', uploaded: true });
    await putPhoto({ id: 'pending', uploaded: false });
    await putPhoto({ id: 'blocked', uploaded: false, uploadState: 'blocked' });

    expect(await pruneUploadedPhotoBlobs()).toBe(1);

    expect((await readPhoto('sent'))?.blob).toBeUndefined();
    expect((await readPhoto('sent'))?.thumbBlob).toBeInstanceOf(Blob);
    // Файл этих двух ещё только в браузере — удаление blob означало бы потерю
    // снимка, а не экономию места.
    expect((await readPhoto('pending'))?.blob).toBeInstanceOf(Blob);
    expect((await readPhoto('blocked'))?.blob).toBeInstanceOf(Blob);
  });

  it('идемпотентна — повторный проход не находит ничего', async () => {
    const dbi = await db();
    await dbi.clear('photos');
    await putPhoto({ id: 'sent', uploaded: true });

    expect(await pruneUploadedPhotoBlobs()).toBe(1);
    expect(await pruneUploadedPhotoBlobs()).toBe(0);
  });
});

/** Воркер сжатия: возвращает тот же blob (как в тесте этапа выше). */
function stubCompressWorker(): void {
  vi.stubGlobal(
    'Worker',
    class {
      private listeners = new Set<(event: MessageEvent) => void>();

      addEventListener(_type: string, listener: (event: MessageEvent) => void) {
        this.listeners.add(listener);
      }

      removeEventListener(_type: string, listener: (event: MessageEvent) => void) {
        this.listeners.delete(listener);
      }

      postMessage(data: { id: number; blob: Blob }) {
        queueMicrotask(() => {
          for (const listener of this.listeners) {
            listener({ data: { id: data.id, ok: true, blob: data.blob } } as MessageEvent);
          }
        });
      }
    },
  );
}

/** Запись операции в IndexedDB: server — снимок с сервера или null (сохранена только локально). */
async function putOperation(
  kind: 'delivery' | 'shipment',
  id: string,
  onServer: boolean,
): Promise<void> {
  const dbi = await db();
  const record = {
    id,
    server: onServer ? ({ id, version: 1 } as never) : null,
    local: onServer ? null : ({ id } as never),
    tombstone: false,
    version: onServer ? 1 : 0,
    lastSyncedAt: null,
  };
  if (kind === 'shipment') await dbi.put('shipments', record);
  else await dbi.put('deliveries', record);
}

/**
 * Фото новой операции до первого «Сохранить». Раньше presign давал 404
 * delivery_not_found → blocked навсегда: единственная приёмка, созданная на
 * портале за 90 дней, осталась без фото, хотя «Сохранить» без фото недоступно.
 */
describe('capturePhoto — операция ещё не создана на сервере', () => {
  beforeEach(async () => {
    stubCompressWorker();
    const dbi = await db();
    await dbi.clear('photos');
    await dbi.clear('deliveries');
    await dbi.clear('shipments');
  });

  it.each([
    ['delivery', 'new-delivery'],
    ['shipment', 'new-shipment'],
  ] as const)(
    '%s: новая форма (записи в IndexedDB нет) — отправка отложена, presign не зовётся',
    async (operationKind, operationId) => {
      const blob = new Blob([new Uint8Array([7, 7, 7])], { type: 'image/jpeg' });

      const first = await capturePhoto(operationKind, operationId, blob, 'cargo', 'before', {
        operationIsNew: true,
      });
      expect(await first.uploadPromise).toEqual({ ok: false, deferred: true });
      expect(await readPhoto(first.id)).toMatchObject({ uploaded: false });
      expect((await readPhoto(first.id))?.uploadState).toBeUndefined();

      // Тот же файл повторно — тоже без запроса и без дубля.
      const again = await capturePhoto(operationKind, operationId, blob, 'cargo', 'before', {
        operationIsNew: true,
      });
      expect(again.id).toBe(first.id);
      expect(await again.uploadPromise).toEqual({ ok: false, deferred: true });
      expect(mocks.apiPost).not.toHaveBeenCalled();

      // После «Сохранить» операция на сервере — фоновый проход отправляет фото.
      await putOperation(operationKind, operationId, true);
      await retryPendingUploads();
      expect(mocks.apiPost).toHaveBeenCalledWith(
        '/photos/presign',
        expect.objectContaining({ operationKind, operationId }),
        { asUser: 'u-test' },
      );
      expect(await readPhoto(SERVER_ID)).toMatchObject({ uploaded: true });
    },
  );

  it('запись сохранена офлайн (server = null) — ждём и без флага новой формы', async () => {
    await putOperation('delivery', 'offline-delivery', false);
    const blob = new Blob([new Uint8Array([8, 8])], { type: 'image/jpeg' });

    const captured = await capturePhoto('delivery', 'offline-delivery', blob, 'cargo', 'before');

    expect(await captured.uploadPromise).toEqual({ ok: false, deferred: true });
    expect(mocks.apiPost).not.toHaveBeenCalled();
    // Фоновый проход тоже ждёт, пока запись не уйдёт на сервер.
    await retryPendingUploads();
    expect(mocks.apiPost).not.toHaveBeenCalled();
  });
});

/**
 * Фото, уже заблокированные старой сборкой по 404 «операция не найдена»,
 * восстанавливаются один раз, когда операция появилась на сервере.
 */
describe('retryPendingUploads — восстановление заблокированных', () => {
  const blockedBy = (code: string) => ({
    uploadState: 'blocked' as const,
    uploadAttempts: 1,
    lastUploadError: { status: 404, code, at: 1 },
  });

  beforeEach(async () => {
    const dbi = await db();
    await dbi.clear('photos');
    await dbi.clear('deliveries');
    await dbi.clear('shipments');
  });

  it('blocked по delivery_not_found + операция на сервере → одна повторная отправка', async () => {
    await putOperation('delivery', 'delivery-1', true);
    await putPhoto(blockedBy('delivery_not_found'));

    await retryPendingUploads();

    expect(mocks.apiPost).toHaveBeenCalledTimes(1);
    expect(await readPhoto(SERVER_ID)).toMatchObject({ uploaded: true });
  });

  it('снова 404 → blocked навсегда, следующий проход не повторяет', async () => {
    await putOperation('delivery', 'delivery-1', true);
    await putPhoto(blockedBy('delivery_not_found'));
    mocks.apiPost.mockRejectedValue(
      Object.assign(new Error('not found'), { status: 404, code: 'delivery_not_found' }),
    );

    await retryPendingUploads();
    const after = await readPhoto(LOCAL_ID);
    expect(after).toMatchObject({ uploadState: 'blocked', uploaded: false });
    expect(after?.recoveryTriedAt).toEqual(expect.any(Number));
    expect(after?.blob).toBeInstanceOf(Blob);

    await retryPendingUploads();
    expect(mocks.apiPost).toHaveBeenCalledTimes(1);
  });

  it('операции на сервере нет — не трогаем', async () => {
    await putPhoto(blockedBy('delivery_not_found'));

    await retryPendingUploads();

    expect(mocks.apiPost).not.toHaveBeenCalled();
    expect((await readPhoto(LOCAL_ID))?.recoveryTriedAt).toBeUndefined();
  });

  it.each(['pending_deletion', 'forbidden'])('blocked по %s не восстанавливается', async (code) => {
    await putOperation('delivery', 'delivery-1', true);
    await putPhoto(blockedBy(code));

    await retryPendingUploads();

    expect(mocks.apiPost).not.toHaveBeenCalled();
    expect(await readPhoto(LOCAL_ID)).toMatchObject({ uploadState: 'blocked' });
  });
});
