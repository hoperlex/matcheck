// Движения перемещения (0177) — единственное место, где стороны заявки превращаются в
// «откуда → куда» по каждой строке. По ним считаются остатки и история в «Складах»
// (domain/warehouse/ledger.ts), предпросмотр «Что изменится», получатель приёмки,
// карточка, бланки и тело для 1С.
//
// Формула — только в SQL (как ключ позиции в warehouse/key.ts): вторая копия на JS
// разошлась бы. Для несохранённой заявки те же выражения считаются над строками из
// параметра (loadDraftMovements).
//
// Конец движения — {держатель, объект, часть}; часть «на хранении» бывает только у
// подрядчика: материал сдан на Центральный склад, но остаётся за ним.
//   • Отправитель: МОЛ или подрядчик (из «свободно»); склад — держатель строки, у
//     подрядчика часть указана в строке (from_storage).
//   • Получатель: МОЛ или подрядчик («свободно»); склад — подрядчик-владелец, часть «на
//     хранении» (central_custody = 'owner'), иначе принимающий МОЛ.
//   • «Через склад» — пометка в документе, движение одно. Два движения через МОЛ склада —
//     только у заявок, где он записан (via_mol_id, до 24.12.2026).
//   • Держатель и объект не меняются — движение вида storage: «числится» то же.

import { sql, type SQL } from 'drizzle-orm';
import type { Db } from '../../db/client.js';

type Exec = Pick<Db, 'execute'>;

/**
 * Стороны с учётом записей прежнего вида (from_kind NULL): вид — из owner_kind,
 * подрядчик — contractor_customer_id на обеих сторонах.
 */
export function sideSql(t = 't') {
  const c = (name: string) => sql.raw(`${t}.${name}`);
  const legacyContractor = sql`CASE WHEN ${c('from_kind')} IS NULL AND ${c('owner_kind')} = 'contractor'
    THEN ${c('contractor_customer_id')} END`;
  return {
    fromKind: sql`COALESCE(${c('from_kind')}, ${c('owner_kind')})`,
    toKind: sql`COALESCE(${c('to_kind')}, ${c('owner_kind')})`,
    fromContractorId: sql`COALESCE(${c('from_contractor_id')}, ${legacyContractor})`,
    toContractorId: sql`COALESCE(${c('to_contractor_id')}, ${legacyContractor})`,
  };
}

const holderExpr = (kind: SQL, molId: SQL, contractorId: SQL) => sql`(CASE ${kind}
    WHEN 'mol' THEN 'mol:' || ${molId}
    WHEN 'contractor' THEN 'contractor:' || ${contractorId} END)`;

/** Держатель, с которого уходит строка: сторона-отправитель или, у склада, сама строка. */
export function senderSql(t = 't', ti = 'ti'): { holder: SQL; stored: SQL } {
  const s = sideSql(t);
  const l = (name: string) => sql.raw(`${ti}.${name}`);
  return {
    holder: sql`(CASE WHEN ${s.fromKind} = 'central'
        THEN COALESCE('mol:' || ${l('holder_mol_id')}, 'contractor:' || ${l('holder_contractor_id')})
        ELSE ${holderExpr(s.fromKind, sql.raw(`${t}.from_mol_id`), s.fromContractorId)} END)`,
    stored: sql`(${s.fromKind} = 'central' AND ${l('from_storage')})`,
  };
}

/** У кого строка окажется в конце; NULL — принимающий МОЛ ещё не выбран. */
export function recipientSql(t = 't', ti = 'ti'): { holder: SQL; stored: SQL } {
  const s = sideSql(t);
  const sender = senderSql(t, ti);
  const custody = sql.raw(`${t}.central_custody`);
  // Подрядчик сдал на склад и остаётся владельцем.
  const kept = sql`(${s.toKind} = 'central' AND ${custody} = 'owner' AND ${sender.holder} LIKE 'contractor:%')`;
  return {
    holder: sql`(CASE WHEN ${kept} THEN ${sender.holder}
        WHEN ${s.toKind} = 'central' THEN 'mol:' || ${sql.raw(`${t}.to_mol_id`)}
        ELSE ${holderExpr(s.toKind, sql.raw(`${t}.to_mol_id`), s.toContractorId)} END)`,
    stored: kept,
  };
}

/** Строка проходит через МОЛ склада двумя движениями: он записан в заявке. */
function viaMolSql(t: string, ti: string): SQL {
  return sql`(${sql.raw(`${t}.via_central`)} AND ${sql.raw(`${t}.via_mol_id`)} IS NOT NULL
    AND NOT (${sql.raw(`${t}.central_custody`)} IS NOT DISTINCT FROM 'owner'
             AND ${senderSql(t, ti).holder} LIKE 'contractor:%'))`;
}

/**
 * LATERAL-подзапрос движений строки `ti` заявки `t` под псевдонимом `m`:
 * seq, kind, from_holder, from_site_id, from_stored, to_holder, to_site_id, to_stored.
 * Подключать как `JOIN ${movementsLateral()} ON true`.
 */
