/**
 * Выгрузка в 1С, версия 3 (ONEC_PAYLOAD_VERSION=3): только приёмки с
 * «② Проверено» диспетчером, и ровно в проверенном виде — снимок
 * (domain/dispatcher/verified-body.ts).
 *
 * Отличия от версии 2:
 *   - new — подтверждена, с даты начала, не перемещение, не в корзине, нет ack
 *     И стоит свежая ② И в снимке есть УПД для 1С (УПД с признаком из
 *     ONEC_EXCLUDED_PURPOSES в снимок не попадают). sortAt — время ②;
 *   - changed — только повторной ② с другим содержимым: фаза B сравнивает хеш
 *     текущей проверки с подтверждённым (окно в 30 дней не нужно). pending_hash
 *     держится равным хешу проверки: иначе changed от фазы A2 не снялся бы ack;
 *   - при выдаче любая причина, кроме deleted, проходит только со свежей ②;
 *     отсеянные строки курсор проходит;
 *   - тело — снимок плюс живые состояние выгрузки, корзина и пути файлов;
 *     ФИО МОЛ и поставщик (шапка — из первой УПД) подставляются при выдаче;
 *   - по id, номеру, пачкой и файлами отдаётся только приёмка, видная 1С
 *     (onecVisibilityV3): без ② и без ack — `not_verified`.
 */
import { sql } from 'drizzle-orm';
import type {
  OnecDeliveryV3,
  OnecExportState,
  OnecLineV3,
  OnecQueueItem,
  OnecRecipient,
  OnecVerifiedBody,
} from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import { isoUtc, readInSnapshot, uuidList, type Executor } from './export-loader.js';
import { edoXmlPath } from './export-payload.js';
import { loadExportRows, type ExportRow } from './export-read.js';
import { decodeCursor, encodeCursor, type QueuePage } from './queue.js';
import {
  buildVerifiedBodies,
  forOnec,
  onecBody,
  type VerifiedBody,
  type VerifiedLine,
} from '../dispatcher/verified-body.js';
import { verificationStaleness } from '../dispatcher/stages.js';

export const PAYLOAD_V3 = 3 as const;

export function legalUpdFilePath(deliveryId: string, matchId: string): string {
  return `/api/v1/integration/1c/deliveries/${deliveryId}/legal-upd/${matchId}/file`;
}

/** Свежая ② у приёмок: id → true. Нет ② или устарела — нет в наборе. */
async function freshVerified(ex: Executor, ids: readonly string[]): Promise<Set<string>> {
  const stale = await verificationStaleness(ex, ids);
  return new Set([...stale.entries()].filter(([, isStale]) => !isStale).map(([id]) => id));
}

type QueueRow = {
  id: string;
  display_id: string | null;
  reason: OnecQueueItem['reason'];
  sort_at: string;
  exported_hash: string | null;
  detected_hash: string | null;
  last_error: string | null;
};

/** Сколько раз дочитывать, если строки страницы отсеяны как непроверенные. */
const MAX_ROUNDS = 10;

