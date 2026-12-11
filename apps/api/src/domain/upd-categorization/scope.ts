import { sql, type SQL } from 'drizzle-orm';
import { uuidList } from '../onec/export-loader.js';

/** Сужение набора до заданных документов (id строк реестра ЭДО и id ручных УПД / карточек). */
export type CategorizationScopeFilter = {
  exportIds?: readonly string[];
  sourceIds?: readonly string[];
};

/**
 * Единое правило «документ в работе у автокатегоризации УПД» (план «Автокатегоризация
 * УПД», раздел 3.4). Им пользуются обход воркера, портал, снимок ② (причина
 * `categories_pending`) и сводка тестового запуска, чтобы все видели один и тот же набор.
 *
 * В набор входит документ, у которого есть хотя бы одна привязка к приёмке
 * (`delivery_edo_matches`), сделанная не раньше `since`: `m.linked_at >= since`. Это и УПД из
 * ЭДО (`m.export_document_id`), и ручная УПД / импортированная карточка Диадока
 * (`m.source_document_id`). Когда документ получен или загружен — не важно.
 *
 * Хотфикс 11.12.2026 (решение владельца): «новая» — ПРИВЯЗКА, а не документ. Было (В5 от
 * 08.12): новый документ — полученный (`received_at`) или загруженный (`created_at`) после
 * `since`; но УПД из ЭДО привязывают к приёмке в среднем через 2–3 дня после получения, и
 * первые сутки после включения в набор не попало ничего. `linked_at` пишется один раз при
 * вставке и не меняется; перепривязка — новая строка, т. е. новая привязка.
 *
 * Правило — на уровне документа: новая привязка вводит документ в набор целиком, и категории
 * получают все его приёмки, включая привязанные до `since` (их ② станет устаревшей, если была
 * поставлена). На бою 11.12 такой документ (привязки разнесены больше чем на час) — один из 482.
 * Документ выходит из набора, только если снять все его новые привязки. `since` — момент первого
 * включения функции (`sorting.auto_upd_since`), он не сдвигается ни при выключении, ни при
 * повторном включении.
 *
 * Результат — подзапрос: по одной строке на документ (сколько бы приёмок его ни связывало)
 * с колонками `doc_key`, `export_document_id`, `source_document_id`. `doc_key` собирается так
 * же, как у `lineOwners` (`domain/dispatcher/verified-body.ts`): `edo:<uuid>` либо `src:<uuid>`.
 * Использовать как `FROM (${categorizationScopeSql(since)}) s`.
 *
 * `since` — строка ISO-времени (не Date: Date в сыром `sql` drizzle здесь не передают),
 * тип задаёт явное приведение `::timestamptz`.
 *
 * Сужение до заданных документов (портал и снимок ② спрашивают про свои документы, полный
 * просмотр на каждый запрос недопустим): `exportIds` — id строк реестра ЭДО, `sourceIds` — id
 * ручных УПД и карточек. Условие стоит внутри каждой ветки (`e.id = ANY(…)`, `d.id = ANY(…)`),
 * поэтому читаются только нужные строки. Если задан хотя бы один из списков, ветка без списка
 * (или с пустым) не возвращает ничего: «только эти ЭДО-документы» не тащит ручные. Оба списка
 * не заданы (или фильтра нет) — набор не сужается. Правило «есть новая привязка» действует и
 * при сужении: запрошенный документ без новой привязки в результат не попадает.
 */
export function categorizationScopeSql(since: string, filter?: CategorizationScopeFilter): SQL {
  const narrowed = filter?.exportIds !== undefined || filter?.sourceIds !== undefined;
  const only = (ids: readonly string[] | undefined, alias: string): SQL => {
    if (!narrowed) return sql``;
    if (!ids || ids.length === 0) return sql`AND false`;
    return sql`AND ${sql.raw(alias)}.id = ANY(${uuidList(ids)})`;
  };
  return sql`
    SELECT 'edo:' || e.id::text AS doc_key,
           e.id AS export_document_id,
           NULL::uuid AS source_document_id
      FROM edo_export_documents e
     WHERE EXISTS (SELECT 1 FROM delivery_edo_matches m
                    WHERE m.export_document_id = e.id AND m.linked_at >= ${since}::timestamptz)
       ${only(filter?.exportIds, 'e')}
    UNION ALL
    SELECT 'src:' || d.id::text AS doc_key,
           NULL::uuid AS export_document_id,
           d.id AS source_document_id
      FROM source_documents d
     WHERE EXISTS (SELECT 1 FROM delivery_edo_matches m
                    WHERE m.source_document_id = d.id AND m.linked_at >= ${since}::timestamptz)
       ${only(filter?.sourceIds, 'd')}`;
}
