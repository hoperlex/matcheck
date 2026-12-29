// Заявки на перемещение (0172, стороны — 0177): команды и чтение. Кто кому передаёт —
// sides.ts и movements.ts, хватает ли остатка — stock.ts.
//
// Каждая команда — одна транзакция: заявка блокируется (SELECT … FOR UPDATE), затем
// проверка, запись, событие истории и пересчёт состояния. Повтор той же команды
// (двойное нажатие, обрыв связи) возвращает сохранённый результат без нового
// события: создание — по id заявки и хешу исходного запроса, решения — по уже
// стоящей отметке, правка — по совпадению содержимого.
//
// Кто подтверждает и отклоняет — decisionRefusal; «самому себе» — needsNoDecision.
//
// Скоуп: инспектор видит заявки своего объекта (откуда или куда), наблюдатель —
// своих объектов, остальные роли — все. Чужая заявка выглядит как несуществующая.

import { createHash, randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import {
  TRANSFER_ACTIVE_STATES,
  type DeliveryPurpose,
  type MaterialType,
  type Transfer,
  type TransferAllowedActions,
  type TransferApprove,
  type TransferCancel,
  type TransferCreate,
  type TransferEvent,
  type TransferHolder,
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
import { TransferError } from './errors.js';
import { loadDraftMovements, loadMovements, sideSql, type MovementRow } from './movements.js';
import {
  isSameSite,
  legacyOwnerOf,
  lineOf,
  resolveSides,
  isSelfTransfer,
  sideHolderOf,
  sidesFromInput,
  sidesOf,
  type ResolvedSides,
  type Sides,
} from './sides.js';
import {
  assertEnough,
  assertUnambiguous,
  evaluateStock,
  lockStock,
  type SeesHolder,
  type StockLine,
  type StockResult,
} from './stock.js';
import { loadHolderNames } from '../warehouse/ledger.js';
import { holderRef, parseHolder } from '../warehouse/key.js';
import { LINKED_KIND } from '../warehouse/member-options.js';

export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type DbOrTx = Db | Tx;
export type TransferRow = typeof transfers.$inferSelect;

export type TransferActor = Pick<AuthUser, 'id' | 'role' | 'siteId'> & {
  siteIds?: readonly string[];
  /** Привязка учётки (склады): у роли member ограничивает заявки её держателем. */
  responsiblePersonId?: string | null;
  contractorCustomerId?: string | null;
  /**
   * Права роли на «Перемещения» из матрицы: по ним считаются кнопки карточки и счётчик
   * «Ждут вашего подтверждения» — кнопки, на которую маршрут ответит 403, быть не должно.
   * Нет поля — матрица роль не ограничивает (админ, «Пользователь», /sync).
   */
  granted?: TransferGrants;
};

export type TransferGrants = { edit: boolean; delete: boolean; review: boolean };

const ALL_GRANTED: TransferGrants = { edit: true, delete: true, review: true };

export { TransferError };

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

/**
 * Что заявка показывает Пользователю: full — он сторона заявки (отправитель, получатель,
 * МОЛ склада); lines — только держатель отдельных строк склада, видит лишь их; null —
 * заявка не его.
 */
type HolderAccess = 'full' | 'lines' | null;

function holderAccess(
  scope: TransferHolderScope,
  t: TransferRow,
  lineHolders: readonly LineHolder[],
): HolderAccess {
  if (scope === null) return 'full';
  if (scope === 'none') return null;
  const s = sidesOf(t);
  const { id } = scope;
  if (scope.kind === 'mol') {
    if (s.fromKind === 'mol' && s.fromMolId === id) return 'full';
    if (s.toKind !== 'contractor' && s.toMolId === id) return 'full';
    if (s.viaMolId === id) return 'full';
    return lineHolders.some((l) => l.holderMolId === id) ? 'lines' : null;
  }
  if (s.fromContractorId === id || s.toContractorId === id) return 'full';
  return lineHolders.some((l) => l.holderContractorId === id) ? 'lines' : null;
}

type LineHolder = { holderMolId: string | null; holderContractorId: string | null };

const ownLine = (scope: TransferHolderScope, l: LineHolder): boolean =>
  scope === null ||
  (scope !== 'none' &&
    (scope.kind === 'mol' ? l.holderMolId === scope.id : l.holderContractorId === scope.id));

/** Доступ к заявке: объекты (инспектор, наблюдатель) и держатель (member). */
async function accessTo(db: DbOrTx, actor: TransferActor, t: TransferRow): Promise<HolderAccess> {
  if (!inScope(transferSiteScope(actor), t)) return null;
  const scope = transferHolderScope(actor);
  if (scope === null) return 'full';
  const holders = await db
    .select({
      holderMolId: transferItems.holderMolId,
      holderContractorId: transferItems.holderContractorId,
    })
    .from(transferItems)
    .where(eq(transferItems.transferId, t.id));
  return holderAccess(scope, t, holders);
}

export const DECIDERS: ReadonlySet<AuthUser['role']> = new Set(['admin', 'manager']);

/**
 * Подтверждают и отклоняют любую чужую заявку; исправляют и отменяют любую проведённую
 * передачу на одном объекте. Отменить чужую заявку и приложить к ней файл — DECIDERS.
 */
export const APPROVER_ROLES: ReadonlySet<AuthUser['role']> = new Set([...DECIDERS, 'monitor']);

/** Решают и свою заявку: администратор и «Мониторинг» (решения владельца 25.12 и 29.12.2026). */
const OWN_DECIDERS: ReadonlySet<AuthUser['role']> = new Set(['admin', 'monitor']);

/** Держатель «Пользователя»; у остальных ролей — null: они заявкой не ограничены. */
function memberHolder(actor: TransferActor): string | null {
  const scope = transferHolderScope(actor);
  return scope && scope !== 'none' ? holderRef(scope) : null;
}

/**
 * Почему этому пользователю нельзя подтвердить или отклонить заявку; null — можно
 * (решения владельца 25.12 и 29.12.2026). Администратор и «Мониторинг» — любую, в том числе
 * свою. Менеджер — не свою. «Пользователь» — направленную ему: его МОЛ или подрядчик стоит в
 * «Кому». Перемещение самому себе он не подтверждает и со второй учётки того же
 * подрядчика; за Центральный склад — тоже: своей учётки у склада нет.
 *
 * Одно правило для кнопок карточки, самих действий и счётчика (awaitingDecisionSql).
 */
export function decisionRefusal(actor: TransferActor, t: TransferRow): TransferError | null {
  if (OWN_DECIDERS.has(actor.role)) return null;
  if (t.createdByUserId === actor.id) {
    return new TransferError(403, 'self_approval', 'Свою заявку подтверждает другой сотрудник');
  }
  if (APPROVER_ROLES.has(actor.role)) return null;
  const own = memberHolder(actor);
  const sides = sidesOf(t);
  if (own === null || sideHolderOf(sides, 'to') !== own) {
    return new TransferError(
      403,
      'not_recipient',
      'Подтвердить или отклонить может получатель, менеджер или администратор',
    );
  }
  return isSelfTransfer(sides)
    ? new TransferError(
        403,
        'self_transfer',
        'Перемещение самому себе подтверждает менеджер или администратор',
      )
    : null;
}

export function assertMayDecide(actor: TransferActor, t: TransferRow): void {
  const refusal = decisionRefusal(actor, t);
  if (refusal) throw refusal;
}

/** Тот же отбор, что decisionRefusal и allowedActionsFor, — для счётчика и фильтра списка. */
function awaitingDecisionSql(actor: TransferActor): SQL {
  if (actor.granted && !actor.granted.review) return sql`false`;
  const open = sql`t.rejected_at IS NULL AND t.cancelled_at IS NULL AND t.state <> 'received'
    AND (t.approved_at IS NULL OR t.from_site_id = t.to_site_id)`;
  if (OWN_DECIDERS.has(actor.role)) return sql`(${open})`;
  const foreign = sql`${open} AND t.created_by_user_id IS DISTINCT FROM ${actor.id}`;
  if (APPROVER_ROLES.has(actor.role)) return sql`(${foreign})`;
  const scope = transferHolderScope(actor);
  if (!scope || scope === 'none') return sql`false`;
  const [to, from] =
    scope.kind === 'mol'
      ? [
          sql`${SIDE.toKind} = 'mol' AND t.to_mol_id = ${scope.id}`,
          sql`${SIDE.fromKind} = 'mol' AND t.from_mol_id = ${scope.id}`,
        ]
      : [
          sql`${SIDE.toKind} = 'contractor' AND ${SIDE.toContractorId} = ${scope.id}`,
          sql`${SIDE.fromKind} = 'contractor' AND ${SIDE.fromContractorId} = ${scope.id}`,
        ];
  return sql`(${foreign} AND ${to} AND NOT COALESCE(${from}, false))`;
}

/**
 * Виден ли пользователю остаток держателя: админ, менеджер и «Мониторинг» видят любой
 * (им открыты «Склады»), «Пользователь» — только свой, инспектор — никакой.
 */
export function seesStockOf(actor: TransferActor, holder: string): boolean {
  return APPROVER_ROLES.has(actor.role) || memberHolder(actor) === holder;
}

/** Согласовано системой: автор перемещает сам себе на другой объект. */
export function isSelfApproved(t: TransferRow): boolean {
  return (
    t.approvedAt !== null &&
    t.approvedByUserId !== null &&
    t.approvedByUserId === t.createdByUserId &&
    !isSameSite(t) &&
    isSelfTransfer(sidesOf(t))
  );
}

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
  /** Стороны (0177): чья позиция, если отправитель — склад, и из какой части. */
  holderMolId: string | null;
  holderContractorId: string | null;
  fromStorage: boolean;
  /** Типы у отправителя — пишет сервер (evaluateStock), в сравнении правок не участвуют. */
  typeCodes: MaterialType[] | null;
};

export type NormalizedBody = {
  sides: Sides;
  /** Тело прежнего вида (ownerKind и МОЛ): строки к позициям не привязываются. */
  legacy: boolean;
  comment: string | null;
  items: NormalizedItem[];
  /** По строкам: клиент явно указал часть остатка подрядчика. */
  storageGiven: boolean[];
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

export function normalizeBody(input: Omit<TransferCreate, 'id'>): NormalizedBody {
  return {
    ...sidesFromInput(input),
    comment: input.comment ?? null,
    storageGiven: input.items.map((i) => i.fromStorage !== undefined),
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
      holderMolId: i.holder?.molId ?? null,
      holderContractorId: i.holder?.contractorId ?? null,
      fromStorage: i.fromStorage ?? false,
      typeCodes: null,
    })),
  };
}

