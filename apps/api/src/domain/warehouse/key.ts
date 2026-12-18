// Склады (план temp/warehouse/plan-2026-12-17.md): ключ складской позиции и держатель.
//
// Ключ — одна формула для всех источников (загрузка, приёмка, строка заявки):
//   ОС с инвентарным номером — 'inv:<номер>';
//   иначе 'n:<имя>|<ед.>|<признак>', имя = lower, ё→е, пробелы схлопнуты; единица —
//   lower без пробелов и точек, ²³ → 23 («пог. м» = «пог.м», «м2» = «м²»).
// material_id в ключ не входит: позиция из файла (по имени) и та же позиция из приёмки
// (с material_id) иначе разошлись бы. Признак входит: давальческое и реализация одной
// и той же арматуры — разные позиции.
//
// Ключ считается только в SQL (positionKeySql): клиенту он приходит готовым и
// возвращается в строке заявки (sourceKey). Своей копии формулы на JS нет — две
// реализации (регулярки JS и PostgreSQL по-разному понимают пробелы) разошлись бы.

import { sql, type SQL } from 'drizzle-orm';
import { HOLDER_RE, type WarehouseHolderKind } from '@matcheck/contracts';

export type KeyColumns = {
  itemKind: SQL;
  inventoryNumber: SQL;
  name: SQL;
  unit: SQL;
  purpose: SQL;
};

export function positionKeySql(c: KeyColumns): SQL {
  return sql`(CASE
    WHEN ${c.itemKind}::text = 'asset' AND NULLIF(btrim(${c.inventoryNumber}), '') IS NOT NULL
      THEN 'inv:' || lower(btrim(${c.inventoryNumber}))
    ELSE 'n:' || lower(regexp_replace(btrim(translate(${c.name}, 'Ёё', 'Ее')), '\\s+', ' ', 'g'))
      || '|' || lower(translate(regexp_replace(${c.unit}, '[[:space:].]', '', 'g'), '²³', '23'))
      || '|' || COALESCE(${c.purpose}, '')
  END)`;
}

/** Колонки таблицы под псевдонимом: positionKeyOf('ti') → ключ строки transfer_items. */
export function positionKeyOf(alias: string, opts: { purpose?: SQL } = {}): SQL {
  const col = (name: string) => sql.raw(`${alias}.${name}`);
  return positionKeySql({
    itemKind: col('item_kind'),
    inventoryNumber: col('inventory_number'),
    name: col('name_raw'),
    unit: col('unit'),
    purpose: opts.purpose ?? col('purpose'),
  });
}

export type HolderRef = { kind: WarehouseHolderKind; id: string };

export function parseHolder(raw: string): HolderRef | null {
  if (!HOLDER_RE.test(raw)) return null;
  const idx = raw.indexOf(':');
  return { kind: raw.slice(0, idx) as WarehouseHolderKind, id: raw.slice(idx + 1).toLowerCase() };
}

export function holderRef(h: HolderRef): string {
  return `${h.kind}:${h.id}`;
}

// ─── Даты: календарные дни по Москве ────────────────────────────────────────
// Москва без перехода на летнее время с 2014 года — смещение постоянное.

export function mskDayStart(day: string): Date {
  return new Date(`${day}T00:00:00+03:00`);
}

/** Начало следующего дня: остаток «на день» — на этот момент (исключая его). */
export function mskDayEnd(day: string): Date {
  return new Date(mskDayStart(day).getTime() + 24 * 3600 * 1000);
}

export function mskToday(now: Date = new Date()): string {
  return now.toLocaleDateString('en-CA', { timeZone: 'Europe/Moscow' });
}

export function mskDayOf(at: Date): string {
  return mskToday(at);
}
