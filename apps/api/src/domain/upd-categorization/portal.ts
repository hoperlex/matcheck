import { eq, inArray, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../../db/client.js';
import {
  sortCategories,
  updCategorizationLines,
  updCategorizations,
  type UpdCategorizationLineStatus,
  type UpdCategorizationStatus,
  type UpdCategorizationSubcategorySkipped,
} from '../../db/schema.js';
import { getAutoUpdSettings } from '../settings/app-settings.js';
import { categorizationRowKey, isServiceItemKind } from './row-key.js';
import { categorizationScopeSql } from './scope.js';
import { signatureStaleSql } from './signature.js';

/**
 * Категории строк УПД для портала: маршрут `GET /api/v1/deliveries/:id/edo-matches/:matchId/items`
 * и «Повторить» (план «Автокатегоризация УПД», разделы 3.4 и 5.1, этап Э2). Только чтение:
 * результаты пишет исполнитель (`runner.ts`).
 *
 * Правила, общие с исполнителем и снимком ②:
 *  - документ «в работе» — `categorizationScopeSql(since, { exportIds | sourceIds })`, то же
 *    правило, что у обхода воркера; `since` — из настроек. Переключатель `enabled` портал НЕ
 *    смотрит: выключенная функция показывает `pending` (документы ждут включения);
 *  - строка УПД → результат по `categorizationRowKey({ name, unit, service })`, ровно так, как
 *    ключи строит исполнитель (`lines.ts`): имя `nameRaw`, единица `unit`, услуга — ПрТовРаб 2/3;
 *  - названия — ТЕКУЩИЕ из `sort_categories` по коду (результат хранит только коды; код записи
 *    справочника неизменяем); кода в справочнике нет — название равно коду;
 *  - `steps` (оба захода целиком) наружу не отдаются.
 */

/** Состояние категоризации документа для портала: `running` показывается как `pending`. */
export type PortalCategorizationState = 'pending' | 'done' | 'failed' | 'skipped';

export type PortalCategorization = {
  state: PortalCategorizationState;
  finishedAt: string | null;
  directoryVersion: string | null;
};

/** Итог строки для портала: статусы строки таблицы плюс `pending` и `not_categorized`. */
export type PortalLineStatus = UpdCategorizationLineStatus | 'pending' | 'not_categorized';

export type PortalCategoryRef = { code: string; name: string; confidence: number | null };

/** Поля строки УПД, которые портал добавляет к строкам документа (всегда присутствуют). */
export type PortalLineFields = {
  categoryStatus: PortalLineStatus;
  /** `ClassificationReason`, `service` либо код сбоя у `failed`; для подсказки в ячейке. */
  categoryReason: string | null;
  category: PortalCategoryRef | null;
  subcategory: PortalCategoryRef | null;
  subcategorySkipped: UpdCategorizationSubcategorySkipped | null;
};

/** Строка документа, как её отдаёт маршрут (`LinkedEdoItem`): всё, что нужно для ключа. */
export type CategorizableItem = {
  nameRaw: string;
  unit: string | null;
  itemKind: number | null;
};

/** Документ УПД: ровно одна из двух ссылок задана (реестр ЭДО либо ручная / импортированная). */
export type CategorizedDocumentRef = {
  exportDocumentId: string | null;
  sourceDocumentId: string | null;
};

/** Итог строки в базе (колонки `upd_categorization_lines` без `steps`). */
export type StoredLine = {
  status: UpdCategorizationLineStatus;
  reason: string | null;
  categoryCode: string | null;
  /** numeric(5,4) приходит строкой. */
  categoryConfidence: string | null;
  subcategoryCode: string | null;
  subcategoryConfidence: string | null;
  subcategorySkipped: UpdCategorizationSubcategorySkipped | null;
};

// ───────────────────────────── чистое отображение ─────────────────────────────

/** `running` для человека — то же, что `pending`: документ в работе. */
export function portalState(status: UpdCategorizationStatus): PortalCategorizationState {
  return status === 'running' ? 'pending' : status;
}

/**
 * Состояние документа для портала и тела ②: `portalState`, а закрытый документ `src:`, у которого
 * подпись строк устарела (`signatureStaleSql` — тот же предикат, что у обхода подписей), — `pending`:
 * строки правили или документ распознали заново, обход вернёт его в очередь в течение минуты.
 * Карточка и ② в это окно одинаково говорят «определяются» (план, раздел 5.2).
 */
export function effectiveCategorizationState(
  status: UpdCategorizationStatus,
  signatureStale: boolean | undefined,
): PortalCategorizationState {
  const state = portalState(status);
  return signatureStale === true && state !== 'pending' ? 'pending' : state;
}

/** Документ старый (не в работе): у строк ничего нет. */
export const NOT_CATEGORIZED: PortalLineFields = Object.freeze({
  categoryStatus: 'not_categorized',
  categoryReason: null,
  category: null,
  subcategory: null,
  subcategorySkipped: null,
});

const PENDING: PortalLineFields = Object.freeze({
  categoryStatus: 'pending',
  categoryReason: null,
  category: null,
  subcategory: null,
  subcategorySkipped: null,
});

const FAILED: PortalLineFields = Object.freeze({
  categoryStatus: 'failed',
  categoryReason: null,
  category: null,
  subcategory: null,
  subcategorySkipped: null,
});

function toConfidence(value: string | null): number | null {
  if (value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function categoryRef(
  code: string | null,
  confidence: string | null,
  names: ReadonlyMap<string, string>,
): PortalCategoryRef | null {
  if (code === null) return null;
  return { code, name: names.get(code) ?? code, confidence: toConfidence(confidence) };
}

/**
 * Поля одной строки УПД в документе «в работе».
 *  - есть итог строки — он как есть (код → текущее название; нет в справочнике — само код);
 *  - итога нет: документ `failed` → строка `failed` (закрытие по аренде и пять сбоев хранилища
 *    строк не пишут — соглашение Э1); иначе → `pending`;
 *  - итог `failed`, но документ снова `pending` / `running` («Повторить» или пересчёт ручной
 *    УПД): повтор идёт, прежний сбой не показываем — `pending`. Итоги `failed` остаются в
 *    базе, пока исполнитель их не перепишет; у закрытого документа (`failed`) они видны как есть.
 */
export function portalLineFields(
  stored: StoredLine | undefined,
  docState: PortalCategorizationState,
  names: ReadonlyMap<string, string>,
): PortalLineFields {
  if (!stored) return docState === 'failed' ? FAILED : PENDING;
  if (stored.status === 'failed' && docState === 'pending') return PENDING;
  return {
    categoryStatus: stored.status,
    categoryReason: stored.reason,
    category: categoryRef(stored.categoryCode, stored.categoryConfidence, names),
    subcategory: categoryRef(stored.subcategoryCode, stored.subcategoryConfidence, names),
    subcategorySkipped: stored.subcategorySkipped,
  };
}

/** Ключ строки УПД — ровно как у исполнителя (`lines.ts` / `line-results.ts`). */
export function itemRowKey(item: CategorizableItem): string {
  return categorizationRowKey({
    name: item.nameRaw,
    unit: item.unit,
    service: isServiceItemKind(item.itemKind),
  });
}

/** Коды категорий и подкатегорий, которым нужны названия. */
export function codesOf(lines: Iterable<StoredLine>): string[] {
  const codes = new Set<string>();
  for (const line of lines) {
    if (line.categoryCode) codes.add(line.categoryCode);
    if (line.subcategoryCode) codes.add(line.subcategoryCode);
  }
  return [...codes];
}

// ───────────────────────────── чтение из базы ─────────────────────────────

const asRows = <T>(result: unknown): T[] => Array.from(result as ArrayLike<T>);

/** Строка очереди документа (то, что нужно порталу). */
export type CategorizationRow = {
  id: string;
  status: UpdCategorizationStatus;
  finishedAt: Date | null;
  directoryVersion: string | null;
  /** Закрыт, но подпись строк устарела (`signatureStaleSql`); нет значения — не устарела. */
  signatureStale?: boolean;
};

export type DocumentCategorization =
  /** Документ не в работе: старый, не привязан или функцию ещё ни разу не включали (`since`). */
  | { inScope: false }
  /** Документ в работе; `row` null — обход его ещё не поставил (для портала это `pending`). */
  | { inScope: true; docKey: string; row: CategorizationRow | null };

/** Ключ документа в очереди — как у `lineOwners`: `edo:<uuid>` либо `src:<uuid>`. */
export function documentKeyOf(doc: CategorizedDocumentRef): string | null {
  if (doc.exportDocumentId) return `edo:${doc.exportDocumentId}`;
  if (doc.sourceDocumentId) return `src:${doc.sourceDocumentId}`;
  return null;
}

/**
 * Состояние категоризации документа: в работе ли он (правило `categorizationScopeSql`, сужённое
 * до этого документа) и его строка очереди. Два запроса; настройки читаются тем же `db`.
 * Общая для портала и «Повторить»: оба решают по одному и тому же.
 */
export async function readDocumentCategorization(
  db: Db,
  doc: CategorizedDocumentRef,
): Promise<DocumentCategorization> {
  const docKey = documentKeyOf(doc);
  if (!docKey) return { inScope: false };
  const { since } = await getAutoUpdSettings(db);
  if (!since) return { inScope: false };

  const filter = doc.exportDocumentId
    ? { exportIds: [doc.exportDocumentId] }
    : { sourceIds: doc.sourceDocumentId ? [doc.sourceDocumentId] : [] };
  const inScope = asRows(
    await db.execute(sql`SELECT 1 FROM (${categorizationScopeSql(since, filter)}) s LIMIT 1`),
  );
  if (inScope.length === 0) return { inScope: false };

  const [row] = await db
    .select({
      id: updCategorizations.id,
      status: updCategorizations.status,
      finishedAt: updCategorizations.finishedAt,
      directoryVersion: updCategorizations.directoryVersion,
      signatureStale: sql<boolean>`${signatureStaleSql('upd_categorizations')}`,
    })
    .from(updCategorizations)
    .where(eq(updCategorizations.docKey, docKey))
    .limit(1);
  return { inScope: true, docKey, row: row ?? null };
}

/**
 * Состояние документа для ответа портала. Документ без строки очереди — `pending`; закрытая
 * ручная УПД с устаревшей подписью строк (`effectiveCategorizationState`) — тоже.
 *
 * `finishedAt` — время ПОСЛЕДНЕГО окончания прогона и только для закрытого документа: пока
 * документ `pending` (в очереди, идёт прогон, после «Повторить»), он НЕ отдаётся — иначе
 * прошлое окончание выглядело бы текущим. В базе `finished_at` остаётся (история).
 */
export function portalCategorization(row: CategorizationRow | null): PortalCategorization {
  if (!row) return { state: 'pending', finishedAt: null, directoryVersion: null };
  const state = effectiveCategorizationState(row.status, row.signatureStale);
  return {
    state,
    finishedAt: state !== 'pending' && row.finishedAt ? row.finishedAt.toISOString() : null,
    directoryVersion: row.directoryVersion,
  };
}

/** Итоги строк документа по ключу строки (без `steps`). */
async function readStoredLines(db: Db, categorizationId: string): Promise<Map<string, StoredLine>> {
  const rows = await db
    .select({
      rowKey: updCategorizationLines.rowKey,
      status: updCategorizationLines.status,
      reason: updCategorizationLines.reason,
      categoryCode: updCategorizationLines.categoryCode,
      categoryConfidence: updCategorizationLines.categoryConfidence,
      subcategoryCode: updCategorizationLines.subcategoryCode,
      subcategoryConfidence: updCategorizationLines.subcategoryConfidence,
      subcategorySkipped: updCategorizationLines.subcategorySkipped,
    })
    .from(updCategorizationLines)
    .where(eq(updCategorizationLines.categorizationId, categorizationId));
  return new Map(rows.map(({ rowKey, ...line }) => [rowKey, line]));
}

/** Текущие названия по кодам справочника (код, которого нет, в результат не попадает). */
async function readCategoryNames(db: Db, codes: readonly string[]): Promise<Map<string, string>> {
  if (codes.length === 0) return new Map();
  const rows = await db
    .select({ code: sortCategories.code, name: sortCategories.name })
    .from(sortCategories)
    .where(inArray(sortCategories.code, [...codes]));
  return new Map(rows.map((r) => [r.code, r.name]));
}

/**
 * Категории строк документа для ответа портала: состояние документа и поля каждой строки (в том
 * же порядке, что `items`). Запросы: настройка, правило «в работе», строка очереди, итоги строк,
 * названия — последние два только если документ уже что-то записал.
 */
export async function loadPortalCategories(
  db: Db,
  doc: CategorizedDocumentRef,
  items: readonly CategorizableItem[],
): Promise<{ categorization: PortalCategorization | null; lines: PortalLineFields[] }> {
  const state = await readDocumentCategorization(db, doc);
  if (!state.inScope) {
    return { categorization: null, lines: items.map(() => NOT_CATEGORIZED) };
  }
  const categorization = portalCategorization(state.row);
  if (!state.row || items.length === 0) {
    return { categorization, lines: items.map(() => PENDING) };
  }
  const stored = await readStoredLines(db, state.row.id);
  const names = await readCategoryNames(db, codesOf(stored.values()));
  return {
    categorization,
    lines: items.map((item) =>
      portalLineFields(stored.get(itemRowKey(item)), categorization.state, names),
    ),
  };
}

/**
 * Дополняет строки документа полями категорий для ответа маршрута строк. Любой сбой чтения
 * категорий (БД, настройки, справочник) основной список не ломает: ошибка уходит в журнал вместе
 * с документом, а документ показывается как не категоризируемый (`categorization: null`, строки
 * `not_categorized`) — карточка приёмки остаётся рабочей. Цена: веб читает `null` как «старый
 * документ», и столбец «Категория» с кнопкой «Повторить» на это время пропадают — поэтому сбой
 * должен быть виден в журнале (`docKey`, id документа и число строк в записи).
 */
export async function attachPortalCategories<I extends CategorizableItem>(
  db: Db,
  doc: CategorizedDocumentRef,
  items: readonly I[],
  log: FastifyBaseLogger,
): Promise<{ categorization: PortalCategorization | null; items: (I & PortalLineFields)[] }> {
  let loaded: Awaited<ReturnType<typeof loadPortalCategories>>;
  try {
    loaded = await loadPortalCategories(db, doc, items);
  } catch (err) {
    log.error(
      {
        err,
        docKey: documentKeyOf(doc),
        exportDocumentId: doc.exportDocumentId,
        sourceDocumentId: doc.sourceDocumentId,
        items: items.length,
      },
      'upd-categorization: не удалось прочитать категории строк для портала, документ показан как не категоризируемый',
    );
    loaded = { categorization: null, lines: items.map(() => NOT_CATEGORIZED) };
  }
  return {
    categorization: loaded.categorization,
    items: items.map((item, i) => ({ ...item, ...loaded.lines[i]! })),
  };
}
