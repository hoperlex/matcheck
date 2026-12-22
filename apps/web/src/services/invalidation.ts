import type { QueryClient } from '@tanstack/react-query';

const CHANNEL_NAME = 'matcheck-invalidation';

// Окно throttle для SSE-инвалидации: при шторме событий (несколько
// менеджеров активно правят приёмки/отгрузки) бэк рассылает пачку
// `delivery_updated` подряд. Раньше каждое событие сразу дёргало 4
// invalidateQueries по prefix-keys, и под каждой висели DTO открытой
// приёмки, список, source-documents, reports — итог: 20–40 параллельных
// API-запросов забивали HTTP/1.1-pool Chrome, и фото с Cloud.ru S3
// зависали в очереди до таймаута (ERR_CONNECTION_RESET).
// Решение: коалесцируем ключи в Set и сбрасываем единым пакетом раз в
// 500 мс. Финальное состояние UI идентично — react-query всё равно
// дёрнет refetch с актуальным сервером, просто реже.
const DEBOUNCE_MS = 500;

// Волна 0B: узкая инвалидация reports по сущности. Отчёты в
// apps/api/src/routes/reports.ts читают разные таблицы:
//  - /reports/intake   — только deliveries;
//  - /reports/shipment — только shipments;
//  - operations-counters / inspector-stats / stats-summary — обе.
// Поэтому событие приёмки инвалидирует всё, КРОМЕ журнала отгрузок, и
// наоборот. Материалы/Статистика/счётчики остаются свежими (их ключи,
// зависящие от изменённой сущности, инвалидируются). Префикс из 2
// элементов накрывает реальные ключи с 3-м элементом (userId/фильтры).
const DELIVERY_REPORTS: string[][] = [
  ['reports', 'operations-counters'],
  ['reports', 'intake'],
  ['reports', 'inspector-stats'],
  ['reports', 'stats-summary'],
];
const SHIPMENT_REPORTS: string[][] = [
  ['reports', 'operations-counters'],
  ['reports', 'shipment'],
  ['reports', 'inspector-stats'],
  ['reports', 'stats-summary'],
];

// Ключи для fallback-рефетча, когда SSE молча оборвался (см. ниже).
const FALLBACK_KEYS: string[][] = [
  ['deliveries'],
  // Заявки на перемещение (список и карточка).
  ['transfers'],
  // УПД из ЭДО в карточке приёмки — отдельный запрос, префиксом
  // ['deliveries'] не накрывается.
  ['delivery-edo-matches'],
  // Заказы EstiMat в карточке приёмки — тоже отдельный запрос.
  ['delivery-supplier-orders'],
  // Договор 1С приёмки и окно его подбора.
  ['delivery-contract'],
  ['delivery-contract-candidates'],
  // Источники сверки строк УПД в карточке приёмки (useReconciliationSources).
  ['delivery-reconciliation-sources'],
  ['shipments'],
  ['source-documents'],
  ['reports'],
];

// Строки УПД из ЭДО в карточке приёмки (`useDeliveryEdoItems`): ключ
// ['delivery-edo-items', deliveryId, matchId], `staleTime: Infinity`, фокус не
// перечитывает — каждое чтение это поход в хранилище. Поэтому общим префиксом их не
// сбрасываем, а перечитываем только «незавершённые» (см. isEdoItemsUnfinished) и строки с версией
// правок вида (см. isEdoItemsRefreshableOnUpdate).
const EDO_ITEMS_KEY = 'delivery-edo-items';

/** Метка в сообщении BroadcastChannel: предикат не передать, его считает принимающая вкладка. */
const EDO_UNFINISHED_FILTER = 'edo-items-unfinished';

