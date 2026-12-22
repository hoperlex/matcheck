// @vitest-environment jsdom
/**
 * Строки УПД из ЭДО по привязкам приёмки — запрос на каждую привязку.
 *
 * Обещания: медленная или сбойная УПД не мешает соседней; новая привязка
 * дочитывается сама, остальные не перечитываются; при «Повторить» уже
 * показанные строки не пропадают; пока УПД распознаётся или категории строк определяются
 * (`categorization.state === 'pending'`) — опрос раз в 4 с, иначе его нет. Признак «Материалы
 * подрядчика» (`categorizationHidden`): категории скрыты сервером — ответ принимается, опрос
 * останавливается, после смены признака (`invalidateEdoItems`) столбец возвращается.
 */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { LinkedEdoDocument } from './LinkedEdoChips';

const get = vi.fn();
vi.mock('../../services/api', () => ({ api: { get } }));

const {
  PROCESSING_POLL_MS,
  edoItemsQueryKey,
  invalidateEdoItems,
  invalidateEdoItemsOnMarksChange,
  shouldRejectEdoCategorizationLoss,
  useDeliveryEdoItems,
} = await import('./useDeliveryEdoItems');

const match = (id: string): LinkedEdoDocument => ({
  id,
  documentId: `reg-${id}`,
  source: 'export',
  docNumber: id,
  docDate: null,
  supplierName: null,
  supplierInn: null,
  totalSum: null,
  linkedAt: '2026-10-26T10:00:00Z',
  sectionDocumentId: null,
  alsoIn: [],
  alsoInCount: 0,
  operator: 'sbis',
});

const response = (matchId: string, over: Record<string, unknown> = {}) => ({
  matchId,
  source: 'export',
  label: { operator: 'sbis', docNumber: matchId, docDate: null, correctionNumber: null },
  state: 'ready',
  totals: { totalSum: 1, totalExVat: 1, vatSum: 0 },
  reasons: [],
  items: [],
  ...over,
});

const categorization = (state: string) => ({
  state,
  finishedAt: state === 'pending' ? null : '2026-12-09T10:00:00Z',
  directoryVersion: 'v1',
});

const path = (matchId: string) => `/deliveries/d1/edo-matches/${matchId}/items`;

function setup(initial: LinkedEdoDocument[], client = new QueryClient()) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(({ matches }) => useDeliveryEdoItems('d1', matches), {
    wrapper,
    initialProps: { matches: initial },
  });
}

beforeEach(() => {
  get.mockReset();
});
afterEach(cleanup);

describe('useDeliveryEdoItems', () => {
  it('у каждой УПД своё состояние: готова, ещё грузится, не дошла', async () => {
    get.mockImplementation((url: string) => {
      if (url === path('fast')) return Promise.resolve(response('fast'));
      if (url === path('slow')) return new Promise(() => undefined);
      return Promise.reject(new Error('502'));
    });
    const { result } = setup([match('fast'), match('slow'), match('broken')]);

    await waitFor(() => expect(result.current.get('fast')?.status).toBe('done'));
    await waitFor(() => expect(result.current.get('broken')?.status).toBe('error'));
    expect(result.current.get('slow')?.status).toBe('loading');
    expect(result.current.get('fast')?.data?.matchId).toBe('fast');
  });

  it('новая привязка дочитывается сама, прочие не перечитываются', async () => {
    get.mockImplementation((url: string) => Promise.resolve(response(url.split('/')[4]!)));
    const { result, rerender } = setup([match('a')]);
    await waitFor(() => expect(result.current.get('a')?.status).toBe('done'));

    rerender({ matches: [match('a'), match('b')] });
    await waitFor(() => expect(result.current.get('b')?.status).toBe('done'));
    expect(get.mock.calls.map(([url]) => url)).toEqual([path('a'), path('b')]);
  });

  it('«Повторить» не прячет уже показанные строки, а сбой без данных — повторяется', async () => {
    let calls = 0;
    get.mockImplementation(() => {
      calls += 1;
      return calls === 1 ? Promise.reject(new Error('502')) : Promise.resolve(response('a'));
    });
    const { result } = setup([match('a')]);
    await waitFor(() => expect(result.current.get('a')?.status).toBe('error'));

    act(() => {
      void result.current.get('a')!.refetch();
    });
    await waitFor(() => expect(result.current.get('a')?.status).toBe('done'));

    // Повтор при готовых данных: пока ответа нет, статус остаётся «готово».
    get.mockImplementation(() => new Promise(() => undefined));
    act(() => {
      void result.current.get('a')!.refetch();
    });
    expect(result.current.get('a')?.status).toBe('done');
    expect(result.current.get('a')?.data?.matchId).toBe('a');
  });

  it('без привязок — ни одного запроса', () => {
    const { result } = setup([]);
    expect(result.current.size).toBe(0);
    expect(get).not.toHaveBeenCalled();
  });
});

