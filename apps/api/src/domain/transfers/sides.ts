// Стороны перемещения (0177): перевод запроса и строки БД в один вид и проверки, которые
// зависят от того, кто кому передаёт. Движения считает movements.ts — здесь только
// правила: кому нужен МОЛ склада, когда спрашивается хранение, один ли итоговый
// получатель, не совпадает ли держатель.

import { eq, inArray } from 'drizzle-orm';
import type { TransferCreate } from '@matcheck/contracts';
import { customerCounterparties, responsiblePersons } from '../../db/schema.js';
import type { transferItems, transfers } from '../../db/schema.js';
import type { Db } from '../../db/client.js';
import { holderRef } from '../warehouse/key.js';
import { TransferError } from './errors.js';
import { loadDraftMovements, type DraftLine, type DraftSides, type MovementRow } from './movements.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type DbOrTx = Db | Tx;
type TransferRow = typeof transfers.$inferSelect;
type ItemRow = typeof transferItems.$inferSelect;

export type Sides = DraftSides;
export type SideLine = DraftLine;

/** Поля прежнего вида, которые пишутся вместе со сторонами (старые клиенты читают их). */
export type LegacyOwner = { ownerKind: 'mol' | 'contractor'; contractorCustomerId: string | null };

export function legacyOwnerOf(s: Pick<Sides, 'fromKind' | 'fromContractorId'>): LegacyOwner {
  return s.fromKind === 'contractor'
    ? { ownerKind: 'contractor', contractorCustomerId: s.fromContractorId }
    : { ownerKind: 'mol', contractorCustomerId: null };
}

/** Стороны заявки из БД; запись прежнего вида (from_kind NULL) — по owner_kind. */
export function sidesOf(t: TransferRow): Sides {
  const legacyContractor =
    t.fromKind === null && t.ownerKind === 'contractor' ? t.contractorCustomerId : null;
  return {
    fromKind: t.fromKind ?? t.ownerKind,
    toKind: t.toKind ?? t.ownerKind,
    fromSiteId: t.fromSiteId,
    toSiteId: t.toSiteId,
    fromMolId: t.fromMolId,
    toMolId: t.toMolId,
    fromContractorId: t.fromContractorId ?? legacyContractor,
    toContractorId: t.toContractorId ?? legacyContractor,
    viaCentral: t.viaCentral,
    viaSiteId: t.viaSiteId,
    viaMolId: t.viaMolId,
    centralCustody: t.centralCustody,
  };
}

/** Держатель стороны — «mol:<id>» или «contractor:<id>»; у Центрального склада — null. */
export function sideHolderOf(s: Sides, end: 'from' | 'to'): string | null {
  const [kind, molId, contractorId] =
    end === 'from'
      ? [s.fromKind, s.fromMolId, s.fromContractorId]
      : [s.toKind, s.toMolId, s.toContractorId];
  if (kind === 'mol') return molId && holderRef({ kind, id: molId });
  if (kind === 'contractor') return contractorId && holderRef({ kind, id: contractorId });
  return null;
}

/** «Самому себе»: в «От кого» и «Кому» — один и тот же МОЛ или подрядчик. */
export function isSelfTransfer(s: Sides): boolean {
  const from = sideHolderOf(s, 'from');
  return from !== null && from === sideHolderOf(s, 'to');
}

export const isSameSite = (s: { fromSiteId: string; toSiteId: string }): boolean =>
  s.fromSiteId === s.toSiteId;

/**
 * Переход на одном объекте — по документам: рейса, КПП и планшета у него нет. Общая
 * охрана всех входов, которые оформляют или правят отгрузку и приёмку; количество
 * подтверждённой передачи меняют «Исправить количество» и «Отменить передачу».
 */
export function assertTrip(t: { fromSiteId: string; toSiteId: string }): void {
  if (!isSameSite(t)) return;
  throw new TransferError(
    409,
    'same_site_no_trip',
    'Это переход на одном объекте, без вывоза — подтвердите, исправьте или отмените его в карточке перемещения',
  );
}

export const lineOf = (i: ItemRow): SideLine => ({
  holderMolId: i.holderMolId,
  holderContractorId: i.holderContractorId,
  fromStorage: i.fromStorage,
});

type Body = Omit<TransferCreate, 'id'>;