export async function listQueueV3(
  db: Db,
  opts: { since: string; limit: number; cursor?: string; confirmedBefore?: string },
): Promise<QueuePage> {
  let after = opts.cursor ? decodeCursor(opts.cursor) : null;
  const kept: QueueRow[] = [];
  let lastSeen: QueueRow | null = null;
  let exhausted = false;
  for (let round = 0; round < MAX_ROUNDS && kept.length <= opts.limit && !exhausted; round++) {
    const chunk = opts.limit + 1;
    const rows = [
      ...(await db.execute(sql`
        with q as (
          select d.id, d.display_id, 'new'::text as reason, d.dispatcher_verified_at as sort_ts,
                 null::text as exported_hash, v.snapshot_hash as detected_hash, e.last_error
            from deliveries d
            join statuses s on s.id = d.status_id and s.entity_type = 'delivery' and s.code = 'confirmed_mol'
            join delivery_dispatcher_verifications v on v.id = d.dispatcher_verification_id
            left join delivery_onec_exports e on e.delivery_id = d.id
           where d.pending_deletion_at is null
             and d.source_shipment_id is null
             and d.transfer_id is null
             and d.confirmed_by_mol_at >= ${opts.since}::timestamptz
             and (${opts.confirmedBefore ?? null}::timestamptz is null
                  or d.confirmed_by_mol_at < ${opts.confirmedBefore ?? null}::timestamptz)
             and (e.delivery_id is null or e.content_hash is null)
             -- В снимке нет УПД для 1С (все — «Материалы подрядчика»): новой не
             -- выдаём. Выгруженная уходит фазой B как changed с documents: [].
             and jsonb_array_length(coalesce(v.snapshot->'documents', '[]'::jsonb)) > 0
          union all
          select e.delivery_id, e.display_id, e.queue_reason, e.queue_since,
                 e.content_hash, e.pending_hash, e.last_error
            from delivery_onec_exports e
           where e.queue_reason is not null
        )
        select id::text as id, display_id::text as display_id, reason,
               ${isoUtc('sort_ts')} as sort_at, exported_hash, detected_hash, last_error
          from q
         where (${after?.sortAt ?? null}::timestamptz is null
                or (sort_ts, id) > (${after?.sortAt ?? null}::timestamptz, ${after?.id ?? null}::uuid))
         order by sort_ts, id
         limit ${chunk}`)),
    ] as QueueRow[];
    if (rows.length < chunk) exhausted = true;
    const fresh = await freshVerified(
      db,
      rows.filter((r) => r.reason !== 'deleted').map((r) => r.id),
    );
    for (const row of rows) {
      lastSeen = row;
      // Удаление уходит всегда; остальное — только со свежей ②.
      if (row.reason === 'deleted' || fresh.has(row.id)) kept.push(row);
      if (kept.length > opts.limit) break;
    }
    if (lastSeen) after = { sortAt: lastSeen.sort_at, id: lastSeen.id };
  }

  const truncated = kept.length > opts.limit;
  const page = truncated ? kept.slice(0, opts.limit) : kept;
  const items: OnecQueueItem[] = page.map((r) => ({
    id: r.id,
    displayId: r.display_id === null ? null : Number(r.display_id),
    reason: r.reason,
    sortAt: r.sort_at,
    exportedHash: r.exported_hash,
    detectedHash: r.detected_hash,
    lastError: r.last_error,
  }));
  const last = items[items.length - 1];
  // Страница полная — продолжаем с последней выданной. Не полная, но строки не
  // кончились (всё отсеяно за MAX_ROUNDS) — с последней просмотренной.
  const nextCursor = truncated && last
    ? encodeCursor(last.sortAt, last.id)
    : !exhausted && lastSeen
      ? encodeCursor(lastSeen.sort_at, lastSeen.id)
      : null;
  return { items, truncated: truncated || nextCursor !== null, nextCursor };
}

/**
 * Фаза B версии 3: подтверждённые 1С приёмки с текущей ②, у которых хеш
 * проверки не равен подтверждённому (или уже стоит changed). Свежая ② —
 * changed и pending_hash = хеш проверки; совпала с подтверждённым при changed —
 * только pending_hash (ack его снимет). Устаревшая — не трогаем: её не пустит
 * выдача, пока диспетчер не отметит снова.
 */