export function movementsLateral(t = 't', ti = 'ti', alias = 'm'): SQL {
  const col = (name: string) => sql.raw(`${t}.${name}`);
  const sender = senderSql(t, ti);
  const dest = recipientSql(t, ti);
  return sql`LATERAL (
    SELECT v.seq, v.from_holder, v.from_site_id, v.from_stored, v.to_holder, v.to_site_id, v.to_stored,
           CASE WHEN v.from_holder = v.to_holder AND v.from_site_id = v.to_site_id
                THEN 'storage' ELSE 'move' END AS kind
      FROM (SELECT ${viaMolSql(t, ti)} AS two) x
     CROSS JOIN LATERAL (VALUES
       (1, ${sender.holder}, ${col('from_site_id')}, ${sender.stored},
        CASE WHEN x.two THEN 'mol:' || ${col('via_mol_id')} ELSE ${dest.holder} END,
        CASE WHEN x.two THEN ${col('via_site_id')} ELSE ${col('to_site_id')} END,
        CASE WHEN x.two THEN false ELSE ${dest.stored} END),
       (2, 'mol:' || ${col('via_mol_id')}, ${col('via_site_id')}, false,
        ${dest.holder}, ${col('to_site_id')}, ${dest.stored})
     ) v(seq, from_holder, from_site_id, from_stored, to_holder, to_site_id, to_stored)
     WHERE v.seq = 1 OR x.two
  ) ${sql.raw(alias)}`;
}

export type MovementRow = {
  /** Порядковый номер строки в заявке (с 1). */
  lineNo: number;
  itemId: string | null;
  seq: number;
  kind: 'move' | 'storage';
  from: { holder: string | null; siteId: string; storage: boolean };
  to: { holder: string | null; siteId: string; storage: boolean };
};

type RawMovement = {
  line_no: number;
  item_id: string | null;
  seq: number;
  kind: 'move' | 'storage';
  from_holder: string | null;
  from_site_id: string;
  from_stored: boolean;
  to_holder: string | null;
  to_site_id: string;
  to_stored: boolean;
};

const toRow = (r: RawMovement): MovementRow => ({
  lineNo: Number(r.line_no),
  itemId: r.item_id,
  seq: Number(r.seq),
  kind: r.kind,
  from: { holder: r.from_holder, siteId: r.from_site_id, storage: r.from_stored },
  to: { holder: r.to_holder, siteId: r.to_site_id, storage: r.to_stored },
});

const MOVE_COLS = sql`m.seq, m.kind, m.from_holder, m.from_site_id, m.from_stored,
  m.to_holder, m.to_site_id, m.to_stored`;

/** Движения сохранённой заявки. */
export async function loadMovements(ex: Exec, transferId: string): Promise<MovementRow[]> {
  const rows = await ex.execute<RawMovement>(sql`
    SELECT ti.line_no, ti.id AS item_id, ${MOVE_COLS}
      FROM transfers t
      JOIN transfer_items ti ON ti.transfer_id = t.id
      JOIN ${movementsLateral()} ON true
     WHERE t.id = ${transferId}
     ORDER BY ti.line_no, m.seq`);
  return [...rows].map(toRow);
}

/** Поля заявки, от которых зависят движения. */
export type DraftSides = {
  fromKind: 'central' | 'mol' | 'contractor';
  toKind: 'central' | 'mol' | 'contractor';
  fromSiteId: string;
  toSiteId: string;
  fromMolId: string | null;
  toMolId: string | null;
  fromContractorId: string | null;
  toContractorId: string | null;
  viaCentral: boolean;
  viaSiteId: string | null;
  viaMolId: string | null;
  centralCustody: 'owner' | 'su10' | null;
};
export type DraftLine = {
  holderMolId: string | null;
  holderContractorId: string | null;
  fromStorage: boolean;
};

/** Движения несохранённой заявки — теми же выражениями, что и у сохранённой. */
export async function loadDraftMovements(
  ex: Exec,
  d: DraftSides,
  lines: DraftLine[],
): Promise<MovementRow[]> {
  const items = JSON.stringify(
    lines.map((l, i) => ({
      line_no: i + 1,
      holder_mol_id: l.holderMolId,
      holder_contractor_id: l.holderContractorId,
      from_storage: l.fromStorage,
    })),
  );
  const rows = await ex.execute<RawMovement>(sql`
    WITH t AS (
      SELECT 'mol'::text AS owner_kind, NULL::uuid AS contractor_customer_id,
             ${d.fromKind}::text AS from_kind, ${d.toKind}::text AS to_kind,
             ${d.fromSiteId}::uuid AS from_site_id, ${d.toSiteId}::uuid AS to_site_id,
             ${d.fromMolId}::uuid AS from_mol_id, ${d.toMolId}::uuid AS to_mol_id,
             ${d.fromContractorId}::uuid AS from_contractor_id, ${d.toContractorId}::uuid AS to_contractor_id,
             ${d.viaCentral}::boolean AS via_central, ${d.viaSiteId}::uuid AS via_site_id,
             ${d.viaMolId}::uuid AS via_mol_id, ${d.centralCustody}::text AS central_custody
    ), ti AS (
      SELECT * FROM jsonb_to_recordset(${items}::text::jsonb)
        AS x(line_no int, holder_mol_id uuid, holder_contractor_id uuid, from_storage boolean)
    )
    SELECT ti.line_no, NULL::uuid AS item_id, ${MOVE_COLS}
      FROM t CROSS JOIN ti JOIN ${movementsLateral()} ON true
     ORDER BY ti.line_no, m.seq`);
  return [...rows].map(toRow);
}
