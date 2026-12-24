// Склады: «книга движений» держателей (план temp/warehouse/plan-2026-12-17.md, «Модель
// расчёта»). Один SQL с CTE на экран — без N+1 и без материализованных остатков: объём
// книги маленький (только после начала учёта и только приёмки с получателем).
//
// Записи книги (момент — граница учёта, см. entriesSql):
//   upload       — строка загрузки остатков держателю, момент as_of;
//   receipt      — строка приёмки, получатель строки по правилу «Разных получателей»
//                  (effectiveDocumentRecipient): получатель и признак — независимо;
//   transfer_in  — принятое по заявке, момент подтверждения приёмки;
//   transfer_out — то же количество у отправителя (в пути груз числится на нём);
//   storage      — подрядчик сдал своё на Центральный склад или забрал: «числится» то же
//                  (qty = 0), меняется часть «на хранении» (stored).
// Кто кому и из какой части — из движений перемещения (transfers/movements.ts): «через
// склад» даёт четыре записи с одной датой, выдача со склада — держатель каждой строки.
// Остаток держателя на момент B = записи с моментом ≥ его опорной точки и < B, где
// опорная точка — последняя неотменённая загрузка с as_of < B (её строки входят), иначе
// начало учёта. Загрузка заменяет держателя целиком.

import { sql, type SQL } from 'drizzle-orm';
import type {
  DeliveryPurpose,
  MaterialType,
  WarehouseEntry,
  WarehouseEntryKind,
  WarehouseHistorySort,
  WarehouseHolder,
  WarehouseHolderAccounts,
  WarehouseHolderRow,
  WarehouseOnly,
  WarehousePosition,
  WarehousePositionSort,
  WarehouseTransit,
  WarehouseTypeFilter,
} from '@matcheck/contracts';
import {
  DELIVERY_PURPOSE_LABELS,
  MATERIAL_TYPE_LABELS,
  MATERIAL_TYPES,
  WAREHOUSE_TYPE_FILTERS,
  WarehouseEntryKindSchema,
} from '@matcheck/contracts';
import { expenseNameSql } from '../expenses/line-expense-sql.js';
import { movementsLateral, recipientSql, senderSql } from '../transfers/movements.js';
import type { DbOrTx } from '../transfers/service.js';
import { holderRef, parseHolder, positionKeyOf, positionKeySql, type HolderRef } from './key.js';
import { accountsOfType, TYPED_ACCOUNTS, typesOfAccounts } from './material-type.js';

type Exec = Pick<DbOrTx, 'execute'>;

async function rows<T>(ex: Exec, q: SQL): Promise<T[]> {
  return (await ex.execute(q)) as unknown as T[];
}

const uuidArr = (ids: string[]) => sql`${sql.param(ids)}::uuid[]`;
/** Дата параметром «сырого» sql — строкой: drizzle подменяет сериализатор Date у клиента. */
const ts = (d: Date) => sql`${d.toISOString()}::timestamptz`;

export type LedgerFilter = {
  /** Начало учёта (момент). */
  start: Date;
  /** Верхняя граница записей (исключая). */
  end: Date;
  /** Только этот держатель (фильтр внутри CTE, а не после агрегации). */
  holder?: HolderRef;
  /** Для держателя-подрядчика: его операционные контрагенты (по ИНН). */
  holderOpIds?: string[];
  /** Ограничение объектов (наблюдатель и/или фильтр). null — все. */
  siteIds?: string[] | null;
  /** Только эти ключи позиций (путь материала). */
  keys?: string[];
  /** Только эти держатели (путь материала). */
  holders?: string[];
};

/** «Чей получатель» строки приёмки и пушдаун фильтра держателя в приёмки. */
function receiptHolderFilter(f: LedgerFilter): SQL {
  const h = f.holder;
  if (!h) {
    return sql`(d.recipient_mol_id IS NOT NULL OR d.contractor_id IS NOT NULL OR d.recipients_per_document)`;
  }
  if (h.kind === 'mol') return sql`(d.recipient_mol_id = ${h.id} OR d.recipients_per_document)`;
  if (h.kind === 'contractor_op') return sql`(d.contractor_id = ${h.id} OR d.recipients_per_document)`;
  const ops = f.holderOpIds ?? [];
  if (!ops.length) return sql`d.recipients_per_document`;
  return sql`(d.contractor_id = ANY(${uuidArr(ops)}) OR d.recipients_per_document)`;
}

/** Объекты для пометок по заявкам (в пути, недовезено, в заявках): объект отправителя. */
function fromSiteFilter(f: LedgerFilter): SQL {
  return f.siteIds ? sql`t.from_site_id = ANY(${uuidArr(f.siteIds)})` : sql`true`;
}

/**
 * Заявки, где держатель участвует: стороной, МОЛ склада или владельцем строки. Отбор
 * широкий — точный держатель проверяется по записи (entryFilter) или соединением.
 */
function transferHolderFilter(f: LedgerFilter): SQL {
  const h = f.holder;
  if (!h) return sql`true`;
  const line = (col: string) => sql`EXISTS (SELECT 1 FROM transfer_items hi
      WHERE hi.transfer_id = t.id AND hi.${sql.raw(col)} = ${h.id})`;
  if (h.kind === 'mol') {
    return sql`(t.from_mol_id = ${h.id} OR t.to_mol_id = ${h.id} OR t.via_mol_id = ${h.id}
      OR ${line('holder_mol_id')})`;
  }
  if (h.kind === 'contractor') {
    return sql`(t.contractor_customer_id = ${h.id} OR t.from_contractor_id = ${h.id}
      OR t.to_contractor_id = ${h.id} OR ${line('holder_contractor_id')})`;
  }
  return sql`false`;
}

function uploadHolderFilter(f: LedgerFilter): SQL {
  const h = f.holder;
  if (!h) return sql`true`;
  if (h.kind === 'mol') return sql`u.mol_id = ${h.id}`;
  if (h.kind === 'contractor') return sql`u.contractor_customer_id = ${h.id}`;
  return sql`false`;
}

/** Итоговые фильтры по записи книги: держатель, объекты, ключи. */
function entryFilter(f: LedgerFilter, alias = 'e'): SQL {
  const parts: SQL[] = [sql`true`];
  const col = (c: string) => sql.raw(`${alias}.${c}`);
  if (f.holder) parts.push(sql`${col('holder')} = ${holderRef(f.holder)}`);
  if (f.holders) parts.push(sql`${col('holder')} = ANY(${sql.param(f.holders)}::text[])`);
  if (f.siteIds) parts.push(sql`${col('site_id')} = ANY(${uuidArr(f.siteIds)})`);
  if (f.keys) parts.push(sql`${col('key')} = ANY(${sql.param(f.keys)}::text[])`);
  return sql.join(parts, sql` AND `);
}

const TRANSFER_KEY = sql`COALESCE(ti.source_key, ${positionKeyOf('ti')})`;

/**
 * Строка приёмки — услуга доставки, перевозки, погрузки или разгрузки: материалом не
 * является и ни за кем не числится (решение владельца 23.12.2026). Отсекается здесь, в
 * приходе книги, — тогда список, подбор для заявки, история и проверка остатка считают
 * одинаково. В самой приёмке и УПД строка остаётся.
 */
const IS_SERVICE = expenseNameSql(sql`di.name_raw`, ['delivery', 'loading']);

/**
 * CTE книги: uploads_h (заголовки загрузок — для опорных точек) и entries (записи).
 * Возвращает фрагмент «uploads_h AS (…), entries AS (…)» без WITH.
 */
