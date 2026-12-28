/**
 * Тело перемещения для 1С. Одна сборка и для ответа, и для поиска изменений
 * (detection.ts): хеш, который видит очередь, и contentHash в ответе обязаны совпадать.
 *
 * Движения — из transfers/movements.ts, отбор строк — из eligible.ts; количества складывает
 * SQL, через float они не проходят. Всё чтение — в одном снимке базы (readInSnapshot).
 */
import { sql } from 'drizzle-orm';
import type {
  OnecExportState,
  OnecTransfer,
  OnecTransferBody,
  OnecTransferEnd,
  OnecTransferLine,
  OnecTransferMissingState,
  OnecTransferSkippedLine,
} from '@matcheck/contracts';
import type { Db } from '../../../db/client.js';
import type { OnecQueueReason } from '../../../db/schema.js';
import { movementsLateral } from '../../transfers/movements.js';
import { parseHolder, positionKeyOf } from '../../warehouse/key.js';
import { isoUtc, readInSnapshot, uuidList, type Executor } from '../export-loader.js';
import { EXCLUDED_PURPOSE, MAIN_RECEIPT, POSTABLE_MOVE, POSTED_AT, POSTED_LINES, postedSql } from './eligible.js';
import { TRANSFER_HASH_VERSION, transferContentHash } from './hash.js';

async function rows<T>(ex: Executor, q: ReturnType<typeof sql>): Promise<T[]> {
  return [...(await ex.execute(q))] as T[];
}

/** Ключ позиции без признака: в файле остатков 1С признака нет, а у строки он бывает. */
const nameKey = (alias: string) => positionKeyOf(alias, { purpose: sql`NULL::text` });

type HeadRow = {
  id: string;
  display_id: string;
  received_at: string;
  document_date: string;
  same_site: boolean;
  via_central: boolean;
  approved: boolean;
  discrepancy: boolean;
  shipped_at: string | null;
  vehicle_plate: string | null;
  shipment_display_id: string | null;
  delivery_display_id: string;
};

type LineRow = {
  transfer_id: string;
  seq: number;
  from_holder: string;
  from_site_id: string;
  to_holder: string;
  to_site_id: string;
  item_id: string;
  line_no: number;
  item_kind: 'material' | 'asset';
  name: string;
  unit: string;
  okei: string | null;
  qty: string;
  qty_requested: string;
  qty_shipped: string | null;
  inventory_number: string | null;
  serial_number: string | null;
  purpose: string | null;
  name_key: string;
};

type Site = OnecTransferEnd['site'];

type SQLList = ReturnType<typeof uuidList>;

async function loadHeads(ex: Executor, ids: SQLList): Promise<HeadRow[]> {
  return rows<HeadRow>(
    ex,
    sql`SELECT t.id::text AS id, t.display_id::text AS display_id,
               ${isoUtc(POSTED_AT)} AS received_at,
               to_char(${sql.raw(POSTED_AT)} AT TIME ZONE 'Europe/Moscow', 'YYYY-MM-DD') AS document_date,
               t.from_site_id = t.to_site_id AS same_site, t.via_central,
               (t.approved_at IS NOT NULL AND t.rejected_at IS NULL AND t.cancelled_at IS NULL) AS approved,
               -- То же правило, что «Расхождение» в карточке (transfers/service.ts).
               (EXISTS (SELECT 1 FROM transfer_items i
                         WHERE i.transfer_id = t.id
                           AND i.qty <> COALESCE((SELECT sum(x.qty_actual) FROM delivery_items x
                                                   WHERE x.delivery_id = d.id AND x.transfer_item_id = i.id), 0))
                OR EXISTS (SELECT 1 FROM delivery_items x
                            WHERE x.delivery_id = d.id AND x.transfer_item_id IS NULL)) AS discrepancy,
               ${isoUtc('s.shipped_at')} AS shipped_at,
               COALESCE(NULLIF(btrim(s.vehicle_plate), ''), NULLIF(btrim(d.vehicle_plate), '')) AS vehicle_plate,
               s.display_id::text AS shipment_display_id, d.display_id::text AS delivery_display_id
          FROM transfers t
          JOIN deliveries d ON ${MAIN_RECEIPT}
          LEFT JOIN shipments s
            ON s.transfer_id = t.id AND s.pending_deletion_at IS NULL AND NOT s.transfer_duplicate
         WHERE t.id = ANY(${ids}) AND ${postedSql(sql`t.id`)}`,
  );
}

