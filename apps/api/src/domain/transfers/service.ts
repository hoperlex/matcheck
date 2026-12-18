// Заявки на перемещение между объектами (0172): команды и чтение.
//
// Каждая команда — одна транзакция: заявка блокируется (SELECT … FOR UPDATE), затем
// проверка, запись, событие истории и пересчёт состояния. Повтор той же команды
// (двойное нажатие, обрыв связи) возвращает сохранённый результат без нового
// события: создание — по id заявки и хешу исходного запроса, решения — по уже
// стоящей отметке, правка — по совпадению содержимого.
//
// Скоуп: инспектор видит заявки своего объекта (откуда или куда), наблюдатель —
// своих объектов, остальные роли — все. Чужая заявка выглядит как несуществующая.

import { createHash, randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import {
  TRANSFER_ACTIVE_STATES,
  type DeliveryPurpose,
  type Transfer,
  type TransferAllowedActions,
  type TransferApprove,
  type TransferCancel,
  type TransferCreate,
  type TransferEvent,
  type TransferItem,
  type TransferListItem,
  type TransferListQuery,
  type TransferListResponse,
  type TransferReject,
  type TransferState,
  type TransferUpdate,
} from '@matcheck/contracts';
import {
  assets,
  customerCounterparties,
  deliveries,
  deliveryItems,
  materials,
  responsiblePersons,
  shipmentItems,
  shipments,
  sites,
  statuses,
  transferAttachments,
  transferEvents,
  transferItems,
  transfers,
  units,
  users,
} from '../../db/schema.js';
import type { Db } from '../../db/client.js';
import type { AuthUser } from '../../plugins/auth.js';
import { siteScopeArraySql, siteScopeOf } from '../../lib/site-scope.js';
import { escapeLike } from '../../lib/like.js';
import { appendTransferEvent } from './events.js';
import { computeTransferState, hasFacts } from './state.js';

export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type DbOrTx = Db | Tx;
export type TransferRow = typeof transfers.$inferSelect;

export type TransferActor = Pick<AuthUser, 'id' | 'role' | 'siteId'> & {
  siteIds?: readonly string[];
  /** Привязка учётки (склады): у роли member ограничивает заявки её держателем. */
  responsiblePersonId?: string | null;
  contractorCustomerId?: string | null;
};

export class TransferError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    readonly code: string,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'TransferError';
  }
}

const notFound = () => new TransferError(404, 'not_found', 'Перемещение не найдено');

// ─── Скоуп ──────────────────────────────────────────────────────────────────

/** Объекты, которыми ограничен пользователь; null — без ограничения. */
export function transferSiteScope(actor: TransferActor): string[] | null {
  if (actor.role === 'inspector_kpp') return actor.siteId ? [actor.siteId] : [];
  return siteScopeOf(actor);
}

function inScope(scope: string[] | null, t: { fromSiteId: string; toSiteId: string }): boolean {
  if (scope === null) return true;
  return scope.includes(t.fromSiteId) || scope.includes(t.toSiteId);
}

/**
 * Держатель «Пользователя» (member, склады): ему видны только заявки этого держателя —
 * МОЛ откуда или куда, либо его подрядчик. null — роль без такого ограничения;
 * 'none' — Пользователь без привязки (не видит ничего).
 */
export type TransferHolderScope = { kind: 'mol' | 'contractor'; id: string } | 'none' | null;

export function transferHolderScope(actor: TransferActor): TransferHolderScope {
  if (actor.role !== 'member') return null;
  if (actor.responsiblePersonId) return { kind: 'mol', id: actor.responsiblePersonId };
  if (actor.contractorCustomerId) return { kind: 'contractor', id: actor.contractorCustomerId };
  return 'none';
}

type HolderFields = {
  ownerKind: 'mol' | 'contractor';
  fromMolId: string | null;
  toMolId: string | null;
  contractorCustomerId: string | null;
};

function inHolderScope(scope: TransferHolderScope, t: HolderFields): boolean {
  if (scope === null) return true;
  if (scope === 'none') return false;
  if (scope.kind === 'mol') {
    return t.ownerKind === 'mol' && (t.fromMolId === scope.id || t.toMolId === scope.id);
  }
  return t.ownerKind === 'contractor' && t.contractorCustomerId === scope.id;
}

/** Заявка в скоупе пользователя: объекты (инспектор, наблюдатель) и держатель (member). */
function visibleTo(actor: TransferActor, t: { fromSiteId: string; toSiteId: string } & HolderFields): boolean {
  return inScope(transferSiteScope(actor), t) && inHolderScope(transferHolderScope(actor), t);
}

export const DECIDERS: ReadonlySet<AuthUser['role']> = new Set(['admin', 'manager']);

// ─── Нормализация и проверка тела ───────────────────────────────────────────

type NormalizedItem = {
  id: string | null;
  itemKind: 'material' | 'asset';
  materialId: string | null;
  assetId: string | null;
  inventoryNumber: string | null;
  serialNumber: string | null;
  nameRaw: string;
  unit: string;
  qty: string;
  comment: string | null;
  /** Склады (0173): ключ складской позиции и признак; null — строка не со склада. */
  sourceKey: string | null;
  purpose: DeliveryPurpose | null;
};

type NormalizedBody = {
  ownerKind: 'mol' | 'contractor';
  fromSiteId: string;
  toSiteId: string;
  fromMolId: string | null;
  toMolId: string | null;
  contractorCustomerId: string | null;
  comment: string | null;
  items: NormalizedItem[];
};

/** '40.0000' → '40', '1.50' → '1.5': одно и то же количество — одна строка. */
export function canonQty(raw: string): string {
  const s = raw.trim();
  if (!s.includes('.')) return s.replace(/^\+/, '');
  return s
    .replace(/^\+/, '')
    .replace(/0+$/, '')
    .replace(/\.$/, '');
}

function normalizeBody(input: Omit<TransferCreate, 'id'>): NormalizedBody {
  const ownerKind = input.ownerKind ?? 'mol';
  return {
    ownerKind,
    fromSiteId: input.fromSiteId,
    toSiteId: input.toSiteId,
    fromMolId: input.fromMolId ?? null,
    toMolId: input.toMolId ?? null,
    contractorCustomerId: ownerKind === 'contractor' ? (input.contractorCustomerId ?? null) : null,
    comment: input.comment ?? null,
    items: input.items.map((i) => ({
      id: i.id ?? null,
      itemKind: i.itemKind,
      materialId: i.itemKind === 'material' ? (i.materialId ?? null) : null,
      assetId: i.itemKind === 'asset' ? (i.assetId ?? null) : null,
      inventoryNumber: i.inventoryNumber ?? null,
      serialNumber: i.serialNumber ?? null,
      nameRaw: i.nameRaw,
      unit: i.unit,
      qty: canonQty(String(i.qty)),
      comment: i.comment ?? null,
      sourceKey: i.sourceKey ?? null,
      purpose: i.purpose ?? null,
    })),
  };
}

