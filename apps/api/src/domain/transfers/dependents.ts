// Правка подтверждённой передачи (план temp/transfers-v2, правило 12): после неё ни в один
// момент «на хранении» не должно стать меньше нуля, а получатель — уйти в минус. Иначе
// материал, который он уже передал дальше, оказался бы «из ниоткуда».
//
// Проверка общая для всех входов: «Исправить количество», «Отменить передачу», правка
// приёмки на портале, пометка и снятие пометки, окончательное удаление, «Сделать
// основной». Сравнивается остаток до и после изменения в одной транзакции: отказ — только
// если стало хуже, чем было (минус, который был и раньше, правку не держит).
//
// Факт с планшета не отклоняется: он сохраняется, а у перемещения появляется
// предупреждение для менеджера (событие stock_warning).

import { mskDayEnd, mskToday, parseHolder } from '../warehouse/key.js';
import {
  loadHolderNames,
  loadTimelines,
  loadTransferKeys,
  type Timeline,
  type TimelinePosition,
} from '../warehouse/ledger.js';
import { readWarehouseStart } from '../warehouse/member-options.js';
import type { Db } from '../../db/client.js';
import { TransferError } from './errors.js';
import { appendTransferEvent } from './events.js';
import { loadMovements } from './movements.js';
import type { TransferRow, Tx } from './service.js';
import { isSameSite } from './sides.js';
import { lockStock } from './stock.js';

const EPS = 0.00005;
const text = (n: number) => String(Math.round(n * 10_000) / 10_000);

export type Shortage = {
  holder: string;
  name: string;
  unit: string;
  /** Не хватит «на хранении» (иначе — всего). */
  storage: boolean;
  /** Сколько получилось бы в худший момент (меньше нуля). */
  left: string;
  /** Перемещения, которые забрали материал раньше. */
  transfers: { id: string; displayId: number }[];
};

/** Остаток позиции на момент at — после последней записи не позже него. */
function atMoment(t: Timeline, at: number): { qty: number; stored: number } {
  let cur = { qty: 0, stored: 0 };
  for (const s of t.steps) {
    if (s.at > at) break;
    cur = s;
  }
  return cur;
}

function compare(
  before: Timeline,
  after: Timeline,
  selfId: string,
  checkTotal: boolean,
): Omit<Shortage, 'holder'>[] {
  const times = [...new Set([...before.steps, ...after.steps].map((s) => s.at))].sort((a, b) => a - b);
  let total = 0;
  let stored = 0;
  let firstDiff: number | null = null;
  let lastBad = 0;
  for (const at of times) {
    const was = atMoment(before, at);
    const now = atMoment(after, at);
    if (firstDiff === null && (now.qty !== was.qty || now.stored !== was.stored)) firstDiff = at;
    const worse = (k: 'qty' | 'stored') => now[k] < -EPS && now[k] < was[k] - EPS;
    if (worse('stored') && now.stored < stored) stored = now.stored;
    if (checkTotal && (before.known || after.known) && worse('qty') && now.qty < total) total = now.qty;
    if (worse('stored') || (checkTotal && worse('qty'))) lastBad = at;
  }
  const outs = new Map(
    after.outs
      .filter((o) => o.transferId !== selfId && o.at >= (firstDiff ?? 0) && o.at <= lastBad)
      .map((o) => [o.transferId, o]),
  );
  const base = {
    name: after.name || before.name,
    unit: after.unit || before.unit,
    transfers: [...outs.values()].map((o) => ({ id: o.transferId, displayId: o.displayId })),
  };
  return [
    ...(stored < 0 ? [{ ...base, storage: true, left: text(stored) }] : []),
    ...(total < 0 ? [{ ...base, storage: false, left: text(total) }] : []),
  ];
}

export type DependentsWatch = { shortages: () => Promise<Shortage[]> };

/**
 * Снимок остатка до изменения (под блокировкой держателей). shortages() после изменения —
 * чего не хватит. Между объектами отправителя не проверяем: рейс принимают по факту.
 */