export function ledgerCtes(f: LedgerFilter): SQL {
  const purposeExpr = sql`(CASE WHEN ds.own_purpose THEN ds.purpose ELSE d.purpose END)`;
  return sql`
    uploads_h AS (
      SELECT u.id AS upload_id,
             CASE WHEN u.mol_id IS NOT NULL THEN 'mol:' || u.mol_id
                  ELSE 'contractor:' || u.contractor_customer_id END AS holder,
             u.as_of AS at, u.created_at
        FROM warehouse_uploads u
       WHERE u.cancelled_at IS NULL AND u.as_of >= ${ts(f.start)} AND u.as_of < ${ts(f.end)}
         AND ${uploadHolderFilter(f)}
    ),
    rec_lines AS (
      SELECT di.id AS line_id, d.id AS delivery_id, d.display_id AS delivery_display_id,
             d.site_id, d.arrived_at AS at,
             CASE WHEN ds.own_recipient THEN ds.recipient_mol_id ELSE d.recipient_mol_id END AS mol_id,
             CASE WHEN ds.own_recipient THEN ds.contractor_id ELSE d.contractor_id END AS con_id,
             ${purposeExpr} AS purpose,
             di.item_kind::text AS item_kind, di.inventory_number, di.serial_number,
             di.name_raw, di.unit,
             COALESCE(di.qty_actual, di.qty_planned) AS qty,
             ${positionKeyOf('di', { purpose: purposeExpr })} AS key
        FROM deliveries d
        JOIN statuses st ON st.id = d.status_id
        JOIN delivery_items di ON di.delivery_id = d.id
        LEFT JOIN delivery_sources ds
          ON ds.delivery_id = d.id AND ds.source_document_id = di.source_document_id
       WHERE st.entity_type = 'delivery' AND st.code IN ('filled', 'confirmed_mol')
         AND d.pending_deletion_at IS NULL AND NOT d.transfer_duplicate
         AND d.transfer_id IS NULL AND d.source_shipment_id IS NULL
         AND d.arrived_at >= ${ts(f.start)} AND d.arrived_at < ${ts(f.end)}
         AND ${receiptHolderFilter(f)}
         AND COALESCE(di.qty_actual, di.qty_planned) IS NOT NULL
         AND ${IS_SERVICE} IS NOT TRUE
    ),
    con_map AS (
      -- Операционный подрядчик → справочник по нормализованному ИНН. Совпадение должно
      -- быть единственным: иначе держатель — сам операционный контрагент (приход по
      -- строке не задваивается при одинаковых ИНН в справочнике).
      SELECT c.id AS op_id, min(cc.id::text) AS cc_id, count(cc.id) AS n
        FROM (SELECT DISTINCT con_id FROM rec_lines WHERE con_id IS NOT NULL) x
        JOIN counterparties c ON c.id = x.con_id
        LEFT JOIN customer_counterparties cc
          ON regexp_replace(coalesce(c.inn, ''), '[^0-9]', '', 'g') !~ '^0*$'
         AND regexp_replace(coalesce(cc.inn, ''), '[^0-9]', '', 'g')
           = regexp_replace(coalesce(c.inn, ''), '[^0-9]', '', 'g')
       GROUP BY c.id
    ),
    tr_lines AS (
      SELECT t.id AS transfer_id, t.display_id AS transfer_display_id, t.via_central,
             m.kind AS move_kind, m.from_holder, m.from_site_id, m.from_stored,
             m.to_holder, m.to_site_id, m.to_stored,
             d.id AS delivery_id, d.display_id AS delivery_display_id,
             COALESCE(d.confirmed_by_mol_at, d.arrived_at) AS at,
             ti.item_kind::text AS item_kind, ti.inventory_number, ti.serial_number,
             ti.name_raw, ti.unit, ti.purpose,
             ${TRANSFER_KEY} AS key, NULLIF(array_to_string(ti.type_codes, ','), '') AS types,
             di.qty_actual AS qty
        FROM deliveries d
        JOIN statuses st ON st.id = d.status_id
        JOIN transfers t ON t.id = d.transfer_id
        JOIN delivery_items di ON di.delivery_id = d.id
        JOIN transfer_items ti ON ti.id = di.transfer_item_id AND ti.transfer_id = t.id
        JOIN ${movementsLateral()} ON true
       WHERE st.entity_type = 'delivery' AND st.code = 'confirmed_mol'
         AND d.pending_deletion_at IS NULL AND NOT d.transfer_duplicate
         AND di.qty_actual IS NOT NULL
         AND COALESCE(d.confirmed_by_mol_at, d.arrived_at) >= ${ts(f.start)}
         AND COALESCE(d.confirmed_by_mol_at, d.arrived_at) < ${ts(f.end)}
         AND ${transferHolderFilter(f)}
    ),
    entries_all AS (
      SELECT h.holder, ui.site_id, ${positionKeyOf('ui')} AS key, ui.name_raw AS name, ui.unit,
             ui.item_kind::text AS item_kind, ui.inventory_number, ui.purpose,
             ui.qty, h.at, 'upload'::text AS kind, h.upload_id,
             NULL::uuid AS delivery_id, NULL::bigint AS delivery_display_id,
             NULL::uuid AS transfer_id, NULL::bigint AS transfer_display_id,
             NULL::text AS counter_holder, NULL::uuid AS counter_site_id, ui.account_code,
             0::numeric AS stored, NULL::text AS types, false AS via_central, ui.serial_number
        FROM uploads_h h JOIN warehouse_upload_items ui ON ui.upload_id = h.upload_id
      UNION ALL
      SELECT CASE WHEN r.mol_id IS NOT NULL THEN 'mol:' || r.mol_id
                  WHEN m.n = 1 THEN 'contractor:' || m.cc_id
                  ELSE 'contractor_op:' || r.con_id END,
             r.site_id, r.key, r.name_raw, r.unit, r.item_kind, r.inventory_number, r.purpose,
             r.qty, r.at, 'receipt', NULL, r.delivery_id, r.delivery_display_id, NULL, NULL, NULL, NULL, NULL,
             0, NULL, false, r.serial_number
        FROM rec_lines r LEFT JOIN con_map m ON m.op_id = r.con_id
       WHERE r.mol_id IS NOT NULL OR r.con_id IS NOT NULL
      UNION ALL
      SELECT x.to_holder, x.to_site_id, x.key, x.name_raw, x.unit, x.item_kind, x.inventory_number,
             x.purpose, x.qty, x.at, 'transfer_in', NULL, x.delivery_id, x.delivery_display_id,
             x.transfer_id, x.transfer_display_id, x.from_holder, x.from_site_id, NULL,
             CASE WHEN x.to_stored THEN x.qty ELSE 0 END, x.types, x.via_central, x.serial_number
        FROM tr_lines x
       WHERE x.move_kind = 'move' AND x.to_holder IS NOT NULL
      UNION ALL
      SELECT x.from_holder, x.from_site_id, x.key, x.name_raw, x.unit, x.item_kind, x.inventory_number,
             x.purpose, -x.qty, x.at, 'transfer_out', NULL, x.delivery_id, x.delivery_display_id,
             x.transfer_id, x.transfer_display_id, x.to_holder, x.to_site_id, NULL,
             CASE WHEN x.from_stored THEN -x.qty ELSE 0 END, NULL, x.via_central, x.serial_number
        FROM tr_lines x
       WHERE x.move_kind = 'move' AND x.from_holder IS NOT NULL
      UNION ALL
      SELECT x.to_holder, x.to_site_id, x.key, x.name_raw, x.unit, x.item_kind, x.inventory_number,
             x.purpose, 0, x.at, 'storage', NULL, x.delivery_id, x.delivery_display_id,
             x.transfer_id, x.transfer_display_id, NULL, NULL, NULL,
             CASE WHEN x.to_stored THEN x.qty ELSE 0 END - CASE WHEN x.from_stored THEN x.qty ELSE 0 END,
             NULL, x.via_central, x.serial_number
        FROM tr_lines x
       WHERE x.move_kind = 'storage'
    ),
    entries AS (SELECT * FROM entries_all e WHERE ${entryFilter(f)})`;
}

/** Опорные точки держателей на момент B (исключая): последняя загрузка с as_of < B. */
function anchorsCte(name: string, boundary: Date): SQL {
  return sql`${sql.raw(name)} AS (
    SELECT DISTINCT ON (holder) holder, upload_id, at
      FROM uploads_h WHERE at < ${ts(boundary)}
     ORDER BY holder, at DESC, created_at DESC
  )`;
}

/** Остаток на момент B по (держатель, объект, ключ). */
function balanceCte(name: string, anchors: string, start: Date, boundary: Date): SQL {
  const a = sql.raw(anchors);
  return sql`${sql.raw(name)} AS (
    SELECT e.holder, e.site_id, e.key, sum(e.qty) AS qty
      FROM entries e LEFT JOIN ${a} a ON a.holder = e.holder
     WHERE e.at < ${ts(boundary)}
       AND CASE WHEN e.kind = 'upload' THEN e.upload_id = a.upload_id
                ELSE e.at >= COALESCE(a.at, ${ts(start)}) END
     GROUP BY e.holder, e.site_id, e.key
  )`;
}

/**
 * «На хранении» на момент B по (держатель, объект, ключ) — только там, где хранение
 * двигалось. Загрузка остатков ограничивает накопленное: на её момент хранение не больше
 * загруженного, дальше — движения. Цепочка «min, потом сложение» раскрывается в минимум
 * по загрузкам: min(всего, загружено_i + движения после i).
 */
export function storedCtes(boundary: Date): SQL {
  const b = ts(boundary);
  // Один проход с окном, без подзапросов на каждую позицию: их оценка стоимости включала
  // JIT, и он один занимал две секунды.
  return sql`stored_moves AS (
    SELECT holder, site_id, key, at, stored FROM entries WHERE stored <> 0 AND at < ${b}
  ),
  stored_uploads AS (
    SELECT DISTINCT ON (uh.holder, uh.at) uh.holder, uh.upload_id, uh.at FROM uploads_h uh
     WHERE uh.at < ${b} AND uh.holder IN (SELECT holder FROM stored_moves)
     ORDER BY uh.holder, uh.at, uh.created_at DESC
  ),
  stored_events AS (
    SELECT holder, site_id, key, at, sum(moved) AS moved, sum(loaded) AS loaded,
           bool_or(is_move) AS is_move, bool_or(is_load) AS is_load
      FROM (
        SELECT holder, site_id, key, at, stored AS moved, 0::numeric AS loaded, true AS is_move, false AS is_load
          FROM stored_moves
        UNION ALL
        -- Позиции в загрузке нет — загружено 0.
        SELECT k.holder, k.site_id, k.key, u.at, 0, 0, false, true
          FROM (SELECT DISTINCT holder, site_id, key FROM stored_moves) k
          JOIN stored_uploads u ON u.holder = k.holder
        UNION ALL
        SELECT ue.holder, ue.site_id, ue.key, ue.at, 0, ue.qty, false, true
          FROM entries ue
         WHERE ue.kind = 'upload' AND ue.upload_id IN (SELECT upload_id FROM stored_uploads)
      ) x
     GROUP BY holder, site_id, key, at
  ),
  -- MATERIALIZED: при единственной ссылке (режим периода) PostgreSQL раскрыл бы расчёт в
  -- подзапрос и повторял его на каждую строку страницы (8 мс на строку).
  stored_bal AS MATERIALIZED (
    SELECT holder, site_id, key,
           LEAST(sum(moved), min(loaded + since) FILTER (WHERE is_load)) AS stored
      FROM (SELECT e.*, sum(e.moved) OVER (PARTITION BY e.holder, e.site_id, e.key ORDER BY e.at DESC) AS since
              FROM stored_events e) e
     GROUP BY holder, site_id, key
    HAVING bool_or(is_move)
  )`;
}

// ─── Держатели: имена ───────────────────────────────────────────────────────

type HolderNameRow = { holder: string; name: string | null; flag: string | null };

/** Имена держателей: МОЛ, подрядчик справочника, операционный подрядчик. */
export async function loadHolderNames(ex: Exec, holders: string[]): Promise<Map<string, WarehouseHolder>> {
  const out = new Map<string, WarehouseHolder>();
  const parsed = holders.map(parseHolder).filter((h): h is HolderRef => h !== null);
  const ids = (k: HolderRef['kind']) => parsed.filter((h) => h.kind === k).map((h) => h.id);
  const mol = ids('mol');
  const con = ids('contractor');
  const op = ids('contractor_op');
  const parts: SQL[] = [];
  if (mol.length) {
    parts.push(sql`SELECT 'mol:' || id AS holder, full_name AS name, NULL::text AS flag
      FROM responsible_persons WHERE id = ANY(${uuidArr(mol)})`);
  }
  if (con.length) {
    parts.push(sql`SELECT 'contractor:' || id AS holder, name, NULL::text AS flag
      FROM customer_counterparties WHERE id = ANY(${uuidArr(con)})`);
  }
  if (op.length) {
    // Подрядчик без однозначного сопоставления: «неоднозначный ИНН», если в справочнике
    // несколько совпадений, иначе «нет в справочнике».
    parts.push(sql`SELECT 'contractor_op:' || c.id AS holder, c.name AS name,
        CASE WHEN (SELECT count(*) FROM customer_counterparties cc
                    WHERE regexp_replace(coalesce(c.inn, ''), '[^0-9]', '', 'g') !~ '^0*$'
                      AND regexp_replace(coalesce(cc.inn, ''), '[^0-9]', '', 'g')
                        = regexp_replace(coalesce(c.inn, ''), '[^0-9]', '', 'g')) > 1
             THEN 'ambiguous_inn' ELSE 'not_in_directory' END AS flag
      FROM counterparties c WHERE c.id = ANY(${uuidArr(op)})`);
  }
  if (parts.length) {
    const found = await rows<HolderNameRow>(ex, sql.join(parts, sql` UNION ALL `));
    for (const r of found) {
      const h = parseHolder(r.holder)!;
      out.set(r.holder, {
        holder: r.holder,
        kind: h.kind,
        id: h.id,
        name: r.name ?? '—',
        flag: (r.flag as WarehouseHolder['flag']) ?? null,
      });
    }
  }
  for (const h of parsed) {
    const ref = holderRef(h);
    if (!out.has(ref)) out.set(ref, { holder: ref, kind: h.kind, id: h.id, name: '—', flag: null });
  }
  return out;
}

// ─── Позиции ────────────────────────────────────────────────────────────────

export type PositionsParams = LedgerFilter & {
  /** Начало периода; не задано — режим «на дату» (end). */
  from?: Date;
  /** Сегодняшний срез: считать «В заявках» и «Доступно». */
  current: boolean;
  holderKind?: 'mol' | 'contractor';
  q?: string;
  purpose?: DeliveryPurpose;
  /** Прежний «только ОС» — то же, что type: 'asset'. */
  assetsOnly?: boolean;
  type?: WarehouseTypeFilter;
  includeZero?: boolean;
  units?: string[];
  /** Условия по количеству. Неприменимые к режиму (нет такого столбца) не действуют. */
  only?: WarehouseOnly[];
  sort?: WarehousePositionSort;
  order?: SortOrder;
  limit: number;
  offset: number;
};

