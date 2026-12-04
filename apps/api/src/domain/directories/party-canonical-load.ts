// Справочник «Контрагенты заказчика» для сопоставления сторон при разборе.
// ~230 записей: держим индекс в памяти воркера 5 минут, чтобы не читать
// таблицу на каждый документ. Правка справочника доезжает до разбора с этой
// задержкой — показ на портале берёт название по ссылке и обновляется сразу.

import { customerCounterparties } from '../../db/schema.js';
import type { Db } from '../../db/client.js';
import { buildDirectoryIndex, type DirectoryIndex } from './party-canonical.js';

const TTL_MS = 5 * 60_000;
let cached: { at: number; index: DirectoryIndex } | null = null;

export async function loadPartyDirectoryIndex(db: Db): Promise<DirectoryIndex> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.index;
  const rows = await db
    .select({
      id: customerCounterparties.id,
      inn: customerCounterparties.inn,
      name: customerCounterparties.name,
      aliases: customerCounterparties.aliases,
    })
    .from(customerCounterparties);
  const index = buildDirectoryIndex(rows.map((r) => ({ ...r, aliases: r.aliases ?? [] })));
  cached = { at: Date.now(), index };
  return index;
}

/** Только для тестов: сбросить кэш после правки справочника. */
export function resetPartyDirectoryIndexCache(): void {
  cached = null;
}
