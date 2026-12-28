/**
 * Подтверждения 1С. Подтверждение — заявление 1С о том, что у неё лежит: оно
 * принимается ВСЕГДА, без сверки с нашим состоянием. Сверку делает следующий
 * проход поиска изменений (detection.ts): если у 1С не то, что в портале,
 * приёмка вернётся в очередь. Поэтому гонки «приёмку изменили между выборкой и
 * подтверждением» не нужно закрывать блокировками — они сходятся сами.
 *
 * Таблица правил (decideAck) — docs/ONEC_API.md, раздел «Подтверждение».
 *
 * Правила и запись одни для приёмок и перемещений; чем они отличаются — AckTarget.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { OnecAckItem, OnecAckResult } from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import type { OnecQueueReason } from '../../db/schema.js';
import { SUPPORTED_HASH_VERSIONS } from './content-hash.js';

const HASH_RE = /^[0-9a-f]{64}$/;

export type AckRowState = {
  contentHash: string | null;
  queueReason: OnecQueueReason | null;
  pendingHash: string | null;
};

export type AckDecision =
  /** Новая версия у 1С: хеш, версия, новое окно поиска, причина снимается. */
  | { kind: 'store'; contentHash: string; hashVersion: number | null }
  /** Подтверждён найденный (откаченный) хеш: причина снимается, окно не сдвигается. */
  | { kind: 'confirm_pending' }
  /** Повтор: только журнал подтверждений. Окно и пометка не трогаются. */
  | { kind: 'repeat' }
  /** 1С сообщила об ошибке загрузки: только last_error. */
  | { kind: 'error'; message: string };

/** Чистое решение по одному подтверждению — вся таблица правил здесь. */
export function decideAck(row: AckRowState, input: OnecAckItem): AckDecision {
  if ('failed' in input) return { kind: 'error', message: input.failed.message };
  if ('deleted' in input) {
    return row.contentHash === 'deleted'
      ? { kind: 'repeat' }
      : { kind: 'store', contentHash: 'deleted', hashVersion: null };
  }
  const h = input.contentHash;
  if (row.contentHash === null || h !== row.contentHash) {
    return { kind: 'store', contentHash: h, hashVersion: input.hashVersion };
  }
  // h совпал с тем, что уже у 1С. Если проход нашёл, что текущее содержимое —
  // ровно h (правку откатили), это подтверждение найденного: пометку снять.
  // Иначе это повтор старого подтверждения, а изменение ещё не загружено.
  if (row.queueReason === 'changed' && row.pendingHash === h) return { kind: 'confirm_pending' };
  return { kind: 'repeat' };
}

/** Что подтверждается: своя таблица выгрузки, проверка id и допустимые версии хеша. */
export type AckTarget<Unknown extends string> = {
  table: 'delivery_onec_exports' | 'transfer_onec_exports';
  idColumn: 'delivery_id' | 'transfer_id';
  hashVersions: readonly number[];
  /** Результат для id, которого портал не знает. */
  unknown: Unknown;
  /** Одна строка: display_id и known — знает ли портал этот id. */
  lookup: (id: string) => SQL;
  /**
   * Учитывать отданную, но не подтверждённую версию (served_hash): подтверждение снимает
   * отметку, если 1С подтвердила именно её; hash NULL — снять в любом случае.
   */
  tracksServed: boolean;
};

export const DELIVERY_ACKS: AckTarget<'unknown_delivery'> = {
  table: 'delivery_onec_exports',
  idColumn: 'delivery_id',
  hashVersions: SUPPORTED_HASH_VERSIONS,
  unknown: 'unknown_delivery',
  lookup: (id) => sql`
        select (select display_id::text from deliveries where id = ${id}::uuid) as display_id,
               exists (select 1 from deliveries where id = ${id}::uuid)
               or exists (select 1 from entity_deletions
                           where entity_type = 'delivery' and entity_id = ${id}::uuid)
               or exists (select 1 from delivery_onec_exports where delivery_id = ${id}::uuid)
               as known`,
  tracksServed: false,
};

type AckResult<U extends string> = Exclude<OnecAckResult['result'], 'unknown_delivery'> | U;

