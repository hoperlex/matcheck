import { sql, type SQL } from 'drizzle-orm';
import type {
  UpdCategorizationLineCounts,
  UpdCategorizationStats,
  UpdCategorizationStatsDocument,
  UpdCategorizationStatsFilter,
} from '@matcheck/contracts';
import type { Executor } from './store.js';
import { getAutoUpdSettings } from '../settings/app-settings.js';
import { categorizationScopeSql } from './scope.js';

/**
 * Сводка автокатегоризации УПД для тестового запуска (блок admin в «Настройках»,
 * `GET /api/v1/admin/upd-categorization/stats`). Только чтение: очередь
 * `upd_categorizations`, итоги строк `upd_categorization_lines`, привязки к приёмкам
 * `delivery_edo_matches`. Объёмы малы (≈360 документов в месяц по срезу 08.12), поэтому
 * агрегаты считаются по всей таблице на каждый запрос.
 *
 * Оговорки, видимые в цифрах:
 *  - строки считаются по записям итогов. Документ `failed` из-за истёкших аренд строк не пишет
 *    (соглашение `upd_categorization_lines`): у него строк 0, виден только статус;
 *  - у ручной УПД (`src:`) после правки строк остаются записи итогов прежних строк (ключ — по
 *    содержимому строки) — они тоже в счёте. На бою ручных УПД 0 (срез 08.12);
 *  - `notEnrolled` — документы в охвате (`categorizationScopeSql`), которых обход воркера ещё
 *    не поставил в очередь. Обход идёт только при включённой функции: при выключенной здесь
 *    копятся документы, привязанные за паузу. `since` не задан (функцию не включали) — 0.
 */

type Row = Record<string, unknown>;
const asRows = (result: unknown): Row[] => Array.from(result as ArrayLike<Row>);

