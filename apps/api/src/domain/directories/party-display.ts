// Показ сторон документа (покупатель, грузополучатель) по справочнику
// «Контрагенты заказчика» — миграция 0158, рубильник PARTY_CANONICAL_DISPLAY.
//
// Одно выражение для списка, сортировки, выгрузки и карточки: пока их было
// несколько, экран и файл показывали разное. При off — побайтно прежнее
// COALESCE(*_name_raw, контрагент).

import { sql as drSql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { PartyMatch } from '@matcheck/contracts';
import type { PartyCanonicalTrace } from '../../db/schema.js';
import { loadEnv } from '../../lib/env.js';
import type { PartyCanonical } from './party-canonical.js';

export function partyCanonicalDisplayOn(): boolean {
  return loadEnv().PARTY_CANONICAL_DISPLAY === 'on';
}

/** Название стороны: запись справочника → прочитанное → прежний контрагент по FK. */
export function partyDisplayNameSql(
  canonicalFk: AnyPgColumn,
  raw: AnyPgColumn,
  legacyName: AnyPgColumn,
): SQL<string | null> {
  return partyCanonicalDisplayOn()
    ? drSql<string | null>`COALESCE(
        (SELECT cc.name FROM customer_counterparties cc WHERE cc.id = ${canonicalFk}),
        ${raw}, ${legacyName})`
    : drSql<string | null>`COALESCE(${raw}, ${legacyName})`;
}

function toDto(c: PartyCanonical | undefined): PartyMatch | null {
  if (!c) return null;
  switch (c.mode) {
    case 'name_inn_conflict':
      return { mode: c.mode, innOwnerName: c.innOwnerName ?? null };
    case 'inn_suggestion':
      return { mode: c.mode, suggestedInn: c.suggestedInn, suggestedName: c.suggestedName ?? null };
    default:
      return { mode: c.mode };
  }
}

/** Поля подсказки для DTO документа; при выключенном показе — пусто. */
export function partyMatchFields(sd: {
  buyerNameRaw: string | null;
  consigneeNameRaw: string | null;
  partyCanonical: PartyCanonicalTrace | null;
}): {
  buyerNameRead?: string | null;
  consigneeNameRead?: string | null;
  buyerPartyMatch?: PartyMatch | null;
  consigneePartyMatch?: PartyMatch | null;
} {
  if (!partyCanonicalDisplayOn()) return {};
  return {
    buyerNameRead: sd.buyerNameRaw,
    consigneeNameRead: sd.consigneeNameRaw,
    buyerPartyMatch: toDto(sd.partyCanonical?.buyer),
    consigneePartyMatch: toDto(sd.partyCanonical?.consignee),
  };
}