export async function watchDependents(tx: Tx, t: TransferRow): Promise<DependentsWatch> {
  const { start } = await readWarehouseStart(tx as unknown as Db);
  if (!start) return { shortages: async () => [] };
  const [movements, keys] = [await loadMovements(tx, t.id), await loadTransferKeys(tx, t.id)];
  const sameSite = isSameSite(t);
  const positions = new Map<string, TimelinePosition & { checkTotal: boolean }>();
  for (const m of movements) {
    const key = keys.get(m.itemId!)!;
    for (const [end, receives] of [
      [m.from, false],
      [m.to, true],
    ] as const) {
      if (!end.holder) continue;
      const id = `${end.siteId}|${end.holder}|${key}`;
      const prev = positions.get(id);
      positions.set(id, {
        holder: end.holder,
        siteId: end.siteId,
        key,
        checkTotal: (prev?.checkTotal ?? false) || receives || sameSite,
      });
    }
  }
  const list = [...positions.values()];
  for (const siteId of [...new Set(list.map((p) => p.siteId))].sort()) {
    await lockStock(tx, list.filter((p) => p.siteId === siteId).map((p) => p.holder), siteId);
  }
  const load = () => loadTimelines(tx, { start, end: mskDayEnd(mskToday()), positions: list });
  const before = await load();
  return {
    shortages: async () => {
      const after = await load();
      return list.flatMap((p, i) =>
        compare(before[i]!, after[i]!, t.id, p.checkTotal).map((s) => ({ ...s, holder: p.holder })),
      );
    },
  };
}

async function describe(tx: Tx, list: Shortage[]): Promise<string> {
  const names = await loadHolderNames(tx, [...new Set(list.map((s) => s.holder))]);
  return list
    .map((s) => {
      const who = names.get(s.holder)?.name ?? '—';
      const label = parseHolder(s.holder)?.kind === 'mol' ? `МОЛ ${who}` : who;
      return `${label}: ${s.name} — ${s.storage ? 'на хранении ' : ''}получилось бы ${s.left} ${s.unit}`;
    })
    .join('; ');
}

const transfersOf = (list: Shortage[]) =>
  [...new Map(list.flatMap((s) => s.transfers).map((x) => [x.id, x])).values()].sort(
    (a, b) => a.displayId - b.displayId,
  );

/** Отказ, если изменение оставило кого-то без материала, который он уже передал. */
export async function assertNoShortages(tx: Tx, watch: DependentsWatch): Promise<void> {
  const list = await watch.shortages();
  if (!list.length) return;
  const later = transfersOf(list);
  throw new TransferError(
    409,
    'dependent_movements',
    `${later.length ? `Сначала исправьте ${later.length > 1 ? 'перемещения' : 'перемещение'} ${later.map((x) => `№ ${x.displayId}`).join(', ')}: материал уже передан дальше` : 'Не хватит материала'}. ${await describe(tx, list)}`,
    { transfers: later, shortages: list },
  );
}

/** Факт с планшета: сохраняется, а нехватка записывается предупреждением. */
export async function warnShortages(
  tx: Tx,
  t: TransferRow,
  watch: DependentsWatch,
  ctx: { deliveryId: string; actorUserId: string | null },
): Promise<void> {
  const list = await watch.shortages();
  if (!list.length) return;
  await appendTransferEvent(tx, {
    transferId: t.id,
    eventKey: `stock_warning:${ctx.deliveryId}:${Date.now()}`,
    event: 'stock_warning',
    source: 'system',
    actorUserId: ctx.actorUserId,
    deliveryId: ctx.deliveryId,
    details: { text: await describe(tx, list), transfers: transfersOf(list) },
  });
}

/** Изменение приёмки по заявке под проверкой: портал — отказ, планшет — предупреждение. */
export async function guardDependents<T>(
  tx: Tx,
  t: TransferRow,
  ctx: { source: 'portal' | 'tablet'; deliveryId: string; actorUserId: string | null },
  change: () => Promise<T>,
): Promise<T> {
  const watch = await watchDependents(tx, t);
  const out = await change();
  if (ctx.source === 'tablet') await warnShortages(tx, t, watch, ctx);
  else await assertNoShortages(tx, watch);
  return out;
}
