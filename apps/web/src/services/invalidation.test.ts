// @vitest-environment jsdom
/**
 * SSE-события перечитывают сверку открытого фото документа.
 *
 * Таблица фото сверяется с УПД операции (linkedDocument), а запрос
 * ['photo-recognition', photoId] держится 60 секунд. Без инвалидации после
 * привязки, отвязки или правки УПД уже открытое фото показывало бы прежнюю
 * сверку.
 */
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isEdoItemsRefreshableOnUpdate,
  isEdoItemsUnfinished,
  setupInvalidation,
} from './invalidation';

class FakeEventSource {
  static last: FakeEventSource | null = null;
  listeners = new Map<string, (evt: MessageEvent) => void>();
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    FakeEventSource.last = this;
  }
  addEventListener(type: string, fn: (evt: MessageEvent) => void): void {
    this.listeners.set(type, fn);
  }
  close(): void {}
  emit(type: string, data?: unknown): void {
    this.listeners.get(type)?.(
      new MessageEvent(type, data === undefined ? undefined : { data: JSON.stringify(data) }),
    );
  }
}

describe('setupInvalidation → photo-recognition', () => {
  let invalidateQueries: ReturnType<typeof vi.fn>;
  let teardown: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('EventSource', FakeEventSource);
    invalidateQueries = vi.fn().mockResolvedValue(undefined);
    teardown = setupInvalidation({ invalidateQueries } as unknown as QueryClient);
  });

  afterEach(() => {
    teardown();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const invalidatedKeys = () =>
    invalidateQueries.mock.calls.map(([arg]) =>
      JSON.stringify((arg as { queryKey: unknown }).queryKey),
    );

  it.each(['delivery_updated', 'shipment_updated', 'source_document_updated'])(
    '%s сбрасывает сверку фото',
    (type) => {
      FakeEventSource.last!.emit(type);
      vi.advanceTimersByTime(500);
      expect(invalidatedKeys()).toContain(JSON.stringify(['photo-recognition']));
    },
  );

  // Сверка строк УПД в карточке приёмки: статус и привязки приёмки, факт
  // соседей по общей УПД, повторное распознавание документа.
  it.each(['delivery_updated', 'source_document_updated'])(
    '%s сбрасывает источники сверки приёмки',
    (type) => {
      FakeEventSource.last!.emit(type);
      vi.advanceTimersByTime(500);
      expect(invalidatedKeys()).toContain(JSON.stringify(['delivery-reconciliation-sources']));
    },
  );
});

