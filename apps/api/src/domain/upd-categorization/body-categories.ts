import { inArray, sql } from 'drizzle-orm';
import {
  sortCategories,
  updCategorizationLines,
  type UpdCategorizationStatus,
} from '../../db/schema.js';
import type { Executor } from '../onec/export-loader.js';
import { getAutoUpdSettings } from '../settings/app-settings.js';
import {
  codesOf,
  effectiveCategorizationState,
  itemRowKey,
  portalLineFields,
  type CategorizableItem,
  type PortalCategorizationState,
  type PortalLineStatus,
  type StoredLine,
} from './portal.js';
import { categorizationScopeSql } from './scope.js';
import { signatureStaleSql } from './signature.js';

/**
 * Категории строк УПД для тела ② «Проверено» (план «Автокатегоризация УПД», разделы 3.4 и 5.2,
 * этап Э3). Только чтение: результаты пишет исполнитель (`runner.ts`).
 *
 * Правила — те же, что у портала (`portal.ts`): ② и карточка приёмки не должны расходиться.
 *  - документ «в работе» — `categorizationScopeSql(since, { exportIds, sourceIds })`; `since` — из
 *    настроек, прочитанных ТЕМ ЖЕ подключением, что и тело (в тестах модульный `db` смотрит в
 *    другую базу);
 *  - состояние документа — `portalState` (`running` и «строки очереди ещё нет» — `pending`);
 *  - поля строки — `portalLineFields`, ключ строки — `itemRowKey`, как у исполнителя;
 *  - названия — по коду из `sort_categories` на момент чтения: в снимок ② они попадают, в ядро
 *    хеша и отпечатка — нет.
 *
 * Чтение ограничено числом запросов, а не числом документов: список приёмок считает свежесть ②
 * сразу для многих приёмок (`verificationStaleness`). Настройки (2 выборки) + «в работе» вместе со
 * строкой очереди (1) + итоги строк (1) + названия (1).
 */

/** Итог строки в теле: статусы строки таблицы плюс `pending` (`not_categorized` в теле не бывает). */
export type BodyLineStatus = Exclude<PortalLineStatus, 'not_categorized'>;

export type BodyCategoryRef = { code: string; name: string };

/** Что добавляется к строке тела: без уверенности и причины (план, раздел 5.3). */
export type BodyLineCategories = {
  category: BodyCategoryRef | null;
  subcategory: BodyCategoryRef | null;
  categoryStatus: BodyLineStatus;
};

/** Документ «в работе» в очереди. */
export type DocumentCategories = {
  /** Состояние строки очереди; null — обход документ ещё не поставил. */
  status: UpdCategorizationStatus | null;
  /** 0, пока строки очереди нет. */
  revision: number;
  /**
   * Закрытая ручная УПД с устаревшей подписью строк — обход подписей вернёт её в очередь
   * (`signatureStaleSql`, тот же предикат, что у обхода и портала). Читается тем же запросом.
   */
  signatureStale: boolean;
  /** Итоги строк по ключу строки; пусто, если не читались (строки реестра в лёгком режиме) или их нет. */
  stored: ReadonlyMap<string, StoredLine>;
};

export type BodyCategories = {
  /** `sorting.auto_upd_enabled`: нужен причине `categories_pending` (выключена — не действует). */
  enabled: boolean;
  /** Документы в работе по ключу очереди (`edo:<uuid>` / `src:<uuid>`); старых документов здесь нет. */
  docs: ReadonlyMap<string, DocumentCategories>;
  /** Название по коду справочника. */
  names: ReadonlyMap<string, string>;
};

export const NO_BODY_CATEGORIES: BodyCategories = Object.freeze({
  enabled: false,
  docs: new Map(),
  names: new Map(),
});

const asRows = <T>(result: unknown): T[] => Array.from(result as ArrayLike<T>);

/**
 * Читает категории документов тела: `exportIds` — строки реестра ЭДО, `sourceIds` — ручные УПД и
 * карточки. Итоги строк читаются у `src:` всегда, у `edo:` — только в полном режиме
 * (`exportLines`: строки XML реестра есть в теле только у снимка).
 */