async function loadLines(ex: Executor, ids: SQLList): Promise<LineRow[]> {
  return rows<LineRow>(
    ex,
    sql`SELECT p.*, trim_scale(sh.qty)::text AS qty_shipped,
               (SELECT u.okei_code FROM units u WHERE lower(u.code) = lower(p.unit)) AS okei
          FROM (SELECT t.id::text AS transfer_id, m.seq, m.from_holder, m.from_site_id::text AS from_site_id,
                       m.to_holder, m.to_site_id::text AS to_site_id, ti.id::text AS item_id, ti.line_no,
                       ti.item_kind::text AS item_kind, ti.name_raw AS name, ti.unit,
                       trim_scale(sum(di.qty_actual))::text AS qty, trim_scale(ti.qty)::text AS qty_requested,
                       ti.inventory_number, ti.serial_number, ti.purpose, ${nameKey('ti')} AS name_key
                  ${POSTED_LINES} AND t.id = ANY(${ids})
                 GROUP BY t.id, ti.id, m.seq, m.from_holder, m.from_site_id, m.to_holder, m.to_site_id) p
          LEFT JOIN LATERAL (
            SELECT sum(si.qty_actual) AS qty
              FROM shipments s JOIN shipment_items si ON si.shipment_id = s.id
             WHERE s.transfer_id = p.transfer_id::uuid AND s.pending_deletion_at IS NULL
               AND NOT s.transfer_duplicate AND si.transfer_item_id = p.item_id::uuid) sh ON true
         ORDER BY p.transfer_id, p.seq, p.from_holder, p.line_no`,
  );
}

/** Строки приёмки, которые не проведены: 1С видит, что груз был, но не проводит его. */
async function loadSkipped(
  ex: Executor,
  ids: SQLList,
): Promise<(OnecTransferSkippedLine & { transfer_id: string })[]> {
  return rows(
    ex,
    sql`SELECT t.id::text AS transfer_id, di.name_raw AS name, di.unit, trim_scale(di.qty_actual)::text AS qty,
               CASE WHEN ti.id IS NULL THEN 'not_in_request'
                    WHEN ${EXCLUDED_PURPOSE} THEN 'contractor_materials'
                    WHEN di.qty_actual IS NULL THEN 'no_qty'
                    ELSE 'no_movement' END AS reason
          FROM transfers t
          JOIN deliveries d ON ${MAIN_RECEIPT}
          JOIN delivery_items di ON di.delivery_id = d.id AND di.qty_actual IS DISTINCT FROM 0
          LEFT JOIN transfer_items ti ON ti.id = di.transfer_item_id AND ti.transfer_id = t.id
         WHERE t.id = ANY(${ids})
           AND (ti.id IS NULL OR di.qty_actual IS NULL OR ${EXCLUDED_PURPOSE}
                OR NOT EXISTS (SELECT 1 FROM ${movementsLateral()} WHERE ${POSTABLE_MOVE}))
         ORDER BY t.id, di.line_no, di.id`,
  );
}

async function loadSites(ex: Executor, ids: readonly string[]): Promise<Map<string, Site>> {
  if (!ids.length) return new Map();
  const found = await rows<{ id: string; code: string; name: string; fot: string | null }>(
    ex,
    sql`SELECT id::text AS id, code, name, fot_site_id::text AS fot FROM sites WHERE id = ANY(${uuidList(ids)})`,
  );
  return new Map(
    found.map((r) => [r.id, { code: r.code, name: r.name, fotSiteId: r.fot === null ? null : Number(r.fot) }]),
  );
}

async function loadHolders(
  ex: Executor,
  refs: readonly string[],
): Promise<Map<string, OnecTransferEnd['holder']>> {
  const parsed = refs.map((r) => ({ ref: r, holder: parseHolder(r) }));
  const of = (kind: string) => parsed.flatMap((p) => (p.holder?.kind === kind ? [p.holder.id] : []));
  const mols = of('mol');
  const contractors = of('contractor');
  const found = await rows<{ kind: 'mol' | 'contractor'; id: string; name: string; inn: string | null }>(
    ex,
    sql`SELECT 'mol' AS kind, id::text AS id, full_name AS name, NULL::text AS inn
          FROM responsible_persons WHERE id = ANY(${uuidList(mols)})
        UNION ALL
        SELECT 'contractor', id::text, name, NULLIF(btrim(inn), '')
          FROM customer_counterparties WHERE id = ANY(${uuidList(contractors)})`,
  );
  return new Map(found.map((r) => [`${r.kind}:${r.id}`, r]));
}

/**
 * Названия позиций как в выгрузке остатков 1С. Ищем во всех действующих загрузках, а не
 * только у отправителя: после первой передачи у нового держателя своей строки 1С нет.
 * Первыми — названия из остатков самого отправителя, затем свежие.
 */