/**
 * Тело для хеша создания — исходный запрос, до привязки строк к позициям. Тело прежнего
 * вида даёт тот же хеш, что и до появления сторон (0177); поля складов (0173) входят
 * только непустыми — повтор создания, отправленный до обновления сервера, узнаётся.
 */
function hashView(body: NormalizedBody): object {
  const { sides } = body;
  return {
    ...(body.legacy
      ? {
          ...legacyOwnerOf(sides),
          fromSiteId: sides.fromSiteId,
          toSiteId: sides.toSiteId,
          fromMolId: sides.fromMolId,
          toMolId: sides.toMolId,
        }
      : { sides }),
    comment: body.comment,
    items: body.items.map((i) => ({
      id: i.id,
      itemKind: i.itemKind,
      materialId: i.materialId,
      assetId: i.assetId,
      inventoryNumber: i.inventoryNumber,
      serialNumber: i.serialNumber,
      nameRaw: i.nameRaw,
      unit: i.unit,
      qty: i.qty,
      comment: i.comment,
      ...(i.sourceKey !== null && { sourceKey: i.sourceKey }),
      ...(i.purpose !== null && { purpose: i.purpose }),
      ...(i.holderMolId !== null && { holderMolId: i.holderMolId }),
      ...(i.holderContractorId !== null && { holderContractorId: i.holderContractorId }),
      ...(i.fromStorage && { fromStorage: true }),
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

/** Каких кодов нет среди действующих единиц справочника: в запросах единица — только код. */
export async function unknownUnits(db: DbOrTx, codes: readonly string[]): Promise<string[]> {
  const wanted = [...new Set(codes)];
  if (!wanted.length) return [];
  const known = await db
    .select({ code: units.code })
    .from(units)
    .where(and(inArray(units.code, wanted), eq(units.isActive, true)));
  const have = new Set(known.map((u) => u.code));
  return wanted.filter((c) => !have.has(c));
}

/** Проверить тело и привести стороны к применимому виду (sides.ts). */
export async function validateBody(db: DbOrTx, body: NormalizedBody): Promise<ResolvedSides> {
  const b = { ...body.sides, items: body.items };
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

  const resolved = await resolveSides(db, {
    sides: body.sides,
    lines: body.items.map((i) => ({
      holderMolId: i.holderMolId,
      holderContractorId: i.holderContractorId,
      fromStorage: i.fromStorage,
    })),
    legacy: body.legacy,
    storageGiven: body.storageGiven,
  });
  body.sides = resolved.sides;
  body.items = body.items.map((i, idx) => ({ ...i, ...resolved.lines[idx]! }));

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
  const unknown = await unknownUnits(db, b.items.filter((i) => i.sourceKey === null).map((i) => i.unit));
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
  return resolved;
}

// ─── Остаток отправителя ────────────────────────────────────────────────────

/** Строки для проверки остатка: держатель — начало первого движения. */
export function stockLines(items: NormalizedItem[], movements: MovementRow[]): StockLine[] {
  const first = new Map(movements.filter((m) => m.seq === 1).map((m) => [m.lineNo, m.from]));
  return items.map((i, idx) => ({
    holder: first.get(idx + 1)!.holder!,
    fromStorage: first.get(idx + 1)!.storage,
    itemKind: i.itemKind,
    sourceKey: i.sourceKey,
    inventoryNumber: i.inventoryNumber,
    serialNumber: i.serialNumber,
    nameRaw: i.nameRaw,
    unit: i.unit,
    purpose: i.purpose,
    qty: i.qty,
  }));
}

export type StockCheck = { lines: StockLine[]; stock: StockResult[] };

/**
 * Остаток отправителя под блокировкой: строкам записываются типы материала, введённые
 * вручную привязываются к единственной подходящей позиции (у тела прежнего вида —
 * нет). Хватает ли — решает вызывающий (assertEnough): на одном объекте это запрет,
 * между объектами — предупреждение в форме.
 */
async function applyStock(
  tx: Tx,
  body: NormalizedBody,
  movements: MovementRow[],
  exceptTransferId: string,
  sees: SeesHolder,
): Promise<StockCheck> {
  const { fromSiteId } = body.sides;
  const lines = stockLines(body.items, movements);
  await lockStock(tx, lines.map((l) => l.holder), fromSiteId);
  const stock = await evaluateStock(tx, { siteId: fromSiteId, lines, exceptTransferId });
  const bind = !body.legacy || isSameSite(body.sides);
  if (bind) assertUnambiguous(lines, stock, sees);
  await assertContractorsOnSite(tx, body, stock);
  body.items = body.items.map((i, idx) => {
    const r = stock[idx]!;
    return {
      ...i,
      ...(bind && r.bound && { sourceKey: r.bound.sourceKey, purpose: r.bound.purpose }),
      typeCodes: r.types.length ? r.types : null,
    };
  });
  return { lines, stock };
}

/** Со склада объекта: позиция подрядчика — того, кто на этом объекте есть. */
async function assertContractorsOnSite(
  tx: Tx,
  body: NormalizedBody,
  stock: StockResult[],
): Promise<void> {
  const ids = [
    ...new Set(
      body.items.flatMap((i, idx) =>
        i.holderContractorId && stock[idx]!.bound === null ? [i.holderContractorId] : [],
      ),
    ),
  ];
  if (!ids.length) return;
  const linked = await tx.execute<{ id: string }>(sql`
    SELECT ccs.customer_counterparty_id AS id FROM customer_counterparty_sites ccs
     WHERE ccs.site_id = ${body.sides.fromSiteId}
       AND ccs.customer_counterparty_id = ANY(${sql.param(ids)}::uuid[])
       AND ${LINKED_KIND} IS NOT NULL`);
  const ok = new Set([...linked].map((r) => r.id));
  const bad = body.items.flatMap((i, idx) =>
    i.holderContractorId && stock[idx]!.bound === null && !ok.has(i.holderContractorId) ? [idx + 1] : [],
  );
  if (bad.length) {
    throw new TransferError(
      400,
      'holder_not_on_site',
      `Подрядчика нет на объекте-отправителе. Строки: ${bad.join(', ')}`,
      { lines: bad },
    );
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

/** Заявка видна пользователю целиком (вложения): объект — в скоупе, member — сторона заявки. */
export async function transferVisible(db: DbOrTx, id: string, actor: TransferActor): Promise<boolean> {
  const [t] = await db.select().from(transfers).where(eq(transfers.id, id)).limit(1);
  return !!t && (await accessTo(db, actor, t)) === 'full';
}

/** Заявка, видимая целиком, без блокировки — для предпросмотра. */
export async function transferRowFor(db: DbOrTx, id: string, actor: TransferActor): Promise<TransferRow> {
  const [t] = await db.select().from(transfers).where(eq(transfers.id, id)).limit(1);
  if (!t || (await accessTo(db, actor, t)) !== 'full') throw notFound();
  return t;
}

export async function lockTransfer(tx: Tx, id: string, actor: TransferActor): Promise<TransferRow> {
  const [t] = await tx.select().from(transfers).where(eq(transfers.id, id)).for('update');
  if (!t || (await accessTo(tx, actor, t)) !== 'full') throw notFound();
  return t;
}

/**
 * Пользователь правит и отменяет только свою заявку и только пока её никто не согласовал
 * (согласованную системой «самому себе» — пока нет отгрузки). Проверка — под блокировкой строки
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
  if (t.approvedAt !== null && !isSelfApproved(t)) {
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
      holderMolId: i.holderMolId,
      holderContractorId: i.holderContractorId,
      fromStorage: i.fromStorage,
      typeCodes: i.typeCodes,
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
    i.holderMolId,
    i.holderContractorId,
    i.fromStorage,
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
    ...lineOf(r),
    typeCodes: r.typeCodes,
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
  const was = sidesOf(t);
  for (const k of Object.keys(was) as (keyof Sides)[]) if (next.sides[k] !== was[k]) header.push(k);
  if (next.comment !== t.comment) header.push('comment');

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

async function itemsOf(db: DbOrTx, transferId: string): Promise<ItemRow[]> {
  return db
    .select()
    .from(transferItems)
    .where(eq(transferItems.transferId, transferId))
    .orderBy(asc(transferItems.lineNo));
}

/** Типы материала и привязка строк к позициям — после проверки остатка (applyStock). */
async function storeStock(tx: Tx, items: NormalizedItem[]): Promise<void> {
  const rows = JSON.stringify(
    items.map((i) => ({ id: i.id, types: i.typeCodes, source_key: i.sourceKey, purpose: i.purpose })),
  );
  await tx.execute(sql`
    UPDATE transfer_items ti SET type_codes = x.types, source_key = x.source_key, purpose = x.purpose
      FROM jsonb_to_recordset(${rows}::text::jsonb) AS x(id uuid, types text[], source_key text, purpose text)
     WHERE ti.id = x.id
       AND (ti.type_codes, ti.source_key, ti.purpose) IS DISTINCT FROM (x.types, x.source_key, x.purpose::varchar)`);
}

/**
 * Подтверждение передачи на одном объекте: остаток проверяется ещё раз — по
 * подтверждённому количеству, свой резерв не считается.
 */
export async function checkStockAtReceipt(
  tx: Tx,
  t: TransferRow,
  items: ItemRow[],
  received: Map<string, string | null>,
  actor: TransferActor,
): Promise<void> {
  const sees = (h: string) => seesStockOf(actor, h);
  const body = bodyOfRow(t, items);
  const taken = body.items.filter((i) => Number(received.get(i.id!) ?? 0) > 0);
  if (!taken.length) return;
  const check: NormalizedBody = {
    ...body,
    legacy: false,
    items: taken.map((i) => ({ ...i, qty: received.get(i.id!)! })),
  };
  const movements = await loadDraftMovements(tx, body.sides, check.items);
  const { lines, stock } = await applyStock(tx, check, movements, t.id, sees);
  assertEnough(lines, stock, sees);
  await storeStock(tx, check.items);
}

/** Исправление в большую сторону: прибавку отправитель должен иметь в остатке. */
export async function assertStockForMore(
  tx: Tx,
  t: TransferRow,
  items: ItemRow[],
  current: Map<string, string | null>,
  next: Map<string, string | null>,
  actor: TransferActor,
): Promise<void> {
  const extra = (id: string) => Number(next.get(id) ?? 0) - Number(current.get(id) ?? 0);
  const body = bodyOfRow(t, items);
  const more = body.items
    .filter((i) => extra(i.id!) > 0)
    .map((i) => ({ ...i, qty: canonQty(extra(i.id!).toFixed(4)) }));
  if (!more.length) return;
  const lines = stockLines(more, await loadDraftMovements(tx, body.sides, more));
  assertEnough(lines, await evaluateStock(tx, { siteId: t.fromSiteId, lines }), (h) =>
    seesStockOf(actor, h),
  );
}

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code === '23505' || e?.cause?.code === '23505';
}

/** Колонки сторон — вместе с полями прежнего вида для старых клиентов. */
function sideColumns(s: Sides) {
  return { ...s, ...legacyOwnerOf(s) };
}

function assertVersion(t: TransferRow, version: number | undefined): void {
  if (version === t.version) return;
  throw new TransferError(409, 'version_conflict', 'Заявку уже изменили — обновите карточку', {
    serverVersion: t.version,
  });
}

/** Версия карточки: на одном объекте обязательна, между объектами — если прислана. */
export function assertFreshVersion(t: TransferRow, version: number | undefined): void {
  if (version !== undefined || isSameSite(t)) assertVersion(t, version);
}

/** Тело заявки из БД — для повторной проверки при согласовании и подтверждении. */
export function bodyOfRow(t: TransferRow, items: ItemRow[]): NormalizedBody {
  return {
    sides: sidesOf(t),
    legacy: t.fromKind === null,
    comment: t.comment,
    items: items.map(rowToNormalized),
    storageGiven: items.map(() => true),
  };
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
  const hash = requestHash({ id: input.id, ...hashView(body) });
  const sees = (h: string) => seesStockOf(actor, h);
  const { movements } = await validateBody(db, body);
  try {
    return await db.transaction(async (tx) => {
      const inserted = await tx
        .insert(transfers)
        .values({
          id: input.id,
          ...sideColumns(body.sides),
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
      const check = await applyStock(tx, body, movements, input.id, sees);
      if (isSameSite(body.sides)) assertEnough(check.lines, check.stock, sees);
      await insertItems(tx, input.id, body.items);
      await appendTransferEvent(tx, {
        transferId: input.id,
        eventKey: 'created',
        event: 'created',
        source: 'portal',
        actorUserId: actor.id,
        molId: body.sides.fromMolId,
        details: { items: body.items.length },
      });
      if (await needsNoDecision(tx, actor.id, body.sides, check)) {
        await tx
          .update(transfers)
          .set({ approvedAt: new Date(), approvedByUserId: actor.id, state: 'approved' })
          .where(eq(transfers.id, input.id));
        await appendSelfApproval(tx, input.id, 1, actor.id, body.sides);
      }
      return { id: input.id, changed: true };
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new TransferError(409, 'item_id_conflict', 'id строки уже занят другой заявкой');
    }
    throw err;
  }
}

/**
 * Перемещение самому себе на другой объект никто не подтверждает (решение владельца
 * 25.12.2026): держатель автора стоит и в «От кого», и в «Кому», и вся заявка есть в его
 * остатках. Не хватает или позиция не числится — решает менеджер, иначе лишнее ушло бы
 * без чьей-либо проверки. На одном объекте такая заявка подтверждается как обычная.
 */
async function needsNoDecision(
  tx: Tx,
  authorId: string | null,
  sides: Sides,
  check: StockCheck,
): Promise<boolean> {
  if (!authorId || isSameSite(sides) || !isSelfTransfer(sides)) return false;
  if (!check.stock.length || check.stock.some((s) => s.status !== 'ok')) return false;
  const [author] = await tx
    .select({ molId: users.responsiblePersonId, contractorId: users.contractorCustomerId })
    .from(users)
    .where(eq(users.id, authorId))
    .limit(1);
  const holder = author?.molId
    ? holderRef({ kind: 'mol', id: author.molId })
    : author?.contractorId
      ? holderRef({ kind: 'contractor', id: author.contractorId })
      : null;
  return holder !== null && holder === sideHolderOf(sides, 'from');
}

async function appendSelfApproval(
  tx: Tx,
  transferId: string,
  version: number,
  authorId: string | null,
  sides: Sides,
): Promise<void> {
  await appendTransferEvent(tx, {
    transferId,
    eventKey: `approved:v${version}`,
    event: 'approved',
    source: 'system',
    actorUserId: authorId,
    molId: sides.toMolId,
    details: { auto: true },
  });
}

export async function updateTransfer(
  db: Db,
  id: string,
  input: TransferUpdate,
  actor: TransferActor,
): Promise<CommandResult> {
  const body = normalizeBody(input);
  const sees = (h: string) => seesStockOf(actor, h);
  const { movements } = await validateBody(db, body);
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
      if (body.sides.fromSiteId !== t.fromSiteId || body.sides.toSiteId !== t.toSiteId) {
        throw new TransferError(
          409,
          'sites_locked',
          'Объекты у созданной заявки не меняются — отмените её и создайте заново',
        );
      }
      const current = await tx
        .select()
        .from(transferItems)
        .where(eq(transferItems.transferId, id))
        .orderBy(asc(transferItems.lineNo));
      const check = await applyStock(tx, body, movements, id, sees);
      const diff = diffBody(t, current, body);
      // Повтор уже применённой правки — не правка, даже со старой версией.
      if (!diff.changed) return { id, changed: false };
      assertVersion(t, input.baseVersion);
      if (isSameSite(t)) assertEnough(check.lines, check.stock, sees);
      const version = t.version + 1;
      // «Самому себе» считается заново — по держателю автора, даже если правит админ.
      const selfApproved = await needsNoDecision(tx, t.createdByUserId, body.sides, check);
      const wasSelfApproved = isSelfApproved(t);
      const resetApproval = t.approvedAt !== null && !selfApproved;
      const now = new Date();
      const approvedAt = selfApproved ? (wasSelfApproved ? t.approvedAt : now) : null;
      await tx.delete(transferItems).where(eq(transferItems.transferId, id));
      await insertItems(tx, id, diff.items);
      await tx
        .update(transfers)
        .set({
          ...sideColumns(body.sides),
          comment: body.comment,
          approvedAt,
          approvedByUserId: selfApproved ? t.createdByUserId : null,
          version,
          updatedAt: now,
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
      if (selfApproved && !wasSelfApproved) {
        await appendSelfApproval(tx, id, version, t.createdByUserId, body.sides);
      }
      await storeState(tx, t, stateOf({ ...t, approvedAt }, facts));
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
  return db.transaction(async (tx) => {
    const t = await lockTransfer(tx, id, actor);
    if (t.rejectedAt || t.cancelledAt) {
      throw new TransferError(409, 'transfer_closed', 'Заявка отклонена или отменена');
    }
    // Уже согласовано — тихий повтор для любого, кому видна карточка: ничего не меняется.
    if (t.approvedAt) return { id, changed: false };
    assertMayDecide(actor, t);
    const facts = await loadFacts(tx, id);
    if (facts.delivery?.statusCode === 'confirmed_mol') {
      throw new TransferError(409, 'already_received', 'Перемещение уже принято');
    }
    assertFreshVersion(t, input.version);
    await approveLocked(tx, t, facts, input, actor, { withReceipt: false });
    return { id, changed: true };
  });
}

/**
 * Согласование заблокированной заявки; право, версию и факты проверил вызывающий.
 * withReceipt — вместе с передачей на одном объекте (confirmTransfer): остаток проверяет
 * она, по подтверждённому количеству, а в истории остаётся одна запись — о передаче.
 */
export async function approveLocked(
  tx: Tx,
  t: TransferRow,
  facts: Facts,
  input: Pick<TransferApprove, 'toMolId' | 'centralCustody'>,
  actor: TransferActor,
  opts: { withReceipt: boolean },
): Promise<TransferRow> {
  const { id } = t;
  const sees = (h: string) => seesStockOf(actor, h);
  const present = factsPresent(facts);
  const body = bodyOfRow(t, await itemsOf(tx, id));
  const was = body.sides;
  const next: Sides = { ...was };
  if (
    actor.role === 'member' &&
    ((input.toMolId && input.toMolId !== was.toMolId) ||
      (input.centralCustody && input.centralCustody !== was.centralCustody))
  ) {
    throw new TransferError(403, 'quantity_only', 'Получатель меняет только количество');
  }
  if (input.toMolId) {
    if (was.toKind === 'contractor') {
      throw new TransferError(400, 'mol_not_applicable', 'У материалов подрядчика МОЛ не указывается');
    }
    next.toMolId = input.toMolId;
  }
  if (input.centralCustody && was.centralCustody && input.centralCustody !== was.centralCustody) {
    if (present) {
      throw new TransferError(
        409,
        'transfer_has_facts',
        'Груз уже в пути — изменить, за кем он числится, нельзя',
      );
    }
    next.centralCustody = input.centralCustody;
  }
  const sidesChanged = (Object.keys(was) as (keyof Sides)[]).some((k) => was[k] !== next[k]);
  // Стороны проверяются заново, когда их меняют или когда по ним пойдут движения: у
  // заявки прежнего вида без уточнений согласование работает как раньше.
  if (sidesChanged || !body.legacy) {
    const resolved = await resolveSides(tx, {
      sides: next,
      lines: body.items,
      legacy: body.legacy,
    });
    if (resolved.molMissing) {
      throw new TransferError(
        400,
        'warehouse_mol_required',
        'Укажите МОЛ, который принимает материал на Центральный склад',
        { field: 'toMolId' },
      );
    }
    body.sides = resolved.sides;
  }
  const movements = await loadDraftMovements(tx, body.sides, body.items);
  // Типы — на момент согласования; по уже уехавшему грузу они не меняются.
  if (!present && body.items.length) {
    const legacyBody = { ...body, legacy: !isSameSite(t) };
    const check = await applyStock(tx, legacyBody, movements, id, sees);
    if (isSameSite(t) && !opts.withReceipt) assertEnough(check.lines, check.stock, sees);
    await storeStock(tx, legacyBody.items);
  }
  const change = (k: 'toMolId' | 'viaMolId' | 'centralCustody') =>
    was[k] !== body.sides[k] ? { from: was[k], to: body.sides[k] } : null;
  const now = new Date();
  const version = t.version + 1;
  await tx
    .update(transfers)
    .set({
      approvedAt: now,
      approvedByUserId: actor.id,
      toMolId: body.sides.toMolId,
      viaMolId: body.sides.viaMolId,
      centralCustody: body.sides.centralCustody,
      version,
      updatedAt: now,
    })
    .where(eq(transfers.id, id));
  await appendTransferEvent(tx, {
    transferId: id,
    eventKey: `approved:v${version}`,
    event: 'approved',
    source: 'portal',
    actorUserId: actor.id,
    molId: body.sides.toMolId,
    details: {
      toMolChanged: change('toMolId'),
      ...(change('viaMolId') && { viaMolChanged: change('viaMolId') }),
      ...(change('centralCustody') && { custodyChanged: change('centralCustody') }),
      afterFacts: present,
      ...(opts.withReceipt && { withReceipt: true }),
    },
  });
  await storeState(tx, t, stateOf({ ...t, approvedAt: now }, facts));
  const [approved] = await tx.select().from(transfers).where(eq(transfers.id, id));
  return approved!;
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
        'Отклонить можно только заявку, которая ждёт подтверждения',
      );
    }
    assertMayDecide(actor, t);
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

/** «mol:<id>» с именем — в DTO держателя; операционных контрагентов в движениях нет. */
function toHolder(ref: string, name: string | undefined): TransferHolder {
  const h = parseHolder(ref)!;
  return { kind: h.kind === 'mol' ? 'mol' : 'contractor', id: h.id, name: name ?? '—' };
}

const refOf = (c: { id: string; name: string } | null) => (c ? { id: c.id, name: c.name } : null);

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

/** Предупреждение о нехватке действует, пока приёмку после него не поправили. */
function hasOpenWarning(events: { event: string; source: string }[]): boolean {
  const last = (test: (e: { event: string; source: string }) => boolean) =>
    events.reduce((at, e, i) => (test(e) ? i : at), -1);
  return (
    last((e) => e.event === 'stock_warning') >
    last(
      (e) =>
        (e.event === 'receipt_updated' && e.source === 'portal') ||
        ['reverted', 'primary_changed', 'corrected', 'revoked'].includes(e.event),
    )
  );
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
  const corrector = APPROVER_ROLES.has(actor.role);
  const may = actor.granted ?? ALL_GRANTED;
  const decides = may.review && decisionRefusal(actor, t) === null;
  // Пользователь — только своя заявка и только до согласования (assertMemberMayChange).
  const memberOk = actor.role !== 'member' || t.approvedAt === null || isSelfApproved(t);
  return {
    edit: may.edit && !closed && !present && (author || actor.role === 'admin') && memberOk,
    approve: !closed && t.approvedAt === null && state !== 'received' && decides,
    confirm: !closed && isSameSite(t) && !present && decides,
    reject: state === 'requested' && decides,
    cancel: may.delete && !closed && !present && (author || decider) && memberOk,
    correct: may.edit && !closed && corrector && isSameSite(t) && state === 'received',
    revoke: may.delete && !closed && corrector && isSameSite(t) && state === 'received',
  };
}

export async function loadTransferCard(
  db: DbOrTx,
  id: string,
  actor: TransferActor,
): Promise<Transfer | null> {
  const [t] = await db.select().from(transfers).where(eq(transfers.id, id)).limit(1);
  if (!t) return null;
  const access = await accessTo(db, actor, t);
  if (!access) return null;
  const scope = transferHolderScope(actor);
  const sides = sidesOf(t);

  const [siteRows, allItems, facts, events, attachments, allMovements] = await Promise.all([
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
    loadMovements(db, id),
  ]);
  // Держатель отдельных строк склада видит только их: чужие строки и файлы — нет.
  const items = access === 'full' ? allItems : allItems.filter((i) => ownLine(scope, lineOf(i)));
  const visibleIds = new Set(items.map((i) => i.id));
  const movements = allMovements.filter((m) => visibleIds.has(m.itemId!));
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
  const lineHolder = (i: ItemRow) =>
    i.holderMolId ? `mol:${i.holderMolId}` : i.holderContractorId ? `contractor:${i.holderContractorId}` : null;
  const holderRefs = [
    ...items.map(lineHolder),
    ...movements.flatMap((m) => [m.from.holder, m.to.holder]),
  ].filter((v): v is string => v !== null);
  const contractorIds = [
    ...new Set(
      [sides.fromContractorId, sides.toContractorId, t.contractorCustomerId].filter((v): v is string => !!v),
    ),
  ];
  const [shipped, received, uNames, mNames, contractors, dupQty, holderNames] = await Promise.all([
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
    molNames(db, [t.fromMolId, t.toMolId, t.viaMolId, ...events.map((e) => e.molId)]),
    contractorIds.length
      ? db
          .select({
            id: customerCounterparties.id,
            name: customerCounterparties.name,
            inn: customerCounterparties.inn,
          })
          .from(customerCounterparties)
          .where(inArray(customerCounterparties.id, contractorIds))
      : Promise.resolve([]),
    Promise.all(dupRows.map((d) => qtyByItem(db, d.side, d.id))),
    loadHolderNames(db, [...new Set(holderRefs)]),
  ]);
  const site = (sid: string) => {
    const s = siteRows.find((r) => r.id === sid);
    return { id: sid, code: s?.code ?? '—', name: s?.name ?? '—' };
  };
  const contractorRef = (cid: string | null) => {
    const c = contractors.find((x) => x.id === cid);
    return c ? { id: c.id, name: c.name, inn: c.inn } : null;
  };
  const holderDto = (h: string | null) => (h ? toHolder(h, holderNames.get(h)?.name) : null);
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
    holder: holderDto(lineHolder(i)),
    fromStorage: i.fromStorage,
    types: i.typeCodes ?? [],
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
    from: {
      kind: sides.fromKind,
      site: site(t.fromSiteId),
      mol: sides.fromKind === 'mol' ? ref(t.fromMolId, mNames) : null,
      contractor: contractorRef(sides.fromContractorId),
    },
    to: {
      kind: sides.toKind,
      site: site(t.toSiteId),
      mol: sides.toKind === 'contractor' ? null : ref(t.toMolId, mNames),
      contractor: contractorRef(sides.toContractorId),
    },
    sameSite: isSameSite(t),
    viaCentral: t.viaCentral,
    viaSite: t.viaSiteId ? site(t.viaSiteId) : null,
    viaMol: ref(t.viaMolId, mNames),
    centralCustody: t.centralCustody,
    ownerKind: t.ownerKind,
    state,
    flags: {
      withoutPriorApproval: t.withoutPriorApproval,
      factAfterClose: closed && factsPresent(facts),
      discrepancy,
      autoShipment: facts.shipment?.auto ?? false,
      hasDuplicate: facts.hasDuplicate,
      stockWarning: hasOpenWarning(events),
    },
    fromSite: site(t.fromSiteId),
    toSite: site(t.toSiteId),
    fromMol: ref(t.fromMolId, mNames),
    toMol: ref(t.toMolId, mNames),
    contractor: refOf(contractorRef(t.contractorCustomerId)),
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
    movements: movements.map((m) => ({
      seq: m.seq,
      kind: m.kind,
      transferItemId: m.itemId!,
      lineNo: m.lineNo,
      from: { ...m.from, holder: holderDto(m.from.holder) },
      to: { ...m.to, holder: holderDto(m.to.holder) },
    })),
    attachments: (access === 'full' ? attachments : []).map((a) => ({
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
    from: c.from,
    to: c.to,
    sameSite: c.sameSite,
    viaCentral: c.viaCentral,
    viaSite: c.viaSite,
    viaMol: c.viaMol,
    centralCustody: c.centralCustody,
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
    movements: c.movements,
    attachments: c.attachments,
    events: c.events.map((e) => ({
      ...e,
      shipmentId: null,
      deliveryId: null,
      // Служебные пометки, по которым карточка прячет записи системы, — без остального.
      details: {
        ...(e.details.auto === true && { auto: true }),
        ...(e.details.withReceipt === true && { withReceipt: true }),
      },
    })),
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
  stock_warning: boolean;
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
  from_kind: Sides['fromKind'];
  to_kind: Sides['toKind'];
  from_contractor_id: string | null;
  from_contractor_name: string | null;
  from_contractor_inn: string | null;
  to_contractor_id: string | null;
  to_contractor_name: string | null;
  to_contractor_inn: string | null;
  via_central: boolean;
  via_site_id: string | null;
  via_mol_id: string | null;
  via_mol_name: string | null;
  central_custody: Sides['centralCustody'];
  created_by_id: string | null;
  created_by_name: string | null;
  items_count: string | number;
  assets_count: string | number;
  last_event: string | null;
  last_event_at: Date | null;
  last_event_auto: boolean | null;
  last_actor_id: string | null;
  last_actor_name: string | null;
};

const SIDE = sideSql();

/** Держатель — сторона заявки (отправитель, получатель или МОЛ склада), а не её строки. */
function sideHolderSql(h: { kind: 'mol' | 'contractor'; id: string }): SQL {
  return h.kind === 'mol'
    ? sql`((${SIDE.fromKind} = 'mol' AND t.from_mol_id = ${h.id})
        OR (${SIDE.toKind} <> 'contractor' AND t.to_mol_id = ${h.id})
        OR t.via_mol_id = ${h.id})`
    : sql`(${SIDE.fromContractorId} = ${h.id} OR ${SIDE.toContractorId} = ${h.id})`;
}

/** Держатель строки склада (i — transfer_items). */
const lineHolderSql = (h: { kind: 'mol' | 'contractor'; id: string }): SQL =>
  h.kind === 'mol' ? sql`i.holder_mol_id = ${h.id}` : sql`i.holder_contractor_id = ${h.id}`;

/**
 * Какие строки заявки видны пользователю (i — transfer_items): Пользователю, который не
 * сторона заявки, — только его собственные. Тем же условием считаются позиции и ищется
 * материал: по чужой строке заявку не найти.
 */
function visibleLineSql(actor: TransferActor): SQL {
  const scope = transferHolderScope(actor);
  if (scope === null) return sql`true`;
  if (scope === 'none') return sql`false`;
  return sql`(COALESCE(${sideHolderSql(scope)}, false) OR ${lineHolderSql(scope)})`;
}

function lineTypeSql(type: NonNullable<TransferListQuery['type']>): SQL {
  if (type === 'asset' || type === 'material') return sql`i.item_kind = ${type}`;
  if (type === 'none') return sql`COALESCE(cardinality(i.type_codes), 0) = 0`;
  return sql`${type} = ANY(i.type_codes)`;
}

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
  const visibleLine = visibleLineSql(actor);
  const hasLine = (...cs: SQL[]) =>
    sql`EXISTS (SELECT 1 FROM transfer_items i WHERE i.transfer_id = t.id AND ${sql.join([visibleLine, ...cs], sql` AND `)})`;
  // Пользователь (member): заявки, где его держатель — сторона или владелец строки.
  const own = transferHolderScope(actor);
  if (own === 'none') conds.push(sql`false`);
  else if (own) conds.push(sql`(${sideHolderSql(own)} OR ${hasLine(lineHolderSql(own))})`);
  // «Кто», «Материал» и «Тип» — вместе по одной строке: «кабель» + «ОС» не найдёт заявку,
  // где кабель — материал, а ОС — другая строка.
  const who = q.holder ? parseHolder(q.holder) : null;
  if (q.holder && (!who || who.kind === 'contractor_op')) conds.push(sql`false`);
  else {
    const h = who as { kind: 'mol' | 'contractor'; id: string } | null;
    const line: SQL[] = [];
    if (q.item) line.push(sql`i.name_raw ILIKE ${`%${escapeLike(q.item)}%`}`);
    if (q.type) line.push(lineTypeSql(q.type));
    if (line.length) {
      if (h) line.push(sql`(COALESCE(${sideHolderSql(h)}, false) OR ${lineHolderSql(h)})`);
      conds.push(hasLine(...line));
    } else if (h) {
      conds.push(sql`(${sideHolderSql(h)} OR ${hasLine(lineHolderSql(h))})`);
    }
  }
  if (q.central) {
    const at = (col: SQL) => (q.siteId ? sql`AND ${col} = ${q.siteId}` : sql``);
    conds.push(sql`((${SIDE.fromKind} = 'central' ${at(sql`t.from_site_id`)})
      OR (${SIDE.toKind} = 'central' ${at(sql`t.to_site_id`)}))`);
  }
  if (q.viaCentral) conds.push(sql`t.via_central`);
  if (q.siteId) {
    if (q.direction === 'incoming') conds.push(sql`t.to_site_id = ${q.siteId}`);
    else if (q.direction === 'outgoing') conds.push(sql`t.from_site_id = ${q.siteId}`);
    else conds.push(sql`(t.from_site_id = ${q.siteId} OR t.to_site_id = ${q.siteId})`);
  }
  if (q.fromSiteId) conds.push(sql`t.from_site_id = ${q.fromSiteId}`);
  if (q.toSiteId) conds.push(sql`t.to_site_id = ${q.toSiteId}`);
  if (q.number) conds.push(sql`t.display_id = ${q.number}`);
  if (q.awaiting) conds.push(awaitingDecisionSql(actor));
  const active = sql.join(
    TRANSFER_ACTIVE_STATES.map((s) => sql`${s}`),
    sql`, `,
  );
  if (q.bucket === 'active') conds.push(sql`t.state IN (${active})`);
  if (q.bucket === 'closed') conds.push(sql`t.state NOT IN (${active})`);
  if (q.state) conds.push(sql`t.state = ${q.state}`);
  if (q.q) {
    const num = /^(?:п-?|№)?\s*(\d{1,12})$/i.exec(q.q.trim());
    const like = `%${escapeLike(q.q)}%`;
    conds.push(sql`(
      ${num ? sql`t.display_id = ${Number(num[1])} OR` : sql``}
      EXISTS (SELECT 1 FROM sites s WHERE s.id IN (t.from_site_id, t.to_site_id)
              AND (s.name ILIKE ${like} OR s.code ILIKE ${like}))
      OR EXISTS (SELECT 1 FROM responsible_persons rp WHERE rp.id IN (t.from_mol_id, t.to_mol_id, t.via_mol_id)
              AND rp.full_name ILIKE ${like})
      OR EXISTS (SELECT 1 FROM customer_counterparties cc
              WHERE cc.id IN (${SIDE.fromContractorId}, ${SIDE.toContractorId}) AND cc.name ILIKE ${like})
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
  const visibleLine = visibleLineSql(actor);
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
      -- То же правило, что hasOpenWarning: предупреждение новее последней правки приёмки.
      EXISTS (SELECT 1 FROM transfer_events w WHERE w.transfer_id = t.id AND w.event = 'stock_warning'
               AND NOT EXISTS (SELECT 1 FROM transfer_events n
                                WHERE n.transfer_id = t.id AND n.id > w.id
                                  AND ((n.event = 'receipt_updated' AND n.source = 'portal')
                                    OR n.event IN ('reverted', 'primary_changed', 'corrected', 'revoked')))
             ) AS stock_warning,
      (t.state = 'received' AND (
        EXISTS (
          SELECT 1 FROM transfer_items i
          LEFT JOIN LATERAL (
            SELECT sum(di.qty_actual) AS q
            FROM delivery_items di JOIN deliveries d ON d.id = di.delivery_id
            WHERE di.transfer_item_id = i.id AND d.transfer_id = t.id
              AND d.pending_deletion_at IS NULL AND NOT d.transfer_duplicate
          ) r ON true
          WHERE i.transfer_id = t.id AND ${visibleLine} AND coalesce(r.q, 0) <> i.qty)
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
      ${SIDE.fromKind} AS from_kind, ${SIDE.toKind} AS to_kind,
      fc.id AS from_contractor_id, fc.name AS from_contractor_name, fc.inn AS from_contractor_inn,
      tc.id AS to_contractor_id, tc.name AS to_contractor_name, tc.inn AS to_contractor_inn,
      t.via_central, t.via_site_id, vm.id AS via_mol_id, vm.full_name AS via_mol_name, t.central_custody,
      cu.id AS created_by_id, coalesce(nullif(btrim(cu.full_name), ''), ${emailOr(sql`cu.email`)}) AS created_by_name,
      (SELECT count(*) FROM transfer_items i WHERE i.transfer_id = t.id AND ${visibleLine}) AS items_count,
      (SELECT count(*) FROM transfer_items i WHERE i.transfer_id = t.id AND ${visibleLine}
         AND i.item_kind = 'asset') AS assets_count,
      le.event AS last_event, le.occurred_at AS last_event_at, le.auto AS last_event_auto,
      le.actor_id AS last_actor_id, le.actor_name AS last_actor_name
    FROM transfers t
    JOIN sites fs ON fs.id = t.from_site_id
    JOIN sites ts ON ts.id = t.to_site_id
    LEFT JOIN responsible_persons fm ON fm.id = t.from_mol_id
    LEFT JOIN responsible_persons tm ON tm.id = t.to_mol_id
    LEFT JOIN customer_counterparties cc ON cc.id = t.contractor_customer_id
    LEFT JOIN customer_counterparties fc ON fc.id = ${SIDE.fromContractorId}
    LEFT JOIN customer_counterparties tc ON tc.id = ${SIDE.toContractorId}
    LEFT JOIN responsible_persons vm ON vm.id = t.via_mol_id
    LEFT JOIN users cu ON cu.id = t.created_by_user_id
    LEFT JOIN LATERAL (
      SELECT e.event, e.occurred_at, e.details->>'auto' = 'true' AS auto, u.id AS actor_id,
             coalesce(nullif(btrim(u.full_name), ''), ${emailOr(sql`u.email`)}) AS actor_name
      FROM transfer_events e LEFT JOIN users u ON u.id = e.actor_user_id
      WHERE e.transfer_id = t.id
        -- На одном объекте отгрузка — внутренняя запись: машины не было.
        AND NOT (t.from_site_id = t.to_site_id AND e.event = 'shipped')
      ORDER BY e.id DESC LIMIT 1
    ) le ON true
    WHERE ${where}
    ORDER BY t.updated_at DESC, t.display_id DESC
    LIMIT ${q.limit} OFFSET ${q.offset}`);

  // Счётчик — по всем видимым заявкам: фильтры списка его не меняют.
  const scopeWhere = listWhere({ bucket: 'all', direction: 'any', limit: 1, offset: 0 }, actor);
  const awaitingRows = await db.execute<{ n: string }>(sql`
    SELECT count(*)::text AS n FROM transfers t WHERE ${scopeWhere} AND ${awaitingDecisionSql(actor)}`);
  const awaitingMyApproval = Number([...awaitingRows][0]?.n ?? 0);

  const items: TransferListItem[] = [...rows].map((r) => ({
    id: r.id,
    displayId: Number(r.display_id),
    from: {
      kind: r.from_kind,
      site: { id: r.from_site_id, code: r.from_site_code, name: r.from_site_name },
      mol: r.from_kind === 'mol' && r.from_mol_id ? { id: r.from_mol_id, name: r.from_mol_name ?? '—' } : null,
      contractor: r.from_contractor_id
        ? { id: r.from_contractor_id, name: r.from_contractor_name ?? '—', inn: r.from_contractor_inn }
        : null,
    },
    to: {
      kind: r.to_kind,
      site: { id: r.to_site_id, code: r.to_site_code, name: r.to_site_name },
      mol: r.to_kind !== 'contractor' && r.to_mol_id ? { id: r.to_mol_id, name: r.to_mol_name ?? '—' } : null,
      contractor: r.to_contractor_id
        ? { id: r.to_contractor_id, name: r.to_contractor_name ?? '—', inn: r.to_contractor_inn }
        : null,
    },
    sameSite: r.from_site_id === r.to_site_id,
    viaCentral: r.via_central,
    viaSite:
      r.via_site_id === null
        ? null
        : r.via_site_id === r.from_site_id
          ? { id: r.from_site_id, code: r.from_site_code, name: r.from_site_name }
          : { id: r.to_site_id, code: r.to_site_code, name: r.to_site_name },
    viaMol: r.via_mol_id ? { id: r.via_mol_id, name: r.via_mol_name ?? '—' } : null,
    centralCustody: r.central_custody,
    ownerKind: r.owner_kind,
    state: r.state,
    flags: {
      withoutPriorApproval: r.without_prior_approval,
      factAfterClose: r.fact_after_close,
      discrepancy: r.discrepancy,
      autoShipment: r.auto_shipment,
      hasDuplicate: r.has_duplicate,
      stockWarning: r.stock_warning,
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
            auto: r.last_event_auto === true,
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