export async function detectChangesV3(db: Db): Promise<{ checked: number; marked: number }> {
  const candidates = [
    ...(await db.execute(sql`
      select e.delivery_id::text as id, e.content_hash as stored, v.snapshot_hash as current
        from delivery_onec_exports e
        join deliveries d on d.id = e.delivery_id and d.pending_deletion_at is null
        join delivery_dispatcher_verifications v on v.id = d.dispatcher_verification_id
       where e.content_hash is not null and e.content_hash <> 'deleted'
         and (v.snapshot_hash <> e.content_hash or e.queue_reason = 'changed')`)),
  ] as { id: string; stored: string; current: string }[];
  if (candidates.length === 0) return { checked: 0, marked: 0 };
  const fresh = await freshVerified(
    db,
    candidates.map((c) => c.id),
  );
  const computed = candidates.filter((c) => fresh.has(c.id));
  if (computed.length === 0) return { checked: candidates.length, marked: 0 };
  const [row] = [
    ...(await db.execute(sql`
      with v as (
        select * from jsonb_to_recordset(${JSON.stringify(computed)}::jsonb)
          as v(id uuid, stored text, current text)),
      u as (
        update delivery_onec_exports e
           set queue_reason = 'changed',
               queue_since = case when e.queue_reason = 'changed' then e.queue_since
                                  else clock_timestamp() end,
               pending_hash = v.current,
               updated_at = now()
          from v
         where e.delivery_id = v.id
           and e.content_hash = v.stored
           and (e.queue_reason is null or e.queue_reason = 'changed')
           and (v.current <> v.stored or e.queue_reason = 'changed')
           and (e.queue_reason is null or e.pending_hash is distinct from v.current)
        returning 1)
      select count(*)::text as n from u`)),
  ] as { n: string }[];
  return { checked: candidates.length, marked: Number(row?.n ?? 0) };
}

type HeaderRow = {
  id: string;
  pending_since: string | null;
  transfer: boolean;
  upd_present_at: string | null;
  verified_at: string | null;
  verified_by: string | null;
  snapshot: VerifiedBody | null;
  snapshot_hash: string | null;
};

function exportStateV3(row: ExportRow | undefined, currentHash: string | null): OnecExportState {
  const base = {
    exportedAt: row?.exportedAt ?? null,
    exportedHash: row?.contentHash ?? null,
    queueReason: row?.queueReason ?? null,
    lastError: row?.lastError ?? null,
    lastErrorAt: row?.lastErrorAt ?? null,
  };
  if (!row || row.contentHash === null) return { state: 'not_exported', ...base };
  if (row.contentHash === 'deleted') return { state: 'deleted', ...base };
  const same = row.hashVersion === PAYLOAD_V3 && row.contentHash === currentHash;
  return { state: same ? 'exported' : 'changed', ...base };
}

/**
 * Тело для ответа 1С: категории строк и `categorization` документа всегда есть (контракт
 * `OnecLineV3` / `OnecUpdDocument`, черновик — согласуется с 1С).
 *  - документ без `categorization` (получен до включения автокатегоризации или вне охвата — старый
 *    снимок, предпросмотр по базе): `categorization: null`, у каждой строки `category: null`,
 *    `subcategory: null`, `categoryStatus: 'not_categorized'` — даже если у строки вдруг есть
 *    поля категорий;
 *  - документ с `categorization`: строки как хранятся; у строки без полей категорий (в построителе
 *    такого не бывает: он заполняет все строки документа «в работе» — защита от неполного
 *    снимка) — `pending` без категорий.
 * Значения по умолчанию подставляются ТОЛЬКО при выдаче и в снимок не пишутся: иначе повторная ②
 * старой приёмки дала бы другой хеш. Хеш, который 1С подтверждает (`contentHash`), считается от
 * сохранённого снимка — эта функция его не меняет. `invoice` и всё остальное тело — как есть.
 */
export function withCategoryDefaults(body: VerifiedBody): OnecVerifiedBody {
  return {
    ...body,
    documents: body.documents.map(({ categorization, lines, ...doc }) => ({
      ...doc,
      categorization: categorization
        ? { state: categorization.state, revision: categorization.revision }
        : null,
      lines: lines.map((line) => withLineCategory(line, Boolean(categorization))),
    })),
  };
}

function withLineCategory(line: VerifiedLine, inScope: boolean): OnecLineV3 {
  const { category, subcategory, categoryStatus, ...rest } = line;
  if (!inScope) {
    return { ...rest, category: null, subcategory: null, categoryStatus: 'not_categorized' };
  }
  if (categoryStatus === undefined) {
    return { ...rest, category: null, subcategory: null, categoryStatus: 'pending' };
  }
  return {
    ...rest,
    category: category ? { code: category.code, name: category.name } : null,
    subcategory: subcategory ? { code: subcategory.code, name: subcategory.name } : null,
    categoryStatus,
  };
}