async function loadOnecNames(ex: Executor, lines: readonly LineRow[]): Promise<(l: LineRow) => string[]> {
  const keys = [...new Set(lines.map((l) => l.name_key))];
  if (!keys.length) return () => [];
  const found = await rows<{ key: string; name: string; holder: string; as_of: string }>(
    ex,
    sql`SELECT x.key, x.name, x.holder, max(x.as_of)::text AS as_of
          FROM (SELECT ${nameKey('ui')} AS key, ui.onec_name AS name, u.as_of,
                       COALESCE('mol:' || u.mol_id, 'contractor:' || u.contractor_customer_id) AS holder
                  FROM warehouse_upload_items ui JOIN warehouse_uploads u ON u.id = ui.upload_id
                 WHERE ui.onec_name IS NOT NULL AND u.cancelled_at IS NULL) x
         WHERE x.key IN (SELECT jsonb_array_elements_text(${JSON.stringify(keys)}::text::jsonb))
         GROUP BY x.key, x.name, x.holder
         ORDER BY max(x.as_of) DESC, x.name`,
  );
  const byKey = new Map<string, typeof found>();
  for (const r of found) byKey.set(r.key, [...(byKey.get(r.key) ?? []), r]);
  return (l) => {
    const all = byKey.get(l.name_key) ?? [];
    const own = all.filter((r) => r.holder === l.from_holder);
    return [...new Set([...own, ...all].map((r) => r.name))];
  };
}

export type BuiltTransfer = { body: OnecTransferBody; hash: string };

/**
 * Тела и хеши проведённых перемещений в уже открытом снимке; не проведённых в ответе нет.
 * reference: false — без справочных полей вне хеша (поиску изменений они не нужны).
 */
export async function buildTransferBodies(
  ex: Executor,
  transferIds: readonly string[],
  opts: { reference: boolean } = { reference: true },
): Promise<Map<string, BuiltTransfer>> {
  const out = new Map<string, BuiltTransfer>();
  if (!transferIds.length) return out;
  const ids = uuidList(transferIds);
  const heads = await loadHeads(ex, ids);
  const lines = await loadLines(ex, ids);
  const skipped = opts.reference ? await loadSkipped(ex, ids) : [];
  const sites = await loadSites(ex, [...new Set(lines.flatMap((l) => [l.from_site_id, l.to_site_id]))]);
  const holders = await loadHolders(ex, [...new Set(lines.flatMap((l) => [l.from_holder, l.to_holder]))]);
  const onecNames = opts.reference ? await loadOnecNames(ex, lines) : () => [];

  const end = (siteId: string, holder: string): OnecTransferEnd => {
    const site = sites.get(siteId);
    const h = holders.get(holder);
    if (!site || !h) throw new Error(`onec transfer: нет стороны ${holder} на объекте ${siteId}`);
    return { site, holder: { kind: h.kind, id: h.id, name: h.name, inn: h.inn } };
  };
  const movements = new Map<string, Map<string, OnecTransferBody['movements'][number]>>();
  for (const l of lines) {
    const own = movements.get(l.transfer_id) ?? new Map();
    movements.set(l.transfer_id, own);
    // Движение определяют его номер и отправитель: получатель и объекты у них одни.
    const key = `${l.seq}:${l.from_holder}`;
    const move = own.get(key) ?? {
      key,
      from: end(l.from_site_id, l.from_holder),
      to: end(l.to_site_id, l.to_holder),
      lines: [] as OnecTransferLine[],
    };
    own.set(key, move);
    move.lines.push({
      id: l.item_id,
      lineNo: Number(l.line_no),
      itemKind: l.item_kind,
      name: l.name,
      onecNames: onecNames(l),
      unit: l.unit,
      okei: l.okei,
      qty: l.qty,
      qtyRequested: l.qty_requested,
      qtyShipped: l.qty_shipped,
      inventoryNumber: l.inventory_number,
      serialNumber: l.serial_number,
      purpose: l.purpose,
    });
  }
  for (const h of heads) {
    const body: OnecTransferBody = {
      id: h.id,
      displayId: Number(h.display_id),
      receivedAt: h.received_at,
      documentDate: h.document_date,
      sameSite: h.same_site,
      viaCentral: h.via_central,
      approved: h.approved,
      discrepancy: h.discrepancy,
      shippedAt: h.shipped_at,
      vehiclePlate: h.vehicle_plate,
      shipmentDisplayId: h.shipment_display_id === null ? null : Number(h.shipment_display_id),
      deliveryDisplayId: Number(h.delivery_display_id),
      movements: [...(movements.get(h.id)?.values() ?? [])],
      skippedLines: skipped
        .filter((s) => s.transfer_id === h.id)
        .map(({ name, unit, qty, reason }) => ({ name, unit, qty, reason })),
    };
    out.set(h.id, { body, hash: transferContentHash(body) });
  }
  return out;
}

// ─── Состояние выгрузки ─────────────────────────────────────────────────────

type ExportRow = {
  transfer_id: string;
  content_hash: string | null;
  hash_version: number | null;
  exported_at: string | null;
  served_hash: string | null;
  queue_reason: OnecQueueReason | null;
  last_error: string | null;
  last_error_at: string | null;
};