export type SortOrder = 'asc' | 'desc';

type PositionRow = {
  holder: string;
  site_id: string;
  site_code: string;
  site_name: string;
  key: string;
  name: string;
  unit: string;
  item_kind: 'material' | 'asset';
  accounts: string[] | null;
  /** Типы, приехавшие с перемещениями, — кодами через запятую. */
  types: string | null;
  inventory_number: string | null;
  purpose: DeliveryPurpose | null;
  qty: string;
  opening: string | null;
  received: string | null;
  transfer_in: string | null;
  transfer_out: string | null;
  transit: WarehouseTransitRaw[] | null;
  shortages: { transferId: string; displayId: number; qty: string }[] | null;
  reserved: string | null;
  reserved_stored: string | null;
  stored: string | null;
};

type WarehouseTransitRaw = Omit<WarehouseTransit, 'counterSite' | 'qty'> & {
  qty: number | string;
  stored: boolean;
  counterSiteId: string;
  counterSiteCode: string;
  counterSiteName: string;
};

/** «0.5000» → «0.5», «-0» → «0». */
export function qtyText(v: unknown): string {
  if (v === null || v === undefined) return '0';
  const s = String(v);
  if (!s.includes('.')) return s === '-0' ? '0' : s;
  const t = s.replace(/0+$/, '').replace(/\.$/, '');
  return t === '-0' || t === '' ? '0' : t;
}

const SENDER = senderSql();
const RECIPIENT = recipientSql();

/**
 * В пути на момент end: отгружено, не принято, не отменено. Весь груз — на исходном
 * отправителе строки (у «через склад» оба движения проводятся разом при приёмке).
 */
function transitCte(f: LedgerFilter, name = 'transit'): SQL {
  return sql`${sql.raw(name)} AS (
    SELECT ${SENDER.holder} AS holder, t.from_site_id AS site_id, ${TRANSFER_KEY} AS key,
           ${SENDER.stored} AS stored, ${RECIPIENT.holder} AS to_holder,
           t.id AS transfer_id, t.display_id, t.to_site_id,
           sum(si.qty_actual) AS qty, min(s.shipped_at) AS shipped_at,
           bool_or(d.arrived_at IS NOT NULL AND d.arrived_at < ${ts(f.end)}) AS arrived
      FROM transfers t
      JOIN shipments s ON s.transfer_id = t.id AND NOT s.transfer_duplicate AND s.pending_deletion_at IS NULL
      JOIN statuses ss ON ss.id = s.status_id AND ss.entity_type = 'shipment' AND ss.code IN ('shipped', 'confirmed_mol')
      JOIN shipment_items si ON si.shipment_id = s.id AND si.qty_actual IS NOT NULL
      JOIN transfer_items ti ON ti.id = si.transfer_item_id AND ti.transfer_id = t.id
      LEFT JOIN deliveries d ON d.transfer_id = t.id AND NOT d.transfer_duplicate AND d.pending_deletion_at IS NULL
      LEFT JOIN statuses ds ON ds.id = d.status_id
     WHERE s.shipped_at < ${ts(f.end)}
       AND NOT (ds.code IS NOT DISTINCT FROM 'confirmed_mol'
                AND COALESCE(d.confirmed_by_mol_at, d.arrived_at) < ${ts(f.end)})
       AND (t.cancelled_at IS NULL OR t.cancelled_at >= ${ts(f.end)})
       AND (t.rejected_at IS NULL OR t.rejected_at >= ${ts(f.end)})
       AND ${transferHolderFilter(f)} AND ${fromSiteFilter(f)}
     GROUP BY 1, 2, 3, 4, 5, t.id, t.display_id, t.to_site_id
  )`;
}

/** Недовезено к моменту end: отгружено по строке больше, чем принято. */
function shortageCte(f: LedgerFilter): SQL {
  return sql`shortage AS (
    SELECT ${SENDER.holder} AS holder,
           t.from_site_id AS site_id, ${TRANSFER_KEY} AS key, t.id AS transfer_id, t.display_id,
           sum(sh.q) - sum(COALESCE(rc.q, 0)) AS qty
      FROM transfers t
      JOIN transfer_items ti ON ti.transfer_id = t.id
      JOIN deliveries d ON d.transfer_id = t.id AND NOT d.transfer_duplicate AND d.pending_deletion_at IS NULL
      JOIN statuses ds ON ds.id = d.status_id AND ds.code = 'confirmed_mol'
      JOIN LATERAL (
        SELECT sum(si.qty_actual) AS q FROM shipments s
          JOIN shipment_items si ON si.shipment_id = s.id
         WHERE s.transfer_id = t.id AND NOT s.transfer_duplicate AND s.pending_deletion_at IS NULL
           AND si.transfer_item_id = ti.id
      ) sh ON sh.q IS NOT NULL
      LEFT JOIN LATERAL (
        SELECT sum(di.qty_actual) AS q FROM delivery_items di
         WHERE di.delivery_id = d.id AND di.transfer_item_id = ti.id
      ) rc ON true
     WHERE COALESCE(d.confirmed_by_mol_at, d.arrived_at) >= ${ts(f.start)}
       AND COALESCE(d.confirmed_by_mol_at, d.arrived_at) < ${ts(f.end)}
       AND ${transferHolderFilter(f)} AND ${fromSiteFilter(f)}
     GROUP BY 1, 2, 3, t.id, t.display_id
    HAVING sum(sh.q) - sum(COALESCE(rc.q, 0)) > 0
  )`;
}

/**
 * Только на сегодня: позиции заявок без отгрузки и приёмки (согласуются или согласованы).
 * exceptTransferId — заявка, которую сейчас проверяют: свой резерв ей не мешает.
 */
function reservedCte(f: LedgerFilter, exceptTransferId?: string): SQL {
  return sql`reserved AS (
    SELECT ${SENDER.holder} AS holder, t.from_site_id AS site_id, ${TRANSFER_KEY} AS key,
           sum(ti.qty) AS qty, COALESCE(sum(ti.qty) FILTER (WHERE ${SENDER.stored}), 0) AS stored
      FROM transfers t
      JOIN transfer_items ti ON ti.transfer_id = t.id
     WHERE t.state IN ('requested', 'approved')
       ${exceptTransferId ? sql`AND t.id <> ${exceptTransferId}` : sql``}
       AND ${transferHolderFilter(f)} AND ${fromSiteFilter(f)}
     GROUP BY 1, 2, 3
  )`;
}

const textArr = (list: readonly string[]) => sql`${sql.param([...list])}::text[]`;

/** Условие фильтра «Тип» (k — pos). ОС и материалы — по виду, не по типу. */
function typeCond(type: WarehouseTypeFilter): SQL {
  if (type === 'asset' || type === 'material') return sql`k.item_kind = ${type}`;
  if (type === 'none') return sql`(k.accounts IS NULL AND k.types IS NULL)`;
  return sql`(k.accounts && ${textArr(accountsOfType(type))}
    OR string_to_array(k.types, ',') && ${textArr([type])})`;
}

export type TypeCount = { type: WarehouseTypeFilter; positions: number };

/** Нулевые счётчики «Типа» — учёт не начат. */
export const NO_TYPE_COUNTS: TypeCount[] = WAREHOUSE_TYPE_FILTERS.map((type) => ({ type, positions: 0 }));

export type UnitCount = { unit: string; positions: number };
export type SiteTotal = { siteId: string; positions: number };

// ─── Сортировка и условия по количеству ─────────────────────────────────────
//
// Пометки (в заявках, занято) и имена держателей для сортировки нужны у ВСЕХ строк, а не
// у страницы. Соединять их с позициями по ключу нельзя (вложенные циклы), подзапрос на
// каждую строку — тоже. Поэтому они собраны в один объект jsonb «ключ → значение»: поиск
// по нему почти бесплатный и от плана запроса не зависит.

const POSITION_ID = sql`(k.holder || '|' || k.site_id || '|' || k.key)`;
const RESERVED = sql`COALESCE(((SELECT m FROM reserved_map) ->> ${POSITION_ID})::numeric, 0)`;
/** «Доступно к перемещению» — то же, что free.available в toPosition. */
const AVAILABLE = sql`(k.qty - COALESCE(((SELECT m FROM busy_map) ->> ${POSITION_ID})::numeric, 0))`;
/** Поправка при загрузке — то же, что correction в toPosition. */
const CORRECTION = sql`(k.qty - k.opening - k.received - k.transfer_in + k.transfer_out)`;

const RESERVED_MAP = sql`reserved_map AS (
    SELECT jsonb_object_agg(holder || '|' || site_id || '|' || key, qty) AS m FROM reserved
  )`;
/** Занято из «числится»: на хранении, в пути и в заявках (часть с хранения — один раз). */
const BUSY_MAP = sql`busy_map AS (
    SELECT jsonb_object_agg(id, busy) AS m
      FROM (SELECT holder || '|' || site_id || '|' || key AS id, sum(q) AS busy
              FROM (SELECT holder, site_id, key, stored AS q FROM stored_bal
                    UNION ALL
                    SELECT holder, site_id, key, CASE WHEN stored THEN 0 ELSE qty END FROM transit
                    UNION ALL
                    SELECT holder, site_id, key, qty - stored FROM reserved) x
             GROUP BY 1) y
  )`;
const HOLDER_NAMES = sql`holder_names AS (
    SELECT jsonb_object_agg(h.holder, lower(COALESCE(rp.full_name, cc.name, c.name))) AS m
      FROM (SELECT DISTINCT holder, split_part(holder, ':', 1) AS kind, split_part(holder, ':', 2)::uuid AS id
              FROM pos) h
      LEFT JOIN responsible_persons rp ON h.kind = 'mol' AND rp.id = h.id
      LEFT JOIN customer_counterparties cc ON h.kind = 'contractor' AND cc.id = h.id
      LEFT JOIN counterparties c ON h.kind = 'contractor_op' AND c.id = h.id
  )`;

/** Место значения в списке, упорядоченном по подписям на экране; пустые — NULL (внизу). */
function labelRank<T extends string>(labels: Record<T, string>, codes: readonly T[], cond: (code: T) => SQL): SQL {
  const byLabel = [...codes].sort((a, b) => labels[a].localeCompare(labels[b], 'ru'));
  // Позиция с двумя типами стоит по первому показанному — в порядке codes.
  return sql`CASE ${sql.join(
    codes.map((c) => sql`WHEN ${cond(c)} THEN ${sql.raw(String(byLabel.indexOf(c)))}`),
    sql` `,
  )} END`;
}