/** Стороны из запроса; прежние поля — от портала прежней сборки (legacy). */
export function sidesFromInput(input: Body): { sides: Sides; legacy: boolean } {
  if (!input.from && !input.to) {
    const ownerKind = input.ownerKind ?? 'mol';
    const contractor = ownerKind === 'contractor' ? (input.contractorCustomerId ?? null) : null;
    return {
      legacy: true,
      sides: {
        fromKind: ownerKind,
        toKind: ownerKind,
        fromSiteId: input.fromSiteId!,
        toSiteId: input.toSiteId!,
        fromMolId: input.fromMolId ?? null,
        toMolId: input.toMolId ?? null,
        fromContractorId: contractor,
        toContractorId: contractor,
        viaCentral: false,
        viaSiteId: null,
        viaMolId: null,
        centralCustody: null,
      },
    };
  }
  const from = input.from!;
  const to = input.to!;
  const via = input.viaCentral === true;
  return {
    legacy: false,
    sides: {
      fromKind: from.kind,
      toKind: to.kind,
      fromSiteId: from.siteId,
      toSiteId: to.siteId,
      fromMolId: from.kind === 'mol' ? (from.molId ?? null) : null,
      toMolId: to.kind === 'contractor' ? null : (to.molId ?? null),
      fromContractorId: from.kind === 'contractor' ? (from.contractorId ?? null) : null,
      toContractorId: to.kind === 'contractor' ? (to.contractorId ?? null) : null,
      viaCentral: via,
      viaSiteId: via ? (input.viaSiteId ?? null) : null,
      viaMolId: via ? (input.viaMolId ?? null) : null,
      centralCustody: input.centralCustody ?? null,
    },
  };
}

async function assertMol(
  db: DbOrTx,
  id: string,
  label: string,
  opts: { archivedOk?: boolean } = {},
): Promise<void> {
  const [row] = await db
    .select({ isActive: responsiblePersons.isActive })
    .from(responsiblePersons)
    .where(eq(responsiblePersons.id, id))
    .limit(1);
  if (!row) throw new TransferError(400, 'mol_not_found', `${label}: МОЛ не найден`);
  if (!row.isActive && !opts.archivedOk) {
    throw new TransferError(400, 'mol_inactive', `${label}: МОЛ в архиве`);
  }
}

async function assertContractor(db: DbOrTx, id: string, label: string): Promise<void> {
  const [row] = await db
    .select({ id: customerCounterparties.id })
    .from(customerCounterparties)
    .where(eq(customerCounterparties.id, id))
    .limit(1);
  if (!row) throw new TransferError(400, 'contractor_not_found', `${label}: подрядчик не найден`);
}

const lineList = (idx: number[]) => idx.map((i) => i + 1).join(', ');

export type ResolvedSides = {
  sides: Sides;
  lines: SideLine[];
  movements: MovementRow[];
  /** Материал переходит на МОЛ склада, а он не указан. */
  molMissing: boolean;
};

/**
 * Приводит стороны и строки к применимому виду и проверяет их:
 *  - держатель строки — только у отправителя «склад» и обязателен там;
 *  - хранение спрашивается, когда материал подрядчика идёт на склад;
 *  - «через склад» — только пометка в документе (решение владельца 24.12.2026): МОЛ
 *    склада и хранение при ней не нужны и не записываются, даже если их прислала вкладка
 *    прежней сборки. Обнуляется здесь, а не при разборе тела: хеш создания считается по
 *    исходному запросу, и повтор, отправленный до обновления сервера, узнаётся;
 *  - МОЛ склада нужен, когда хоть одна строка переходит на МОЛ; на одном объекте его
 *    может указать согласующий (molMissing), между объектами он обязателен сразу — рейс
 *    могут принять до согласования;
 *  - итоговый получатель у всех строк один (приёмка хранит одного);
 *  - держатель не передаёт сам себе в ту же часть.
 */