export async function loadBodyCategories(
  ex: Executor,
  ids: { exportIds: readonly string[]; sourceIds: readonly string[] },
  opts: { exportLines: boolean },
): Promise<BodyCategories> {
  const { enabled, since } = await getAutoUpdSettings(ex);
  // `since` не задан — функцию ни разу не включали: новых документов нет, полей нет.
  if (!since || (ids.exportIds.length === 0 && ids.sourceIds.length === 0)) {
    return { enabled, docs: new Map(), names: new Map() };
  }

  const queue = asRows<{
    doc_key: string;
    id: string | null;
    status: UpdCategorizationStatus | null;
    revision: number | null;
    signature_stale: boolean | null;
  }>(
    await ex.execute(sql`
      SELECT s.doc_key, c.id::text AS id, c.status, c.revision,
             coalesce(${signatureStaleSql('c')}, false) AS signature_stale
        FROM (${categorizationScopeSql(since, { exportIds: ids.exportIds, sourceIds: ids.sourceIds })}) s
        LEFT JOIN upd_categorizations c ON c.doc_key = s.doc_key`),
  );

  const withLines = queue.filter(
    (r) => r.id !== null && (r.doc_key.startsWith('src:') || opts.exportLines),
  );
  const stored = new Map<string, Map<string, StoredLine>>();
  const allLines: StoredLine[] = [];
  if (withLines.length > 0) {
    const rows = await ex
      .select({
        categorizationId: updCategorizationLines.categorizationId,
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
      .where(
        inArray(
          updCategorizationLines.categorizationId,
          withLines.map((r) => r.id!),
        ),
      );
    for (const { categorizationId, rowKey, ...line } of rows) {
      let byKey = stored.get(categorizationId);
      if (!byKey) stored.set(categorizationId, (byKey = new Map()));
      byKey.set(rowKey, line);
      allLines.push(line);
    }
  }

  const codes = codesOf(allLines);
  const names = new Map<string, string>();
  if (codes.length > 0) {
    const rows = await ex
      .select({ code: sortCategories.code, name: sortCategories.name })
      .from(sortCategories)
      .where(inArray(sortCategories.code, codes));
    for (const r of rows) names.set(r.code, r.name);
  }

  const docs = new Map<string, DocumentCategories>();
  for (const r of queue) {
    docs.set(r.doc_key, {
      status: r.status,
      revision: r.revision ?? 0,
      signatureStale: r.signature_stale === true,
      stored: (r.id && stored.get(r.id)) || new Map(),
    });
  }
  return { enabled, docs, names };
}

/**
 * Состояние документа в теле: `running` и «строки очереди нет» — `pending` (ревизия 0, пока строки
 * нет); закрытая ручная УПД с устаревшей подписью строк — `pending` (`effectiveCategorizationState`,
 * тот же предикат, что у обхода подписей и портала: иначе ② в окне правки пройдёт и тут же
 * устареет, а «закрыта, но у строки нет итога» без обхода висела бы вечно). `failed` с равной
 * подписью остаётся `failed`: строка без итога там — `failed` (план 3.4).
 */
export function bodyDocumentState(doc: DocumentCategories): {
  state: PortalCategorizationState;
  revision: number;
} {
  const state =
    doc.status === null ? 'pending' : effectiveCategorizationState(doc.status, doc.signatureStale);
  return { state, revision: doc.revision };
}

/** Поля строки тела: то же решение, что у портала (`portalLineFields`), без уверенности и причины. */
export function bodyLineCategories(
  doc: DocumentCategories,
  state: PortalCategorizationState,
  line: CategorizableItem,
  names: ReadonlyMap<string, string>,
): BodyLineCategories {
  const fields = portalLineFields(doc.stored.get(itemRowKey(line)), state, names);
  return {
    category: fields.category ? { code: fields.category.code, name: fields.category.name } : null,
    subcategory: fields.subcategory
      ? { code: fields.subcategory.code, name: fields.subcategory.name }
      : null,
    // `not_categorized` — только у старого документа, сюда он не попадает; на всякий случай — как ещё не определена.
    categoryStatus: fields.categoryStatus === 'not_categorized' ? 'pending' : fields.categoryStatus,
  };
}