describe('поток событий открывается только ролям, которым его отдаёт сервер', () => {
  it('зеркало allow-list /api/v1/events', async () => {
    const { sseAvailableForRole } = await import('./invalidation');
    expect(sseAvailableForRole('admin')).toBe(true);
    expect(sseAvailableForRole('manager')).toBe(true);
    expect(sseAvailableForRole('inspector_kpp')).toBe(true);
    for (const role of ['observer', 'monitor', 'contractor', undefined]) {
      expect(sseAvailableForRole(role), String(role)).toBe(false);
    }
  });

  it('при sse: false EventSource не создаётся, межвкладочная инвалидация живёт', () => {
    vi.useFakeTimers();
    const created = vi.fn();
    vi.stubGlobal(
      'EventSource',
      class {
        constructor() {
          created();
        }
        addEventListener() {}
        close() {}
      },
    );
    const teardown = setupInvalidation(
      { invalidateQueries: vi.fn().mockResolvedValue(undefined) } as unknown as QueryClient,
      { sse: false },
    );
    expect(created).not.toHaveBeenCalled();
    teardown();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
});

describe('строки УПД из ЭДО в открытой карточке (delivery-edo-items)', () => {
  const edoQuery = (data: unknown) => ({ state: { data } });
  const doc = (
    state: string,
    items: { categoryStatus?: string }[] = [],
    source: 'export' | 'import' = 'export',
  ) => ({
    state: 'ready',
    source,
    categorization: { state, finishedAt: null, directoryVersion: null },
    items,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('EventSource', FakeEventSource);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  describe('isEdoItemsUnfinished — какие строки стоит перечитать', () => {
    it.each([
      ['pending', doc('pending')],
      ['failed (другой человек мог нажать «Повторить»)', doc('failed')],
      [
        'skipped у загруженной вручную (import): обход подписей может пере-поставить в очередь',
        doc('skipped', [], 'import'),
      ],
      [
        'skipped без source — старый сервер: не знаем, конечное ли состояние',
        { ...doc('skipped'), source: undefined },
      ],
      [
        'done, но у строки осталось «определяется»',
        doc('done', [{ categoryStatus: 'classified' }, { categoryStatus: 'pending' }]),
      ],
      [
        'import и спокойный done: ручную УПД могли поправить, обход пере-поставил её в очередь',
        doc('done', [{ categoryStatus: 'classified' }], 'import'),
      ],
      [
        'скрыта сервером по признаку «Материалы подрядчика»: признак могли сменить — столбец вернётся',
        {
          state: 'ready',
          categorization: null,
          categorizationHidden: 'excluded_purpose',
          items: [],
        },
      ],
    ])('перечитываем: %s', (_name, data) => {
      expect(isEdoItemsUnfinished(edoQuery(data))).toBe(true);
    });

    it.each([
      [
        'categorization: null — старый документ',
        { state: 'ready', categorization: null, items: [] },
      ],
      ['поля нет — старый сервер', { state: 'ready', items: [] }],
      [
        'спокойный done',
        doc('done', [{ categoryStatus: 'classified' }, { categoryStatus: 'service' }]),
      ],
      [
        'skipped у документа из реестра ЭДО — конечное состояние, обхода подписей нет',
        doc('skipped'),
      ],
      [
        'import, но categorization: null — старый документ',
        { state: 'ready', source: 'import', categorization: null, items: [] },
      ],
      [
        'categorizationHidden: null и categorization: null — не скрыта, а старая',
        { state: 'ready', categorization: null, categorizationHidden: null, items: [] },
      ],
      ['ответа ещё нет', undefined],
    ])('не трогаем: %s', (_name, data) => {
      expect(isEdoItemsUnfinished(edoQuery(data))).toBe(false);
    });
  });

  describe('isEdoItemsRefreshableOnUpdate — «незавершённые» и строки с версией правок вида', () => {
    it.each([
      [
        'версия правок есть у спокойного done — правку мог сделать другой',
        { ...doc('done'), marksVersion: 'v1' },
      ],
      [
        'версия правок есть у старого документа без категорий — менеджер без права «Проверка»',
        { state: 'ready', categorization: null, items: [], marksVersion: 'v1' },
      ],
      ['незавершённые — как раньше, версии нет', doc('pending')],
    ])('перечитываем: %s', (_name, data) => {
      expect(isEdoItemsRefreshableOnUpdate(edoQuery(data))).toBe(true);
    });

    it.each([
      ['версии нет — старый сервер', { state: 'ready', categorization: null, items: [] }],
      ['пустая версия', { state: 'ready', categorization: null, items: [], marksVersion: '' }],
      ['ответа ещё нет', undefined],
      ['спокойный done без версии', doc('done', [{ categoryStatus: 'classified' }])],
    ])('не трогаем: %s', (_name, data) => {
      expect(isEdoItemsRefreshableOnUpdate(edoQuery(data))).toBe(false);
    });

    it('«незавершённость» отдельно от версии: isEdoItemsUnfinished версию правок не смотрит', () => {
      expect(
        isEdoItemsUnfinished(
          edoQuery({ state: 'ready', categorization: null, items: [], marksVersion: 'v1' }),
        ),
      ).toBe(false);
    });
  });

  describe('SSE delivery_updated', () => {
    let invalidateQueries: ReturnType<typeof vi.fn>;
    let teardown: () => void;
    beforeEach(() => {
      invalidateQueries = vi.fn().mockResolvedValue(undefined);
      teardown = setupInvalidation({ invalidateQueries } as unknown as QueryClient);
    });
    afterEach(() => teardown());

    const edoCalls = () =>
      invalidateQueries.mock.calls
        .map(([arg]) => arg as { queryKey: string[]; predicate?: unknown })
        .filter((arg) => arg.queryKey[0] === 'delivery-edo-items');

    it('событие с приёмкой: сбрасывается только её ключ и только с предикатом «незавершённые или с версией правок»', () => {
      FakeEventSource.last!.emit('delivery_updated', { type: 'delivery_updated', entityId: 'd1' });
      vi.advanceTimersByTime(500);
      const calls = edoCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0]!.queryKey).toEqual(['delivery-edo-items', 'd1']);
      expect(calls[0]!.predicate).toBe(isEdoItemsRefreshableOnUpdate);
    });

    it('пачка событий одной приёмки склеивается в одно перечитывание', () => {
      for (let i = 0; i < 5; i += 1) {
        FakeEventSource.last!.emit('delivery_updated', { entityId: 'd1' });
      }
      FakeEventSource.last!.emit('delivery_updated', { entityId: 'd2' });
      vi.advanceTimersByTime(500);
      expect(edoCalls().map((c) => c.queryKey)).toEqual([
        ['delivery-edo-items', 'd1'],
        ['delivery-edo-items', 'd2'],
      ]);
    });

    it('в событии нет приёмки (или тело не разобрать) — все открытые приёмки, но тоже с предикатом', () => {
      FakeEventSource.last!.emit('delivery_updated');
      vi.advanceTimersByTime(500);
      const calls = edoCalls();
      expect(calls.map((c) => c.queryKey)).toEqual([['delivery-edo-items']]);
      expect(calls[0]!.predicate).toBe(isEdoItemsRefreshableOnUpdate);
    });

    it.each(['delivery_deleted', 'shipment_updated', 'source_document_updated'])(
      '%s строки УПД не перечитывает',
      (type) => {
        FakeEventSource.last!.emit(type, { entityId: 'd1' });
        vi.advanceTimersByTime(500);
        expect(edoCalls()).toHaveLength(0);
      },
    );

    it('настоящий QueryClient: перечитывается только открытый «незавершённый» запрос этой приёмки', async () => {
      const qc = new QueryClient();
      teardown();
      teardown = setupInvalidation(qc);
      const queryFns = new Map<string, ReturnType<typeof vi.fn>>();
      const observers: (() => void)[] = [];
      const open = (deliveryId: string, matchId: string, data: unknown) => {
        const key = ['delivery-edo-items', deliveryId, matchId];
        qc.setQueryData(key, data);
        const queryFn = vi.fn().mockResolvedValue(data);
        queryFns.set(`${deliveryId}/${matchId}`, queryFn);
        observers.push(
          new QueryObserver(qc, { queryKey: key, queryFn, staleTime: Infinity }).subscribe(
            () => undefined,
          ),
        );
      };
      open('d1', 'pending', doc('pending'));
      open('d1', 'failed', doc('failed'));
      open('d1', 'done', doc('done', [{ categoryStatus: 'classified' }]));
      open('d1', 'old', { state: 'ready', categorization: null, items: [] });
      open('d1', 'skipped', doc('skipped'));
      // УПД, загруженная вручную, поправлена после done: кэш говорит «всё спокойно», а сервер уже пере-поставил
      open('d1', 'manual', doc('done', [{ categoryStatus: 'classified' }], 'import'));
      open('d2', 'pending', doc('pending'));

      FakeEventSource.last!.emit('delivery_updated', { entityId: 'd1' });
      await vi.advanceTimersByTimeAsync(500);

      const calls = (id: string) => queryFns.get(id)!.mock.calls.length;
      expect(calls('d1/pending')).toBe(1);
      expect(calls('d1/failed')).toBe(1);
      // спокойный done, старый документ и чужая приёмка — ни одного чтения (это поход в хранилище)
      expect(calls('d1/done')).toBe(0);
      expect(calls('d1/old')).toBe(0);
      // skipped у документа из реестра — конечное состояние: тоже ни одного чтения
      expect(calls('d1/skipped')).toBe(0);
      // а ручная УПД перечитывается без условий (это чтение из БД)
      expect(calls('d1/manual')).toBe(1);
      expect(calls('d2/pending')).toBe(0);
      observers.forEach((unsubscribe) => unsubscribe());
      qc.clear();
    });
  });

  describe('SSE delivery_updated: правка вида строк в другой приёмке той же УПД', () => {
    it('настоящий QueryClient: открытые строки с версией правок перечитываются, остальное — как раньше', async () => {
      const qc = new QueryClient();
      const teardown = setupInvalidation(qc);
      const observers: (() => void)[] = [];
      const queryFns = new Map<string, ReturnType<typeof vi.fn>>();
      const open = (deliveryId: string, matchId: string, data: unknown) => {
        const key = ['delivery-edo-items', deliveryId, matchId];
        qc.setQueryData(key, data);
        const queryFn = vi.fn().mockResolvedValue(data);
        queryFns.set(`${deliveryId}/${matchId}`, queryFn);
        observers.push(
          new QueryObserver(qc, { queryKey: key, queryFn, staleTime: Infinity }).subscribe(
            () => undefined,
          ),
        );
      };
      // спокойный документ реестра с категориями и с версией правок: раньше не перечитывался
      open('d1', 'calm-marked', {
        ...doc('done', [{ categoryStatus: 'classified' }]),
        marksVersion: 'v1',
      });
      // старый документ без категорий (менеджер без права «Проверка»), но с версией правок
      open('d1', 'old-marked', {
        state: 'ready',
        categorization: null,
        items: [],
        marksVersion: 'v1',
      });
      // сервер версии не присылал — как раньше, не трогаем
      open('d1', 'old-plain', { state: 'ready', categorization: null, items: [] });
      open('d2', 'calm-marked', { ...doc('done'), marksVersion: 'v1' });

      FakeEventSource.last!.emit('delivery_updated', { entityId: 'd1' });
      await vi.advanceTimersByTimeAsync(500);

      const calls = (id: string) => queryFns.get(id)!.mock.calls.length;
      expect(calls('d1/calm-marked')).toBe(1);
      expect(calls('d1/old-marked')).toBe(1);
      expect(calls('d1/old-plain')).toBe(0);
      expect(calls('d2/calm-marked')).toBe(0);
      observers.forEach((unsubscribe) => unsubscribe());
      teardown();
      qc.clear();
    });
  });

  describe('другие вкладки и роли без потока событий', () => {
    class FakeBroadcastChannel {
      static last: FakeBroadcastChannel | null = null;
      onmessage: ((evt: { data: unknown }) => void) | null = null;
      posted: unknown[] = [];
      constructor() {
        FakeBroadcastChannel.last = this;
      }
      postMessage(message: unknown): void {
        this.posted.push(message);
      }
      close(): void {}
    }
    let invalidateQueries: ReturnType<typeof vi.fn>;
    let teardown: () => void;
    beforeEach(() => {
      vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
      invalidateQueries = vi.fn().mockResolvedValue(undefined);
      teardown = setupInvalidation({ invalidateQueries } as unknown as QueryClient);
    });
    afterEach(() => teardown());

    it('вкладка пересылает остальным ключ с меткой фильтра — не предикат', () => {
      FakeEventSource.last!.emit('delivery_updated', { entityId: 'd1' });
      vi.advanceTimersByTime(500);
      const posted = FakeBroadcastChannel.last!.posted as {
        type: string;
        key: string[];
        filter?: string;
      }[];
      expect(posted).toContainEqual({
        type: 'invalidate',
        key: ['delivery-edo-items', 'd1'],
        filter: 'edo-items-unfinished',
      });
      // обычные ключи уходят без метки
      expect(posted).toContainEqual({ type: 'invalidate', key: ['deliveries'] });
    });

    it('принимающая вкладка применяет предикат у себя; без метки сбрасывает ключ целиком', () => {
      const onmessage = FakeBroadcastChannel.last!.onmessage!;
      onmessage({
        data: {
          type: 'invalidate',
          key: ['delivery-edo-items', 'd1'],
          filter: 'edo-items-unfinished',
        },
      });
      onmessage({ data: { type: 'invalidate', key: ['deliveries'] } });
      const [withFilter, plain] = invalidateQueries.mock.calls.map(
        ([arg]) => arg as { queryKey: string[]; predicate?: unknown },
      );
      expect(withFilter).toEqual({
        queryKey: ['delivery-edo-items', 'd1'],
        predicate: isEdoItemsRefreshableOnUpdate,
      });
      expect(plain).toEqual({ queryKey: ['deliveries'] });
    });

    it('поток событий не подключён (роль без SSE) — раз в 5 минут перечитываются «незавершённые»', () => {
      invalidateQueries.mockClear();
      vi.advanceTimersByTime(5 * 60 * 1000);
      const edo = invalidateQueries.mock.calls
        .map(([arg]) => arg as { queryKey: string[]; predicate?: unknown })
        .filter((arg) => arg.queryKey[0] === 'delivery-edo-items');
      expect(edo).toEqual([{ queryKey: ['delivery-edo-items'], predicate: isEdoItemsUnfinished }]);
    });

    it('поток подключён — периодики нет', () => {
      FakeEventSource.last!.onopen?.();
      invalidateQueries.mockClear();
      vi.advanceTimersByTime(5 * 60 * 1000);
      expect(invalidateQueries).not.toHaveBeenCalled();
    });
  });
});
