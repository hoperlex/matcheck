// Остаток отправителя для перемещения (0177): к какой складской позиции относится строка,
// сколько доступно и какого типа материал. Считается по книге складов
// (warehouse/ledger.ts), своя заявка из резерва исключается.
//
// «Доступно» — по части позиции: «свободно» или «на хранении», за вычетом груза в пути и
// других открытых заявок. Проверяется сумма строк с одной позицией и частью.
//
// Позиция отправителю известна, если по ней был приход: загрузка, приёмка или
// перемещение к нему. Известная с нулём — «доступно 0»; неизвестная — «нет в остатках»
// (у большинства подрядчиков остатков в MatCheck ещё нет): передать можно, у отправителя
// останется честный минус. С хранения сверх сданного выдать нельзя никогда.

import { sql } from 'drizzle-orm';
import type { DeliveryPurpose, MaterialType, TransferStockStatus } from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import { mskDayEnd, mskToday, positionKeyOf } from '../warehouse/key.js';
import { loadStockPositions, type StockPosition } from '../warehouse/ledger.js';
import { readWarehouseStart } from '../warehouse/member-options.js';
import { TransferError } from './errors.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type DbOrTx = Db | Tx;

export type StockLine = {
  /** Держатель строки: mol:<id> / contractor:<id>. */
  holder: string;
  fromStorage: boolean;
  itemKind: 'material' | 'asset';
  sourceKey: string | null;
  inventoryNumber: string | null;
  serialNumber: string | null;
  nameRaw: string;
  unit: string;
  purpose: DeliveryPurpose | null;
  qty: string;
};

export type StockCandidate = Pick<
  StockPosition,
  'key' | 'name' | 'unit' | 'purpose' | 'inventoryNumber'
> & { available: string };

export type StockResult = {
  status: TransferStockStatus;
  /** Ключ позиции, по которому строка пройдёт в книге. */
  key: string;
  /** Привязка: ключ и признак найденной позиции; null — позиции нет. */
  bound: { sourceKey: string; purpose: DeliveryPurpose | null } | null;
  /** Доступно в части строки; null — позиции нет. */
  available: string | null;
  types: MaterialType[];
  candidates: StockCandidate[];
};

/**
 * Блокировка остатка держателей на объекте до конца транзакции: две заявки на одну
 * позицию проверяются по очереди. Порядок — по возрастанию ключа, после блокировки
 * самой заявки, поэтому взаимной блокировки нет.
 */