/**
 * Нужно ли перечитать строки УПД после события приёмки. Только у документа с
 * автокатегоризацией (`categorization` не null) или скрытого по признаку (`categorizationHidden`):
 * у старого документа её нет и не будет, а чтение — поход в хранилище без пользы. Дальше по источнику:
 *  - `import` (УПД, загруженная вручную, и карточка Диадока): строки читаются из БД, а
 *    фоновый обход раз в минуту заново ставит в очередь ручную УПД, чьи строки поправили, —
 *    даже после `done`. Кэшированное состояние устарело, не глядя на него: перечитываем;
 *  - `export` (реестр ЭДО): `skipped` — конечное состояние (обхода подписей для них нет),
 *    его не трогаем; остальное — по общему правилу;
 *  - общее правило: категории не закончились — состояние не `done` (идёт, сбой: другой
 *    человек мог нажать «Повторить») или у строки осталось «определяется».
 * Спокойный `done` без «определяется» у документа из реестра не перечитываем.
 */
export function isEdoItemsUnfinished(query: { state: { data?: unknown } }): boolean {
  const data = query.state.data as
    | {
        source?: string;
        categorization?: { state?: string } | null;
        categorizationHidden?: string | null;
        items?: { categoryStatus?: string }[];
      }
    | undefined;
  const categorization = data?.categorization;
  // Скрыт сервером по признаку «Материалы подрядчика»: признак мог смениться (другим человеком) —
  // перечитываем, чтобы столбец вернулся. Таких УПД единицы, а событие назвало эту приёмку.
  if (!categorization && data?.categorizationHidden) return true;
  if (!categorization) return false;
  if (data?.source === 'import') return true;
  if (data?.source === 'export' && categorization.state === 'skipped') return false;
  if (categorization.state !== 'done') return true;
  return (data?.items ?? []).some((item) => item.categoryStatus === 'pending');
}

/**
 * Нужно ли перечитать строки УПД после события `delivery_updated` этой приёмки: «незавершённые»
 * (см. `isEdoItemsUnfinished`) ИЛИ с версией правок «доп. услуга / материал» (`marksVersion`,
 * новый сервер). Правку вида строк делают в другой приёмке той же УПД или другой человек, а
 * сервер при этом шлёт `delivery_updated` каждой приёмке документа — без этого менеджер без права
 * «Проверка» (у него нет состояния ②, по версии которого строки сбрасываются) видел бы старые
 * метки, тип УПД и разбивку итога до перезагрузки. Платим походом в хранилище за каждое
 * событие приёмки, но только для открытых (активных) запросов: закрытые лишь помечаются
 * устаревшими.
 */
export function isEdoItemsRefreshableOnUpdate(query: { state: { data?: unknown } }): boolean {
  const data = query.state.data as { marksVersion?: unknown } | undefined;
  return (
    isEdoItemsUnfinished(query) || (typeof data?.marksVersion === 'string' && !!data.marksVersion)
  );
}

const RECONNECT_MIN_MS = 5000;
const RECONNECT_MAX_MS = 30000;

let bc: BroadcastChannel | null = null;
let sse: EventSource | null = null;

/**
 * Роли, которым сервер отдаёт поток /api/v1/events. Зеркалит allow-list на
 * маршруте (`app.authorize('admin', 'manager', 'inspector_kpp')` в
 * apps/api/src/routes/events.ts), как SYNC_ROLES в services/sync.ts.
 *
 * Остальным поток закрыт (403): раньше браузер всё равно открывал его и
 * переподключался каждые 5–30 с. Для наблюдателя это ещё и вопрос гигиены —
 * он видит только свои объекты, и соединения к чужому потоку быть не должно.
 * Обновление у таких ролей идёт fallback-рефетчем ниже и сменой вкладки.
 */
const SSE_ROLES: readonly string[] = ['admin', 'manager', 'inspector_kpp'];

export function sseAvailableForRole(role: string | undefined): boolean {
  return role !== undefined && SSE_ROLES.includes(role);
}