function validate(
  input: OnecAckItem,
  hashVersions: readonly number[],
): 'invalid_hash' | 'unsupported_hash_version' | null {
  if ('contentHash' in input) {
    if (!HASH_RE.test(input.contentHash)) return 'invalid_hash';
    if (!hashVersions.includes(input.hashVersion)) return 'unsupported_hash_version';
  }
  return null;
}

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

async function applyOne<U extends string>(
  db: Db,
  input: OnecAckItem,
  serviceAccountId: string | null,
  target: AckTarget<U>,
): Promise<AckResult<U>> {
  const invalid = validate(input, target.hashVersions);
  if (invalid) return invalid;
  const table = sql.raw(target.table);
  const idColumn = sql.raw(target.idColumn);
  const served = (hash: string | null): SQL => {
    if (!target.tracksServed) return sql``;
    return hash === null
      ? sql`, served_hash = null`
      : sql`, served_hash = nullif(served_hash, ${hash}::text)`;
  };

  return db.transaction(async (tx: Tx) => {
    const [known] = [...(await tx.execute(target.lookup(input.id)))] as {
      display_id: string | null;
      known: boolean;
    }[];
    if (!known?.known) return target.unknown;

    await tx.execute(sql`
      insert into ${table} (${idColumn}, display_id, service_account_id)
      values (${input.id}::uuid, ${known.display_id}::bigint, ${serviceAccountId}::uuid)
      on conflict (${idColumn}) do nothing`);
    const [row] = [
      ...(await tx.execute(sql`
        select content_hash, queue_reason, pending_hash
          from ${table} where ${idColumn} = ${input.id}::uuid
         for update`)),
    ] as { content_hash: string | null; queue_reason: OnecQueueReason | null; pending_hash: string | null }[];

    const decision = decideAck(
      { contentHash: row!.content_hash, queueReason: row!.queue_reason, pendingHash: row!.pending_hash },
      input,
    );
    switch (decision.kind) {
      case 'store':
        await tx.execute(sql`
          update ${table}
             set content_hash = ${decision.contentHash}, hash_version = ${decision.hashVersion}::int,
                 exported_at = clock_timestamp(),
                 first_exported_at = coalesce(first_exported_at, clock_timestamp()),
                 last_ack_at = clock_timestamp(), ack_count = ack_count + 1,
                 queue_reason = null, queue_since = null, pending_hash = null,
                 last_error = null, last_error_at = null,
                 display_id = coalesce(${known.display_id}::bigint, display_id),
                 service_account_id = ${serviceAccountId}::uuid, updated_at = now()
                 ${served(decision.contentHash === 'deleted' ? null : decision.contentHash)}
           where ${idColumn} = ${input.id}::uuid`);
        break;
      case 'confirm_pending':
        await tx.execute(sql`
          update ${table}
             set queue_reason = null, queue_since = null, pending_hash = null,
                 last_ack_at = clock_timestamp(), ack_count = ack_count + 1,
                 last_error = null, last_error_at = null,
                 service_account_id = ${serviceAccountId}::uuid, updated_at = now()
                 ${served(null)}
           where ${idColumn} = ${input.id}::uuid`);
        break;
      case 'repeat':
        await tx.execute(sql`
          update ${table}
             set last_ack_at = clock_timestamp(), ack_count = ack_count + 1, updated_at = now()
           where ${idColumn} = ${input.id}::uuid`);
        break;
      case 'error':
        await tx.execute(sql`
          update ${table}
             set last_error = ${decision.message}, last_error_at = clock_timestamp(),
                 service_account_id = ${serviceAccountId}::uuid, updated_at = now()
           where ${idColumn} = ${input.id}::uuid`);
        break;
    }
    return 'ok';
  });
}

/**
 * Каждое подтверждение — своей транзакцией: ошибка одного не откатывает
 * остальные, результат — по каждому элементу.
 */
export async function applyAcks<U extends string>(
  db: Db,
  items: readonly OnecAckItem[],
  serviceAccountId: string | null,
  target: AckTarget<U>,
): Promise<{ id: string; result: AckResult<U> }[]> {
  const results: { id: string; result: AckResult<U> }[] = [];
  for (const item of items) {
    results.push({ id: item.id, result: await applyOne(db, item, serviceAccountId, target) });
  }
  return results;
}
