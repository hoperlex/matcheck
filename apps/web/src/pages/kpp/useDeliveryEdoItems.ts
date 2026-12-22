import { useQueries, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { DocumentComposition, LineExpense } from '@matcheck/contracts';
import { api } from '../../services/api';
import type { LinkedEdoDocument } from './LinkedEdoChips';

/** Что сервер сделал с файлом УПД (`GET …/edo-matches/:matchId/items`). */
export type EdoItemsState =
  | 'ready'
  | 'incomplete'
  | 'storage_failed'
  | 'parse_failed'
  | 'too_large'
  /** УПД, загруженная вручную вместо ЭДО, ещё распознаётся — строк пока нет. */
  | 'processing';

/** Состояние автокатегоризации документа (УПД целиком, не отдельной привязки). */
export type EdoCategorizationState = 'pending' | 'done' | 'failed' | 'skipped';

/**
 * Автокатегоризация документа. `null` в ответе — документ вне охвата (старый:
 * функция его не касается); тогда у строк нет категорий и столбца в таблице нет.
 */
export type EdoCategorization = {
  state: EdoCategorizationState;
  finishedAt: string | null;
  directoryVersion: string | null;
};

/** Итог по строке: что показать в ячейке «Категория». */
export type EdoCategoryStatus =
  | 'classified'
  | 'low_confidence'
  | 'unclassified'
  | 'service'
  | 'failed'
  | 'pending'
  | 'not_categorized';

/** Категория или подкатегория строки; `name` — из текущего справочника. */
export type EdoCategoryRef = {
  code: string;
  name: string;
  /** Вероятность 0…1; null — не посчитана. */
  confidence: number | null;
};

/**
 * Строка УПД из ЭДО. null у числа — «неизвестно», не ноль. Поля `category*` —
 * необязательные: старый сервер при выкатке по частям их не присылает.
 */
export type EdoItem = {
  position: number;
  lineNo: number | null;
  nameRaw: string;
  qty: number;
  unit: string | null;
  unitCode: string | null;
  /** Цена за единицу без НДС. */
  price: number | null;
  sumExVat: number | null;
  vatRate: number | null;
  vatSum: number | null;
  /** Стоимость строки с НДС. */
  sum: number | null;
  /** ПрТовРаб: 1 — имущество, 2 — работа, 3 — услуга, 4 — права, 5 — иное. */
  itemKind: number | null;
  productCode: string | null;
  categoryStatus?: EdoCategoryStatus;
  /** Код причины для подсказки: `none_preferred`, `below_threshold`, … */
  categoryReason?: string | null;
  category?: EdoCategoryRef | null;
  subcategory?: EdoCategoryRef | null;
  /** Почему подкатегории нет: у категории их нет / категория не присвоена. */
  subcategorySkipped?: 'no_subcategories' | 'category_not_assigned' | null;
  /**
   * Вид строки в трёх слоях — правило (`auto`), правка диспетчера (`mark`) и итог (`effective`,
   * null — материал). Нет поля — старый сервер (выкатка по частям): метка по `itemKind`, как раньше.
   */
  expense?: LineExpense;
};

export type EdoItemsResponse = {
  matchId: string;
  source: 'import' | 'export';
  /** Подпись — из реестра или карточки; есть и при сбое разбора. */
  label: {
    operator: string;
    docNumber: string | null;
    docDate: string | null;
    correctionNumber: string | null;
  };
  state: EdoItemsState;
  /** null — разбора нет. */
  totals: { totalSum: number | null; totalExVat: number | null; vatSum: number | null } | null;
  reasons: string[];
  items: EdoItem[];
  /** Нет поля (старый сервер) и `null` — одно и то же: столбца «Категория» нет. */
  categorization?: EdoCategorization | null;
  /**
   * Почему сервер скрыл `categorization`: `excluded_purpose` — у УПД в этой приёмке признак
   * «Материалы подрядчика» (② и 1С категорий не несут). Это решение сервера, а не сбой: открытая
   * карточка принимает `categorization: null` при уже известном состоянии категорий только с ним.
   * Нет поля (старый сервер) и `null` — не скрыто.
   */
  categorizationHidden?: 'excluded_purpose' | null;
  /**
   * Версия документа для записи правки строк (`PUT …/expense`); null — строки не разобраны.
   * Нет поля — старый сервер: правка недоступна.
   */
  documentVersion?: string | null;
  /** Тип УПД по итоговому виду строк; `unknown` — строки не разобраны. Нет поля — как `unknown`. */
  composition?: DocumentComposition;
  /**
   * Версия правок документа: то же значение у `legalUpds[].marksVersion` состояния ②. Сменилась
   * (правку сделали в другой приёмке той же УПД) — строки в кэше устарели.
   */
  marksVersion?: string;
};

/**
 * Строки одной привязанной УПД в карточке.
 * `loading` — ответа ещё нет; `error` — запрос не дошёл (сеть, 5xx);
 * `done` — ответ есть, что с файлом — в `data.state`.
 */
export type EdoItemsEntry = {
  match: LinkedEdoDocument;
  status: 'loading' | 'error' | 'done';
  data: EdoItemsResponse | null;
  /** Перечитать строки; промис кончается, когда ответ получен (или запрос не дошёл). */
  refetch: () => Promise<unknown>;
};

/**
 * Как часто переспрашивать строки УПД, которая ещё распознаётся или чьи
 * категории ещё определяются.
 */
export const PROCESSING_POLL_MS = 4000;

/**
 * Переспрашивать ли ответ: УПД распознаётся (`processing`) или категории строк
 * ещё определяются (`categorization.state === 'pending'`). Всё остальное —
 * готово, сбой или вне охвата — опрос останавливает.
 */
export function shouldPollEdoItems(data: EdoItemsResponse | undefined): boolean {
  return data?.state === 'processing' || data?.categorization?.state === 'pending';
}

/** Корень ключей строк УПД: `[EDO_ITEMS_KEY, deliveryId, matchId]`. */
export const EDO_ITEMS_KEY = 'delivery-edo-items';

export const edoItemsQueryKey = (deliveryId: string | null, matchId: string) =>
  [EDO_ITEMS_KEY, deliveryId, matchId] as const;

/** Все запросы строк УПД приёмки — для сброса после смены признака (см. `invalidateEdoItems`). */
export const edoItemsDeliveryKey = (deliveryId: string | null) =>
  [EDO_ITEMS_KEY, deliveryId] as const;

/**
 * Перечитать строки всех УПД приёмки. Нужно после смены признака приёмки или документа: от него
 * зависит, показывает ли сервер категории (УПД «Материалы подрядчика» — нет), а `staleTime:
 * Infinity` и обновление по SSE этого не заметят: столбец «Категория» остался бы (или не вернулся)
 * до перезагрузки, а опрос «определяются» шёл бы вхолостую.
 */
export function invalidateEdoItems(client: QueryClient, deliveryId: string | null): Promise<void> {
  return client.invalidateQueries({ queryKey: edoItemsDeliveryKey(deliveryId) });
}

/**
 * Состояние ② принесло версию правок «доп. услуга / материал» по каждой привязке: у кого она
 * разошлась с закэшированными строками — те строки перечитать. Сами строки `refetchOnWindowFocus`
 * не перечитывают (каждое чтение — поход в хранилище), а состояние ② при фокусе перечитывается, и
 * правка в другой приёмке той же УПД (или другим человеком) так доходит и до ролей без SSE.
 *
 * Не сравниваем, когда версии нет с одной из сторон (старый сервер, строки ещё не в кэше, пустая
 * строка у состояния): лишний поход в хранилище дороже, чем пропущенная подсказка до следующей
 * проверки. Возвращает привязки, чьи строки сброшены.
 */
export function invalidateEdoItemsOnMarksChange(
  client: QueryClient,
  deliveryId: string,
  legalUpds: readonly { matchId?: string; marksVersion?: string }[],
): string[] {
  const reset: string[] = [];
  for (const upd of legalUpds) {
    if (!upd.matchId || !upd.marksVersion) continue;
    const key = edoItemsQueryKey(deliveryId, upd.matchId);
    const cached = client.getQueryData<EdoItemsResponse>(key);
    if (!cached?.marksVersion || cached.marksVersion === upd.marksVersion) continue;
    void client.invalidateQueries({ queryKey: key, exact: true });
    reset.push(upd.matchId);
  }
  return reset;
}

/**
 * Ответ «категорий нет» после ответа «категории есть» — разовый сбой чтения состояния категорий
 * на сервере (документ вне охвата не бывает «возвращён» в охват и обратно), и прежние данные
 * остаются. Исключение — решение сервера: `categorizationHidden` задан (признак «Материалы
 * подрядчика» у УПД в этой приёмке), тогда ответ принимается, а опрос останавливается сам.
 */
export function shouldRejectEdoCategorizationLoss(
  prev: EdoItemsResponse | undefined,
  next: EdoItemsResponse,
): boolean {
  return !!prev?.categorization && !next.categorization && !next.categorizationHidden;
}

/**
 * Строки УПД из ЭДО по всем привязкам приёмки — запрос на каждую привязку.
 *
 * Отдельные запросы, а не один общий: чтение файла из хранилища может ждать до
 * срока сервера (15 с), и медленная УПД не должна задерживать соседние.
 *
 * Обновлять нечего: файл УПД в реестре неизменен, поэтому `staleTime: Infinity`
 * (исключение — опрос, пока УПД распознаётся или определяются категории строк).
 * Новая привязка (своя, чужая по SSE, fallback-рефетч) приходит новым id в
 * списке привязок — её запрос стартует сам. Повторы — на сервере, здесь их нет:
 * повтор поверх 15-секундного срока растянул бы «Загружаю…» на минуту.
 *
 * Фоновое перечитывание уже показанной УПД не должно её ломать: каждое чтение —
 * поход в хранилище, и разовый сбой (`storage_failed` в ответе 200) не вправе
 * заменить готовую таблицу плашкой «Строки УПД не загрузились» — тогда блок
 * мигал бы на каждом неудачном тике опроса. Такой ответ при готовых данных
 * считается ошибкой запроса: данные остаются прежними, опрос идёт дальше.
 *
 * То же с `categorization: null` при уже известной автокатегоризации: сервер
 * отвечает 200 с `null`, когда у него разово не прочиталось состояние категорий
 * (карточка от этого не должна ломаться), но документ вне охвата не бывает
 * «возвращён» в охват и обратно. Иначе столбец «Категория» и опрос пропали бы
 * из открытой карточки насовсем (`null` читается как «старый документ»).
 *
 * Исключение — `categorizationHidden`: сервер сам скрыл категории (признак «Материалы
 * подрядчика»), ответ принимается, столбец и опрос пропадают; обратно — после перечитывания
 * (`invalidateEdoItems` при смене признака в карточке, событие приёмки у «незавершённых»).
 *
 * Открытая заново карточка (`refetchOnMount: 'always'`) перечитывает документ с
 * автокатегоризацией: справочник категорий могли переименовать, пока она была
 * закрыта; без неё «Категория» показывала бы старое название до перезагрузки.
 */
export function useDeliveryEdoItems(
  deliveryId: string | null,
  matches: readonly LinkedEdoDocument[],
): Map<string, EdoItemsEntry> {
  const client = useQueryClient();
  const results = useQueries({
    queries: matches.map((match) => ({
      queryKey: edoItemsQueryKey(deliveryId, match.id),
      queryFn: async () => {
        const next = await api.get<EdoItemsResponse>(
          `/deliveries/${deliveryId}/edo-matches/${match.id}/items`,
        );
        const prev = client.getQueryData<EdoItemsResponse>(edoItemsQueryKey(deliveryId, match.id));
        if (prev?.state === 'ready' && next.state === 'storage_failed') {
          throw new Error('Хранилище не отдало файл УПД при перечитывании строк');
        }
        if (shouldRejectEdoCategorizationLoss(prev, next)) {
          throw new Error('Сервер не отдал состояние категорий при перечитывании строк');
        }
        return next;
      },
      enabled: !!deliveryId,
      staleTime: Infinity,
      retry: false,
      refetchOnWindowFocus: false,
      // Документ с автокатегоризацией перечитывается при каждом открытии карточки (имена
      // категорий — из текущего справочника); так же скрытый по признаку (признак мог смениться,
      // пока карточка была закрыта); остальные — как обычно, то есть только
      // если запрос сброшен (`true` при `staleTime: Infinity`).
      refetchOnMount: (query: { state: { data?: EdoItemsResponse } }) =>
        query.state.data?.categorization || query.state.data?.categorizationHidden
          ? ('always' as const)
          : true,
      // УПД, загруженная вручную, распознаётся в фоне (обычно до минуты): пока
      // так — переспрашиваем, строки встанут сами. То же — пока категории строк
      // определяются: ключ запроса SSE не сбрасывает, а `staleTime: Infinity`
      // сам не обновит. Готовую УПД не трогаем.
      refetchInterval: (query: { state: { data?: EdoItemsResponse } }) =>
        shouldPollEdoItems(query.state.data) ? PROCESSING_POLL_MS : false,
    })),
  });
  const byMatch = new Map<string, EdoItemsEntry>();
  matches.forEach((match, index) => {
    const result = results[index]!;
    // Данные важнее ошибки повторного запроса: при «Повторить» таблица не
    // должна пропадать, пока ответ не пришёл.
    const status = result.data ? 'done' : result.isError ? 'error' : 'loading';
    byMatch.set(match.id, {
      match,
      status,
      data: result.data ?? null,
      refetch: () => result.refetch(),
    });
  });
  return byMatch;
}