export function setupInvalidation(
  qc: QueryClient,
  opts: { sse?: boolean } = {},
): () => void {
  if (typeof window === 'undefined') return () => undefined;

  try {
    bc = new BroadcastChannel(CHANNEL_NAME);
    bc.onmessage = (evt) => {
      if (evt.data?.type === 'invalidate') {
        qc.invalidateQueries({
          queryKey: evt.data.key,
          ...(evt.data.filter === EDO_UNFINISHED_FILTER
            ? { predicate: isEdoItemsRefreshableOnUpdate }
            : {}),
        }).catch(() => undefined);
      }
    };
  } catch {
    /* BroadcastChannel not supported */
  }

  // Set хранит JSON-сериализованные ключи, чтобы дедуплицировать
  // одинаковые приходящие пачкой события (10 delivery_updated подряд
  // → 1 invalidate ['deliveries']).
  const pending = new Set<string>();
  // То же для строк УПД из ЭДО: ключи, к которым применяется isEdoItemsRefreshableOnUpdate.
  const pendingEdoItems = new Set<string>();
  let timer: number | null = null;

  // Здоровье SSE + backoff переподключения. sseConnected гейтит
  // fallback-рефетч (при живом SSE лишняя периодика не нужна). Таймер
  // reconnect хранится, чтобы отменить его при teardown/logout — иначе
  // отложенный connectSse оживил бы поток после выхода.
  let sseConnected = false;
  let reconnectTimer: number | null = null;
  let reconnectDelay = RECONNECT_MIN_MS;

  function flush() {
    timer = null;
    const keys = Array.from(pending, (s) => JSON.parse(s) as string[]);
    pending.clear();
    for (const key of keys) {
      qc.invalidateQueries({ queryKey: key }).catch(() => undefined);
      bc?.postMessage({ type: 'invalidate', key });
    }
    const edoKeys = Array.from(pendingEdoItems, (s) => JSON.parse(s) as string[]);
    pendingEdoItems.clear();
    for (const key of edoKeys) {
      qc.invalidateQueries({ queryKey: key, predicate: isEdoItemsRefreshableOnUpdate }).catch(
        () => undefined,
      );
      bc?.postMessage({ type: 'invalidate', key, filter: EDO_UNFINISHED_FILTER });
    }
  }

  function schedule(keys: string[][], edoItemsKeys: string[][] = []) {
    for (const key of keys) pending.add(JSON.stringify(key));
    for (const key of edoItemsKeys) pendingEdoItems.add(JSON.stringify(key));
    // Leading + trailing batch: таймер запускается единожды на пачку и
    // не сдвигается последующими событиями — иначе непрерывный поток
    // мог бы откладывать invalidate бесконечно.
    if (timer === null) {
      timer = window.setTimeout(flush, DEBOUNCE_MS);
    }
  }

  function connectSse() {
    if (sse) sse.close();
    sse = new EventSource('/api/v1/events', { withCredentials: true });
    sse.onopen = () => {
      sseConnected = true;
      reconnectDelay = RECONNECT_MIN_MS;
    };
    sse.addEventListener('delivery_updated', (evt) => {
      handle('delivery_updated', evt);
    });
    sse.addEventListener('delivery_deleted', (evt) => {
      handle('delivery_deleted', evt);
    });
    sse.addEventListener('shipment_updated', (evt) => {
      handle('shipment_updated', evt);
    });
    sse.addEventListener('shipment_deleted', (evt) => {
      handle('shipment_deleted', evt);
    });
    sse.addEventListener('source_document_updated', (evt) => {
      handle('source_document_updated', evt);
    });
    // Заявка на перемещение: команды портала и операции по ней (обоим объектам).
    sse.addEventListener('transfer_updated', (evt) => {
      handle('transfer_updated', evt);
    });
    sse.onerror = () => {
      sseConnected = false;
      sse?.close();
      sse = null;
      // Экспоненциальный backoff вместо фиксированных 5с — не долбим
      // /events при длительном обрыве (в т.ч. 403 у ролей без доступа).
      if (reconnectTimer === null) {
        const delay = reconnectDelay;
        reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null;
          connectSse();
        }, delay);
      }
    };
  }

  /** Приёмка из тела события (`{ type, entityId, siteId, ts }`); нет или не разобрать — null. */
  function deliveryIdOf(evt: MessageEvent): string | null {
    try {
      const body = JSON.parse(String(evt.data)) as { entityId?: unknown };
      return typeof body.entityId === 'string' && body.entityId ? body.entityId : null;
    } catch {
      return null;
    }
  }

  function handle(type: string, evt: MessageEvent) {
    let keys: string[][] = [];
    let edoItemsKeys: string[][] = [];
    if (type === 'delivery_updated' || type === 'delivery_deleted') {
      // source-documents: вкладка «Ожидаемые» зависит от привязок в
      // delivery_sources — после создания/удаления приёмки список
      // ожидаемых УПД должен перечитаться.
      // delivery-edo-matches: чипы УПД из ЭДО — привязку мог сделать другой
      // менеджер, а «ещё в приёмке N» меняется от привязки к соседней приёмке.
      // delivery-supplier-orders: заказы EstiMat, привязанные к приёмке.
      // delivery-contract(-candidates): договор 1С приёмки и окно подбора —
      // договор мог поменять другой пользователь, а метки кандидатов зависят
      // от документов приёмки.
      // photo-recognition: таблица фото сверяется с УПД операции
      // (linkedDocument) — привязка, отвязка или правка УПД меняют сверку
      // уже открытого фото. Перечитывается только открытое окно.
      // delivery-reconciliation-sources: сверка строк УПД в карточке —
      // подтверждение МОЛ, привязки и факт соседей по общей УПД из ЭДО.
      keys = [
        ['deliveries'],
        // Статус заявки на перемещение зависит от её приёмки.
        ['transfers'],
        ['source-documents'],
        ['delivery-edo-matches'],
        ['delivery-supplier-orders'],
        ['delivery-contract'],
        ['delivery-contract-candidates'],
        ['photo-recognition'],
        ['delivery-reconciliation-sources'],
        ...DELIVERY_REPORTS,
      ];
      // delivery-edo-items: категории строк УПД определяются в фоне, а повтор и пересчёт
      // делают другие люди и воркер — открытая карточка узнаёт об этом только отсюда.
      // Если событие назвало приёмку, перечитываем только её строки.
      if (type === 'delivery_updated') {
        const deliveryId = deliveryIdOf(evt);
        edoItemsKeys = [deliveryId ? [EDO_ITEMS_KEY, deliveryId] : [EDO_ITEMS_KEY]];
      }
    } else if (type === 'shipment_updated' || type === 'shipment_deleted') {
      keys = [
        ['shipments'],
        ['transfers'],
        ['source-documents'],
        ['photo-recognition'],
        ...SHIPMENT_REPORTS,
      ];
    } else if (type === 'transfer_updated') {
      // Журнал движений показывает перемещения — он тоже перечитывается.
      keys = [
        ['transfers'],
        ['deliveries'],
        ['shipments'],
        ['reports', 'movements'],
        ...DELIVERY_REPORTS,
        ...SHIPMENT_REPORTS,
      ];
    } else if (type === 'source_document_updated') {
      // Повторное распознавание меняет строки документа — источник сверки
      // в открытой карточке приёмки.
      keys = [['source-documents'], ['photo-recognition'], ['delivery-reconciliation-sources']];
    }
    schedule(keys, edoItemsKeys);
  }

  if (opts.sse !== false) connectSse();

  // Fallback: если SSE молча оборвался (в проде поток «молчит» из-за
  // прокси/буферизации), разделы должны обновляться без F5. Раньше здесь
  // дёргался no-op ['sync'] — при мёртвом SSE ничего не рефетчилось. Теперь
  // рефетчим реальные ключи, НО только когда SSE не подключён — при живом
  // потоке лишней периодической нагрузки нет.
  const fallback = window.setInterval(
    () => {
      if (sseConnected) return;
      for (const key of FALLBACK_KEYS) {
        qc.invalidateQueries({ queryKey: key }).catch(() => undefined);
      }
      // Роли без потока событий (Мониторинг) узнают о смене категорий только так.
      qc.invalidateQueries({ queryKey: [EDO_ITEMS_KEY], predicate: isEdoItemsUnfinished }).catch(
        () => undefined,
      );
    },
    5 * 60 * 1000,
  );

  return () => {
    sse?.close();
    sse = null;
    sseConnected = false;
    bc?.close();
    clearInterval(fallback);
    if (timer !== null) window.clearTimeout(timer);
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };
}

export function broadcastInvalidate(key: string[]): void {
  bc?.postMessage({ type: 'invalidate', key });
}
