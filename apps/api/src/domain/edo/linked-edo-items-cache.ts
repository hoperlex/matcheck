import type { FastifyBaseLogger } from 'fastify';
import {
  readExportItems,
  type ExportItemsSource,
  type LinkedEdoItemsResult,
  type LinkedEdoItemsState,
} from './linked-edo-items.js';

/**
 * Кэш разобранных строк УПД из реестра ЭДО — ТОЛЬКО для маршрута строк портала
 * (`GET /deliveries/:id/edo-matches/:matchId/items`). Исполнитель автокатегоризации, тело 1С,
 * сверка и PDF читают файл как раньше, через `readExportItems`, без кэша.
 *
 * Зачем. Портал переспрашивает строки раз в 4 с, пока категории документа `pending`
 * (`useDeliveryEdoItems`), а без кэша каждый запрос заново читает XML из S3 и разбирает его:
 * ~15 чтений в минуту на каждый открытый блок УПД, всё время, пока идут повторы после сбоя
 * модели (около 20 минут) или функция на паузе. Сбой одного такого чтения (S3 флапает) ответил бы
 * 200 `storage_failed` с пустым списком строк.
 *
 * Что кэшируется и почему это безопасно.
 *  - Файл строки реестра в статусе `stored` не меняется: `saveRow` (`export-upd.ts`) не
 *    перезаписывает `stored` (`setWhere status <> 'stored'`), а единственный другой UPDATE
 *    (`identity-backfill.ts`) трогает лишь `file_id` / `content_key`. Ключ кэша — id документа,
 *    ключ объекта S3 и размер: подмена файла сменила бы ключ.
 *  - Кладётся всё, что есть детерминированная функция байтов неизменного файла (и строки
 *    реестра): `ready`, `incomplete` («ничего не прочитано» / все строки пусты), `parse_failed`
 *    (XML не разобрался), `too_large` (строк больше предела или объект больше предела). Иначе
 *    документ, у которого файл не разбирается, читался бы из S3 при каждом опросе, а ответ
 *    всякий раз был бы тем же. Перезапуск процесса очищает кэш, поэтому исправленный разбор
 *    после выката подхватывается.
 *  - НЕ кладётся `storage_failed`: он бывает от временного сбоя (S3 недоступен, сеть, обрыв тела
 *    ответа, срок чтения 15 с — всё это `getObject` бросает, а `readExportItems` сводит в одно
 *    состояние), а также от нарушения «не `stored` / нет ключа». Такой ответ залип бы на срок
 *    кэша, хотя следующее чтение могло бы удаться. Состояние, которое бывает и временным, и
 *    постоянным, не кэшируется.
 *  - `too_large` по размеру из реестра (больше предела) отвечает без чтения S3 — кэш ему ни к
 *    чему, но он и не вредит. Документ без размера в реестре, не `stored` или без ключа идёт
 *    мимо кэша (ключа нет).
 *  - Срок жизни 5 минут, не больше 200 записей (вытесняется самая старая). Кэш в памяти
 *    процесса API: перезапуск его очищает, между процессами он не общий.
 *  - Объекты кэша не отдаются наружу и не принимаются снаружи: и при записи, и при чтении
 *    делается копия (`structuredClone`), поэтому правки вызывающего (маршрут навешивает на строки
 *    поля категорий) не попадают в кэш и в чужие запросы.
 */

export const EXPORT_ITEMS_CACHE_TTL_MS = 5 * 60_000;
export const EXPORT_ITEMS_CACHE_MAX_ENTRIES = 200;

export type ExportItemsCache = {
  /** Копия записи или undefined (нет или срок вышел — просроченная запись удаляется). */
  get(key: string): LinkedEdoItemsResult | undefined;
  /** Кладёт копию; при переполнении вытесняет самые старые записи. */
  set(key: string, value: LinkedEdoItemsResult): void;
  clear(): void;
  readonly size: number;
};

export function createExportItemsCache(
  opts: { ttlMs?: number; maxEntries?: number; now?: () => number } = {},
): ExportItemsCache {
  const ttlMs = opts.ttlMs ?? EXPORT_ITEMS_CACHE_TTL_MS;
  const maxEntries = Math.max(1, Math.floor(opts.maxEntries ?? EXPORT_ITEMS_CACHE_MAX_ENTRIES));
  const now = opts.now ?? Date.now;
  // Порядок вставки Map — порядок «старшинства»: первая запись самая старая.
  const entries = new Map<string, { expiresAt: number; value: LinkedEdoItemsResult }>();
  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= now()) {
        entries.delete(key);
        return undefined;
      }
      return structuredClone(entry.value);
    },
    set(key, value) {
      // Повторная запись того же ключа обновляет срок и ставит её в конец очереди вытеснения.
      entries.delete(key);
      entries.set(key, { expiresAt: now() + ttlMs, value: structuredClone(value) });
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}

/** Общий кэш процесса API для маршрута строк портала. */
export const exportItemsCache: ExportItemsCache = createExportItemsCache();

/** Сбрасывает общий кэш (тесты: набор, который ждёт повторного чтения файла). */
export function resetExportItemsCache(): void {
  exportItemsCache.clear();
}

/**
 * Какие состояния кэшируются. `Record` по всем состояниям: новое состояние в
 * `LinkedEdoItemsState` не скомпилируется, пока для него не принято решение.
 */
const CACHEABLE_STATES: Record<LinkedEdoItemsState, boolean> = {
  ready: true,
  incomplete: true,
  parse_failed: true,
  too_large: true,
  // Временный сбой хранилища (или нарушение «не stored»): следующее чтение может удасться.
  storage_failed: false,
};

const isCacheable = (result: LinkedEdoItemsResult): boolean => CACHEABLE_STATES[result.state];

/** Ключ: id документа, ключ объекта S3 и размер — подмена файла сменила бы хотя бы одно. */
function cacheKey(doc: ExportItemsSource): string | null {
  if (doc.status !== 'stored' || !doc.s3Key || doc.sizeBytes === null) return null;
  return [doc.id, doc.s3Key, doc.sizeBytes].join('\u001f');
}

/**
 * `readExportItems` с кэшем разобранного результата (см. описание модуля). Документ не `stored`
 * или без ключа / размера — как раньше, мимо кэша. Результат — всегда копия: вызывающий вправе
 * менять его.
 */
export async function readExportItemsCached(
  doc: ExportItemsSource,
  opts: { log: FastifyBaseLogger; deadlineMs?: number },
  cache: ExportItemsCache = exportItemsCache,
): Promise<LinkedEdoItemsResult> {
  const key = cacheKey(doc);
  if (key === null) return readExportItems(doc, opts);
  const hit = cache.get(key);
  if (hit) return hit;
  const result = await readExportItems(doc, opts);
  if (isCacheable(result)) cache.set(key, result);
  return result;
}
