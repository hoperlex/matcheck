// Заявки на перемещение в /sync планшета (этап 2a).
//
// Объект планшета — отправитель или получатель заявки. Первый проход (since нет) —
// всё в работе и закрытое за окно; дельта — заявки, у которых после since
// изменилось хоть что-то из того, что видит планшет: сама заявка, её история
// (согласование, вложения, факты, пометки) или её приёмка/отгрузка (количество
// без смены статуса события не пишет). Лишнее попадание безвредно — клиент
// применяет снимок идемпотентно; пропуск — потеря дельты, поэтому условие широкое.

import { sql } from 'drizzle-orm';
import { TRANSFER_ACTIVE_STATES, type SyncTransfer } from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import { loadTransferCard, type TransferActor } from './service.js';

/** Предел заявок в одном ответе: объект планшета их столько не набирает. */
export const SYNC_TRANSFERS_LIMIT = 500;

export async function loadSyncTransfers(
  db: Db,
  args: {
    actor: TransferActor;
    /** Объект инспектора; null — admin/manager, все объекты. */
    siteId: string | null;
    since: Date | null;
    /** Начало окна первого прохода. */
    windowStart: Date;
  },
): Promise<SyncTransfer[]> {
  const site = args.siteId;
  const scope = site
    ? sql`(t.from_site_id = ${site}::uuid OR t.to_site_id = ${site}::uuid)`
    : sql`true`;
  const active = sql.join(
    TRANSFER_ACTIVE_STATES.map((s) => sql`${s}`),
    sql`, `,
  );
  const changed = args.since
    ? sql`(
        t.updated_at >= ${args.since.toISOString()}::timestamptz
        OR EXISTS (SELECT 1 FROM transfer_events e
                    WHERE e.transfer_id = t.id AND e.recorded_at >= ${args.since.toISOString()}::timestamptz)
        OR EXISTS (SELECT 1 FROM deliveries d
                    WHERE d.transfer_id = t.id AND d.updated_at >= ${args.since.toISOString()}::timestamptz)
        OR EXISTS (SELECT 1 FROM shipments s
                    WHERE s.transfer_id = t.id AND s.updated_at >= ${args.since.toISOString()}::timestamptz)
      )`
    : sql`(t.state IN (${active}) OR t.updated_at >= ${args.windowStart.toISOString()}::timestamptz)`;
  const rows = await db.execute<{ id: string }>(sql`
    SELECT t.id FROM transfers t
     WHERE ${scope} AND ${changed}
       -- Переход на одном объекте — по документам: на планшете ему делать нечего.
       AND t.from_site_id <> t.to_site_id
     ORDER BY t.updated_at DESC, t.id
     LIMIT ${SYNC_TRANSFERS_LIMIT}`);
  const out: SyncTransfer[] = [];
  for (const r of rows) {
    const card = await loadTransferCard(db, r.id, args.actor);
    if (!card) continue;
    const { events: _events, allowedActions: _actions, ...rest } = card;
    out.push(rest);
  }
  return out;
}