async function loadExportRows(ex: Executor, ids: readonly string[]): Promise<Map<string, ExportRow>> {
  const found = await rows<ExportRow>(
    ex,
    sql`SELECT transfer_id::text AS transfer_id, content_hash, hash_version, ${isoUtc('exported_at')} AS exported_at,
               served_hash, queue_reason, last_error, ${isoUtc('last_error_at')} AS last_error_at
          FROM transfer_onec_exports WHERE transfer_id = ANY(${uuidList(ids)})`,
  );
  return new Map(found.map((r) => [r.transfer_id, r]));
}

function exportStateOf(row: ExportRow | undefined, hash: string): OnecExportState {
  const base = {
    exportedAt: row?.exported_at ?? null,
    exportedHash: row?.content_hash ?? null,
    queueReason: row?.queue_reason ?? null,
    lastError: row?.last_error ?? null,
    lastErrorAt: row?.last_error_at ?? null,
  };
  if (!row || row.content_hash === null) return { state: 'not_exported', ...base };
  if (row.content_hash === 'deleted') return { state: 'deleted', ...base };
  const same = row.hash_version === TRANSFER_HASH_VERSION && row.content_hash === hash;
  return { state: same ? 'exported' : 'changed', ...base };
}

/**
 * Запомнить, какую версию 1С получила. До ответа: если записать не удалось, запрос
 * падает и 1С повторит его — иначе отмена этого перемещения до 1С не дошла бы.
 */
async function rememberServed(db: Db, items: readonly { id: string; displayId: number; hash: string }[]) {
  if (!items.length) return;
  await db.execute(sql`
    INSERT INTO transfer_onec_exports AS e (transfer_id, display_id, served_hash, served_at)
    SELECT v.id, v.display_id, v.hash, clock_timestamp()
      FROM jsonb_to_recordset(${JSON.stringify(
        items.map((i) => ({ id: i.id, display_id: i.displayId, hash: i.hash })),
      )}::text::jsonb) AS v(id uuid, display_id bigint, hash text)
     ORDER BY v.id
    ON CONFLICT (transfer_id) DO UPDATE
       SET served_hash = EXCLUDED.served_hash, served_at = EXCLUDED.served_at,
           display_id = EXCLUDED.display_id, updated_at = now()
     WHERE e.served_hash IS DISTINCT FROM EXCLUDED.served_hash`);
}

export type TransfersReadResult = {
  snapshotAt: string;
  items: OnecTransfer[];
  missing: { id: string; state: OnecTransferMissingState }[];
};

/** Перемещения по id; порядок ответа — порядок запроса. */
export async function readTransfers(db: Db, transferIds: readonly string[]): Promise<TransfersReadResult> {
  const unique = [...new Set(transferIds.map((id) => id.toLowerCase()))];
  const result = await readInSnapshot(db, async (tx, snapshotAt): Promise<TransfersReadResult> => {
    const built = await buildTransferBodies(tx, unique);
    const exported = await loadExportRows(tx, unique);
    const items = unique.flatMap((id): OnecTransfer[] => {
      const b = built.get(id);
      if (!b) return [];
      return [
        {
          ...b.body,
          contentHash: b.hash,
          hashVersion: TRANSFER_HASH_VERSION,
          export: exportStateOf(exported.get(id), b.hash),
        },
      ];
    });
    const absent = unique.filter((id) => !built.has(id));
    const known = absent.length
      ? await rows<{ id: string; received: boolean }>(
          tx,
          sql`SELECT t.id::text AS id, EXISTS (SELECT 1 FROM deliveries d WHERE ${MAIN_RECEIPT}) AS received
                FROM transfers t WHERE t.id = ANY(${uuidList(absent)})`,
        )
      : [];
    const byId = new Map(known.map((k) => [k.id, k]));
    const missing = absent.map((id) => {
      const e = exported.get(id);
      const t = byId.get(id);
      const state: OnecTransferMissingState =
        e && (e.content_hash !== null || e.served_hash !== null)
          ? 'deleted'
          : t
            ? t.received
              ? 'nothing_to_post'
              : 'not_received'
            : 'not_found';
      return { id, state };
    });
    return { snapshotAt, items, missing };
  });
  await rememberServed(
    db,
    result.items.map((i) => ({ id: i.id, displayId: i.displayId, hash: i.contentHash })),
  );
  return result;
}

/** id перемещения по номеру; null — такого нет. */
export async function transferIdByDisplayId(ex: Executor, displayId: number): Promise<string | null> {
  const [r] = await rows<{ id: string }>(
    ex,
    sql`SELECT id::text AS id FROM transfers WHERE display_id = ${displayId} LIMIT 1`,
  );
  return r?.id ?? null;
}
