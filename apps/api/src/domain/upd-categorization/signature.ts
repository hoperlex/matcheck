import { sql, type SQL } from 'drizzle-orm';

/**
 * Подпись набора строк документа `src:` (ручная УПД, карточка Диадока) — одна формула SQL
 * для всех, кто её пишет или сравнивает: чтение строк (`lines.ts`), закрытие документа в
 * хранилище (`store.ts`) и обход подписей (`runner.ts`). Отдельный модуль без зависимостей от
 * них: хранилище не должно импортировать чтение строк (оно само импортирует хранилище).
 * Расхождение формул дало бы вечное перепостроение очереди.
 */

/**
 * Класс статуса источника в подписи: строки читаемые или нет. Ручная УПД, закрытая как `skipped`
 * по `parse_failed` / `archived`, хранит подпись с классом `unreadable`; когда документ распознали
 * (`parsed`) с теми же позициями, класс `readable` делает подпись другой — обход вернёт документ
 * в очередь (иначе он остался бы `skipped` навсегда). Остальные статусы (`parsed`,
 * `needs_resolution`, `queued`, `processing`) — один класс: смена между ними документ не трогает.
 * Архивная УПД с позициями по-прежнему не возвращается каждую минуту: её класс не меняется.
 */
export function sourceStatusClassSql(status: SQL): SQL {
  return sql`CASE WHEN ${status} IN ('parse_failed', 'archived') THEN 'unreadable' ELSE 'readable' END`;
}

/**
 * SQL-выражение-агрегат над `source_document_items` под псевдонимом `alias`:
 * `md5(string_agg(<класс статуса> || chr(29) || name_raw || chr(31) || coalesce(unit, '') || chr(31)
 * || coalesce(item_kind::text, ''), chr(30) ORDER BY <то же выражение>))`. Строки без номеров и без
 * порядка вставки: подпись зависит только от набора «наименование + единица + ПрТовРаб» и класса
 * статуса источника (план, раздел 4, шаг 7). `status` — выражение SQL со статусом документа,
 * доступное в той же выборке (например `sd.status`).
 *
 * ПрТовРаб (`item_kind`, миграция 0170) входит в подпись, потому что входит в ключ строки: признак
 * «услуга» (2 / 3) меняет `categorizationRowKey`. Сменился только признак — документ вернётся в
 * очередь так же, как после правки наименования или единицы. Выражение должно оставаться в
 * согласии с ключом строки (`row-key.ts`) и с чтением строк (`lines.ts`). Подписей, записанных по
 * прежним формулам, на бою нет (автокатегоризация выключена), перепись данных не нужна.
 *
 * Порядок задан самим выражением. В плане стоит `ORDER BY 1`, но внутри агрегата это не номер
 * столбца, а константа 1: порядок остался бы случайным (по физическому порядку строк), и
 * любая правка таблицы меняла бы подпись зря. Подписи сравниваются только между собой в одной
 * базе, поэтому порядок символов базы (collation) не мешает.
 *
 * Ноль строк — `NULL` (md5 от NULL).
 */
export function linesSignatureSql(alias: string, status: SQL): SQL {
  const a = sql.raw(alias);
  const key = sql`${sourceStatusClassSql(status)} || chr(29) || ${a}.name_raw || chr(31) || coalesce(${a}.unit, '') || chr(31) || coalesce(${a}.item_kind::text, '')`;
  return sql`md5(string_agg(${key}, chr(30) ORDER BY ${key}))`;
}

/**
 * Скалярный подзапрос: ТЕКУЩАЯ подпись строк документа `src:` с id `sourceDocumentId`
 * (выражение SQL, например `c.source_document_id`). Хранилище пишет её, когда документ
 * закрывается без подписи от исполнителя (пять сбоев подряд, мёртвые аренды): без неё обход
 * подписей считал бы закрытый документ изменённым и возвращал бы его в очередь каждую минуту
 * в обход предела попыток.
 */
export function currentLinesSignatureSql(sourceDocumentId: SQL): SQL {
  return sql`(SELECT ${linesSignatureSql('i', sql`sd.status`)}
                FROM source_document_items i
                JOIN source_documents sd ON sd.id = i.source_document_id
               WHERE i.source_document_id = ${sourceDocumentId})`;
}

/**
 * ОДИН предикат «закрыт, но устарел» для обхода подписей, тела ② и портала: документ `src:`
 * закрыт (`done` / `failed` / `skipped`), а записанная при закрытии подпись строк не равна
 * текущей. Обход возвращает такой документ в очередь (`runner.ts`), а до тех пор ② и карточка
 * считают его `pending` (`effectiveCategorizationState`, `portal.ts`) — иначе ② в окне правки
 * пройдёт и тут же устареет. `rowAlias` — псевдоним строки `upd_categorizations` в запросе.
 * Документ реестра ЭДО (`edo:`) не затрагивается: файл неизменен.
 */
export function signatureStaleSql(rowAlias: string): SQL {
  const c = sql.raw(rowAlias);
  return sql`(${c}.source_document_id IS NOT NULL
      AND ${c}.status IN ('done', 'failed', 'skipped')
      AND ${c}.lines_signature IS DISTINCT FROM ${currentLinesSignatureSql(sql`${c}.source_document_id`)})`;
}