/** Пути файлов УПД — при выдаче (в снимке их нет). */
function withPaths(body: OnecVerifiedBody, deliveryId: string): OnecVerifiedBody {
  return {
    ...body,
    documents: body.documents.map((d) => ({
      ...d,
      file: {
        ...d.file,
        path:
          d.file.kind === 'original'
            ? legalUpdFilePath(deliveryId, d.matchId)
            : d.file.sha256
              ? edoXmlPath(deliveryId, d.matchId)
              : null,
      },
    })),
  };
}

/**
 * ФИО МОЛ-получателей по molId из справочника МОЛ — при выдаче (решение владельца
 * 09.12.2026: ФИО передаётся; 07.12–09.12 его стирали, и в тех снимках его нет).
 * Имени нет в хеше снимка (`recipientCore`): подстановка не меняет contentHash и
 * очередь. Берётся текущее ФИО; МОЛ нет в справочнике — остаётся имя из снимка.
 */
async function loadMolNames(
  ex: Executor,
  bodies: readonly OnecVerifiedBody[],
): Promise<Map<string, string>> {
  const ids = new Set<string>();
  for (const b of bodies) {
    for (const r of [b.recipient, ...b.documents.map((d) => d.recipient)]) {
      if (r.kind === 'mol' && r.molId) ids.add(r.molId);
    }
  }
  if (ids.size === 0) return new Map();
  const rows = [
    ...(await ex.execute(sql`
      select id::text as id, full_name from responsible_persons where id = any(${uuidList([...ids])})`)),
  ] as { id: string; full_name: string | null }[];
  return new Map(rows.filter((r) => r.full_name?.trim()).map((r) => [r.id, r.full_name!.trim()]));
}