/** Выражение столбца; undefined — в этом режиме такого столбца нет. */
function sortExpr(sort: WarehousePositionSort, p: PositionsParams): SQL | undefined {
  const period = p.from !== undefined;
  switch (sort) {
    case 'name':
      return sql`lower(k.name)`;
    case 'type':
      return labelRank(MATERIAL_TYPE_LABELS, MATERIAL_TYPES, typeCond);
    case 'unit':
      return sql`NULLIF(lower(k.unit), '')`;
    case 'purpose':
      return labelRank(
        DELIVERY_PURPOSE_LABELS,
        Object.keys(DELIVERY_PURPOSE_LABELS) as DeliveryPurpose[],
        (c) => sql`k.purpose = ${c}`,
      );
    case 'holder':
      return sql`(SELECT m FROM holder_names) ->> k.holder`;
    case 'site':
      return sql`s.code`;
    case 'qty':
      return sql`k.qty`;
    // Ноль на экране — прочерк, поэтому внизу.
    case 'reserved':
      return p.current ? sql`NULLIF(${RESERVED}, 0)` : undefined;
    case 'available':
      return p.current ? AVAILABLE : undefined;
    case 'opening':
      return period ? sql`k.opening` : undefined;
    case 'received':
      return period ? sql`k.received` : undefined;
    case 'transferIn':
      return period ? sql`k.transfer_in` : undefined;
    case 'transferOut':
      return period ? sql`k.transfer_out` : undefined;
    case 'correction':
      return period ? sql`NULLIF(${CORRECTION}, 0)` : undefined;
  }
}

/** Условия по количеству: знак остатка — «или», остальные — «и». */
function onlyConds(only: readonly WarehouseOnly[], p: PositionsParams): SQL[] {
  const has = (o: WarehouseOnly) => only.includes(o);
  const out: SQL[] = [];
  if (has('positive') && has('negative')) out.push(sql`k.qty <> 0`);
  else if (has('positive')) out.push(sql`k.qty > 0`);
  else if (has('negative')) out.push(sql`k.qty < 0`);
  if (p.current) {
    if (has('reserved')) out.push(sql`${RESERVED} > 0`);
    if (has('available')) out.push(sql`${AVAILABLE} > 0`);
  }
  if (p.from !== undefined) {
    if (has('received')) out.push(sql`k.received <> 0`);
    if (has('transferIn')) out.push(sql`k.transfer_in <> 0`);
    if (has('transferOut')) out.push(sql`k.transfer_out <> 0`);
    if (has('correction')) out.push(sql`${CORRECTION} <> 0`);
  }
  return out;
}

export async function loadPositions(
  ex: Exec,
  p: PositionsParams,
): Promise<{
  items: WarehousePosition[];
  total: number;
  sites: SitePositions[];
  typeCounts: TypeCount[];
  unitCounts: UnitCount[];
  siteTotals: SiteTotal[];
}> {
  const period = p.from !== undefined;
  // Запись входит в остаток на момент B: строка действующей загрузки или движение после неё.
  const inBalance = (anchor: string, boundary: Date) => {
    const a = sql.raw(anchor);
    return sql`(e.at < ${ts(boundary)} AND CASE WHEN e.kind = 'upload' THEN e.upload_id = ${a}.upload_id
                ELSE e.at >= COALESCE(${a}.at, ${ts(p.start)}) END)`;
  };
  const inEnd = inBalance('ae', p.end);
  const ctes: SQL[] = [ledgerCtes(p), anchorsCte('anchors_end', p.end)];
  if (period) ctes.push(anchorsCte('anchors_from', p.from!));
  // Остатки, обороты, описание и типы позиции — одним проходом по книге. Отдельными CTE с
  // соединением по (держатель, объект, ключ) нельзя: на 25 тыс. позиций планировщик не знает
  // размера CTE и выбирает вложенные циклы (до 46 с вместо 0,4 с).
  const inFrom = period ? inBalance('af', p.from!) : sql`false`;
  const inTurnover = period ? sql`(e.kind <> 'upload' AND e.at >= ${ts(p.from!)})` : sql`false`;
  ctes.push(sql`pos AS (
    SELECT e.holder, e.site_id, e.key,
           (array_agg(e.name ORDER BY e.at DESC))[1] AS name,
           (array_agg(e.unit ORDER BY e.at DESC))[1] AS unit,
           (array_agg(e.item_kind ORDER BY e.at DESC))[1] AS item_kind,
           (array_agg(e.inventory_number ORDER BY e.at DESC))[1] AS inventory_number,
           (array_agg(e.purpose ORDER BY e.at DESC))[1] AS purpose,
           -- Счета строк действующей загрузки (прежние не участвуют) — для типов материала.
           -- Только счета с известным типом; NULL — тип «Не указан».
           array_agg(DISTINCT e.account_code::text) FILTER (
             WHERE e.upload_id = ae.upload_id AND e.account_code = ANY(${textArr(TYPED_ACCOUNTS)})
           ) AS accounts,
           -- Типы, приехавшие с перемещениями после действующей загрузки (0177).
           string_agg(DISTINCT e.types, ',') FILTER (WHERE e.kind = 'transfer_in' AND ${inEnd}) AS types,
           bool_or(${inEnd}) AS in_end,
           COALESCE(sum(e.qty) FILTER (WHERE ${inEnd}), 0) AS qty
           ${
             period
               ? sql`, bool_or(${inFrom}) AS in_from,
           COALESCE(sum(e.qty) FILTER (WHERE ${inFrom}), 0) AS opening,
           bool_or(${inTurnover}) AS moved,
           COALESCE(sum(e.qty) FILTER (WHERE ${inTurnover} AND e.kind = 'receipt'), 0) AS received,
           COALESCE(sum(e.qty) FILTER (WHERE ${inTurnover} AND e.kind = 'transfer_in'), 0) AS transfer_in,
           COALESCE(-sum(e.qty) FILTER (WHERE ${inTurnover} AND e.kind = 'transfer_out'), 0) AS transfer_out`
               : sql``
           }
      FROM entries e
      LEFT JOIN anchors_end ae ON ae.holder = e.holder
      ${period ? sql`LEFT JOIN anchors_from af ON af.holder = e.holder` : sql``}
     WHERE e.at < ${ts(p.end)}
     GROUP BY e.holder, e.site_id, e.key
  )`);
  ctes.push(storedCtes(p.end));
  ctes.push(transitCte(p));
  ctes.push(shortageCte(p));
  // Неиспользованные CTE PostgreSQL не вычисляет — карты добавляются всегда.
  if (p.current) ctes.push(reservedCte(p), RESERVED_MAP, BUSY_MAP);
  ctes.push(HOLDER_NAMES);

  const where: SQL[] = [period ? sql`(k.in_end OR k.in_from OR k.moved)` : sql`k.in_end`];
  if (p.holderKind === 'mol') where.push(sql`k.holder LIKE 'mol:%'`);
  if (p.holderKind === 'contractor') where.push(sql`k.holder LIKE 'contractor%'`);
  if (p.q) where.push(sql`k.name ILIKE ${'%' + p.q.replace(/[\\%_]/g, (c) => '\\' + c) + '%'}`);
  if (p.purpose) where.push(sql`k.purpose = ${p.purpose}`);
  if (!p.includeZero) {
    where.push(
      period
        ? sql`(k.qty <> 0 OR k.opening <> 0 OR k.moved)`
        : sql`(k.qty <> 0
            OR EXISTS (SELECT 1 FROM stored_bal x WHERE x.stored <> 0
                AND x.holder = k.holder AND x.site_id = k.site_id AND x.key = k.key)
            OR EXISTS (SELECT 1 FROM transit x
                WHERE x.holder = k.holder AND x.site_id = k.site_id AND x.key = k.key))`,
    );
  }

  if (p.only?.length) where.push(...onlyConds(p.only, p));

  // Фильтры «Тип» и «Единица» — отдельно: счётчики каждого считаются при остальных фильтрах.
  const typeConds: SQL[] = [];
  if (p.assetsOnly) typeConds.push(typeCond('asset'));
  if (p.type) typeConds.push(typeCond(p.type));
  const unitConds: SQL[] = p.units?.length ? [sql`k.unit = ANY(${textArr(p.units)})`] : [];
  const all = (conds: SQL[]) => (conds.length ? sql.join(conds, sql` AND `) : sql`true`);

  // Прежний порядок целиком — он же хвост любой сортировки: без него равные строки
  // повторялись бы или пропадали между страницами. У одного держателя список сгруппирован
  // по объектам, поэтому объект всегда первый.
  const by = p.sort ? sortExpr(p.sort, p) : undefined;
  const orderBy = sql.join(
    [
      ...(by && p.holder ? [sql`s.code`] : []),
      ...(by ? [sql`${by} ${sql.raw(p.order === 'desc' ? 'DESC' : 'ASC')} NULLS LAST`] : []),
      sql`s.code, lower(k.name), k.key, k.holder, k.site_id`,
    ],
    sql`, `,
  );

  const q = sql`
    WITH ${sql.join(ctes, sql`, `)}
    SELECT k.holder, k.site_id, s.code AS site_code, s.name AS site_name, k.key,
           k.name, k.unit, k.item_kind, k.inventory_number, k.purpose, k.accounts, k.types,
           k.qty::text AS qty,
           (SELECT x.stored FROM stored_bal x
             WHERE x.holder = k.holder AND x.site_id = k.site_id AND x.key = k.key)::text AS stored,
           ${period ? sql`k.opening::text` : sql`NULL::text`} AS opening,
           ${period ? sql`k.received::text` : sql`NULL::text`} AS received,
           ${period ? sql`k.transfer_in::text` : sql`NULL::text`} AS transfer_in,
           ${period ? sql`k.transfer_out::text` : sql`NULL::text`} AS transfer_out,
           (SELECT json_agg(json_build_object(
                     'transferId', x.transfer_id, 'displayId', x.display_id, 'qty', x.qty,
                     'stored', x.stored,
                     'arrived', COALESCE(x.arrived, false), 'shippedAt', x.shipped_at,
                     'counterSiteId', cs.id, 'counterSiteCode', cs.code, 'counterSiteName', cs.name)
                   ORDER BY x.display_id)
              FROM transit x JOIN sites cs ON cs.id = x.to_site_id
             WHERE x.holder = k.holder AND x.site_id = k.site_id AND x.key = k.key) AS transit,
           (SELECT json_agg(json_build_object('transferId', x.transfer_id, 'displayId', x.display_id,
                     'qty', x.qty) ORDER BY x.display_id)
              FROM shortage x
             WHERE x.holder = k.holder AND x.site_id = k.site_id AND x.key = k.key) AS shortages,
           ${
             p.current
               ? sql`(SELECT sum(x.qty) FROM reserved x
                       WHERE x.holder = k.holder AND x.site_id = k.site_id AND x.key = k.key)::text`
               : sql`NULL::text`
           } AS reserved,
           ${
             p.current
               ? sql`(SELECT sum(x.stored) FROM reserved x
                       WHERE x.holder = k.holder AND x.site_id = k.site_id AND x.key = k.key)::text`
               : sql`NULL::text`
           } AS reserved_stored
      FROM pos k JOIN sites s ON s.id = k.site_id
     WHERE ${all([...where, ...typeConds, ...unitConds])}
     ORDER BY ${orderBy}
     LIMIT ${p.limit} OFFSET ${p.offset}`;

  // Счётчики «Типа» и «Единицы» (каждый — без своего фильтра) и строк списка по объектам.
  const countsQ = sql`
    WITH ${sql.join(ctes, sql`, `)},
    base AS (
      SELECT k.site_id, k.unit, (${all(typeConds)}) AS type_ok, (${all(unitConds)}) AS unit_ok, ${sql.join(
        WAREHOUSE_TYPE_FILTERS.map((t) => sql`COALESCE(${typeCond(t)}, false) AS ${sql.raw(t)}`),
        sql`, `,
      )}
        FROM pos k
       WHERE ${all(where)}
    )
    SELECT ${sql.join(
      WAREHOUSE_TYPE_FILTERS.map((t) => sql`count(*) FILTER (WHERE unit_ok AND ${sql.raw(t)})::int AS ${sql.raw(t)}`),
      sql`, `,
    )},
           (SELECT json_agg(x) FROM (SELECT unit, count(*)::int AS positions FROM base
                                      WHERE type_ok GROUP BY unit) x) AS units,
           (SELECT json_agg(x) FROM (SELECT site_id AS "siteId", count(*)::int AS positions FROM base
                                      WHERE type_ok AND unit_ok GROUP BY site_id) x) AS sites
      FROM base`;

  const sitesQ = sql`
    WITH ${ledgerCtes(p)}, ${anchorsCte('anchors_end', p.end)},
         ${balanceCte('bal_end', 'anchors_end', p.start, p.end)}
    SELECT s.id, s.code, s.name, count(*)::int AS positions
      FROM bal_end b JOIN sites s ON s.id = b.site_id
     WHERE b.qty <> 0
       ${p.holderKind === 'mol' ? sql`AND b.holder LIKE 'mol:%'` : p.holderKind === 'contractor' ? sql`AND b.holder LIKE 'contractor%'` : sql``}
     GROUP BY s.id, s.code, s.name
     ORDER BY s.code`;

  const [list, siteRows, [counts]] = await Promise.all([
    rows<PositionRow>(ex, q),
    rows<SitePositions>(ex, sitesQ),
    rows<Record<WarehouseTypeFilter, number> & { units: UnitCount[] | null; sites: SiteTotal[] | null }>(ex, countsQ),
  ]);
  const siteTotals = counts?.sites ?? [];
  const names = await loadHolderNames(ex, [...new Set(list.map((r) => r.holder))]);
  const items = list.map((r) => toPosition(r, names, period, p.current));
  return {
    items,
    // Не из строк страницы: за последней страницей их нет, а позиции есть.
    total: siteTotals.reduce((sum, x) => sum + x.positions, 0),
    siteTotals,
    unitCounts: (counts?.units ?? []).sort((a, b) => a.unit.localeCompare(b.unit, 'ru')),
    sites: siteRows.map((s) => ({ ...s, positions: Number(s.positions) })),
    typeCounts: WAREHOUSE_TYPE_FILTERS.map((type) => ({ type, positions: Number(counts?.[type] ?? 0) })),
  };
}