describe('useDeliveryEdoItems — опрос', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Прокрутить таймеры и дождаться ответов (без `waitFor`: он зависает на фейковых таймерах). */
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  // Ответ, пришедший на последнем тике, react-query отдаёт хуку чуть позже: после `advance`
  // состояние хука читаем через `flush` (запас в 20 мс мал рядом с периодом опроса).
  const flush = () => advance(20);

  /** Сервер отвечает по очереди; когда очередь кончилась — повторяет последний ответ. */
  const serverAnswers = (...answers: Record<string, unknown>[]) => {
    let n = 0;
    get.mockImplementation(() => {
      const answer = answers[Math.min(n, answers.length - 1)]!;
      n += 1;
      return Promise.resolve(response('a', answer));
    });
  };

  it('категории определяются (pending) — переспрашивает раз в 4 с, пока не станет done', async () => {
    serverAnswers(
      { categorization: categorization('pending') },
      { categorization: categorization('pending') },
      { categorization: categorization('done') },
    );
    const { result } = setup([match('a')]);
    await advance(0);
    expect(get).toHaveBeenCalledTimes(1);
    expect(result.current.get('a')?.data?.categorization?.state).toBe('pending');

    await advance(PROCESSING_POLL_MS - 1);
    expect(get).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(get).toHaveBeenCalledTimes(2);
    await advance(PROCESSING_POLL_MS);
    expect(get).toHaveBeenCalledTimes(3);
    await flush();
    expect(result.current.get('a')?.data?.categorization?.state).toBe('done');

    // done — опрос остановлен
    await advance(PROCESSING_POLL_MS * 5);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['done', { categorization: categorization('done') }],
    ['failed', { categorization: categorization('failed') }],
    ['skipped', { categorization: categorization('skipped') }],
    ['null — документ вне охвата', { categorization: null }],
    ['поля нет — старый сервер', {}],
  ])('categorization: %s — опроса нет', async (_name, over) => {
    serverAnswers(over);
    setup([match('a')]);
    await advance(0);
    expect(get).toHaveBeenCalledTimes(1);
    await advance(PROCESSING_POLL_MS * 5);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('pending → failed: опрос останавливается на сбое', async () => {
    serverAnswers(
      { categorization: categorization('pending') },
      { categorization: categorization('failed') },
    );
    const { result } = setup([match('a')]);
    await advance(0);
    await advance(PROCESSING_POLL_MS);
    expect(get).toHaveBeenCalledTimes(2);
    await flush();
    expect(result.current.get('a')?.data?.categorization?.state).toBe('failed');
    await advance(PROCESSING_POLL_MS * 5);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('готовая УПД: разовый сбой хранилища на тике опроса не заменяет таблицу, опрос идёт дальше', async () => {
    const ready = (state: string) => ({
      items: [{ position: 0, nameRaw: 'Материал' }],
      categorization: categorization(state),
    });
    serverAnswers(
      ready('pending'),
      {
        state: 'storage_failed',
        items: [],
        totals: null,
        categorization: categorization('pending'),
      },
      ready('pending'),
      ready('done'),
    );
    const { result } = setup([match('a')]);
    await advance(0);
    expect(result.current.get('a')?.data?.state).toBe('ready');

    // Тик со сбоем хранилища: данные прежние, статус «готово», не «ошибка» и не «сбой хранилища».
    await advance(PROCESSING_POLL_MS);
    await flush();
    expect(get).toHaveBeenCalledTimes(2);
    expect(result.current.get('a')?.status).toBe('done');
    expect(result.current.get('a')?.data?.state).toBe('ready');
    expect(result.current.get('a')?.data?.items).toHaveLength(1);
    expect(result.current.get('a')?.data?.categorization?.state).toBe('pending');

    // Опрос не остановился: следующий тик успешен, потом категории готовы — и опрос стоп.
    await advance(PROCESSING_POLL_MS);
    expect(get).toHaveBeenCalledTimes(3);
    await advance(PROCESSING_POLL_MS);
    await flush();
    expect(get).toHaveBeenCalledTimes(4);
    expect(result.current.get('a')?.data?.categorization?.state).toBe('done');
    await advance(PROCESSING_POLL_MS * 5);
    expect(get).toHaveBeenCalledTimes(4);
  });

  it('сервер на тике ответил categorization: null (разовый сбой чтения категорий) — столбец и опрос остаются', async () => {
    serverAnswers(
      { categorization: categorization('pending') },
      { categorization: null },
      { categorization: categorization('pending') },
      { categorization: categorization('done') },
    );
    const { result } = setup([match('a')]);
    await advance(0);
    expect(result.current.get('a')?.data?.categorization?.state).toBe('pending');

    // `null` не заменяет известную категоризацию: читается как «старый документ» только на первом чтении.
    await advance(PROCESSING_POLL_MS);
    await flush();
    expect(get).toHaveBeenCalledTimes(2);
    expect(result.current.get('a')?.status).toBe('done');
    expect(result.current.get('a')?.data?.categorization?.state).toBe('pending');

    // Опрос идёт: следующие тики доводят до done, и только тогда он останавливается.
    await advance(PROCESSING_POLL_MS);
    expect(get).toHaveBeenCalledTimes(3);
    await advance(PROCESSING_POLL_MS);
    await flush();
    expect(get).toHaveBeenCalledTimes(4);
    expect(result.current.get('a')?.data?.categorization?.state).toBe('done');
    await advance(PROCESSING_POLL_MS * 5);
    expect(get).toHaveBeenCalledTimes(4);
  });

  it('признак сменили на «Материалы подрядчика»: pending → скрыто сервером — данные заменены, опроса больше нет', async () => {
    serverAnswers(
      { categorization: categorization('pending') },
      { categorization: null, categorizationHidden: 'excluded_purpose' },
    );
    const { result } = setup([match('a')]);
    await advance(0);
    expect(result.current.get('a')?.data?.categorization?.state).toBe('pending');

    await advance(PROCESSING_POLL_MS);
    await flush();
    expect(get).toHaveBeenCalledTimes(2);
    // Ответ принят (а не отвергнут как разовый сбой): столбца нет, состояние скрыто по признаку.
    expect(result.current.get('a')?.status).toBe('done');
    expect(result.current.get('a')?.data?.categorization).toBeNull();
    expect(result.current.get('a')?.data?.categorizationHidden).toBe('excluded_purpose');
    // Опрос остановился сам: «определяются» больше нет, S3 не читается вхолостую.
    await advance(PROCESSING_POLL_MS * 10);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('скрыто по признаку → признак вернули: перечитывание после смены признака возвращает столбец и опрос', async () => {
    serverAnswers(
      { categorization: null, categorizationHidden: 'excluded_purpose' },
      { categorization: categorization('pending'), categorizationHidden: null },
      { categorization: categorization('done'), categorizationHidden: null },
    );
    const client = new QueryClient();
    const { result } = setup([match('a')], client);
    await advance(0);
    await flush();
    expect(result.current.get('a')?.data?.categorizationHidden).toBe('excluded_purpose');
    // Скрытый документ не опрашивается.
    await advance(PROCESSING_POLL_MS * 3);
    expect(get).toHaveBeenCalledTimes(1);

    // Менеджер сменил признак в карточке — строки перечитаны, столбец вернулся.
    await act(async () => {
      await invalidateEdoItems(client, 'd1');
    });
    await flush();
    expect(get).toHaveBeenCalledTimes(2);
    expect(result.current.get('a')?.data?.categorization?.state).toBe('pending');
    expect(result.current.get('a')?.data?.categorizationHidden).toBeNull();
    // Дальше — обычный опрос до done.
    await advance(PROCESSING_POLL_MS);
    await flush();
    expect(get).toHaveBeenCalledTimes(3);
    expect(result.current.get('a')?.data?.categorization?.state).toBe('done');
  });

  it('разовый сбой (categorization: null без categorizationHidden, в том числе явный null) по-прежнему отвергается', async () => {
    serverAnswers(
      { categorization: categorization('pending') },
      { categorization: null, categorizationHidden: null },
      { categorization: categorization('done') },
    );
    const { result } = setup([match('a')]);
    await advance(0);
    await advance(PROCESSING_POLL_MS);
    await flush();
    expect(result.current.get('a')?.data?.categorization?.state).toBe('pending');
    expect(result.current.get('a')?.data?.categorizationHidden ?? null).toBeNull();
    await advance(PROCESSING_POLL_MS);
    await flush();
    expect(result.current.get('a')?.data?.categorization?.state).toBe('done');
  });

  it('invalidateEdoItems перечитывает все УПД этой приёмки и не трогает другую', async () => {
    get.mockImplementation((url: string) => Promise.resolve(response(url.split('/')[4]!)));
    const client = new QueryClient();
    const { result } = setup([match('a'), match('b')], client);
    await advance(0);
    await flush();
    expect(get).toHaveBeenCalledTimes(2);
    client.setQueryData(['delivery-edo-items', 'other', 'x'], response('x'));

    await act(async () => {
      await invalidateEdoItems(client, 'd1');
    });
    await flush();
    expect(get.mock.calls.map(([url]) => url).sort()).toEqual([
      path('a'),
      path('a'),
      path('b'),
      path('b'),
    ]);
    expect(client.getQueryState(['delivery-edo-items', 'other', 'x'])?.isInvalidated).toBe(false);
    expect(result.current.size).toBe(2);
  });

  it('первое же чтение с categorization: null — старый документ, как есть', async () => {
    serverAnswers({ categorization: null });
    const { result } = setup([match('a')]);
    await advance(0);
    await flush();
    expect(result.current.get('a')?.status).toBe('done');
    expect(result.current.get('a')?.data?.categorization).toBeNull();
  });

  it('первое же чтение со сбоем хранилища показывается как есть — прятать нечего', async () => {
    serverAnswers({ state: 'storage_failed', items: [], totals: null });
    const { result } = setup([match('a')]);
    await advance(0);
    await flush();
    expect(result.current.get('a')?.status).toBe('done');
    expect(result.current.get('a')?.data?.state).toBe('storage_failed');
  });

  it('refetch отдаёт промис, который кончается после ответа', async () => {
    serverAnswers(
      { categorization: categorization('failed') },
      { categorization: categorization('pending') },
    );
    const { result } = setup([match('a')]);
    await advance(0);
    let finished = false;
    let pendingRefetch: Promise<unknown> = Promise.resolve();
    act(() => {
      pendingRefetch = result.current
        .get('a')!
        .refetch()
        .then(() => {
          finished = true;
        });
    });
    expect(finished).toBe(false);
    await advance(0);
    await pendingRefetch;
    expect(finished).toBe(true);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('УПД распознаётся (processing) — опрос как раньше, до готовности', async () => {
    serverAnswers({ state: 'processing', items: [] }, { state: 'processing', items: [] }, {});
    const { result } = setup([match('a')]);
    await advance(0);
    await advance(PROCESSING_POLL_MS);
    await advance(PROCESSING_POLL_MS);
    expect(get).toHaveBeenCalledTimes(3);
    await flush();
    expect(result.current.get('a')?.data?.state).toBe('ready');
    await advance(PROCESSING_POLL_MS * 5);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('опрос — по каждой УПД отдельно: готовая сосед не переспрашивает', async () => {
    get.mockImplementation((url: string) =>
      Promise.resolve(
        url === path('wait')
          ? response('wait', { categorization: categorization('pending') })
          : response('ready', { categorization: categorization('done') }),
      ),
    );
    setup([match('wait'), match('ready')]);
    await advance(0);
    await advance(PROCESSING_POLL_MS * 2);
    const calls = get.mock.calls.map(([url]) => url as string);
    expect(calls.filter((url) => url === path('ready'))).toHaveLength(1);
    expect(calls.filter((url) => url === path('wait'))).toHaveLength(3);
  });
});

describe('useDeliveryEdoItems — повторное открытие карточки', () => {
  const key = ['delivery-edo-items', 'd1', 'a'];
  /** Карточку открывали раньше: ответ лежит в кэше (его не выбросили за 5 минут). */
  const cached = (over: Record<string, unknown>) => {
    const client = new QueryClient();
    client.setQueryData(key, response('a', over));
    return client;
  };

  it('документ с автокатегоризацией перечитывается при открытии, хотя staleTime бесконечный', async () => {
    get.mockImplementation(() =>
      Promise.resolve(
        response('a', { categorization: categorization('done'), items: [{ position: 0 }] }),
      ),
    );
    const { result } = setup([match('a')], cached({ categorization: categorization('done') }));
    // Кэш показан сразу...
    expect(result.current.get('a')?.status).toBe('done');
    // ...и перечитан: имена категорий — из текущего справочника.
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.get('a')?.data?.items).toHaveLength(1));
  });

  it('скрытый по признаку документ перечитывается при открытии: признак мог смениться, пока карточка была закрыта', async () => {
    get.mockImplementation(() =>
      Promise.resolve(
        response('a', { categorization: categorization('done'), categorizationHidden: null }),
      ),
    );
    const { result } = setup(
      [match('a')],
      cached({ categorization: null, categorizationHidden: 'excluded_purpose' }),
    );
    expect(result.current.get('a')?.data?.categorizationHidden).toBe('excluded_purpose');
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.get('a')?.data?.categorization?.state).toBe('done'));
  });

  it('старый документ (categorization: null) из кэша не перечитывается — это поход в хранилище', async () => {
    get.mockImplementation(() => Promise.resolve(response('a')));
    const { result } = setup([match('a')], cached({ categorization: null }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(get).not.toHaveBeenCalled();
    expect(result.current.get('a')?.status).toBe('done');
  });
});

describe('shouldRejectEdoCategorizationLoss', () => {
  const known = response('a', { categorization: categorization('done') }) as never;
  it.each([
    ['было, стало null без пояснения — сбой', { categorization: null }, true],
    [
      'было, стало null и categorizationHidden: null — сбой',
      { categorization: null, categorizationHidden: null },
      true,
    ],
    [
      'было, стало null со скрытием по признаку — решение сервера',
      { categorization: null, categorizationHidden: 'excluded_purpose' },
      false,
    ],
    ['было и осталось', { categorization: categorization('pending') }, false],
  ])('%s', (_name, over, expected) => {
    expect(shouldRejectEdoCategorizationLoss(known, response('a', over) as never)).toBe(expected);
  });
  it('раньше ничего не было — отвергать нечего', () => {
    expect(
      shouldRejectEdoCategorizationLoss(
        undefined,
        response('a', { categorization: null }) as never,
      ),
    ).toBe(false);
    expect(
      shouldRejectEdoCategorizationLoss(
        response('a') as never,
        response('a', { categorization: null }) as never,
      ),
    ).toBe(false);
  });
});

describe('invalidateEdoItemsOnMarksChange — правку «доп. услуга / материал» сделали в другой приёмке', () => {
  const seed = (client: QueryClient, matchId: string, over: Record<string, unknown>) =>
    client.setQueryData(edoItemsQueryKey('d1', matchId), response(matchId, over));
  const invalidated = (client: QueryClient, matchId: string) =>
    client.getQueryState(edoItemsQueryKey('d1', matchId))?.isInvalidated;

  it('версия правок у ② разошлась с кэшем — сбрасываются строки этой привязки, соседние не трогаются', () => {
    const client = new QueryClient();
    seed(client, 'a', { marksVersion: 'v1' });
    seed(client, 'b', { marksVersion: 'v1' });
    const reset = invalidateEdoItemsOnMarksChange(client, 'd1', [
      { matchId: 'a', marksVersion: 'v2' },
      { matchId: 'b', marksVersion: 'v1' },
    ]);
    expect(reset).toEqual(['a']);
    expect(invalidated(client, 'a')).toBe(true);
    expect(invalidated(client, 'b')).toBe(false);
  });

  it('нечего сравнивать — ничего не сбрасываем: версии нет в кэше (старый сервер) или у состояния, строк нет в кэше', () => {
    const client = new QueryClient();
    seed(client, 'old', {});
    seed(client, 'cached', { marksVersion: 'v1' });
    const reset = invalidateEdoItemsOnMarksChange(client, 'd1', [
      { matchId: 'old', marksVersion: 'v2' },
      { matchId: 'cached', marksVersion: '' },
      { matchId: 'cached' },
      { marksVersion: 'v2' },
      { matchId: 'not-loaded-yet', marksVersion: 'v2' },
    ]);
    expect(reset).toEqual([]);
    expect(invalidated(client, 'old')).toBe(false);
    expect(invalidated(client, 'cached')).toBe(false);
  });

  it('строки другой приёмки не сбрасываются: ключ — приёмка и привязка', () => {
    const client = new QueryClient();
    client.setQueryData(edoItemsQueryKey('d2', 'a'), response('a', { marksVersion: 'v1' }));
    expect(
      invalidateEdoItemsOnMarksChange(client, 'd1', [{ matchId: 'a', marksVersion: 'v2' }]),
    ).toEqual([]);
    expect(client.getQueryState(edoItemsQueryKey('d2', 'a'))?.isInvalidated).toBe(false);
  });

  it('открытая карточка: расхождение — один повторный запрос строк именно этой привязки; совпадение — запросов нет', async () => {
    get.mockImplementation((url: string) =>
      Promise.resolve(response(url.split('/')[4]!, { marksVersion: 'v1' })),
    );
    const client = new QueryClient();
    setup([match('a'), match('b')], client);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(client.getQueryData(edoItemsQueryKey('d1', 'b'))).toBeTruthy());

    // версии те же — ② ничего не перечитывает
    invalidateEdoItemsOnMarksChange(client, 'd1', [
      { matchId: 'a', marksVersion: 'v1' },
      { matchId: 'b', marksVersion: 'v1' },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(get).toHaveBeenCalledTimes(2);

    // в другой приёмке правили привязку b
    invalidateEdoItemsOnMarksChange(client, 'd1', [
      { matchId: 'a', marksVersion: 'v1' },
      { matchId: 'b', marksVersion: 'v2' },
    ]);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(3));
    expect(get).toHaveBeenLastCalledWith(path('b'));
  });
});