function withMolNames(
  body: OnecVerifiedBody,
  names: ReadonlyMap<string, string>,
): OnecVerifiedBody {
  const fill = (r: OnecRecipient): OnecRecipient =>
    r.kind === 'mol' && r.molId ? { ...r, name: names.get(r.molId) ?? r.name } : r;
  return {
    ...body,
    recipient: fill(body.recipient),
    documents: body.documents.map((d) => ({ ...d, recipient: fill(d.recipient) })),
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Текущие названия поставщиков УПД по ключу документа (`documents[].key`) — при
 * выдаче. Снимки ② до выката 9341cd3 (07.12.2026) хранят `supplier.name: null`.
 * Названия нет в хеше снимка (V3_EXCLUDED_PATHS): подстановка не меняет
 * contentHash и очередь. `edo:<строка реестра>` — название из реестра ЭДО;
 * `edo-import:` / `manual:<документ>` — из справочника, как export-loader.
 * Названия нет — в ответе остаётся из снимка.
 */
export async function loadSupplierNames(
  ex: Executor,
  bodies: readonly OnecVerifiedBody[],
): Promise<Map<string, string>> {
  const registry = new Set<string>();
  const docKeys = new Map<string, string[]>();
  for (const b of bodies) {
    for (const d of b.documents) {
      const at = d.key.indexOf(':');
      const kind = d.key.slice(0, at);
      const id = d.key.slice(at + 1);
      if (at < 0 || !UUID_RE.test(id)) continue;
      if (kind === 'edo') registry.add(id);
      else if (kind === 'edo-import' || kind === 'manual') docKeys.set(id, [...(docKeys.get(id) ?? []), d.key]);
    }
  }
  const out = new Map<string, string>();
  if (registry.size > 0) {
    const rows = [
      ...(await ex.execute(sql`
        select x.id::text as id, NULLIF(BTRIM(x.supplier_name), '') as name
          from edo_export_documents x
         where x.id = any(${uuidList([...registry])})`)),
    ] as { id: string; name: string | null }[];
    for (const r of rows) if (r.name) out.set(`edo:${r.id}`, r.name);
  }
  if (docKeys.size > 0) {
    const rows = [
      ...(await ex.execute(sql`
        select sd.id::text as id,
               COALESCE(NULLIF(BTRIM(sdir.name), ''), NULLIF(BTRIM(scp.name), '')) as name
          from source_documents sd
          left join suppliers sdir on sdir.id = sd.supplier_directory_id
          left join counterparties scp on scp.id = sd.supplier_id
         where sd.id = any(${uuidList([...docKeys.keys()])})`)),
    ] as { id: string; name: string | null }[];
    for (const r of rows) {
      if (!r.name) continue;
      for (const key of docKeys.get(r.id) ?? []) out.set(key, r.name);
    }
  }
  return out;
}

/**
 * Поставщик для 1С — из УПД (решение владельца 15.12.2026; ручной выбор
 * поставщика в приёмке на 1С не влияет):
 *  - у каждой УПД название — текущее из `names` (loadSupplierNames), иначе из снимка;
 *  - шапка `supplier` — поставщик первой УПД с ИНН (порядок `documents` — по ключу):
 *    ИНН, КПП и название как у неё. Ни у одной УПД нет ИНН — шапка как в снимке.
 * ИНН УПД — в ядре снимка (`supplierInn`), поэтому шапка ответа определяется
 * хешем, хотя в ядре шапки — поставщик приёмки. Повторный вызов ничего не меняет.
 */
export function withSuppliers(
  body: OnecVerifiedBody,
  names: ReadonlyMap<string, string>,
): OnecVerifiedBody {
  const documents = body.documents.map((d) => {
    const name = names.get(d.key) ?? d.supplier.name;
    return name === d.supplier.name ? d : { ...d, supplier: { ...d.supplier, name } };
  });
  const main = documents.find((d) => d.supplier.inn?.trim());
  return {
    ...body,
    supplier: main ? { inn: main.supplier.inn, kpp: main.supplier.kpp, name: main.supplier.name } : body.supplier,
    documents,
  };
}

export type DeliveriesReadV3Result = {
  snapshotAt: string;
  items: OnecDeliveryV3[];
  missing: { id: string; state: 'deleted' | 'not_found' | 'not_verified' }[];
};

/**
 * Видна ли приёмка 1С в версии 3: id → true/false; несуществующих нет в ответе.
 * Видна — стоит ② (свежая или устаревшая: снимок проверенного) или 1С уже
 * подтвердила её версию (ack) — тогда удаление и восстановление читаются и
 * после снятой ②. Приёмку без ② и без ack (без УПД, без ① и ②) 1С не получает
 * ни очередью, ни по id и номеру, ни пачкой, ни файлами.
 */
export async function onecVisibilityV3(ex: Executor, ids: readonly string[]): Promise<Map<string, boolean>> {
  if (ids.length === 0) return new Map();
  const rows = [
    ...(await ex.execute(sql`
      select d.id::text as id,
             (d.dispatcher_verification_id is not null
              or exists (select 1 from delivery_onec_exports e
                          where e.delivery_id = d.id and e.content_hash is not null)) as visible
        from deliveries d
       where d.id = any(${uuidList(ids)})`)),
  ] as { id: string; visible: boolean }[];
  return new Map(rows.map((r) => [r.id, r.visible === true]));
}

/**
 * Приёмки версии 3 по id. Проверенная — снимок ② (что видел диспетчер). Без ②,
 * но с ack — предпросмотр по базе без строк XML реестра, `contentHash: null`.
 * Без ② и без ack — в `missing` с `not_verified`.
 */
export async function readDeliveriesV3(db: Db, deliveryIds: readonly string[]): Promise<DeliveriesReadV3Result> {
  const unique = [...new Set(deliveryIds)];
  return readInSnapshot(db, async (tx, snapshotAt) => {
    const headers = [
      ...(await tx.execute(sql`
        select d.id::text as id,
               ${isoUtc('d.pending_deletion_at')} as pending_since,
               (d.source_shipment_id is not null or d.transfer_id is not null) as transfer,
               ${isoUtc('d.dispatcher_checked_at')} as upd_present_at,
               ${isoUtc('d.dispatcher_verified_at')} as verified_at,
               u.email as verified_by,
               v.snapshot, v.snapshot_hash
          from deliveries d
          left join users u on u.id = d.dispatcher_verified_by_user_id
          left join delivery_dispatcher_verifications v on v.id = d.dispatcher_verification_id
         where d.id = any(${uuidList(unique)})`)),
    ] as HeaderRow[];
    const byId = new Map(headers.map((h) => [h.id, h]));
    const visibility = await onecVisibilityV3(tx, [...byId.keys()]);
    // Без ② и без ack — не отдаётся (onecVisibilityV3).
    const hidden = new Set(headers.filter((h) => visibility.get(h.id) !== true).map((h) => h.id));
    const previewIds = headers.filter((h) => !h.snapshot && visibility.get(h.id) === true).map((h) => h.id);
    const previews = previewIds.length ? await buildVerifiedBodies(tx, previewIds) : new Map();
    const stale = await verificationStaleness(
      tx,
      headers.filter((h) => h.snapshot).map((h) => h.id),
    );
    const exportRows = await loadExportRows(tx, unique);

    const absent = unique.filter((id) => !byId.has(id));
    const deleted = new Set<string>();
    if (absent.length > 0) {
      const rows = [
        ...(await tx.execute(sql`
          select distinct entity_id::text as id from entity_deletions
           where entity_type = 'delivery' and entity_id = any(${uuidList(absent)})`)),
      ] as { id: string }[];
      for (const r of rows) deleted.add(r.id);
    }

    // Снимок уже без исключённых УПД; предпросмотр (без ②, но с ack) — через то же правило.
    // forOnec — и к сохранённому снимку: снимки до 07.12 хранят цену с НДС по
    // ставке; хеш от этого не зависит (contentHash тот же).
    const bodies = new Map<string, OnecVerifiedBody>();
    for (const id of unique) {
      const h = byId.get(id);
      if (!h || hidden.has(id)) continue;
      const preview = previews.get(id)?.body;
      const raw = h.snapshot ?? (preview ? onecBody(preview) : undefined);
      // Поля категорий в ответе есть всегда (по умолчанию — `not_categorized`); и для снимка, и
      // для предпросмотра. Хеш считался от снимка — выдача его не трогает.
      if (raw) bodies.set(id, withCategoryDefaults(forOnec(raw)));
    }
    const molNames = await loadMolNames(tx, [...bodies.values()]);
    const supplierNames = await loadSupplierNames(tx, [...bodies.values()]);

    const items: OnecDeliveryV3[] = [];
    for (const id of unique) {
      const h = byId.get(id);
      const base = bodies.get(id);
      if (!h || !base) continue;
      // ФИО МОЛ — по molId из справочника (в хеше имени нет); поставщик — из УПД.
      const body = withSuppliers(withMolNames(base, molNames), supplierNames);
      const contentHash = h.snapshot ? h.snapshot_hash : null;
      items.push({
        ...withPaths(body, id),
        snapshotAt,
        deletion: h.pending_since ? { pendingSince: h.pending_since } : null,
        operation: h.transfer ? 'transfer' : 'supply',
        dispatcher: {
          updPresentAt: h.upd_present_at,
          verifiedAt: h.snapshot ? h.verified_at : null,
          verifiedBy: h.snapshot ? (h.verified_by ?? null) : null,
          stale: h.snapshot ? (stale.get(id) ?? false) : false,
        },
        contentHash,
        hashVersion: PAYLOAD_V3,
        export: exportStateV3(exportRows.get(id), contentHash),
      });
    }
    return {
      snapshotAt,
      items,
      missing: [
        ...absent.map((id) => ({ id, state: deleted.has(id) ? ('deleted' as const) : ('not_found' as const) })),
        ...[...hidden].map((id) => ({ id, state: 'not_verified' as const })),
      ],
    };
  });
}