export async function lockStock(tx: Tx, holders: Iterable<string>, siteId: string): Promise<void> {
  for (const h of [...new Set(holders)].sort()) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`stock:${siteId}:${h}`}, 0))`);
  }
}

const num = (v: string) => Math.round(Number(v) * 10_000);
const text = (n: number) => String(n / 10_000);

/** Ключ строки как у книги и он же без признака — для поиска позиции по названию. */
async function lineKeys(ex: DbOrTx, lines: StockLine[]): Promise<{ key: string; bare: string }[]> {
  const items = JSON.stringify(
    lines.map((l, i) => ({
      idx: i,
      item_kind: l.itemKind,
      inventory_number: l.inventoryNumber,
      name_raw: l.nameRaw,
      unit: l.unit,
      purpose: l.purpose,
      source_key: l.sourceKey,
    })),
  );
  const rows = await ex.execute<{ key: string; bare: string }>(sql`
    SELECT COALESCE(x.source_key, ${positionKeyOf('x')}) AS key,
           ${positionKeyOf('x', { purpose: sql`NULL::text` })} AS bare
      FROM jsonb_to_recordset(${items}::text::jsonb)
        AS x(idx int, item_kind text, inventory_number text, name_raw text, unit text, purpose text, source_key text)
     ORDER BY x.idx`);
  return [...rows];
}

export async function evaluateStock(
  ex: DbOrTx,
  a: { siteId: string; lines: StockLine[]; exceptTransferId?: string },
): Promise<StockResult[]> {
  if (!a.lines.length) return [];
  const { start } = await readWarehouseStart(ex as Db);
  const keys = await lineKeys(ex, a.lines);
  // Учёт складов не начат — остатков нет, проверять нечего.
  const positions = start
    ? await loadStockPositions(ex, {
        start,
        end: mskDayEnd(mskToday()),
        holders: [...new Set(a.lines.map((l) => l.holder))],
        siteIds: [a.siteId],
        match: {
          keys: keys.map((k) => k.key),
          bares: keys.map((k) => k.bare),
          serials: a.lines.flatMap((l) => (l.itemKind === 'asset' && l.serialNumber ? [l.serialNumber] : [])),
        },
        ...(a.exceptTransferId ? { exceptTransferId: a.exceptTransferId } : {}),
      })
    : [];

  const part = (p: StockPosition, stored: boolean) => (stored ? p.storedAvailable : p.freeAvailable);
  const found = a.lines.map((l, i) => {
    const pool = positions.filter((p) => p.holder === l.holder);
    const exact = pool.find((p) => p.key === keys[i]!.key);
    if (l.sourceKey) return { pos: exact ?? null, candidates: [] as StockPosition[] };
    if (l.itemKind === 'asset') {
      // ОС — только по номеру; без номеров позицию выбирает человек.
      if (l.inventoryNumber) return { pos: exact ?? null, candidates: [] };
      const hits = l.serialNumber
        ? pool.filter((p) => p.serials.includes(l.serialNumber!))
        : pool.filter((p) => p.bare === keys[i]!.bare);
      return l.serialNumber && hits.length === 1
        ? { pos: hits[0]!, candidates: [] }
        : { pos: null, candidates: hits };
    }
    if (l.purpose) return { pos: exact ?? null, candidates: [] };
    // Материал к ОС с инвентарным номером не привязывается, даже если название совпало.
    const hits = pool.filter((p) => p.bare === keys[i]!.bare && !p.key.startsWith('inv:'));
    return hits.length === 1 ? { pos: hits[0]!, candidates: [] } : { pos: null, candidates: hits };
  });

  const groupOf = (i: number) =>
    `${a.lines[i]!.holder}|${a.lines[i]!.fromStorage}|${found[i]!.pos?.key ?? keys[i]!.key}`;
  const requested = new Map<string, number>();
  a.lines.forEach((l, i) => requested.set(groupOf(i), (requested.get(groupOf(i)) ?? 0) + num(l.qty)));

  return a.lines.map((l, i) => {
    const { pos, candidates } = found[i]!;
    const base = {
      key: pos?.key ?? keys[i]!.key,
      bound: pos ? { sourceKey: pos.key, purpose: pos.purpose } : null,
      types: pos?.types ?? [],
    };
    if (!pos && candidates.length) {
      return {
        ...base,
        status: 'ambiguous' as const,
        available: null,
        candidates: candidates.map((p) => ({
          key: p.key,
          name: p.name,
          unit: p.unit,
          purpose: p.purpose,
          inventoryNumber: p.inventoryNumber,
          available: part(p, l.fromStorage),
        })),
      };
    }
    // Выбранная из остатков, известная и взятая с хранения — строго; иначе «нет в остатках».
    const strict = l.fromStorage || l.sourceKey !== null || pos?.known === true;
    if (!strict || !start) return { ...base, status: 'unknown' as const, available: null, candidates: [] };
    const available = pos ? part(pos, l.fromStorage) : '0';
    const enough = requested.get(groupOf(i))! <= num(available);
    return {
      ...base,
      status: enough ? ('ok' as const) : ('not_enough' as const),
      available,
      candidates: [],
    };
  });
}

/** Показывать ли остаток держателя тому, кому уйдёт отказ. */
export type SeesHolder = (holder: string) => boolean;

export function assertUnambiguous(lines: StockLine[], stock: StockResult[], sees: SeesHolder): void {
  const bad = stock.flatMap((s, i) => (s.status === 'ambiguous' ? [i] : []));
  if (!bad.length) return;
  throw new TransferError(
    400,
    'ambiguous_position',
    `Уточните позицию — выберите из остатков: ${bad
      .map((i) => `${i + 1}. ${lines[i]!.nameRaw}`)
      .join('; ')}`,
    {
      lines: bad.map((i) => ({
        lineNo: i + 1,
        candidates: sees(lines[i]!.holder) ? stock[i]!.candidates : [],
      })),
    },
  );
}

/**
 * На одном объекте позицию нельзя передать сверх доступного. Количества называются только
 * тому, кому виден остаток отправителя: получателю — лишь то, что числится меньше.
 */
export function assertEnough(lines: StockLine[], stock: StockResult[], sees: SeesHolder): void {
  const bad = stock.flatMap((s, i) => (s.status === 'not_enough' ? [i] : []));
  if (!bad.length) return;
  const total = (i: number) =>
    stock.reduce(
      (sum, s, j) =>
        s.key === stock[i]!.key &&
        lines[j]!.holder === lines[i]!.holder &&
        lines[j]!.fromStorage === lines[i]!.fromStorage
          ? sum + num(lines[j]!.qty)
          : sum,
      0,
    );
  throw new TransferError(
    409,
    'not_enough_stock',
    bad
      .map((i) => {
        if (!sees(lines[i]!.holder)) {
          return `${lines[i]!.nameRaw}: у отправителя числится меньше, чем указано`;
        }
        const where = lines[i]!.fromStorage ? 'на хранении доступно' : 'доступно';
        return `${lines[i]!.nameRaw}: ${where} ${stock[i]!.available}, указано ${text(total(i))}`;
      })
      .filter((v, i, all) => all.indexOf(v) === i)
      .join('; '),
    {
      lines: bad.map((i) => ({
        lineNo: i + 1,
        ...(sees(lines[i]!.holder) && {
          available: stock[i]!.available,
          requested: text(total(i)),
        }),
        fromStorage: lines[i]!.fromStorage,
      })),
    },
  );
}