export type SitePositions = { id: string; code: string; name: string; positions: number };

function toPosition(
  r: PositionRow,
  names: Map<string, WarehouseHolder>,
  period: boolean,
  current: boolean,
): WarehousePosition {
  // Одна заявка может везти обе части позиции — в списке это одна строка.
  const byTransfer = new Map<string, WarehouseTransitRaw>();
  for (const t of r.transit ?? []) {
    const prev = byTransfer.get(t.transferId);
    byTransfer.set(t.transferId, prev ? { ...prev, qty: Number(prev.qty) + Number(t.qty) } : t);
  }
  const transit = [...byTransfer.values()].map((t) => ({
    transferId: t.transferId,
    displayId: Number(t.displayId),
    counterSite: { id: t.counterSiteId, code: t.counterSiteCode, name: t.counterSiteName },
    qty: qtyText(t.qty),
    arrived: Boolean(t.arrived),
    shippedAt: t.shippedAt ? new Date(t.shippedAt).toISOString() : null,
  }));
  const qty = Number(r.qty);
  const inTransit = transit.reduce((s, t) => s + Number(t.qty), 0);
  const reserved = current ? Number(r.reserved ?? 0) : null;
  const stored = Number(r.stored ?? 0);
  const storedBusy =
    (r.transit ?? []).reduce((s, t) => s + (t.stored ? Number(t.qty) : 0), 0) + Number(r.reserved_stored ?? 0);
  const opening = period ? Number(r.opening ?? 0) : null;
  const moves = period
    ? Number(r.received ?? 0) + Number(r.transfer_in ?? 0) - Number(r.transfer_out ?? 0)
    : null;
  return {
    key: r.key,
    holder: names.get(r.holder)!,
    site: { id: r.site_id, code: r.site_code, name: r.site_name },
    name: r.name,
    unit: r.unit,
    itemKind: r.item_kind,
    types: mergeTypes(typesOfAccounts(r.accounts), r.types),
    inventoryNumber: r.inventory_number,
    purpose: r.purpose,
    qty: qtyText(r.qty),
    opening: period ? qtyText(r.opening) : null,
    received: period ? qtyText(r.received) : null,
    transferIn: period ? qtyText(r.transfer_in) : null,
    transferOut: period ? qtyText(r.transfer_out) : null,
    correction: period ? qtyText(round4(qty - opening! - moves!)) : null,
    inTransit: transit,
    shortages: (r.shortages ?? []).map((s) => ({
      transferId: s.transferId,
      displayId: Number(s.displayId),
      qty: qtyText(s.qty),
    })),
    reserved: current ? qtyText(round4(reserved!)) : null,
    available: current ? qtyText(round4(qty - inTransit - reserved!)) : null,
    free: {
      qty: qtyText(round4(qty - stored)),
      available: current ? qtyText(round4(qty - stored - (inTransit + reserved! - storedBusy))) : null,
    },
    stored: {
      qty: qtyText(round4(stored)),
      available: current ? qtyText(round4(stored - storedBusy)) : null,
    },
  };
}

/** Типы из загрузки и приехавшие с перемещениями — вместе, в порядке MATERIAL_TYPES. */
function mergeTypes(own: MaterialType[], moved: string | null): MaterialType[] {
  if (!moved) return own;
  const all = new Set<string>([...own, ...moved.split(',')]);
  return MATERIAL_TYPES.filter((t) => all.has(t));
}

/** Количества — numeric(18,4); арифметика в JS — с округлением до 4 знаков. */
function round4(n: number): string {
  const v = Math.round(n * 10_000) / 10_000;
  return (Object.is(v, -0) ? 0 : v).toString();
}

// ─── Остаток для перемещения ────────────────────────────────────────────────

export type StockPosition = {
  holder: string;
  key: string;
  /** Ключ без признака: «то же название и единица». */
  bare: string;
  name: string;
  unit: string;
  purpose: DeliveryPurpose | null;
  inventoryNumber: string | null;
  serials: string[];
  types: MaterialType[];
  /** Был приход: загрузка, приёмка или перемещение к держателю. */
  known: boolean;
  qty: string;
  stored: string;
  freeAvailable: string;
  storedAvailable: string;
};

/**
 * Позиции держателей на объекте, подходящие под строки перемещения (по ключу, по названию
 * с единицей или по серийному номеру), в том числе с нулём. Те же записи и правила, что
 * у «Складов»; exceptTransferId — не считать резерв этой заявки.
 */
export async function loadStockPositions(
  ex: Exec,
  p: {
    start: Date;
    end: Date;
    holders: string[];
    siteIds: string[];
    match: { keys: string[]; bares: string[]; serials: string[] };
    exceptTransferId?: string;
  },
): Promise<StockPosition[]> {
  const f: LedgerFilter = { start: p.start, end: p.end, holders: p.holders, siteIds: p.siteIds };
  // У ОС с номером ключ — номер, поэтому «то же название и единица» считается по названию.
  const bare = positionKeySql({
    itemKind: sql`'material'`,
    inventoryNumber: sql`NULL::text`,
    name: sql`k.name`,
    unit: sql`k.unit`,
    purpose: sql`NULL::text`,
  });
  const same = sql`x.holder = k.holder AND x.site_id = k.site_id AND x.key = k.key`;
  type Row = {
    holder: string;
    key: string;
    bare: string;
    name: string;
    unit: string;
    purpose: DeliveryPurpose | null;
    inventory_number: string | null;
    serials: string[] | null;
    accounts: string[] | null;
    types: string | null;
    known: boolean;
    qty: string;
    stored: string;
    busy: string;
    busy_stored: string;
  };
  const list = await rows<Row>(
    ex,
    sql`
    WITH ${ledgerCtes(f)}, ${anchorsCte('anchors_end', p.end)}, ${storedCtes(p.end)},
         ${transitCte(f)}, ${reservedCte(f, p.exceptTransferId)},
    pos AS (
      SELECT e.holder, e.site_id, e.key,
             (array_agg(e.name ORDER BY e.at DESC))[1] AS name,
             (array_agg(e.unit ORDER BY e.at DESC))[1] AS unit,
             (array_agg(e.purpose ORDER BY e.at DESC))[1] AS purpose,
             (array_agg(e.inventory_number ORDER BY e.at DESC))[1] AS inventory_number,
             array_agg(DISTINCT e.serial_number) FILTER (WHERE e.serial_number IS NOT NULL) AS serials,
             array_agg(DISTINCT e.account_code::text) FILTER (WHERE e.account_code IS NOT NULL) AS accounts,
             string_agg(DISTINCT e.types, ',') FILTER (WHERE e.kind = 'transfer_in') AS types,
             bool_or(e.kind IN ('upload', 'receipt', 'transfer_in')) AS known,
             sum(e.qty) AS qty
        FROM entries e LEFT JOIN anchors_end a ON a.holder = e.holder
       WHERE e.at < ${ts(p.end)}
         AND CASE WHEN e.kind = 'upload' THEN e.upload_id = a.upload_id
                  ELSE e.at >= COALESCE(a.at, ${ts(p.start)}) END
       GROUP BY e.holder, e.site_id, e.key
    ),
    named AS (SELECT k.*, ${bare} AS bare FROM pos k)
    SELECT k.holder, k.key, k.bare, k.name, k.unit, k.purpose, k.inventory_number, k.serials,
           k.accounts, k.types, k.known, k.qty::text AS qty,
           COALESCE((SELECT x.stored FROM stored_bal x WHERE ${same}), 0)::text AS stored,
           (COALESCE((SELECT sum(x.qty) FROM transit x WHERE ${same}), 0)
             + COALESCE((SELECT sum(x.qty) FROM reserved x WHERE ${same}), 0))::text AS busy,
           (COALESCE((SELECT sum(x.qty) FROM transit x WHERE ${same} AND x.stored), 0)
             + COALESCE((SELECT sum(x.stored) FROM reserved x WHERE ${same}), 0))::text AS busy_stored
      FROM named k
     WHERE k.key = ANY(${sql.param(p.match.keys)}::text[])
        OR k.bare = ANY(${sql.param(p.match.bares)}::text[])
        OR k.serials && ${sql.param(p.match.serials)}::text[]`,
  );
  return list.map((r) => {
    const stored = Number(r.stored);
    const free = Number(r.qty) - stored;
    const busyStored = Number(r.busy_stored);
    return {
      holder: r.holder,
      key: r.key,
      bare: r.bare,
      name: r.name,
      unit: r.unit,
      purpose: r.purpose,
      inventoryNumber: r.inventory_number,
      serials: r.serials ?? [],
      types: mergeTypes(typesOfAccounts(r.accounts), r.types),
      known: r.known,
      qty: qtyText(r.qty),
      stored: qtyText(r.stored),
      freeAvailable: round4(free - (Number(r.busy) - busyStored)),
      storedAvailable: round4(stored - busyStored),
    };
  });
}

