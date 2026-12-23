// «Что изменится»: движения и остаток «было → станет» до записи. Считает теми же
// функциями, что потом проводят передачу (movements.ts, stock.ts и книга «Складов»), и
// ничего не пишет.
//
// Чужой остаток показывается только тем, кому открыты «Склады» (админ, менеджер):
// «Пользователь» видит свой, инспектор — только сколько прибавится и убавится.

import type {
  TransferCardPreview,
  TransferPreview,
  TransferPreviewResponse,
} from '@matcheck/contracts';
import { inArray } from 'drizzle-orm';
import { sites } from '../../db/schema.js';
import type { Db } from '../../db/client.js';
import { mskDayEnd, mskToday, parseHolder } from '../warehouse/key.js';
import { loadHolderNames, loadStockPositions, type StockPosition } from '../warehouse/ledger.js';
import { readWarehouseStart } from '../warehouse/member-options.js';
import { TransferError } from './errors.js';
import { factQty, loadItems } from './facts.js';
import type { MovementRow } from './movements.js';
import {
  bodyOfRow,
  loadFacts,
  normalizeBody,
  stockLines,
  transferHolderScope,
  transferRowFor,
  validateBody,
  type NormalizedBody,
  type TransferActor,
} from './service.js';
import { isSameSite, resolveSides } from './sides.js';
import { evaluateStock } from './stock.js';

const text = (n: number) => String(Math.round(n * 10_000) / 10_000 || 0);

/** Предпросмотр формы: новая заявка или правка открытой (transferId). */
export async function previewTransfer(
  db: Db,
  input: TransferPreview,
  actor: TransferActor,
): Promise<TransferPreviewResponse> {
  if (input.transferId) await transferRowFor(db, input.transferId, actor);
  const body = normalizeBody(input);
  const { movements } = await validateBody(db, body);
  return build(db, body, movements, actor, input.transferId);
}

/** Предпросмотр сохранённой заявки: согласующему и подтверждающему. */
export async function previewTransferCard(
  db: Db,
  id: string,
  input: TransferCardPreview,
  actor: TransferActor,
): Promise<TransferPreviewResponse> {
  const t = await transferRowFor(db, id, actor);
  const facts = await loadFacts(db, id);
  if (facts.delivery?.statusCode === 'confirmed_mol') {
    throw new TransferError(409, 'already_received', 'Перемещение уже принято');
  }
  const rows = await loadItems(db, id);
  const body = bodyOfRow(t, rows);
  if (input.toMolId && body.sides.toKind !== 'contractor') body.sides.toMolId = input.toMolId;
  if (input.viaMolId && body.sides.viaCentral) body.sides.viaMolId = input.viaMolId;
  if (input.centralCustody && body.sides.centralCustody) {
    body.sides.centralCustody = input.centralCustody;
  }
  if (input.items) {
    const received = factQty(rows, input.items);
    body.items = body.items.flatMap((i) => {
      const qty = received.has(i.id!) ? received.get(i.id!) : i.qty;
      return Number(qty ?? 0) > 0 ? [{ ...i, qty: qty! }] : [];
    });
  }
  if (!body.items.length) return { sameSite: isSameSite(t), lines: [], changes: [] };
  const { sides, movements } = await resolveSides(db, {
    sides: body.sides,
    lines: body.items,
    legacy: body.legacy,
  });
  body.sides = sides;
  return build(db, body, movements, actor, id);
}