export async function resolveSides(
  db: DbOrTx,
  input: { sides: Sides; lines: SideLine[]; legacy: boolean; storageGiven?: boolean[] },
): Promise<ResolvedSides> {
  const s: Sides = { ...input.sides };
  const sameSite = isSameSite(s);

  if (s.fromKind === 'mol' && !s.fromMolId) {
    throw new TransferError(400, 'mol_required', 'Укажите МОЛ-отправителя и МОЛ-получателя', { field: 'from' });
  }
  if (s.toKind === 'mol' && !s.toMolId) {
    throw new TransferError(400, 'mol_required', 'Укажите МОЛ-отправителя и МОЛ-получателя', { field: 'to' });
  }
  if (s.fromKind === 'contractor' && !s.fromContractorId) {
    throw new TransferError(400, 'contractor_required', 'Укажите подрядчика', { field: 'from' });
  }
  if (s.toKind === 'contractor' && !s.toContractorId) {
    throw new TransferError(400, 'contractor_required', 'Укажите подрядчика', { field: 'to' });
  }
  if (sameSite && s.fromKind === 'central' && s.toKind === 'central') {
    throw new TransferError(400, 'same_holder', 'Отправитель и получатель — один и тот же склад');
  }
  if (s.viaCentral && (s.fromKind === 'central' || s.toKind === 'central')) {
    throw new TransferError(
      400,
      'via_central_with_central',
      '«Через Центральный склад» не нужно: склад уже отправитель или получатель',
      { field: 'viaCentral' },
    );
  }
  if (s.viaCentral && s.viaSiteId !== s.fromSiteId && s.viaSiteId !== s.toSiteId) {
    throw new TransferError(400, 'via_site_required', 'Укажите, склад какого объекта: отправителя или получателя', {
      field: 'viaSiteId',
    });
  }

  let lines: SideLine[];
  if (s.fromKind === 'central') {
    const noHolder = input.lines.flatMap((l, i) => (l.holderMolId || l.holderContractorId ? [] : [i]));
    if (noHolder.length) {
      throw new TransferError(
        400,
        'holder_required',
        `Укажите, чья позиция — МОЛ или подрядчика. Строки: ${lineList(noHolder)}`,
        { lines: noHolder.map((i) => i + 1) },
      );
    }
    const noPart = input.lines.flatMap((l, i) =>
      l.holderContractorId && input.storageGiven && !input.storageGiven[i] ? [i] : [],
    );
    if (noPart.length) {
      throw new TransferError(
        400,
        'storage_part_required',
        `Укажите, откуда берётся материал подрядчика: с хранения или у подрядчика. Строки: ${lineList(noPart)}`,
        { lines: noPart.map((i) => i + 1), field: 'fromStorage' },
      );
    }
    lines = input.lines.map((l) => ({ ...l, fromStorage: l.holderContractorId !== null && l.fromStorage }));
  } else {
    lines = input.lines.map(() => ({ holderMolId: null, holderContractorId: null, fromStorage: false }));
  }

  const toCentral = s.toKind === 'central';
  const fromMol = s.fromKind === 'mol' || lines.some((l) => l.holderMolId !== null);
  const fromContractor = s.fromKind === 'contractor' || lines.some((l) => l.holderContractorId !== null);
  if (toCentral && fromContractor) {
    if (!s.centralCustody) {
      throw new TransferError(
        400,
        'central_custody_required',
        'Выберите, что будет с материалом подрядчика на складе: остаётся за подрядчиком или передаётся СУ-10',
        { field: 'centralCustody' },
      );
    }
  } else {
    s.centralCustody = null;
  }
  s.viaMolId = null;
  const ontoMol = toCentral && (fromMol || s.centralCustody === 'su10');
  if (toCentral && !ontoMol) s.toMolId = null;
  const molMissing = ontoMol && !s.toMolId;
  if (molMissing && !sameSite) {
    throw new TransferError(
      400,
      'warehouse_mol_required',
      'Укажите МОЛ, который принимает материал на Центральный склад: рейс могут принять до согласования',
      { field: 'to' },
    );
  }

  if (s.fromMolId) await assertMol(db, s.fromMolId, 'Откуда');
  if (s.toMolId) await assertMol(db, s.toMolId, s.toKind === 'central' ? 'МОЛ склада' : 'Куда');
  if (s.fromContractorId) await assertContractor(db, s.fromContractorId, 'Откуда');
  if (s.toContractorId && s.toContractorId !== s.fromContractorId) {
    await assertContractor(db, s.toContractorId, 'Куда');
  }
  for (const id of new Set(lines.map((l) => l.holderMolId).filter((v): v is string => !!v))) {
    // Материал мог остаться на МОЛ, которого уже убрали в архив, — выдать его можно.
    await assertMol(db, id, 'Чья позиция', { archivedOk: true });
  }
  const holderContractors = [
    ...new Set(lines.map((l) => l.holderContractorId).filter((v): v is string => !!v)),
  ];
  if (holderContractors.length) {
    const found = await db
      .select({ id: customerCounterparties.id })
      .from(customerCounterparties)
      .where(inArray(customerCounterparties.id, holderContractors));
    if (found.length !== holderContractors.length) {
      throw new TransferError(400, 'contractor_not_found', 'Чья позиция: подрядчик не найден');
    }
  }

  const movements = await loadDraftMovements(db, s, lines);
  const same = movements.filter(
    (m) =>
      m.from.holder !== null &&
      m.from.holder === m.to.holder &&
      m.from.siteId === m.to.siteId &&
      m.from.storage === m.to.storage,
  );
  if (same.length) {
    const nos = [...new Set(same.map((m) => m.lineNo))];
    throw new TransferError(
      400,
      'same_holder',
      s.fromKind === 'central'
        ? `Материал уже числится за получателем. Строки: ${nos.join(', ')}`
        : 'Отправитель и получатель — один и тот же держатель на одном объекте',
      { lines: nos },
    );
  }

  // Итог по строке — последнее движение.
  const finals = new Map<number, string>();
  for (const m of movements) finals.set(m.lineNo, `${m.to.holder ?? 'mol:?'}|${m.to.storage}`);
  if (new Set(finals.values()).size > 1) {
    const groups = new Map<string, number[]>();
    for (const [no, k] of finals) groups.set(k, [...(groups.get(k) ?? []), no]);
    const sorted = [...groups.values()].sort((a, b) => b.length - a.length);
    throw new TransferError(
      400,
      'mixed_recipients',
      `Материалы придут к разным держателям — вынесите в отдельную заявку строки: ${sorted
        .slice(1)
        .flat()
        .sort((a, b) => a - b)
        .join(', ')}`,
      { groups: sorted },
    );
  }
  return { sides: s, lines, movements, molMissing };
}