// ─── Держатели («Склады») ───────────────────────────────────────────────────

export type HoldersParams = LedgerFilter & {
  kind: 'mol' | 'contractor';
  q?: string;
  includeEmpty?: boolean;
  limit: number;
  offset: number;
};

type TransitRaw = {
  transferId: string;
  displayId: number | string;
  fromSiteId: string;
  fromSiteCode: string;
  fromSiteName: string;
  toSiteId: string;
  toSiteCode: string;
  toSiteName: string;
  counter: string | null;
  shippedAt: string | null;
  arrived: boolean | null;
  positions: number | string;
};

type HolderAggRow = {
  holder: string;
  positions: number;
  sites: { id: string; code: string; name: string; positions: number }[] | null;
  out_transit: TransitRaw[] | null;
  in_transit: TransitRaw[] | null;
  last_at: Date | string | null;
  last_kind: WarehouseHolderRow['lastMovementKind'];
};

type AccountsRow = { holder: string; active: number; inactive: number; role: WarehouseHolderAccounts['role'] };

const NO_ACCOUNTS: WarehouseHolderAccounts = { active: 0, inactive: 0, role: null };

/**
 * Учётки держателей страницы «Складов» (Э5c): кому `/warehouses/me` откроет этого
 * держателя — как meHolder + ME_ROLES в routes/warehouses.ts. МОЛ — «Пользователь» или
 * «Менеджер» с привязанной записью; подрядчик — только «Пользователи» (у учётки кабинета
 * подрядчика «Моих материалов» нет). У подрядчика не из справочника учёток не бывает.
 * Отдельный запрос по держателям страницы — список держателей от него не тяжелеет.
 */
export async function loadHolderAccounts(
  ex: Exec,
  holders: string[],
): Promise<Map<string, WarehouseHolderAccounts>> {
  const out = new Map<string, WarehouseHolderAccounts>();
  const parsed = holders.map(parseHolder).filter((h): h is HolderRef => h !== null);
  const mol = parsed.filter((h) => h.kind === 'mol').map((h) => h.id);
  const con = parsed.filter((h) => h.kind === 'contractor').map((h) => h.id);
  if (!mol.length && !con.length) return out;
  const found = await rows<AccountsRow>(
    ex,
    sql`SELECT CASE WHEN u.responsible_person_id IS NOT NULL THEN 'mol:' || u.responsible_person_id
                    ELSE 'contractor:' || u.contractor_customer_id END AS holder,
               count(*) FILTER (WHERE u.is_active)::int AS active,
               count(*) FILTER (WHERE NOT u.is_active)::int AS inactive,
               min(u.role::text) FILTER (WHERE u.is_active) AS role
          FROM users u
         WHERE (u.responsible_person_id = ANY(${uuidArr(mol)}) AND u.role IN ('member', 'manager'))
            OR (u.contractor_customer_id = ANY(${uuidArr(con)}) AND u.role = 'member'
                AND u.responsible_person_id IS NULL)
         GROUP BY 1`,
  );
  for (const r of found) {
    const active = Number(r.active);
    out.set(r.holder, { active, inactive: Number(r.inactive), role: active === 1 ? r.role : null });
  }
  return out;
}

export async function loadHolders(
  ex: Exec,
  p: HoldersParams,
): Promise<{ items: WarehouseHolderRow[]; total: number }> {
  const kindLike = p.kind === 'mol' ? 'mol:%' : 'contractor%';
  const transitJson = (counter: SQL) => sql`json_build_object(
      'transferId', x.transfer_id, 'displayId', x.display_id,
      'fromSiteId', fs.id, 'fromSiteCode', fs.code, 'fromSiteName', fs.name,
      'toSiteId', tsi.id, 'toSiteCode', tsi.code, 'toSiteName', tsi.name,
      'counter', ${counter}, 'shippedAt', x.shipped_at, 'arrived', x.arrived, 'positions', x.positions)`;
  const q = sql`
    WITH ${ledgerCtes(p)}, ${anchorsCte('anchors_end', p.end)},
         ${balanceCte('bal_end', 'anchors_end', p.start, p.end)},
         ${transitCte({ ...p, siteIds: null }, 'transit_all')},
    -- Одна строка на перемещение и отправителя в пути: стороны, когда отгружено, прибыло ли, позиций.
    transit_tr AS (
      SELECT x.transfer_id, x.display_id,
             min(x.shipped_at) AS shipped_at, bool_or(x.arrived) AS arrived,
             count(DISTINCT x.key)::int AS positions,
             t.from_site_id, t.to_site_id, x.holder AS from_holder, x.to_holder
        FROM transit_all x JOIN transfers t ON t.id = x.transfer_id
       GROUP BY x.transfer_id, x.display_id, t.from_site_id, t.to_site_id, x.holder, x.to_holder
    ),
    -- Отправленные — по объекту отправителя, ожидаемые — по объекту получателя.
    transit_out AS (
      SELECT * FROM transit_tr
       ${p.siteIds ? sql`WHERE from_site_id = ANY(${uuidArr(p.siteIds)})` : sql``}
    ),
    transit_in AS (
      SELECT * FROM transit_tr
       ${p.siteIds ? sql`WHERE to_site_id = ANY(${uuidArr(p.siteIds)})` : sql``}
    ),
    -- Последняя запись книги держателя; в одну секунду движение важнее загрузки.
    last_move AS (
      SELECT DISTINCT ON (e.holder) e.holder, e.at, e.kind
        FROM entries e LEFT JOIN anchors_end a ON a.holder = e.holder
       WHERE e.at < ${ts(p.end)}
         AND CASE WHEN e.kind = 'upload' THEN e.upload_id = a.upload_id
                  ELSE e.at >= COALESCE(a.at, ${ts(p.start)}) END
       ORDER BY e.holder, e.at DESC, CASE WHEN e.kind = 'upload' THEN 1 ELSE 0 END
    ),
    per_site AS (
      SELECT b.holder, s.id, s.code, s.name, count(*)::int AS positions
        FROM bal_end b JOIN sites s ON s.id = b.site_id
       WHERE b.qty <> 0
       GROUP BY b.holder, s.id, s.code, s.name
    ),
    holders AS (
      SELECT holder FROM per_site
      UNION SELECT from_holder FROM transit_out
      UNION SELECT to_holder FROM transit_in
      ${p.includeEmpty ? sql`UNION SELECT holder FROM last_move` : sql``}
    )
    SELECT h.holder,
           COALESCE((SELECT sum(ps.positions) FROM per_site ps WHERE ps.holder = h.holder), 0)::int AS positions,
           (SELECT json_agg(json_build_object('id', ps.id, 'code', ps.code, 'name', ps.name,
                     'positions', ps.positions) ORDER BY ps.code)
              FROM per_site ps WHERE ps.holder = h.holder) AS sites,
           (SELECT json_agg(${transitJson(sql`x.to_holder`)} ORDER BY x.display_id)
              FROM transit_out x JOIN sites fs ON fs.id = x.from_site_id JOIN sites tsi ON tsi.id = x.to_site_id
             WHERE x.from_holder = h.holder) AS out_transit,
           (SELECT json_agg(${transitJson(sql`x.from_holder`)} ORDER BY x.display_id)
              FROM transit_in x JOIN sites fs ON fs.id = x.from_site_id JOIN sites tsi ON tsi.id = x.to_site_id
             WHERE x.to_holder = h.holder) AS in_transit,
           lm.at AS last_at, lm.kind AS last_kind
      FROM holders h
      LEFT JOIN last_move lm ON lm.holder = h.holder
     WHERE h.holder LIKE ${kindLike}`;
  const all = await rows<HolderAggRow>(ex, q);
  const refs = new Set<string>();
  for (const r of all) {
    refs.add(r.holder);
    for (const t of [...(r.out_transit ?? []), ...(r.in_transit ?? [])]) if (t.counter) refs.add(t.counter);
  }
  const names = await loadHolderNames(ex, [...refs]);
  const needle = p.q?.trim().toLowerCase().replace(/ё/g, 'е');
  const filtered = all
    .map((r) => ({ r, h: names.get(r.holder)! }))
    .filter(({ h }) => !needle || h.name.toLowerCase().replace(/ё/g, 'е').includes(needle))
    .sort((a, b) => a.h.name.localeCompare(b.h.name, 'ru'));
  const page = filtered.slice(p.offset, p.offset + p.limit);
  const accounts = await loadHolderAccounts(ex, page.map(({ r }) => r.holder));
  const transit = (list: TransitRaw[] | null, self: string) =>
    (list ?? []).map((t) => ({
      transferId: t.transferId,
      displayId: Number(t.displayId),
      fromSite: { id: t.fromSiteId, code: t.fromSiteCode, name: t.fromSiteName },
      toSite: { id: t.toSiteId, code: t.toSiteCode, name: t.toSiteName },
      // Перемещение подрядчика между его объектами: вторая сторона — он сам.
      counterHolder: t.counter && t.counter !== self ? (names.get(t.counter) ?? null) : null,
      shippedAt: t.shippedAt ? new Date(t.shippedAt).toISOString() : null,
      arrived: Boolean(t.arrived),
      positions: Number(t.positions),
    }));
  return {
    total: filtered.length,
    items: page.map(({ r, h }) => ({
      ...h,
      sites: (r.sites ?? []).map((s) => ({ ...s, positions: Number(s.positions) })),
      positions: Number(r.positions),
      inTransitOut: transit(r.out_transit, r.holder),
      inTransitIn: transit(r.in_transit, r.holder),
      lastMovementAt: r.last_at ? new Date(r.last_at).toISOString() : null,
      lastMovementKind: r.last_kind ?? null,
      accounts: accounts.get(r.holder) ?? NO_ACCOUNTS,
    })),
  };
}

// ─── Объекты: кто и сколько держит на объекте ───────────────────────────────

export type SiteStockRow = {
  holder: string;
  siteId: string;
  positions: number;
  assets: number;
  /** Позиций на хранении. */
  stored: number;
};

/** Держатели с остатком по объектам — одним проходом по книге. */
export async function loadSiteStock(ex: Exec, f: LedgerFilter): Promise<SiteStockRow[]> {
  const list = await rows<{
    holder: string;
    site_id: string;
    positions: number;
    assets: number;
    stored: number;
  }>(
    ex,
    sql`
    WITH ${ledgerCtes(f)}, ${anchorsCte('anchors_end', f.end)}, ${storedCtes(f.end)},
    pos AS (
      SELECT e.holder, e.site_id, e.key, sum(e.qty) AS qty, bool_or(e.item_kind = 'asset') AS asset
        FROM entries e LEFT JOIN anchors_end a ON a.holder = e.holder
       WHERE e.at < ${ts(f.end)}
         AND CASE WHEN e.kind = 'upload' THEN e.upload_id = a.upload_id
                  ELSE e.at >= COALESCE(a.at, ${ts(f.start)}) END
       GROUP BY e.holder, e.site_id, e.key
    )
    SELECT x.holder, x.site_id, sum(x.positions)::int AS positions, sum(x.assets)::int AS assets,
           sum(x.stored)::int AS stored
      FROM (SELECT holder, site_id, count(*) FILTER (WHERE qty <> 0) AS positions,
                   count(*) FILTER (WHERE qty <> 0 AND asset) AS assets, 0 AS stored
              FROM pos GROUP BY holder, site_id
            UNION ALL
            SELECT holder, site_id, 0, 0, count(*) FROM stored_bal WHERE stored <> 0
             GROUP BY holder, site_id) x
     GROUP BY x.holder, x.site_id
    HAVING sum(x.positions) + sum(x.stored) > 0`,
  );
  return list.map((r) => ({
    holder: r.holder,
    siteId: r.site_id,
    positions: Number(r.positions),
    assets: Number(r.assets),
    stored: Number(r.stored),
  }));
}