async function build(
  db: Db,
  body: NormalizedBody,
  movements: MovementRow[],
  actor: TransferActor,
  exceptTransferId?: string,
): Promise<TransferPreviewResponse> {
  const lines = stockLines(body.items, movements);
  const stock = await evaluateStock(db, {
    siteId: body.sides.fromSiteId,
    lines,
    ...(exceptTransferId ? { exceptTransferId } : {}),
  });

  // Чистое изменение по (объект, держатель, позиция): «через склад» у МОЛ склада — ноль.
  type Change = {
    holder: string | null;
    siteId: string;
    key: string;
    lineNo: number;
    qty: number;
    stored: number;
  };
  const changes = new Map<string, Change>();
  for (const m of movements) {
    const { key } = stock[m.lineNo - 1]!;
    const qty = Number(lines[m.lineNo - 1]!.qty);
    for (const [end, sign] of [
      [m.from, -1],
      [m.to, 1],
    ] as const) {
      const id = `${end.siteId}|${end.holder ?? ''}|${key}`;
      const c = changes.get(id) ?? {
        holder: end.holder,
        siteId: end.siteId,
        key,
        lineNo: m.lineNo,
        qty: 0,
        stored: 0,
      };
      c.qty += sign * qty;
      if (end.storage) c.stored += sign * qty;
      changes.set(id, c);
    }
  }
  const list = [...changes.values()].filter((c) => text(c.qty) !== '0' || text(c.stored) !== '0');

  const { start } = await readWarehouseStart(db);
  const siteIds = [...new Set(list.map((c) => c.siteId))];
  const positions = new Map<string, StockPosition>();
  if (start) {
    for (const siteId of siteIds) {
      const own = list.filter((c) => c.siteId === siteId && c.holder !== null);
      const found = await loadStockPositions(db, {
        start,
        end: mskDayEnd(mskToday()),
        holders: [...new Set(own.map((c) => c.holder!))],
        siteIds: [siteId],
        match: { keys: [...new Set(own.map((c) => c.key))], bares: [], serials: [] },
      });
      for (const p of found) positions.set(`${siteId}|${p.holder}|${p.key}`, p);
    }
  }
  const [names, siteRows] = await Promise.all([
    loadHolderNames(db, [...new Set(list.flatMap((c) => (c.holder ? [c.holder] : [])))]),
    siteIds.length
      ? db
          .select({ id: sites.id, code: sites.code, name: sites.name })
          .from(sites)
          .where(inArray(sites.id, siteIds))
      : Promise.resolve([]),
  ]);

  const scope = transferHolderScope(actor);
  const own = scope && scope !== 'none' ? `${scope.kind}:${scope.id}` : null;
  const seesBalance = (holder: string | null) =>
    start !== null &&
    holder !== null &&
    (actor.role === 'admin' || actor.role === 'manager' || holder === own);

  return {
    sameSite: isSameSite(body.sides),
    lines: stock.map((s, i) => ({
      lineNo: i + 1,
      status: s.status,
      available: s.available,
      sourceKey: s.bound?.sourceKey ?? null,
      purpose: s.bound?.purpose ?? null,
      types: s.types,
      candidates: s.candidates,
    })),
    changes: list
      .sort((a, b) => a.lineNo - b.lineNo || a.qty - b.qty)
      .map((c) => {
        const item = body.items[c.lineNo - 1]!;
        const pos = positions.get(`${c.siteId}|${c.holder}|${c.key}`);
        const shown = seesBalance(c.holder);
        const change = (was: number, delta: number) => ({
          before: shown ? text(was) : null,
          after: shown ? text(was + delta) : null,
          delta: text(delta),
        });
        const h = c.holder ? parseHolder(c.holder) : null;
        const site = siteRows.find((s) => s.id === c.siteId);
        const stored = Number(pos?.stored ?? 0);
        return {
          holder: h
            ? {
                kind: h.kind === 'mol' ? ('mol' as const) : ('contractor' as const),
                id: h.id,
                name: names.get(c.holder!)?.name ?? '—',
              }
            : null,
          site: { id: c.siteId, code: site?.code ?? '—', name: site?.name ?? '—' },
          name: item.nameRaw,
          unit: item.unit,
          purpose: pos?.purpose ?? stock[c.lineNo - 1]!.bound?.purpose ?? item.purpose,
          qty: change(Number(pos?.qty ?? 0), c.qty),
          stored: c.stored !== 0 || (shown && stored !== 0) ? change(stored, c.stored) : null,
        };
      }),
  };
}