const num = (v: unknown): number => {
  if (v === null || v === undefined) return 0;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
/** timestamptz из сырого запроса: драйвер может отдать Date или строку. */
const iso = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

/** Статусы строк, по которым документ «требует внимания». */
const ATTENTION_LINE_STATUSES = sql`('low_confidence', 'unclassified', 'failed')`;

function lineCounts(r: Row, prefix = ''): UpdCategorizationLineCounts {
  return {
    classified: num(r[`${prefix}classified`]),
    lowConfidence: num(r[`${prefix}low_confidence`]),
    unclassified: num(r[`${prefix}unclassified`]),
    service: num(r[`${prefix}service`]),
    failed: num(r[`${prefix}failed`]),
  };
}

function filterSql(filter: UpdCategorizationStatsFilter): SQL {
  if (filter === 'all') return sql`true`;
  return sql`(c.status = 'failed' OR EXISTS (
    SELECT 1 FROM upd_categorization_lines l
     WHERE l.categorization_id = c.id AND l.status IN ${ATTENTION_LINE_STATUSES}))`;
}

const DOC_STATUSES = ['pending', 'running', 'done', 'failed', 'skipped'] as const;
type DocStatus = (typeof DOC_STATUSES)[number];
const isDocStatus = (v: unknown): v is DocStatus => DOC_STATUSES.includes(v as DocStatus);

export async function getCategorizationStats(
  db: Executor,
  opts: { filter: UpdCategorizationStatsFilter; limit: number },
): Promise<UpdCategorizationStats> {
  const settings = await getAutoUpdSettings(db);
  const limit = Math.max(1, Math.floor(opts.limit));

  const docRows = asRows(
    await db.execute(sql`
      SELECT status,
             count(*)::int AS n,
             coalesce(sum(calls), 0)::bigint AS calls,
             coalesce(sum(input_tokens), 0)::bigint AS input_tokens,
             coalesce(sum(cost_usd), 0)::text AS cost_usd,
             max(finished_at) AS last_finished_at
        FROM upd_categorizations
       GROUP BY status`),
  );
  const documents = { notEnrolled: 0, pending: 0, running: 0, done: 0, failed: 0, skipped: 0 };
  let calls = 0;
  let inputTokens = 0;
  let costUsd = 0;
  let lastFinishedAt: string | null = null;
  for (const r of docRows) {
    if (isDocStatus(r.status)) documents[r.status] = num(r.n);
    calls += num(r.calls);
    inputTokens += num(r.input_tokens);
    costUsd += num(r.cost_usd);
    const finished = iso(r.last_finished_at);
    if (finished !== null && (lastFinishedAt === null || finished > lastFinishedAt)) {
      lastFinishedAt = finished;
    }
  }

  if (settings.since !== null) {
    const [r] = asRows(
      await db.execute(sql`
        SELECT count(*)::int AS n
          FROM (${categorizationScopeSql(settings.since)}) s
         WHERE NOT EXISTS (SELECT 1 FROM upd_categorizations c WHERE c.doc_key = s.doc_key)`),
    );
    documents.notEnrolled = num(r?.n);
  }

  const [lineRow] = asRows(
    await db.execute(sql`
      SELECT count(*) FILTER (WHERE status = 'classified')::int AS classified,
             count(*) FILTER (WHERE status = 'low_confidence')::int AS low_confidence,
             count(*) FILTER (WHERE status = 'unclassified')::int AS unclassified,
             count(*) FILTER (WHERE status = 'service')::int AS service,
             count(*) FILTER (WHERE status = 'failed')::int AS failed
        FROM upd_categorization_lines`),
  );

  // Сначала страница документов (фильтр, порядок, предел, общее число), потом к ней —
  // реквизиты документа, счёт строк и приёмки: подзапросы идут только по строкам страницы.
  const recentRows = asRows(
    await db.execute(sql`
      WITH page AS (
        SELECT c.*, count(*) OVER ()::int AS total
          FROM upd_categorizations c
         WHERE ${filterSql(opts.filter)}
         ORDER BY c.enrolled_at DESC, c.id
         LIMIT ${limit}
      )
      SELECT p.total,
             p.doc_key,
             p.status,
             p.attempts,
             p.last_error_code,
             p.enrolled_at,
             p.finished_at,
             p.calls,
             p.cost_usd::text AS cost_usd,
             CASE WHEN p.export_document_id IS NOT NULL THEN 'edo' ELSE 'source' END AS kind,
             CASE WHEN p.export_document_id IS NOT NULL THEN a.provider ELSE d.origin::text END AS provider,
             coalesce(e.document_number, d.doc_number) AS document_number,
             to_char(coalesce(e.document_date, d.doc_date), 'YYYY-MM-DD') AS document_date,
             coalesce(e.supplier_name, sd.name, cp.name) AS supplier_name,
             coalesce(e.received_at, d.created_at) AS received_at,
             ln.classified, ln.low_confidence, ln.unclassified, ln.service, ln.failed,
             dl.deliveries
        FROM page p
        LEFT JOIN edo_export_documents e ON e.id = p.export_document_id
        LEFT JOIN edo_accounts a ON a.id = e.edo_account_id
        LEFT JOIN source_documents d ON d.id = p.source_document_id
        LEFT JOIN suppliers sd ON sd.id = d.supplier_directory_id
        LEFT JOIN counterparties cp ON cp.id = d.supplier_id
        LEFT JOIN LATERAL (
          SELECT count(*) FILTER (WHERE l.status = 'classified')::int AS classified,
                 count(*) FILTER (WHERE l.status = 'low_confidence')::int AS low_confidence,
                 count(*) FILTER (WHERE l.status = 'unclassified')::int AS unclassified,
                 count(*) FILTER (WHERE l.status = 'service')::int AS service,
                 count(*) FILTER (WHERE l.status = 'failed')::int AS failed
            FROM upd_categorization_lines l
           WHERE l.categorization_id = p.id
        ) ln ON true
        LEFT JOIN LATERAL (
          SELECT coalesce(
                   json_agg(json_build_object('id', x.id, 'displayId', x.display_id)
                            ORDER BY x.display_id),
                   '[]'::json) AS deliveries
            FROM (
              SELECT DISTINCT dv.id, dv.display_id
                FROM delivery_edo_matches m
                JOIN deliveries dv ON dv.id = m.delivery_id
               WHERE (p.export_document_id IS NOT NULL AND m.export_document_id = p.export_document_id)
                  OR (p.source_document_id IS NOT NULL AND m.source_document_id = p.source_document_id)
            ) x
        ) dl ON true
       ORDER BY p.enrolled_at DESC, p.id`),
  );

  const recent: UpdCategorizationStatsDocument[] = recentRows.map((r) => ({
    docKey: String(r.doc_key),
    kind: r.kind === 'edo' ? 'edo' : 'source',
    provider: str(r.provider),
    documentNumber: str(r.document_number),
    documentDate: str(r.document_date),
    supplierName: str(r.supplier_name),
    receivedAt: iso(r.received_at),
    status: isDocStatus(r.status) ? r.status : 'pending',
    attempts: num(r.attempts),
    lastErrorCode: str(r.last_error_code),
    enrolledAt: iso(r.enrolled_at) ?? new Date(0).toISOString(),
    finishedAt: iso(r.finished_at),
    calls: num(r.calls),
    costUsd: num(r.cost_usd),
    lines: lineCounts(r),
    deliveries: parseDeliveries(r.deliveries),
  }));

  return {
    enabled: settings.enabled,
    since: settings.since,
    documents,
    lines: lineCounts(lineRow ?? {}),
    calls,
    inputTokens,
    costUsd,
    lastFinishedAt,
    filter: opts.filter,
    total: num(recentRows[0]?.total),
    recent,
  };
}

/** json_agg приходит массивом (или строкой JSON — смотря по драйверу). */
function parseDeliveries(v: unknown): { id: string; displayId: number }[] {
  const arr = typeof v === 'string' ? (JSON.parse(v) as unknown) : v;
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((x): x is { id: unknown; displayId: unknown } => typeof x === 'object' && x !== null)
    .map((x) => ({ id: String(x.id), displayId: num(x.displayId) }));
}