/** Рейсов в пути на момент end: с объекта и на объект. */
export async function loadSiteTransit(
  ex: Exec,
  f: LedgerFilter,
): Promise<Map<string, { out: number; in: number }>> {
  const list = await rows<{ site_id: string; out: number; in: number }>(
    ex,
    sql`
    WITH ${transitCte({ ...f, siteIds: null }, 'transit_all')},
    tr AS (SELECT DISTINCT transfer_id, site_id AS from_site_id, to_site_id FROM transit_all)
    SELECT x.site_id, sum(x.o)::int AS out, sum(x.i)::int AS in
      FROM (SELECT from_site_id AS site_id, 1 AS o, 0 AS i FROM tr
            UNION ALL SELECT to_site_id, 0, 1 FROM tr) x
     GROUP BY x.site_id`,
  );
  return new Map(list.map((r) => [r.site_id, { out: Number(r.out), in: Number(r.in) }]));
}

// ─── Записи книги: история держателя и путь материала ──────────────────────

type EntryRow = {
  holder: string;
  site_id: string;
  site_code: string;
  site_name: string;
  key: string;
  name: string;
  unit: string;
  purpose: DeliveryPurpose | null;
  qty: string;
  at: Date | string;
  kind: WarehouseEntry['kind'];
  upload_id: string | null;
  upload_created_at: Date | string | null;
  delivery_id: string | null;
  delivery_display_id: number | string | null;
  transfer_id: string | null;
  transfer_display_id: number | string | null;
  shipment_id: string | null;
  shipment_display_id: number | string | null;
  counter_holder: string | null;
  counter_site_id: string | null;
  counter_site_code: string | null;
  counter_site_name: string | null;
  vehicle_plate: string | null;
  stored: string;
  via_central: boolean;
  total: number;
};

/** Отгрузки по заявкам (груз ушёл в путь) — пометка в истории, не движение. */
function shippedCte(f: LedgerFilter): SQL {
  return sql`shipped AS (
    SELECT ${SENDER.holder} AS holder,
           t.from_site_id AS site_id, ${TRANSFER_KEY} AS key,
           (array_agg(ti.name_raw))[1] AS name, (array_agg(ti.unit))[1] AS unit,
           (array_agg(ti.purpose))[1] AS purpose,
           sum(si.qty_actual) AS qty, s.shipped_at AS at,
           t.id AS transfer_id, t.display_id AS transfer_display_id,
           s.id AS shipment_id, s.display_id AS shipment_display_id, s.vehicle_plate,
           ${RECIPIENT.holder} AS counter_holder,
           t.to_site_id AS counter_site_id, t.via_central
      FROM transfers t
      JOIN shipments s ON s.transfer_id = t.id AND NOT s.transfer_duplicate AND s.pending_deletion_at IS NULL
      JOIN statuses ss ON ss.id = s.status_id AND ss.entity_type = 'shipment' AND ss.code IN ('shipped', 'confirmed_mol')
      JOIN shipment_items si ON si.shipment_id = s.id AND si.qty_actual IS NOT NULL
      JOIN transfer_items ti ON ti.id = si.transfer_item_id AND ti.transfer_id = t.id
     WHERE s.shipped_at >= ${ts(f.start)} AND s.shipped_at < ${ts(f.end)}
       -- На одном объекте груз никуда не едет: отгрузка — внутренняя запись.
       AND t.from_site_id <> t.to_site_id
       AND ${transferHolderFilter(f)} AND ${fromSiteFilter(f)}
     GROUP BY 1, 2, 3, s.shipped_at, t.id, t.display_id, s.id, s.display_id, s.vehicle_plate, 14, 15,
              t.via_central
  )`;
}

function entriesUnionSql(f: LedgerFilter, opts: { from?: Date; q?: string; kinds?: WarehouseEntryKind[] }): SQL {
  const conds: SQL[] = [sql`true`];
  if (opts.from) conds.push(sql`u.at >= ${ts(opts.from)}`);
  if (opts.kinds?.length) conds.push(sql`u.kind = ANY(${textArr(opts.kinds)})`);
  if (opts.q) conds.push(sql`u.name ILIKE ${'%' + opts.q.replace(/[\\%_]/g, (c) => '\\' + c) + '%'}`);
  return sql`
    WITH ${ledgerCtes(f)}, ${shippedCte(f)},
    u AS (
      SELECT e.holder, e.site_id, e.key, e.name, e.unit, e.purpose, e.qty, e.at, e.kind,
             e.upload_id, h.created_at AS upload_created_at,
             e.delivery_id, e.delivery_display_id, e.transfer_id, e.transfer_display_id,
             NULL::uuid AS shipment_id, NULL::bigint AS shipment_display_id,
             e.counter_holder, e.counter_site_id, NULL::text AS vehicle_plate, e.stored, e.via_central
        FROM entries e LEFT JOIN uploads_h h ON h.upload_id = e.upload_id
      UNION ALL
      SELECT x.holder, x.site_id, x.key, x.name, x.unit, x.purpose, x.qty, x.at, 'shipped',
             NULL, NULL, NULL, NULL, x.transfer_id, x.transfer_display_id,
             x.shipment_id, x.shipment_display_id, x.counter_holder, x.counter_site_id, x.vehicle_plate,
             0, x.via_central
        FROM shipped x WHERE ${entryFilter(f, 'x')}
    )
    SELECT u.*, s.code AS site_code, s.name AS site_name,
           cs.code AS counter_site_code, cs.name AS counter_site_name,
           count(*) OVER () AS total
      FROM u JOIN sites s ON s.id = u.site_id
      LEFT JOIN sites cs ON cs.id = u.counter_site_id
     WHERE ${sql.join(conds, sql` AND `)}`;
}

async function toEntries(ex: Exec, list: EntryRow[]): Promise<WarehouseEntry[]> {
  const refs = new Set<string>();
  for (const r of list) {
    refs.add(r.holder);
    if (r.counter_holder) refs.add(r.counter_holder);
  }
  const names = await loadHolderNames(ex, [...refs]);
  const num = (v: number | string | null) => (v === null ? null : Number(v));
  return list.map((r) => ({
    at: new Date(r.at).toISOString(),
    kind: r.kind,
    holder: names.get(r.holder)!,
    site: { id: r.site_id, code: r.site_code, name: r.site_name },
    key: r.key,
    name: r.name,
    unit: r.unit,
    purpose: r.purpose,
    // Сдача на хранение и возврат «числится» не меняют — показывается, сколько сдали (+)
    // или забрали (−).
    qty: qtyText(r.kind === 'storage' ? r.stored : r.qty),
    storedQty: Number(r.stored) === 0 ? null : qtyText(r.stored),
    viaCentral: r.via_central,
    deliveryId: r.delivery_id,
    deliveryDisplayId: num(r.delivery_display_id),
    shipmentId: r.shipment_id,
    shipmentDisplayId: num(r.shipment_display_id),
    transferId: r.transfer_id,
    transferDisplayId: num(r.transfer_display_id),
    uploadId: r.upload_id,
    counterHolder: r.counter_holder ? (names.get(r.counter_holder) ?? null) : null,
    counterSite:
      r.counter_site_id && r.counter_site_code
        ? { id: r.counter_site_id, code: r.counter_site_code, name: r.counter_site_name ?? '' }
        : null,
    vehiclePlate: r.vehicle_plate,
  }));
}

const HISTORY_SORTS: Record<WarehouseHistorySort, SQL> = {
  at: sql`u.at`,
  site: sql`s.code`,
  name: sql`lower(u.name)`,
  // Порядок операций — как в списке фильтра.
  kind: sql`array_position(${textArr(WarehouseEntryKindSchema.options)}, u.kind)`,
  // Как на экране: у сдачи на хранение и возврата — сколько сдали или забрали.
  qty: sql`(CASE WHEN u.kind = 'storage' THEN u.stored ELSE u.qty END)`,
};

export async function loadHistory(
  ex: Exec,
  f: LedgerFilter & {
    from?: Date;
    q?: string;
    kinds?: WarehouseEntryKind[];
    sort?: WarehouseHistorySort;
    order?: SortOrder;
    limit: number;
    offset: number;
  },
): Promise<{ items: WarehouseEntry[]; total: number }> {
  const by = f.sort
    ? sql`${HISTORY_SORTS[f.sort]} ${sql.raw(f.order === 'desc' ? 'DESC' : 'ASC')} NULLS LAST, `
    : sql``;
  const q = sql`${entriesUnionSql(f, { from: f.from, q: f.q, kinds: f.kinds })}
     ORDER BY ${by}u.at DESC, u.kind, u.name, u.key, u.site_id, u.qty, u.stored,
              u.delivery_id, u.transfer_id, u.shipment_id
     LIMIT ${f.limit} OFFSET ${f.offset}`;
  const list = await rows<EntryRow>(ex, q);
  return { items: await toEntries(ex, list), total: Number(list[0]?.total ?? 0) };
}

/**
 * Путь материала: держатели, связанные перемещениями этой позиции с исходным (в обе
 * стороны), их записи по ключу по времени и остаток после каждой записи; загрузка
 * держателя заменяет его остаток целиком (позиции нет в загрузке — ноль).
 */