/**
 * Тело для хеша создания. Поля складов (0173) входят только непустыми: повтор создания,
 * отправленный до их появления, даёт тот же хеш, что и раньше.
 */
function hashView(body: NormalizedBody): unknown {
  return {
    ...body,
    items: body.items.map(({ sourceKey, purpose, ...rest }) => ({
      ...rest,
      ...(sourceKey !== null && { sourceKey }),
      ...(purpose !== null && { purpose }),
    })),
  };
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((k) => [k, stable((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

function requestHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}

async function validateMol(db: DbOrTx, id: string, label: string): Promise<void> {
  const [row] = await db
    .select({ isActive: responsiblePersons.isActive })
    .from(responsiblePersons)
    .where(eq(responsiblePersons.id, id))
    .limit(1);
  if (!row) throw new TransferError(400, 'mol_not_found', `${label}: МОЛ не найден`);
  if (!row.isActive) throw new TransferError(400, 'mol_inactive', `${label}: МОЛ в архиве`);
}

async function validateBody(db: DbOrTx, b: NormalizedBody): Promise<void> {
  if (b.fromSiteId === b.toSiteId) {
    throw new TransferError(
      400,
      'same_site',
      'Объект-получатель не может совпадать с объектом-отправителем',
    );
  }
  const siteRows = await db
    .select({ id: sites.id, isActive: sites.isActive })
    .from(sites)
    .where(inArray(sites.id, [b.fromSiteId, b.toSiteId]));
  for (const [id, label] of [
    [b.fromSiteId, 'Откуда'],
    [b.toSiteId, 'Куда'],
  ] as const) {
    const row = siteRows.find((r) => r.id === id);
    if (!row) throw new TransferError(400, 'site_not_found', `${label}: объект не найден`);
    if (!row.isActive) throw new TransferError(400, 'site_inactive', `${label}: объект в архиве`);
  }

  if (b.ownerKind === 'mol') {
    if (!b.fromMolId || !b.toMolId) {
      throw new TransferError(400, 'mol_required', 'Укажите МОЛ-отправителя и МОЛ-получателя');
    }
    await validateMol(db, b.fromMolId, 'Откуда');
    await validateMol(db, b.toMolId, 'Куда');
  } else {
    if (!b.contractorCustomerId) {
      throw new TransferError(400, 'contractor_required', 'Укажите подрядчика');
    }
    const [cc] = await db
      .select({ id: customerCounterparties.id })
      .from(customerCounterparties)
      .where(eq(customerCounterparties.id, b.contractorCustomerId))
      .limit(1);
    if (!cc) throw new TransferError(400, 'contractor_not_found', 'Подрядчик не найден');
    if (b.fromMolId) await validateMol(db, b.fromMolId, 'Откуда');
    if (b.toMolId) await validateMol(db, b.toMolId, 'Куда');
  }

  const ids = b.items.map((i) => i.id).filter((id): id is string => id !== null);
  if (new Set(ids).size !== ids.length) {
    throw new TransferError(400, 'duplicate_item_id', 'Повторяющийся id строки');
  }
  const badAsset = b.items.findIndex((i) => i.itemKind === 'asset' && i.qty !== '1');
  if (badAsset >= 0) {
    throw new TransferError(
      400,
      'asset_qty',
      `Строка ${badAsset + 1}: оборудование (ОС) — одна строка на экземпляр, количество 1`,
    );
  }

  // Строка со склада (sourceKey) несёт единицу источника — приёмки и загрузки хранят её
  // как есть («пог. м», «пачки»); справочником проверяются только введённые вручную.
  const codes = [...new Set(b.items.filter((i) => i.sourceKey === null).map((i) => i.unit))];
  const known = codes.length
    ? await db
        .select({ code: units.code })
        .from(units)
        .where(and(inArray(units.code, codes), eq(units.isActive, true)))
    : [];
  const knownSet = new Set(known.map((u) => u.code));
  const unknown = codes.filter((c) => !knownSet.has(c));
  if (unknown.length) {
    throw new TransferError(
      400,
      'unknown_unit',
      `Единица не из справочника: ${unknown.join(', ')}`,
      { units: unknown },
    );
  }

  const materialIds = [
    ...new Set(b.items.map((i) => i.materialId).filter((v): v is string => !!v)),
  ];
  if (materialIds.length) {
    const found = await db
      .select({ id: materials.id })
      .from(materials)
      .where(inArray(materials.id, materialIds));
    if (found.length !== materialIds.length) {
      throw new TransferError(400, 'material_not_found', 'Материал не найден в справочнике');
    }
  }
  const assetIds = [...new Set(b.items.map((i) => i.assetId).filter((v): v is string => !!v))];
  if (assetIds.length) {
    const found = await db.select({ id: assets.id }).from(assets).where(inArray(assets.id, assetIds));
    if (found.length !== assetIds.length) {
      throw new TransferError(400, 'asset_not_found', 'ОС не найдено в справочнике');
    }
  }
}

// ─── Факты и состояние ──────────────────────────────────────────────────────

export type Facts = {
  // vehiclePlate/shippedAt — для карточки и /sync получателя (этап 2b-0): чужие
  // отгрузки ему не приходят, а «В пути» показывается с госномером.
  shipment: {
    id: string;
    displayId: number;
    statusCode: string;
    auto: boolean;
    vehiclePlate: string | null;
    shippedAt: string | null;
  } | null;
  delivery: { id: string; displayId: number; statusCode: string } | null;
  hasDuplicate: boolean;
};

export async function loadFacts(db: DbOrTx, transferId: string): Promise<Facts> {
  const [shipment] = await db
    .select({
      id: shipments.id,
      displayId: shipments.displayId,
      statusCode: statuses.code,
      autoFrom: shipments.autoFromDeliveryId,
      vehiclePlate: shipments.vehiclePlate,
      shippedAt: shipments.shippedAt,
    })
    .from(shipments)
    .innerJoin(statuses, eq(statuses.id, shipments.statusId))
    .where(
      and(
        eq(shipments.transferId, transferId),
        isNull(shipments.pendingDeletionAt),
        eq(shipments.transferDuplicate, false),
      ),
    )
    .limit(1);
  const [delivery] = await db
    .select({ id: deliveries.id, displayId: deliveries.displayId, statusCode: statuses.code })
    .from(deliveries)
    .innerJoin(statuses, eq(statuses.id, deliveries.statusId))
    .where(
      and(
        eq(deliveries.transferId, transferId),
        isNull(deliveries.pendingDeletionAt),
        eq(deliveries.transferDuplicate, false),
      ),
    )
    .limit(1);
  const dup = await db.execute<{ yes: boolean }>(sql`
    select (
      exists (select 1 from shipments where transfer_id = ${transferId}
                and transfer_duplicate and pending_deletion_at is null)
      or exists (select 1 from deliveries where transfer_id = ${transferId}
                and transfer_duplicate and pending_deletion_at is null)
    ) as yes`);
  return {
    shipment: shipment
      ? {
          id: shipment.id,
          displayId: shipment.displayId,
          statusCode: shipment.statusCode,
          auto: shipment.autoFrom !== null,
          vehiclePlate: shipment.vehiclePlate,
          shippedAt: shipment.shippedAt?.toISOString() ?? null,
        }
      : null,
    delivery: delivery ?? null,
    hasDuplicate: [...dup][0]?.yes === true,
  };
}

export function stateOf(
  t: Pick<TransferRow, 'approvedAt' | 'rejectedAt' | 'cancelledAt'>,
  facts: Facts,
): TransferState {
  return computeTransferState({
    approved: t.approvedAt !== null,
    rejected: t.rejectedAt !== null,
    cancelled: t.cancelledAt !== null,
    shipmentStatus: facts.shipment?.statusCode ?? null,
    deliveryStatus: facts.delivery?.statusCode ?? null,
  });
}

export function factsPresent(facts: Facts): boolean {
  return hasFacts({
    shipmentStatus: facts.shipment?.statusCode ?? null,
    deliveryStatus: facts.delivery?.statusCode ?? null,
  });
}

/** Пересчитать кэш состояния после изменения решения или фактов. */
export async function storeState(tx: Tx, t: TransferRow, next: TransferState): Promise<void> {
  if (t.state === next) return;
  await tx
    .update(transfers)
    .set({ state: next, updatedAt: new Date() })
    .where(eq(transfers.id, t.id));
}

/** Заявка есть и видна пользователю (объект откуда или куда — в его скоупе). */
export async function transferVisible(db: DbOrTx, id: string, actor: TransferActor): Promise<boolean> {
  const [t] = await db
    .select({
      fromSiteId: transfers.fromSiteId,
      toSiteId: transfers.toSiteId,
      ownerKind: transfers.ownerKind,
      fromMolId: transfers.fromMolId,
      toMolId: transfers.toMolId,
      contractorCustomerId: transfers.contractorCustomerId,
    })
    .from(transfers)
    .where(eq(transfers.id, id))
    .limit(1);
  return !!t && visibleTo(actor, t);
}

export async function lockTransfer(tx: Tx, id: string, actor: TransferActor): Promise<TransferRow> {
  const [t] = await tx.select().from(transfers).where(eq(transfers.id, id)).for('update');
  if (!t || !visibleTo(actor, t)) throw notFound();
  return t;
}

/**
 * Пользователь правит и отменяет только свою заявку и только пока она ждёт
 * согласования: без согласования и без фактов. Проверка — под блокировкой строки
 * (lockTransfer), поэтому согласование, пришедшее одновременно, либо уже видно,
 * либо дождётся конца этой транзакции.
 */
function assertMemberMayChange(t: TransferRow, actor: TransferActor, what: 'edit' | 'cancel'): void {
  if (actor.role !== 'member') return;
  if (t.createdByUserId !== actor.id) {
    throw new TransferError(
      403,
      'not_author',
      what === 'edit' ? 'Править заявку может только её автор' : 'Отменить заявку может только её автор',
    );
  }
  if (t.approvedAt !== null) {
    throw new TransferError(
      409,
      'transfer_approved',
      what === 'edit'
        ? 'Заявку уже согласовали — править её нельзя'
        : 'Заявку уже согласовали — отменить её может менеджер',
    );
  }
}

// ─── Позиции ────────────────────────────────────────────────────────────────

async function insertItems(tx: Tx, transferId: string, items: NormalizedItem[]): Promise<void> {
  if (!items.length) return;
  await tx.insert(transferItems).values(
    items.map((i, idx) => ({
      id: i.id ?? randomUUID(),
      transferId,
      lineNo: idx + 1,
      itemKind: i.itemKind,
      materialId: i.materialId,
      assetId: i.assetId,
      inventoryNumber: i.inventoryNumber,
      serialNumber: i.serialNumber,
      nameRaw: i.nameRaw,
      unit: i.unit,
      qty: i.qty,
      comment: i.comment,
      sourceKey: i.sourceKey,
      purpose: i.purpose,
    })),
  );
}

type ItemRow = typeof transferItems.$inferSelect;

function contentKey(i: Omit<NormalizedItem, 'id'>): string {
  return JSON.stringify([
    i.itemKind,
    i.materialId,
    i.assetId,
    i.inventoryNumber,
    i.serialNumber,
    i.nameRaw,
    i.unit,
    canonQty(i.qty),
    i.comment,
    i.sourceKey,
    i.purpose,
  ]);
}

function rowToNormalized(r: ItemRow): NormalizedItem {
  return {
    id: r.id,
    itemKind: r.itemKind,
    materialId: r.materialId,
    assetId: r.assetId,
    inventoryNumber: r.inventoryNumber,
    serialNumber: r.serialNumber,
    nameRaw: r.nameRaw,
    unit: r.unit,
    qty: canonQty(r.qty),
    comment: r.comment,
    sourceKey: r.sourceKey,
    purpose: r.purpose as DeliveryPurpose | null,
  };
}

/**
 * Что меняет правка. Строка без id, совпавшая по содержимому со строкой на том же
 * месте, считается той же строкой: повтор правки без id у новых строк — не правка.
 */
function diffBody(
  t: TransferRow,
  current: ItemRow[],
  next: NormalizedBody,
): { changed: boolean; items: NormalizedItem[]; details: Record<string, unknown> } {
  const header: string[] = [];
  const pairs: [keyof NormalizedBody, unknown][] = [
    ['ownerKind', t.ownerKind],
    ['fromSiteId', t.fromSiteId],
    ['toSiteId', t.toSiteId],
    ['fromMolId', t.fromMolId],
    ['toMolId', t.toMolId],
    ['contractorCustomerId', t.contractorCustomerId],
    ['comment', t.comment],
  ];
  for (const [k, v] of pairs) if (next[k] !== v) header.push(k);

  const cur = current.map(rowToNormalized);
  const items = next.items.map((i, idx) => {
    if (i.id) return i;
    const same = cur[idx];
    return same && contentKey(same) === contentKey(i) ? { ...i, id: same.id } : i;
  });
  const curById = new Map(cur.map((c) => [c.id!, c]));
  const nextIds = new Set(items.map((i) => i.id).filter((v): v is string => !!v));
  const added = items.filter((i) => !i.id || !curById.has(i.id)).length;
  const removed = cur.filter((c) => !nextIds.has(c.id!)).length;
  const changedLines = items.filter((i) => {
    const c = i.id ? curById.get(i.id) : undefined;
    return c !== undefined && contentKey(c) !== contentKey(i);
  }).length;
  const reordered =
    added === 0 &&
    removed === 0 &&
    items.some((i, idx) => cur[idx]?.id !== i.id);
  const changed =
    header.length > 0 || added > 0 || removed > 0 || changedLines > 0 || reordered;
  return {
    changed,
    items,
    details: { header, added, removed, changedLines, reordered },
  };
}

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code === '23505' || e?.cause?.code === '23505';
}

// ─── Команды ────────────────────────────────────────────────────────────────

/** Операция, которую затронула команда: для событий обновления её списков. */
export type TouchedOperation = { kind: 'delivery' | 'shipment'; id: string; siteId: string };

export type CommandResult = { id: string; changed: boolean; touched?: TouchedOperation[] };

export async function createTransfer(
  db: Db,
  input: TransferCreate,
  actor: TransferActor,
): Promise<CommandResult> {
  const body = normalizeBody(input);
  const hash = requestHash({ id: input.id, ...(hashView(body) as object) });
  await validateBody(db, body);
  try {
    return await db.transaction(async (tx) => {
      const inserted = await tx
        .insert(transfers)
        .values({
          id: input.id,
          ownerKind: body.ownerKind,
          fromSiteId: body.fromSiteId,
          toSiteId: body.toSiteId,
          fromMolId: body.fromMolId,
          toMolId: body.toMolId,
          contractorCustomerId: body.contractorCustomerId,
          comment: body.comment,
          createdByUserId: actor.id,
          createRequestHash: hash,
          state: 'requested',
        })
        .onConflictDoNothing({ target: transfers.id })
        .returning({ id: transfers.id });
      if (!inserted.length) {
        const [existing] = await tx
          .select({ hash: transfers.createRequestHash })
          .from(transfers)
          .where(eq(transfers.id, input.id))
          .limit(1);
        if (existing?.hash === hash) return { id: input.id, changed: false };
        throw new TransferError(
          409,
          'transfer_id_conflict',
          'Перемещение с этим id уже создано с другим содержимым',
        );
      }
      await insertItems(tx, input.id, body.items);
      await appendTransferEvent(tx, {
        transferId: input.id,
        eventKey: 'created',
        event: 'created',
        source: 'portal',
        actorUserId: actor.id,
        molId: body.fromMolId,
        details: { items: body.items.length },
      });
      return { id: input.id, changed: true };
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new TransferError(409, 'item_id_conflict', 'id строки уже занят другой заявкой');
    }
    throw err;
  }
}

export async function updateTransfer(
  db: Db,
  id: string,
  input: TransferUpdate,
  actor: TransferActor,
): Promise<CommandResult> {
  const body = normalizeBody(input);
  await validateBody(db, body);
  try {
    return await db.transaction(async (tx) => {
      const t = await lockTransfer(tx, id, actor);
      if (t.createdByUserId !== actor.id && actor.role !== 'admin') {
        throw new TransferError(403, 'not_author', 'Править заявку может только её автор');
      }
      assertMemberMayChange(t, actor, 'edit');
      if (t.rejectedAt || t.cancelledAt) {
        throw new TransferError(409, 'transfer_closed', 'Заявка отклонена или отменена');
      }
      const facts = await loadFacts(tx, id);
      if (factsPresent(facts)) {
        throw new TransferError(
          409,
          'transfer_has_facts',
          'По заявке уже есть отгрузка или приёмка — править её нельзя',
        );
      }
      const current = await tx
        .select()
        .from(transferItems)
        .where(eq(transferItems.transferId, id))
        .orderBy(asc(transferItems.lineNo));
      const diff = diffBody(t, current, body);
      // Повтор уже применённой правки — не правка, даже со старой версией.
      if (!diff.changed) return { id, changed: false };
      if (input.baseVersion !== t.version) {
        throw new TransferError(409, 'version_conflict', 'Заявку уже изменили — обновите карточку', {
          serverVersion: t.version,
        });
      }
      const version = t.version + 1;
      const resetApproval = t.approvedAt !== null;
      await tx.delete(transferItems).where(eq(transferItems.transferId, id));
      await insertItems(tx, id, diff.items);
      await tx
        .update(transfers)
        .set({
          ownerKind: body.ownerKind,
          fromSiteId: body.fromSiteId,
          toSiteId: body.toSiteId,
          fromMolId: body.fromMolId,
          toMolId: body.toMolId,
          contractorCustomerId: body.contractorCustomerId,
          comment: body.comment,
          ...(resetApproval && { approvedAt: null, approvedByUserId: null }),
          version,
          updatedAt: new Date(),
        })
        .where(eq(transfers.id, id));
      if (resetApproval) {
        await appendTransferEvent(tx, {
          transferId: id,
          eventKey: `approval_reset:v${version}`,
          event: 'approval_reset',
          source: 'portal',
          actorUserId: actor.id,
          details: { reason: 'edited' },
        });
      }
      await appendTransferEvent(tx, {
        transferId: id,
        eventKey: `edited:v${version}`,
        event: 'edited',
        source: 'portal',
        actorUserId: actor.id,
        details: diff.details,
      });
      await storeState(
        tx,
        t,
        stateOf({ ...t, approvedAt: resetApproval ? null : t.approvedAt }, facts),
      );
      return { id, changed: true };
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new TransferError(409, 'item_id_conflict', 'id строки уже занят другой заявкой');
    }
    throw err;
  }
}

export async function approveTransfer(
  db: Db,
  id: string,
  input: TransferApprove,
  actor: TransferActor,
): Promise<CommandResult> {
  if (input.toMolId) await validateMol(db, input.toMolId, 'Куда');
  return db.transaction(async (tx) => {
    const t = await lockTransfer(tx, id, actor);
    if (t.rejectedAt || t.cancelledAt) {
      throw new TransferError(409, 'transfer_closed', 'Заявка отклонена или отменена');
    }
    if (t.approvedAt) return { id, changed: false };
    if (t.createdByUserId === actor.id) {
      throw new TransferError(403, 'self_approval', 'Свою заявку согласует другой сотрудник');
    }
    const facts = await loadFacts(tx, id);
    if (facts.delivery?.statusCode === 'confirmed_mol') {
      throw new TransferError(409, 'already_received', 'Перемещение уже принято');
    }
    let toMolId = t.toMolId;
    let toMolChanged: { from: string | null; to: string } | null = null;
    if (input.toMolId && input.toMolId !== t.toMolId) {
      if (t.ownerKind !== 'mol') {
        throw new TransferError(400, 'mol_not_applicable', 'У материалов подрядчика МОЛ не указывается');
      }
      toMolChanged = { from: t.toMolId, to: input.toMolId };
      toMolId = input.toMolId;
    }
    const now = new Date();
    const version = t.version + 1;
    await tx
      .update(transfers)
      .set({ approvedAt: now, approvedByUserId: actor.id, toMolId, version, updatedAt: now })
      .where(eq(transfers.id, id));
    await appendTransferEvent(tx, {
      transferId: id,
      eventKey: `approved:v${version}`,
      event: 'approved',
      source: 'portal',
      actorUserId: actor.id,
      molId: toMolId,
      details: { toMolChanged, afterFacts: factsPresent(facts) },
    });
    await storeState(tx, t, stateOf({ ...t, approvedAt: now }, facts));
    return { id, changed: true };
  });
}

export async function rejectTransfer(
  db: Db,
  id: string,
  input: TransferReject,
  actor: TransferActor,
): Promise<CommandResult> {
  return db.transaction(async (tx) => {
    const t = await lockTransfer(tx, id, actor);
    if (t.rejectedAt) return { id, changed: false };
    if (t.cancelledAt) throw new TransferError(409, 'transfer_closed', 'Заявка отменена');
    const facts = await loadFacts(tx, id);
    if (t.approvedAt || factsPresent(facts)) {
      throw new TransferError(
        409,
        'not_rejectable',
        'Отклонить можно только заявку, которая ждёт согласования',
      );
    }
    if (t.createdByUserId === actor.id) {
      throw new TransferError(403, 'self_approval', 'Свою заявку согласует другой сотрудник');
    }
    const now = new Date();
    await tx
      .update(transfers)
      .set({
        rejectedAt: now,
        rejectedByUserId: actor.id,
        rejectedReason: input.reason,
        version: t.version + 1,
        updatedAt: now,
      })
      .where(eq(transfers.id, id));
    await appendTransferEvent(tx, {
      transferId: id,
      eventKey: 'rejected',
      event: 'rejected',
      source: 'portal',
      actorUserId: actor.id,
      details: { reason: input.reason },
    });
    await storeState(tx, t, stateOf({ ...t, rejectedAt: now }, facts));
    return { id, changed: true };
  });
}

export async function cancelTransfer(
  db: Db,
  id: string,
  input: TransferCancel,
  actor: TransferActor,
): Promise<CommandResult> {
  return db.transaction(async (tx) => {
    const t = await lockTransfer(tx, id, actor);
    if (t.cancelledAt) return { id, changed: false };
    if (t.rejectedAt) throw new TransferError(409, 'transfer_closed', 'Заявка отклонена');
    if (t.createdByUserId !== actor.id && !DECIDERS.has(actor.role)) {
      throw new TransferError(403, 'not_author', 'Отменить заявку может автор или менеджер');
    }
    assertMemberMayChange(t, actor, 'cancel');
    const facts = await loadFacts(tx, id);
    if (factsPresent(facts)) {
      throw new TransferError(
        409,
        'transfer_has_facts',
        'По заявке уже есть отгрузка или приёмка — отменить её нельзя',
      );
    }
    const now = new Date();
    await tx
      .update(transfers)
      .set({
        cancelledAt: now,
        cancelledByUserId: actor.id,
        cancelledReason: input.reason ?? null,
        version: t.version + 1,
        updatedAt: now,
      })
      .where(eq(transfers.id, id));
    await appendTransferEvent(tx, {
      transferId: id,
      eventKey: 'cancelled',
      event: 'cancelled',
      source: 'portal',
      actorUserId: actor.id,
      details: { reason: input.reason ?? null },
    });
    await storeState(tx, t, stateOf({ ...t, cancelledAt: now }, facts));
    return { id, changed: true };
  });
}

// ─── Чтение ─────────────────────────────────────────────────────────────────

const iso = (d: Date | string | null | undefined): string | null =>
  d == null ? null : (d instanceof Date ? d : new Date(d)).toISOString();

type NameMap = Map<string, string>;

/** Подпись вместо почты для Пользователя: адреса сотрудников ему не показываются. */
const NO_EMAIL_NAME = 'Сотрудник';

async function userNames(
  db: DbOrTx,
  ids: (string | null)[],
  hideEmail = false,
): Promise<NameMap> {
  const list = [...new Set(ids.filter((v): v is string => !!v))];
  if (!list.length) return new Map();
  const rows = await db
    .select({ id: users.id, fullName: users.fullName, email: users.email })
    .from(users)
    .where(inArray(users.id, list));
  return new Map(rows.map((r) => [r.id, r.fullName?.trim() || (hideEmail ? NO_EMAIL_NAME : r.email)]));
}

async function molNames(db: DbOrTx, ids: (string | null)[]): Promise<NameMap> {
  const list = [...new Set(ids.filter((v): v is string => !!v))];
  if (!list.length) return new Map();
  const rows = await db
    .select({ id: responsiblePersons.id, fullName: responsiblePersons.fullName })
    .from(responsiblePersons)
    .where(inArray(responsiblePersons.id, list));
  return new Map(rows.map((r) => [r.id, r.fullName]));
}

const ref = (id: string | null, names: NameMap) =>
  id ? { id, name: names.get(id) ?? '—' } : null;

async function qtyByItem(
  db: DbOrTx,
  table: 'shipment' | 'delivery',
  operationId: string | null,
): Promise<{ byItem: Map<string, string | null>; unlinked: number }> {
  if (!operationId) return { byItem: new Map(), unlinked: 0 };
  const rows =
    table === 'shipment'
      ? await db
          .select({ itemId: shipmentItems.transferItemId, qty: shipmentItems.qtyActual })
          .from(shipmentItems)
          .where(eq(shipmentItems.shipmentId, operationId))
      : await db
          .select({ itemId: deliveryItems.transferItemId, qty: deliveryItems.qtyActual })
          .from(deliveryItems)
          .where(eq(deliveryItems.deliveryId, operationId));
  const byItem = new Map<string, string | null>();
  let unlinked = 0;
  for (const r of rows) {
    if (!r.itemId) {
      unlinked++;
      continue;
    }
    if (r.qty === null) {
      if (!byItem.has(r.itemId)) byItem.set(r.itemId, null);
      continue;
    }
    const prev = byItem.get(r.itemId);
    byItem.set(r.itemId, prev == null ? canonQty(r.qty) : canonQty(String(Number(prev) + Number(r.qty))));
  }
  return { byItem, unlinked };
}

function allowedActionsFor(
  actor: TransferActor,
  t: TransferRow,
  state: TransferState,
  facts: Facts,
): TransferAllowedActions {
  const closed = t.rejectedAt !== null || t.cancelledAt !== null;
  const present = factsPresent(facts);
  const author = t.createdByUserId === actor.id;
  const decider = DECIDERS.has(actor.role);
  // Пользователь — только своя заявка и только до согласования (assertMemberMayChange).
  const memberOk = actor.role !== 'member' || t.approvedAt === null;
  return {
    edit: !closed && !present && (author || actor.role === 'admin') && memberOk,
    approve: !closed && t.approvedAt === null && state !== 'received' && decider && !author,
    reject: state === 'requested' && decider && !author,
    cancel: !closed && !present && (author || decider) && memberOk,
  };
}

export async function loadTransferCard(
  db: DbOrTx,
  id: string,
  actor: TransferActor,
): Promise<Transfer | null> {
  const [t] = await db.select().from(transfers).where(eq(transfers.id, id)).limit(1);
  if (!t || !visibleTo(actor, t)) return null;

  const [siteRows, items, facts, events, attachments] = await Promise.all([
    db
      .select({ id: sites.id, code: sites.code, name: sites.name })
      .from(sites)
      .where(inArray(sites.id, [t.fromSiteId, t.toSiteId])),
    db
      .select()
      .from(transferItems)
      .where(eq(transferItems.transferId, id))
      .orderBy(asc(transferItems.lineNo)),
    loadFacts(db, id),
    db
      .select()
      .from(transferEvents)
      .where(eq(transferEvents.transferId, id))
      .orderBy(asc(transferEvents.id)),
    db
      .select()
      .from(transferAttachments)
      .where(and(eq(transferAttachments.transferId, id), isNull(transferAttachments.deletedAt)))
      .orderBy(asc(transferAttachments.createdAt)),
  ]);
  const dupRows = [
    ...(await db.execute<{
      side: 'shipment' | 'delivery';
      id: string;
      display_id: string | number;
      status_code: string;
    }>(sql`
      SELECT 'shipment' AS side, s.id, s.display_id, st.code AS status_code
        FROM shipments s JOIN statuses st ON st.id = s.status_id
       WHERE s.transfer_id = ${id} AND s.transfer_duplicate AND s.pending_deletion_at IS NULL
      UNION ALL
      SELECT 'delivery' AS side, d.id, d.display_id, st.code AS status_code
        FROM deliveries d JOIN statuses st ON st.id = d.status_id
       WHERE d.transfer_id = ${id} AND d.transfer_duplicate AND d.pending_deletion_at IS NULL
      ORDER BY 3`)),
  ];
  const [shipped, received, uNames, mNames, contractor, dupQty] = await Promise.all([
    qtyByItem(db, 'shipment', facts.shipment?.id ?? null),
    qtyByItem(db, 'delivery', facts.delivery?.id ?? null),
    userNames(
      db,
      [
        t.createdByUserId,
        t.approvedByUserId,
        t.rejectedByUserId,
        t.cancelledByUserId,
        ...events.map((e) => e.actorUserId),
        ...attachments.map((a) => a.uploadedByUserId),
      ],
      actor.role === 'member',
    ),
    molNames(db, [t.fromMolId, t.toMolId, ...events.map((e) => e.molId)]),
    t.contractorCustomerId
      ? db
          .select({ id: customerCounterparties.id, name: customerCounterparties.name })
          .from(customerCounterparties)
          .where(eq(customerCounterparties.id, t.contractorCustomerId))
          .limit(1)
      : Promise.resolve([]),
    Promise.all(dupRows.map((d) => qtyByItem(db, d.side, d.id))),
  ]);
  const site = (sid: string) => {
    const s = siteRows.find((r) => r.id === sid);
    return { id: sid, code: s?.code ?? '—', name: s?.name ?? '—' };
  };
  const state = stateOf(t, facts);
  const itemDtos: TransferItem[] = items.map((i) => ({
    id: i.id,
    lineNo: i.lineNo,
    itemKind: i.itemKind,
    materialId: i.materialId,
    assetId: i.assetId,
    inventoryNumber: i.inventoryNumber,
    serialNumber: i.serialNumber,
    nameRaw: i.nameRaw,
    unit: i.unit,
    qty: canonQty(i.qty),
    comment: i.comment,
    shippedQty: shipped.byItem.get(i.id) ?? null,
    receivedQty: received.byItem.get(i.id) ?? null,
    sourceKey: i.sourceKey,
    purpose: i.purpose as DeliveryPurpose | null,
  }));
  const discrepancy =
    state === 'received' &&
    (received.unlinked > 0 ||
      itemDtos.some((i) => Number(i.receivedQty ?? '0') !== Number(i.qty)));
  const closed = t.rejectedAt !== null || t.cancelledAt !== null;
  const eventDtos: TransferEvent[] = events.map((e) => ({
    id: e.id,
    event: e.event,
    source: e.source,
    actor: ref(e.actorUserId, uNames),
    mol: ref(e.molId, mNames),
    shipmentId: e.shipmentId,
    deliveryId: e.deliveryId,
    details: e.details ?? {},
    occurredAt: iso(e.occurredAt)!,
    recordedAt: iso(e.recordedAt)!,
  }));
  const card: Transfer = {
    id: t.id,
    displayId: t.displayId,
    ownerKind: t.ownerKind,
    state,
    flags: {
      withoutPriorApproval: t.withoutPriorApproval,
      factAfterClose: closed && factsPresent(facts),
      discrepancy,
      autoShipment: facts.shipment?.auto ?? false,
      hasDuplicate: facts.hasDuplicate,
    },
    fromSite: site(t.fromSiteId),
    toSite: site(t.toSiteId),
    fromMol: ref(t.fromMolId, mNames),
    toMol: ref(t.toMolId, mNames),
    contractor: contractor[0] ? { id: contractor[0].id, name: contractor[0].name } : null,
    comment: t.comment,
    createdBy: ref(t.createdByUserId, uNames),
    createdAt: iso(t.createdAt)!,
    updatedAt: iso(t.updatedAt)!,
    version: t.version,
    approvedBy: ref(t.approvedByUserId, uNames),
    approvedAt: iso(t.approvedAt),
    rejectedBy: ref(t.rejectedByUserId, uNames),
    rejectedAt: iso(t.rejectedAt),
    rejectedReason: t.rejectedReason,
    cancelledBy: ref(t.cancelledByUserId, uNames),
    cancelledAt: iso(t.cancelledAt),
    cancelledReason: t.cancelledReason,
    shipment: facts.shipment,
    delivery: facts.delivery,
    duplicates: dupRows.map((d, i) => ({
      side: d.side,
      id: d.id,
      displayId: Number(d.display_id),
      statusCode: d.status_code,
      qty: Object.fromEntries(dupQty[i]!.byItem),
    })),
    items: itemDtos,
    attachments: attachments.map((a) => ({
      id: a.id,
      fileName: a.fileName,
      mime: a.mime,
      sizeBytes: a.sizeBytes,
      uploadedBy: ref(a.uploadedByUserId, uNames),
      uploadedAt: iso(a.uploadedAt ?? a.createdAt)!,
    })),
    events: eventDtos,
    allowedActions: allowedActionsFor(actor, t, state, facts),
  };
  return actor.role === 'member' ? memberView(card) : card;
}

/**
 * Карточка для Пользователя — белым списком: каждое поле перечислено явно, и новое
 * поле Transfer без решения здесь не соберётся (ошибка типов), а не утечёт молча.
 * Скрыто: повторы операций (это кухня диспетчера), id операций в событиях и
 * подробности событий (там бывают служебные данные); почты сотрудников уже заменены
 * в userNames. Номера отгрузки и приёмки остаются подписью — открыть операцию
 * Пользователь не может (разрешающий список маршрутов).
 */
function memberView(c: Transfer): Transfer {
  return {
    id: c.id,
    displayId: c.displayId,
    ownerKind: c.ownerKind,
    state: c.state,
    flags: { ...c.flags, hasDuplicate: false },
    fromSite: c.fromSite,
    toSite: c.toSite,
    fromMol: c.fromMol,
    toMol: c.toMol,
    contractor: c.contractor,
    comment: c.comment,
    createdBy: c.createdBy,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    version: c.version,
    approvedBy: c.approvedBy,
    approvedAt: c.approvedAt,
    rejectedBy: c.rejectedBy,
    rejectedAt: c.rejectedAt,
    rejectedReason: c.rejectedReason,
    cancelledBy: c.cancelledBy,
    cancelledAt: c.cancelledAt,
    cancelledReason: c.cancelledReason,
    shipment: c.shipment,
    delivery: c.delivery,
    duplicates: [],
    items: c.items,
    attachments: c.attachments,
    events: c.events.map((e) => ({ ...e, shipmentId: null, deliveryId: null, details: {} })),
    allowedActions: c.allowedActions,
  };
}

type ListRow = {
  id: string;
  display_id: string | number;
  owner_kind: 'mol' | 'contractor';
  state: TransferState;
  comment: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
  without_prior_approval: boolean;
  fact_after_close: boolean;
  auto_shipment: boolean;
  has_duplicate: boolean;
  discrepancy: boolean;
  from_site_id: string;
  from_site_code: string;
  from_site_name: string;
  to_site_id: string;
  to_site_code: string;
  to_site_name: string;
  from_mol_id: string | null;
  from_mol_name: string | null;
  to_mol_id: string | null;
  to_mol_name: string | null;
  contractor_id: string | null;
  contractor_name: string | null;
  created_by_id: string | null;
  created_by_name: string | null;
  items_count: string | number;
  assets_count: string | number;
  last_event: string | null;
  last_event_at: Date | null;
  last_actor_id: string | null;
  last_actor_name: string | null;
};

function listWhere(q: TransferListQuery, actor: TransferActor): SQL {
  const conds: SQL[] = [];
  const scope = transferSiteScope(actor);
  if (scope !== null) {
    conds.push(
      scope.length
        ? sql`(t.from_site_id = ANY(${siteScopeArraySql(scope)}) OR t.to_site_id = ANY(${siteScopeArraySql(scope)}))`
        : sql`false`,
    );
  }
  // Пользователь (member): только заявки своего держателя.
  const holder = transferHolderScope(actor);
  if (holder === 'none') conds.push(sql`false`);
  else if (holder?.kind === 'mol') {
    conds.push(
      sql`(t.owner_kind = 'mol' AND (t.from_mol_id = ${holder.id} OR t.to_mol_id = ${holder.id}))`,
    );
  } else if (holder?.kind === 'contractor') {
    conds.push(sql`(t.owner_kind = 'contractor' AND t.contractor_customer_id = ${holder.id})`);
  }
  if (q.siteId) {
    if (q.direction === 'incoming') conds.push(sql`t.to_site_id = ${q.siteId}`);
    else if (q.direction === 'outgoing') conds.push(sql`t.from_site_id = ${q.siteId}`);
    else conds.push(sql`(t.from_site_id = ${q.siteId} OR t.to_site_id = ${q.siteId})`);
  }
  const active = sql.join(
    TRANSFER_ACTIVE_STATES.map((s) => sql`${s}`),
    sql`, `,
  );
  if (q.bucket === 'active') conds.push(sql`t.state IN (${active})`);
  if (q.bucket === 'closed') conds.push(sql`t.state NOT IN (${active})`);
  if (q.state) conds.push(sql`t.state = ${q.state}`);
  if (q.q) {
    const num = /^(?:п-?\s*)?(\d{1,12})$/i.exec(q.q.trim());
    const like = `%${escapeLike(q.q)}%`;
    conds.push(sql`(
      ${num ? sql`t.display_id = ${Number(num[1])} OR` : sql``}
      EXISTS (SELECT 1 FROM sites s WHERE s.id IN (t.from_site_id, t.to_site_id)
              AND (s.name ILIKE ${like} OR s.code ILIKE ${like}))
      OR EXISTS (SELECT 1 FROM responsible_persons rp WHERE rp.id IN (t.from_mol_id, t.to_mol_id)
              AND rp.full_name ILIKE ${like})
    )`);
  }
  return conds.length ? sql.join(conds, sql` AND `) : sql`true`;
}

export async function listTransfers(
  db: DbOrTx,
  q: TransferListQuery,
  actor: TransferActor,
): Promise<TransferListResponse> {
  const where = listWhere(q, actor);
  // Пользователю — без почт сотрудников: пустое ФИО подписывается «Сотрудник».
  const emailOr = (col: SQL) => (actor.role === 'member' ? sql`${NO_EMAIL_NAME}` : col);
  const totalRows = await db.execute<{ n: string }>(
    sql`SELECT count(*)::text AS n FROM transfers t WHERE ${where}`,
  );
  const rows = await db.execute<ListRow>(sql`
    SELECT
      t.id, t.display_id, t.owner_kind, t.state, t.comment, t.version, t.created_at, t.updated_at,
      t.without_prior_approval,
      ((t.cancelled_at IS NOT NULL OR t.rejected_at IS NOT NULL)
        AND t.state IN ('shipped', 'arrived', 'received')) AS fact_after_close,
      EXISTS (SELECT 1 FROM shipments s WHERE s.transfer_id = t.id AND s.pending_deletion_at IS NULL
              AND NOT s.transfer_duplicate AND s.auto_from_delivery_id IS NOT NULL) AS auto_shipment,
      (EXISTS (SELECT 1 FROM shipments s WHERE s.transfer_id = t.id AND s.transfer_duplicate
               AND s.pending_deletion_at IS NULL)
       OR EXISTS (SELECT 1 FROM deliveries d WHERE d.transfer_id = t.id AND d.transfer_duplicate
               AND d.pending_deletion_at IS NULL)) AS has_duplicate,
      (t.state = 'received' AND (
        EXISTS (
          SELECT 1 FROM transfer_items i
          LEFT JOIN LATERAL (
            SELECT sum(di.qty_actual) AS q
            FROM delivery_items di JOIN deliveries d ON d.id = di.delivery_id
            WHERE di.transfer_item_id = i.id AND d.transfer_id = t.id
              AND d.pending_deletion_at IS NULL AND NOT d.transfer_duplicate
          ) r ON true
          WHERE i.transfer_id = t.id AND coalesce(r.q, 0) <> i.qty)
        OR EXISTS (
          SELECT 1 FROM delivery_items di JOIN deliveries d ON d.id = di.delivery_id
          WHERE d.transfer_id = t.id AND d.pending_deletion_at IS NULL AND NOT d.transfer_duplicate
            AND di.transfer_item_id IS NULL)
      )) AS discrepancy,
      fs.id AS from_site_id, fs.code AS from_site_code, fs.name AS from_site_name,
      ts.id AS to_site_id, ts.code AS to_site_code, ts.name AS to_site_name,
      fm.id AS from_mol_id, fm.full_name AS from_mol_name,
      tm.id AS to_mol_id, tm.full_name AS to_mol_name,
      cc.id AS contractor_id, cc.name AS contractor_name,
      cu.id AS created_by_id, coalesce(nullif(btrim(cu.full_name), ''), ${emailOr(sql`cu.email`)}) AS created_by_name,
      (SELECT count(*) FROM transfer_items i WHERE i.transfer_id = t.id) AS items_count,
      (SELECT count(*) FROM transfer_items i WHERE i.transfer_id = t.id
         AND i.item_kind = 'asset') AS assets_count,
      le.event AS last_event, le.occurred_at AS last_event_at,
      le.actor_id AS last_actor_id, le.actor_name AS last_actor_name
    FROM transfers t
    JOIN sites fs ON fs.id = t.from_site_id
    JOIN sites ts ON ts.id = t.to_site_id
    LEFT JOIN responsible_persons fm ON fm.id = t.from_mol_id
    LEFT JOIN responsible_persons tm ON tm.id = t.to_mol_id
    LEFT JOIN customer_counterparties cc ON cc.id = t.contractor_customer_id
    LEFT JOIN users cu ON cu.id = t.created_by_user_id
    LEFT JOIN LATERAL (
      SELECT e.event, e.occurred_at, u.id AS actor_id,
             coalesce(nullif(btrim(u.full_name), ''), ${emailOr(sql`u.email`)}) AS actor_name
      FROM transfer_events e LEFT JOIN users u ON u.id = e.actor_user_id
      WHERE e.transfer_id = t.id ORDER BY e.id DESC LIMIT 1
    ) le ON true
    WHERE ${where}
    ORDER BY t.updated_at DESC, t.display_id DESC
    LIMIT ${q.limit} OFFSET ${q.offset}`);

  let awaitingMyApproval = 0;
  if (DECIDERS.has(actor.role)) {
    const scopeWhere = listWhere({ ...q, bucket: 'all', state: undefined, q: undefined, siteId: undefined }, actor);
    const r = await db.execute<{ n: string }>(sql`
      SELECT count(*)::text AS n FROM transfers t
      WHERE ${scopeWhere} AND t.state = 'requested'
        AND t.created_by_user_id IS DISTINCT FROM ${actor.id}`);
    awaitingMyApproval = Number([...r][0]?.n ?? 0);
  }

  const items: TransferListItem[] = [...rows].map((r) => ({
    id: r.id,
    displayId: Number(r.display_id),
    ownerKind: r.owner_kind,
    state: r.state,
    flags: {
      withoutPriorApproval: r.without_prior_approval,
      factAfterClose: r.fact_after_close,
      discrepancy: r.discrepancy,
      autoShipment: r.auto_shipment,
      hasDuplicate: r.has_duplicate,
    },
    fromSite: { id: r.from_site_id, code: r.from_site_code, name: r.from_site_name },
    toSite: { id: r.to_site_id, code: r.to_site_code, name: r.to_site_name },
    fromMol: r.from_mol_id ? { id: r.from_mol_id, name: r.from_mol_name ?? '—' } : null,
    toMol: r.to_mol_id ? { id: r.to_mol_id, name: r.to_mol_name ?? '—' } : null,
    contractor: r.contractor_id ? { id: r.contractor_id, name: r.contractor_name ?? '—' } : null,
    comment: r.comment,
    createdBy: r.created_by_id ? { id: r.created_by_id, name: r.created_by_name ?? '—' } : null,
    createdAt: iso(r.created_at)!,
    updatedAt: iso(r.updated_at)!,
    version: r.version,
    itemsCount: Number(r.items_count),
    assetsCount: Number(r.assets_count),
    lastEvent:
      r.last_event && r.last_event_at
        ? {
            event: r.last_event,
            at: iso(r.last_event_at)!,
            actor: r.last_actor_id ? { id: r.last_actor_id, name: r.last_actor_name ?? '—' } : null,
          }
        : null,
  }));
  return { items, total: Number([...totalRows][0]?.n ?? 0), awaitingMyApproval };
}

/** Объекты заявки — для SSE обоим. */
export async function transferSites(
  db: DbOrTx,
  id: string,
): Promise<{ fromSiteId: string; toSiteId: string } | null> {
  const [t] = await db
    .select({ fromSiteId: transfers.fromSiteId, toSiteId: transfers.toSiteId })
    .from(transfers)
    .where(eq(transfers.id, id))
    .limit(1);
  return t ?? null;
}
