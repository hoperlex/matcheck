/**
 * Очередь перемещений для 1С — порядок и причины как у приёмок (../queue.ts): одна причина
 * на перемещение, deleted > restored > changed > new.
 *
 * new не хранится, а вычисляется: проведено, успешного подтверждения не было, номер и
 * объекты подходят (inScopeSql). Номер и список пробных объектов действуют только на
 * первую выдачу: что 1С однажды подтвердила, ведётся до конца.
 */
import { sql } from 'drizzle-orm';
import type { OnecQueueItem } from '@matcheck/contracts';
import type { Db } from '../../../db/client.js';
import { isoUtc, type Executor } from '../export-loader.js';
import { decodeCursor, encodeCursor, type QueuePage } from '../queue.js';
import { inScopeSql, MAIN_RECEIPT, POSTED_AT, postedSql, type TransferScope } from './eligible.js';
import { buildTransferBodies } from './read.js';

export async function listTransferQueue(
  db: Db,
  opts: { scope: TransferScope; limit: number; cursor?: string },
): Promise<QueuePage> {
  const after = opts.cursor ? decodeCursor(opts.cursor) : null;
  const rows = [
    ...(await db.execute(sql`
      WITH q AS (
        SELECT t.id, t.display_id, 'new'::text AS reason, ${sql.raw(POSTED_AT)} AS sort_ts,
               NULL::text AS exported_hash, NULL::text AS detected_hash, e.last_error
          FROM transfers t
          JOIN deliveries d ON ${MAIN_RECEIPT}
          LEFT JOIN transfer_onec_exports e ON e.transfer_id = t.id
         WHERE (e.transfer_id IS NULL OR (e.content_hash IS NULL AND e.queue_reason IS NULL))
           AND (e.first_exported_at IS NOT NULL OR ${inScopeSql(opts.scope)})
           AND ${postedSql(sql`t.id`)}
        UNION ALL
        SELECT e.transfer_id, e.display_id, e.queue_reason, e.queue_since, e.content_hash, e.pending_hash, e.last_error
          FROM transfer_onec_exports e
         WHERE e.queue_reason IS NOT NULL
      )
      SELECT id::text AS id, display_id::text AS display_id, reason, ${isoUtc('sort_ts')} AS sort_at,
             exported_hash, detected_hash, last_error
        FROM q
       WHERE (${after?.sortAt ?? null}::timestamptz IS NULL
              OR (sort_ts, id) > (${after?.sortAt ?? null}::timestamptz, ${after?.id ?? null}::uuid))
       ORDER BY sort_ts, id
       LIMIT ${opts.limit + 1}`)),
  ] as {
    id: string;
    display_id: string | null;
    reason: OnecQueueItem['reason'];
    sort_at: string;
    exported_hash: string | null;
    detected_hash: string | null;
    last_error: string | null;
  }[];
  const truncated = rows.length > opts.limit;
  const items: OnecQueueItem[] = rows.slice(0, opts.limit).map((r) => ({
    id: r.id,
    displayId: r.display_id === null ? null : Number(r.display_id),
    reason: r.reason,
    sortAt: r.sort_at,
    exportedHash: r.exported_hash,
    detectedHash: r.detected_hash,
    lastError: r.last_error,
  }));
  const last = items[items.length - 1];
  return { items, truncated, nextCursor: truncated && last ? encodeCursor(last.sortAt, last.id) : null };
}

export type UnsettledTransfer = { displayId: number; reason: 'not_loaded' | 'changed' | 'not_removed' };

/**
 * Перемещения, которых 1С ещё не провела в нынешнем виде, — перед загрузкой остатков из
 * 1С (она заменяет остатки МОЛ целиком на начало дня `before`, и такое перемещение
 * исчезло бы из «Складов»). Только чтение: пометок в очереди не ставит.
 */
export async function unsettledTransfers(
  ex: Executor,
  opts: { scope: TransferScope; before: Date },
): Promise<UnsettledTransfer[]> {
  const before = sql`${opts.before.toISOString()}::timestamptz`;
  const posted = [
    ...(await ex.execute(sql`
      SELECT t.id::text AS id, t.display_id::text AS display_id, e.content_hash, e.served_hash
        FROM transfers t
        JOIN deliveries d ON ${MAIN_RECEIPT}
        LEFT JOIN transfer_onec_exports e ON e.transfer_id = t.id
       WHERE ${sql.raw(POSTED_AT)} < ${before}
         AND (e.first_exported_at IS NOT NULL OR ${inScopeSql(opts.scope)})
         AND ${postedSql(sql`t.id`)}`)),
  ] as { id: string; display_id: string; content_hash: string | null; served_hash: string | null }[];
  const removed = [
    ...(await ex.execute(sql`
      SELECT e.display_id::text AS display_id
        FROM transfer_onec_exports e
       WHERE (e.served_hash IS NOT NULL OR (e.content_hash IS NOT NULL AND e.content_hash <> 'deleted'))
         AND NOT ${postedSql(sql`e.transfer_id`)}`)),
  ] as { display_id: string }[];
  const acked = posted.filter((p) => p.content_hash !== null && p.content_hash !== 'deleted');
  const bodies = await buildTransferBodies(
    ex,
    acked.map((p) => p.id),
    { reference: false },
  );
  const out: UnsettledTransfer[] = removed.map((r) => ({ displayId: Number(r.display_id), reason: 'not_removed' }));
  for (const p of posted) {
    if (!acked.includes(p)) out.push({ displayId: Number(p.display_id), reason: 'not_loaded' });
    else if (bodies.get(p.id)?.hash !== p.content_hash || (p.served_hash ?? p.content_hash) !== p.content_hash) {
      out.push({ displayId: Number(p.display_id), reason: 'changed' });
    }
  }
  return out.sort((a, b) => a.displayId - b.displayId);
}