export async function loadTrail(
  ex: Exec,
  f: LedgerFilter & { origin: string; key: string },
): Promise<{
  name: string;
  unit: string;
  purpose: DeliveryPurpose | null;
  now: { holder: WarehouseHolder; site: { id: string; code: string; name: string }; qty: string }[];
  entries: (WarehouseEntry & { balanceAfter: string | null })[];
}> {
  // 1) Рёбра перемещений этой позиции (без ограничения держателя).
  const edgeFilter: LedgerFilter = { start: f.start, end: f.end, keys: [f.key], siteIds: f.siteIds };
  const edges = await rows<{ holder: string; counter_holder: string }>(
    ex,
    sql`WITH ${ledgerCtes(edgeFilter)}
        SELECT DISTINCT holder, counter_holder FROM entries
         WHERE kind IN ('transfer_in', 'transfer_out') AND counter_holder IS NOT NULL`,
  );
  const adj = new Map<string, Set<string>>();
  for (const e of edges) {
    for (const [a, b] of [
      [e.holder, e.counter_holder],
      [e.counter_holder, e.holder],
    ] as const) {
      if (!adj.has(a)) adj.set(a, new Set());
      adj.get(a)!.add(b);
    }
  }
  const set = new Set<string>([f.origin]);
  const queue = [f.origin];
  while (queue.length && set.size < 200) {
    const cur = queue.shift()!;
    for (const n of adj.get(cur) ?? []) {
      if (!set.has(n)) {
        set.add(n);
        queue.push(n);
      }
    }
  }
  const holders = [...set];

  // 2) Записи этих держателей по ключу + загрузки этих держателей (даже без позиции).
  const sub: LedgerFilter = { start: f.start, end: f.end, keys: [f.key], holders, siteIds: f.siteIds };
  const list = await rows<EntryRow>(ex, sql`${entriesUnionSql(sub, {})} ORDER BY u.at, u.kind DESC`);
  const uploads = await rows<{ upload_id: string; holder: string; at: Date | string; created_at: Date | string }>(
    ex,
    sql`SELECT u.id AS upload_id,
               CASE WHEN u.mol_id IS NOT NULL THEN 'mol:' || u.mol_id
                    ELSE 'contractor:' || u.contractor_customer_id END AS holder,
               u.as_of AS at, u.created_at
          FROM warehouse_uploads u
         WHERE u.cancelled_at IS NULL AND u.as_of >= ${ts(f.start)} AND u.as_of < ${ts(f.end)}
           AND (CASE WHEN u.mol_id IS NOT NULL THEN 'mol:' || u.mol_id
                     ELSE 'contractor:' || u.contractor_customer_id END) = ANY(${sql.param(holders)}::text[])`,
  );
  const entries = await toEntries(ex, list);

  // 3) Прогон: загрузка обнуляет держателя (по всем объектам), затем её строки.
  type Ev =
    | { t: number; order: number; kind: 'reset'; holder: string; uploadId: string }
    | { t: number; order: number; kind: 'entry'; idx: number };
  const evs: Ev[] = [];
  for (const u of uploads) {
    evs.push({
      t: new Date(u.at).getTime(),
      order: new Date(u.created_at).getTime(),
      kind: 'reset',
      holder: u.holder,
      uploadId: u.upload_id,
    });
  }
  entries.forEach((e, idx) => {
    evs.push({ t: new Date(e.at).getTime(), order: e.kind === 'upload' ? 1 : 2, kind: 'entry', idx });
  });
  // В одну секунду: сброс загрузки, затем её строки, затем движения.
  evs.sort((a, b) => a.t - b.t || rank(a) - rank(b));
  const bal = new Map<string, number>(); // holder|site → qty
  const latestUpload = new Map<string, string>(); // holder → действующая загрузка
  const out: (WarehouseEntry & { balanceAfter: string | null })[] = [];
  for (const ev of evs) {
    if (ev.kind === 'reset') {
      for (const k of [...bal.keys()]) if (k.startsWith(ev.holder + '|')) bal.set(k, 0);
      latestUpload.set(ev.holder, ev.uploadId);
      continue;
    }
    const e = entries[ev.idx]!;
    // Строки отменённой/заменённой загрузки на ту же дату не считаются.
    if (e.kind === 'upload' && latestUpload.get(e.holder.holder) !== e.uploadId) continue;
    const k = `${e.holder.holder}|${e.site.id}`;
    if (e.kind !== 'shipped' && e.kind !== 'storage') bal.set(k, round(Number(bal.get(k) ?? 0) + Number(e.qty)));
    out.push({ ...e, balanceAfter: e.kind === 'shipped' ? null : qtyText(bal.get(k)) });
  }
  function rank(e: Ev): number {
    if (e.kind === 'reset') return e.order / 1e15; // < 1
    return e.order;
  }

  const holderInfo = new Map(entries.map((e) => [e.holder.holder, e.holder] as const));
  const siteInfo = new Map(entries.map((e) => [e.site.id, e.site] as const));
  const now = [...bal.entries()]
    .filter(([, v]) => v !== 0)
    .map(([k, v]) => {
      const [holder, siteId] = k.split('|') as [string, string];
      return { holder: holderInfo.get(holder)!, site: siteInfo.get(siteId)!, qty: qtyText(v) };
    })
    .sort((a, b) => a.holder.name.localeCompare(b.holder.name, 'ru') || a.site.code.localeCompare(b.site.code));
  const last = [...entries].reverse().find((e) => e.kind !== 'shipped') ?? entries[entries.length - 1];
  return {
    name: last?.name ?? '',
    unit: last?.unit ?? '',
    purpose: last?.purpose ?? null,
    now,
    entries: out,
  };
}

function round(n: number): number {
  const v = Math.round(n * 10_000) / 10_000;
  return Object.is(v, -0) ? 0 : v;
}

// ─── Несопоставленные строки приёмок перемещений ───────────────────────────

/**
 * Подтверждённые приёмки по заявкам, где есть строки без связи со строкой заявки: такие
 * строки ни с одной стороны не переносятся, пока их не сопоставят в карточке приёмки.
 */
export async function loadUnmatched(
  ex: Exec,
  f: LedgerFilter,
): Promise<{ transferId: string; displayId: number; lines: number }[]> {
  const siteCond = f.siteIds
    ? sql`(t.from_site_id = ANY(${uuidArr(f.siteIds)}) OR t.to_site_id = ANY(${uuidArr(f.siteIds)}))`
    : sql`true`;
  const list = await rows<{ transfer_id: string; display_id: number | string; lines: number | string }>(
    ex,
    sql`SELECT t.id AS transfer_id, t.display_id, count(*) AS lines
          FROM transfers t
          JOIN deliveries d ON d.transfer_id = t.id AND NOT d.transfer_duplicate AND d.pending_deletion_at IS NULL
          JOIN statuses st ON st.id = d.status_id AND st.code = 'confirmed_mol'
          JOIN delivery_items di ON di.delivery_id = d.id AND di.transfer_item_id IS NULL
         WHERE COALESCE(d.confirmed_by_mol_at, d.arrived_at) >= ${ts(f.start)}
           AND COALESCE(d.confirmed_by_mol_at, d.arrived_at) < ${ts(f.end)}
           AND ${transferHolderFilter(f)} AND ${siteCond}
         GROUP BY t.id, t.display_id
         ORDER BY t.display_id`,
  );
  return list.map((r) => ({ transferId: r.transfer_id, displayId: Number(r.display_id), lines: Number(r.lines) }));
}

// ─── Остаток во времени ─────────────────────────────────────────────────────

export type TimelinePosition = { holder: string; siteId: string; key: string };
/** Остаток и «на хранении» сразу после записей в момент at (микросекунды эпохи). */
export type TimelineStep = { at: number; qty: number; stored: number };
export type Timeline = TimelinePosition & {
  name: string;
  unit: string;
  /** Был приход: загрузка, приёмка или перемещение к держателю. */
  known: boolean;
  steps: TimelineStep[];
  /** Перемещения, после которых у держателя стало меньше. */
  outs: { transferId: string; displayId: number; at: number }[];
};

/**
 * Остаток позиций после каждой записи книги — для проверки «не уйдёт ли в минус в
 * какой-то момент». Записи — те же, что у «Складов»; порядок — как в balanceCte и
 * storedCtes: загрузка начинает счёт заново и ограничивает хранение, движения того же
 * момента — после неё.
 */
export async function loadTimelines(
  ex: Exec,
  p: { start: Date; end: Date; positions: TimelinePosition[] },
): Promise<Timeline[]> {
  if (!p.positions.length) return [];
  const uniq = (list: string[]) => [...new Set(list)];
  const f: LedgerFilter = {
    start: p.start,
    end: p.end,
    holders: uniq(p.positions.map((x) => x.holder)),
    siteIds: uniq(p.positions.map((x) => x.siteId)),
    keys: uniq(p.positions.map((x) => x.key)),
  };
  type Row = {
    holder: string;
    site_id: string | null;
    key: string | null;
    name: string | null;
    unit: string | null;
    kind: string;
    at: string;
    seq: string;
    upload_id: string | null;
    qty: string;
    stored: string;
    transfer_id: string | null;
    display_id: number | string | null;
  };
  const micros = (col: string) => sql.raw(`(extract(epoch FROM ${col}) * 1000000)::bigint::text`);
  const list = await rows<Row>(
    ex,
    sql`
    WITH ${ledgerCtes(f)}
    SELECT e.holder, e.site_id, e.key, e.name, e.unit, e.kind, ${micros('e.at')} AS at, '0' AS seq,
           e.upload_id, e.qty::text AS qty, e.stored::text AS stored,
           e.transfer_id, e.transfer_display_id AS display_id
      FROM entries e
    UNION ALL
    SELECT h.holder, NULL, NULL, NULL, NULL, 'anchor', ${micros('h.at')}, ${micros('h.created_at')},
           h.upload_id, '0', '0', NULL, NULL
      FROM uploads_h h WHERE h.holder = ANY(${textArr(f.holders!)})`,
  );
  const anchors = new Map<string, Map<number, { id: string; seq: number }>>();
  for (const r of list) {
    if (r.kind !== 'anchor') continue;
    const own = anchors.get(r.holder) ?? new Map<number, { id: string; seq: number }>();
    const prev = own.get(Number(r.at));
    // Две загрузки на один момент — действует записанная позже.
    if (!prev || Number(r.seq) > prev.seq) own.set(Number(r.at), { id: r.upload_id!, seq: Number(r.seq) });
    anchors.set(r.holder, own);
  }
  return p.positions.map((pos) => {
    const own = list.filter(
      (r) => r.kind !== 'anchor' && r.holder === pos.holder && r.site_id === pos.siteId && r.key === pos.key,
    );
    const moves = own.filter((r) => r.kind !== 'upload');
    const loads = anchors.get(pos.holder) ?? new Map<number, { id: string; seq: number }>();
    const times = [...new Set([...loads.keys(), ...moves.map((m) => Number(m.at))])].sort((a, b) => a - b);
    let qty = 0;
    let stored = 0;
    const steps = times.map((at) => {
      const load = loads.get(at);
      if (load) {
        qty = own.filter((r) => r.upload_id === load.id).reduce((s, r) => s + Number(r.qty), 0);
        stored = Math.min(stored, qty);
      }
      for (const m of moves) {
        if (Number(m.at) !== at) continue;
        qty += Number(m.qty);
        stored += Number(m.stored);
      }
      return { at, qty, stored };
    });
    return {
      ...pos,
      name: own[0]?.name ?? '',
      unit: own[0]?.unit ?? '',
      known: own.some((r) => ['upload', 'receipt', 'transfer_in'].includes(r.kind)),
      steps,
      outs: moves
        .filter((m) => m.transfer_id && (Number(m.qty) < 0 || Number(m.stored) < 0))
        .map((m) => ({ transferId: m.transfer_id!, displayId: Number(m.display_id), at: Number(m.at) })),
    };
  });
}

/** Складской ключ строк заявки — тем же правилом, что у записей книги. */
export async function loadTransferKeys(ex: Exec, transferId: string): Promise<Map<string, string>> {
  const list = await rows<{ id: string; key: string }>(
    ex,
    sql`SELECT ti.id, ${TRANSFER_KEY} AS key FROM transfer_items ti WHERE ti.transfer_id = ${transferId}`,
  );
  return new Map(list.map((r) => [r.id, r.key]));
}
