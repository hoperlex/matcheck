/**
 * Проход поиска изменений перемещений для 1С: первая страница очереди (запрос без cursor).
 *
 * Отличия от приёмок (../detection.ts):
 *  - «живое» — не наличие записи, а то, что перемещение проведено (postedSql): отмена
 *    передачи, удаление приёмки и правка всего на ноль для 1С одинаковы — документ снять;
 *  - 1С могла загрузить версию, которую прочитала, но не подтвердила (served_hash).
 *    Поэтому удаление ставится и без подтверждения, а возврат к подтверждённой версии
 *    после чтения другой считается изменением;
 *  - окна нет: пересчитываются все подтверждённые, поздняя правка тоже дойдёт.
 *
 * Все записи условные — параллельные проходы и подтверждения безопасны.
 */
import { sql } from 'drizzle-orm';
import type { Db } from '../../../db/client.js';
import { DETECTION_BATCH } from '../detection.js';
import { readInSnapshot, type Executor } from '../export-loader.js';
import { postedSql } from './eligible.js';
import { buildTransferBodies } from './read.js';

export type TransferDetectionResult = {
  deleted: number;
  undeleted: number;
  restored: number;
  unrestored: number;
  checked: number;
  marked: number;
  ms: number;
};

async function count(ex: Executor, query: ReturnType<typeof sql>): Promise<number> {
  const [r] = [...(await ex.execute(sql`WITH u AS (${query} RETURNING 1) SELECT count(*)::int AS n FROM u`))] as {
    n: number;
  }[];
  return Number(r?.n ?? 0);
}

const POSTED = postedSql(sql`e.transfer_id`);

export async function runTransferDetection(db: Db): Promise<TransferDetectionResult> {
  const started = Date.now();

  // ── Переходы: приоритет deleted > restored > changed ──
  const phases = await db.transaction(async (tx) => {
    // У 1С может лежать документ, а перемещение больше не проведено → deleted. Если 1С уже
    // применила удаление, но потом прочитала восстановленное, прежнее 'deleted' больше не
    // факт: оно сбрасывается, и удаление нужно подтвердить заново.
    const deleted = await count(
      tx,
      sql`UPDATE transfer_onec_exports e
             SET queue_reason = 'deleted', queue_since = clock_timestamp(), pending_hash = NULL,
                 hash_version = CASE WHEN e.content_hash = 'deleted' THEN NULL ELSE e.hash_version END,
                 exported_at = CASE WHEN e.content_hash = 'deleted' THEN NULL ELSE e.exported_at END,
                 content_hash = NULLIF(e.content_hash, 'deleted'), updated_at = now()
           WHERE (e.served_hash IS NOT NULL OR (e.content_hash IS NOT NULL AND e.content_hash <> 'deleted'))
             AND e.queue_reason IS DISTINCT FROM 'deleted'
             AND NOT ${POSTED}`,
    );
    // Провели снова до подтверждения удаления → перепроверить; без единого подтверждения
    // перемещение снова new.
    const undeleted = await count(
      tx,
      sql`UPDATE transfer_onec_exports e
             SET queue_reason = CASE WHEN e.content_hash IS NULL THEN NULL ELSE 'changed' END,
                 queue_since = CASE WHEN e.content_hash IS NULL THEN NULL ELSE clock_timestamp() END,
                 pending_hash = NULL, updated_at = now()
           WHERE e.queue_reason = 'deleted' AND ${POSTED}`,
    );
    const restored = await count(
      tx,
      sql`UPDATE transfer_onec_exports e
             SET queue_reason = 'restored', queue_since = clock_timestamp(), pending_hash = NULL, updated_at = now()
           WHERE e.content_hash = 'deleted' AND e.queue_reason IS DISTINCT FROM 'restored' AND ${POSTED}`,
    );
    // Отменили снова до того, как 1С прочитала восстановленное: у неё 'deleted', это и есть факт.
    const unrestored = await count(
      tx,
      sql`UPDATE transfer_onec_exports e
             SET queue_reason = NULL, queue_since = NULL, updated_at = now()
           WHERE e.queue_reason = 'restored' AND e.served_hash IS NULL AND NOT ${POSTED}`,
    );
    return { deleted, undeleted, restored, unrestored };
  });

  // ── Изменения: хеши всех подтверждённых в одном снимке ──
  const computed = await readInSnapshot(db, async (tx) => {
    const candidates = [
      ...(await tx.execute(sql`
        SELECT e.transfer_id::text AS id, e.content_hash AS stored
          FROM transfer_onec_exports e
         WHERE e.content_hash IS NOT NULL AND e.content_hash <> 'deleted'
           AND (e.queue_reason IS NULL OR e.queue_reason = 'changed')`)),
    ] as { id: string; stored: string }[];
    const result: { id: string; stored: string; current: string }[] = [];
    for (let i = 0; i < candidates.length; i += DETECTION_BATCH) {
      const part = candidates.slice(i, i + DETECTION_BATCH);
      const bodies = await buildTransferBodies(
        tx,
        part.map((c) => c.id),
        { reference: false },
      );
      for (const c of part) {
        const built = bodies.get(c.id);
        if (built) result.push({ ...c, current: built.hash });
      }
    }
    return result;
  });
  const marked = computed.length
    ? await count(
        db,
        sql`UPDATE transfer_onec_exports e
               SET queue_reason = 'changed',
                   queue_since = CASE WHEN e.queue_reason = 'changed' THEN e.queue_since ELSE clock_timestamp() END,
                   pending_hash = v.current, updated_at = now()
              FROM jsonb_to_recordset(${JSON.stringify(computed)}::text::jsonb) AS v(id uuid, stored text, current text)
             WHERE e.transfer_id = v.id AND e.content_hash = v.stored
               AND ((e.queue_reason = 'changed' AND e.pending_hash IS DISTINCT FROM v.current)
                 OR (e.queue_reason IS NULL
                     AND (v.current <> v.stored OR COALESCE(e.served_hash <> v.stored, false))))`,
      )
    : 0;

  return { ...phases, checked: computed.length, marked, ms: Date.now() - started };
}
