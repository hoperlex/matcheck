// Правила формы «Новое перемещение» без React: какие вопросы задать при выбранных
// сторонах, чего не хватает и какое тело уйдёт на сервер. Движения и остатки здесь не
// считаются — это делает сервер (предпросмотр «Что изменится»).

import type {
  DeliveryPurpose,
  MaterialType,
  Transfer,
  TransferCreate,
  TransferCustody,
  TransferItemInput,
  TransferPreviewResponse,
  TransferSideInput,
} from '@matcheck/contracts';
import { qtyRu } from '../../services/warehouses';
import { CENTRAL, CENTRAL_LABEL, holderRef, idOfRef, isContractorRef, isMolRef, sideRef, type SideRef } from './sides';

export type DraftItem = {
  key: string;
  id?: string;
  itemKind: 'material' | 'asset';
  nameRaw: string;
  unit: string | null;
  qty: string | null;
  inventoryNumber: string | null;
  serialNumber: string | null;
  comment: string | null;
  materialId?: string | null;
  assetId?: string | null;
  importErrors?: string[];
  /** Ключ позиции в остатках отправителя; нет — строка введена вручную или из Excel. */
  sourceKey?: string | null;
  purpose?: DeliveryPurpose | null;
  /** Доступно в момент выбора; точное значение приходит с предпросмотром. */
  available?: string | null;
  types?: MaterialType[];
  /** Отправитель — Центральный склад: чья позиция. */
  holder?: SideRef | null;
  holderName?: string | null;
  /** Позиция подрядчика со склада: true — с хранения, false — у подрядчика, null — не выбрано. */
  fromStorage?: boolean | null;
};

export type FormSides = {
  fromSiteId?: string;
  toSiteId?: string;
  sameSite: boolean;
  from: SideRef | null;
  to: SideRef | null;
  viaCentral: boolean;
  /** Склад какого объекта — выбор только между объектами. */
  viaSiteId: string | null;
  custody: TransferCustody | null;
  /** МОЛ, который принимает материал на Центральный склад. */
  warehouseMolId: string | null;
};

export type TransferFormInitial = Partial<FormSides> & {
  comment?: string | null;
  items?: DraftItem[];
  /** Подписи сторон, которых может не быть в списках объекта (подрядчик без связи, архивный МОЛ). */
  names?: Record<SideRef, string>;
  /** Объекты заявки-образца: архивного в списке нет, а показать код нужно. */
  sites?: { id: string; code: string; name: string }[];
};

export const EMPTY_SIDES: FormSides = {
  sameSite: true,
  from: null,
  to: null,
  viaCentral: false,
  viaSiteId: null,
  custody: null,
  warehouseMolId: null,
};

export const blankItem = (): DraftItem => ({
  key: crypto.randomUUID(),
  itemKind: 'material',
  nameRaw: '',
  unit: null,
  qty: null,
  inventoryNumber: null,
  serialNumber: null,
  comment: null,
});

/** Ошибки строки, которые видны без сервера. */
export function draftItemErrors(i: DraftItem, opts: { central?: boolean } = {}): string[] {
  const out: string[] = [];
  if (!i.nameRaw.trim()) out.push('Нет наименования');
  if (!i.unit) out.push('Нет единицы');
  const q = i.qty === null ? NaN : Number(i.qty);
  if (!(q > 0)) out.push('Количество больше нуля');
  if (i.itemKind === 'asset' && i.qty !== null && q !== 1) out.push('ОС — количество 1');
  if (opts.central) {
    if (!i.holder) out.push('Укажите, чья позиция');
    else if (isContractorRef(i.holder) && i.fromStorage == null) {
      out.push('Укажите, откуда: с хранения или у подрядчика');
    }
  }
  return out;
}

/** Нетронутая строка: не ошибка и при сохранении отбрасывается. */
export function isBlankDraft(i: DraftItem): boolean {
  return (
    !i.importErrors?.length &&
    !i.nameRaw.trim() &&
    !i.unit &&
    (i.qty === null || i.qty === '') &&
    !i.inventoryNumber?.trim() &&
    !i.serialNumber?.trim() &&
    !i.comment?.trim()
  );
}

export type SideQuestions = {
  /** Галочка «через склад» — пометка в документе, вопросов не добавляет. */
  viaAllowed: boolean;
  /** Материал подрядчика идёт на склад: остаётся за ним или передаётся СУ-10. */
  askCustody: boolean;
  /** Материал переходит на МОЛ склада. */
  askMol: boolean;
  /** Без МОЛ не отправить: рейс могут принять до подтверждения. */
  molRequired: boolean;
  /** Объект, на чей склад приходит материал. */
  warehouseSiteId?: string;
};

/**
 * Какие вопросы задать: те же условия, что проверяет сервер (sides.ts resolveSides).
 * Склад стороной в форме не выбирают (24.12.2026) — вопросы про него остались для заявок,
 * созданных раньше.
 */
export function sideQuestions(s: FormSides, items: DraftItem[]): SideQuestions {
  const viaAllowed = s.from !== CENTRAL && s.to !== CENTRAL && !!s.from && !!s.to;
  const toCentral = s.to === CENTRAL;
  const held = s.from === CENTRAL ? items.map((i) => i.holder) : [s.from];
  const askCustody = toCentral && held.some(isContractorRef);
  const askMol = toCentral && (held.some(isMolRef) || (askCustody && s.custody === 'su10'));
  return {
    viaAllowed,
    askCustody,
    askMol,
    molRequired: askMol && !s.sameSite,
    warehouseSiteId: toCentral ? toSiteOf(s) : undefined,
  };
}

export const toSiteOf = (s: FormSides): string | undefined => (s.sameSite ? s.fromSiteId : s.toSiteId);
export const viaSiteOf = (s: FormSides): string | undefined => s.viaSiteId ?? s.fromSiteId;

/** Чего не хватает в шапке — обычными словами; null — всё выбрано. */
export function sidesProblem(s: FormSides, items: DraftItem[]): string | null {
  if (!s.fromSiteId) return 'Выберите объект';
  if (!s.sameSite && !s.toSiteId) return 'Выберите, на какой объект';
  if (!s.sameSite && s.toSiteId === s.fromSiteId) return 'Это тот же объект — выберите «на этом же объекте»';
  if (!s.from) return 'Выберите, от кого';
  if (!s.to) return 'Выберите, кому';
  if (s.sameSite && s.from === s.to) return '«От кого» и «Кому» — одно и то же';
  const q = sideQuestions(s, items);
  if (q.askCustody && !s.custody) return 'Выберите, за кем числится материал подрядчика на складе';
  if (q.molRequired && !s.warehouseMolId) return 'Выберите МОЛ склада';
  return null;
}

const sideInput = (ref: SideRef, siteId: string, warehouseMolId: string | null): TransferSideInput => {
  if (ref === CENTRAL) return { kind: 'central', siteId, molId: warehouseMolId };
  return isMolRef(ref)
    ? { kind: 'mol', siteId, molId: idOfRef(ref) }
    : { kind: 'contractor', siteId, contractorId: idOfRef(ref) };
};

function toInput(i: DraftItem, central: boolean): TransferItemInput {
  return {
    ...(i.id ? { id: i.id } : {}),
    itemKind: i.itemKind,
    nameRaw: i.nameRaw.trim(),
    unit: i.unit!,
    qty: i.qty!,
    inventoryNumber: i.inventoryNumber?.trim() || null,
    serialNumber: i.serialNumber?.trim() || null,
    comment: i.comment?.trim() || null,
    materialId: i.materialId ?? null,
    assetId: i.assetId ?? null,
    ...(i.sourceKey ? { sourceKey: i.sourceKey, purpose: i.purpose ?? null } : {}),
    ...(central && i.holder
      ? {
          holder: isMolRef(i.holder) ? { molId: idOfRef(i.holder) } : { contractorId: idOfRef(i.holder) },
          ...(isContractorRef(i.holder) ? { fromStorage: i.fromStorage === true } : {}),
        }
      : {}),
  };
}

/** Тело создания, правки и предпросмотра. Вызывается, когда sidesProblem = null. */
export function transferBody(
  s: FormSides,
  items: DraftItem[],
  comment: string,
): Omit<TransferCreate, 'id'> {
  const q = sideQuestions(s, items);
  const mol = q.askMol ? s.warehouseMolId : null;
  const via = q.viaAllowed && s.viaCentral;
  return {
    // Прежнее поле с умолчанием: при from/to сервер его не читает.
    ownerKind: isContractorRef(s.from) ? 'contractor' : 'mol',
    from: sideInput(s.from!, s.fromSiteId!, null),
    to: sideInput(s.to!, toSiteOf(s)!, mol),
    viaCentral: via,
    viaSiteId: via ? viaSiteOf(s)! : null,
    centralCustody: q.askCustody ? s.custody : null,
    comment: comment.trim() || null,
    items: items.map((i) => toInput(i, s.from === CENTRAL)),
  };
}

export function itemsFromCard(card: Transfer): DraftItem[] {
  return card.items.map((i) => ({
    key: i.id,
    id: i.id,
    itemKind: i.itemKind,
    nameRaw: i.nameRaw,
    unit: i.unit,
    qty: i.qty,
    inventoryNumber: i.inventoryNumber,
    serialNumber: i.serialNumber,
    comment: i.comment,
    materialId: i.materialId,
    assetId: i.assetId,
    sourceKey: i.sourceKey,
    purpose: i.purpose,
    types: i.types,
    holder: i.holder ? holderRef(i.holder) : null,
    holderName: i.holder?.name ?? null,
    fromStorage: i.holder?.kind === 'contractor' ? i.fromStorage : null,
  }));
}

/** Стороны карточки — для правки, довоза и «Создать заново». */
export function sidesFromCard(card: Transfer): FormSides & Required<Pick<TransferFormInitial, 'names' | 'sites'>> {
  const names: Record<SideRef, string> = {};
  for (const side of [card.from, card.to]) {
    const ref = sideRef(side);
    // Склада в списках нет — у прежней заявки он виден в группе «Из заявки».
    if (ref === CENTRAL) names[ref] = CENTRAL_LABEL;
    else if (ref) names[ref] = (side.kind === 'mol' ? side.mol : side.contractor)!.name;
  }
  const toCentral = card.to.kind === 'central';
  const mol = toCentral ? card.to.mol : null;
  if (mol) names[`mol:${mol.id}`] = mol.name;
  for (const i of card.items) if (i.holder) names[holderRef(i.holder)] = i.holder.name;
  return {
    fromSiteId: card.from.site.id,
    toSiteId: card.sameSite ? undefined : card.to.site.id,
    sameSite: card.sameSite,
    from: sideRef(card.from),
    to: sideRef(card.to),
    viaCentral: card.viaCentral,
    viaSiteId: card.viaSite?.id ?? null,
    custody: toCentral ? card.centralCustody : null,
    warehouseMolId: mol?.id ?? null,
    names,
    sites: [card.from.site, card.to.site],
  };
}

const asNewLine = (i: DraftItem): DraftItem => ({ ...i, key: crypto.randomUUID(), id: undefined });

/** Новая заявка по образцу закрытой: те же стороны и материалы. */
export function copyInitial(card: Transfer): TransferFormInitial {
  return { ...sidesFromCard(card), comment: card.comment, items: itemsFromCard(card).map(asNewLine) };
}

/** Довоз: недостача по строкам (заявлено − принято > 0) новой заявкой того же маршрута. */
export function shortageInitial(card: Transfer): TransferFormInitial {
  const received = new Map(card.items.map((i) => [i.id, Number(i.receivedQty ?? '0')]));
  const items = itemsFromCard(card)
    .map((i) => ({ i, short: Number(i.qty) - received.get(i.id!)! }))
    .filter((x) => x.short > 0)
    .map(({ i, short }) => ({ ...asNewLine(i), qty: String(Math.round(short * 10000) / 10000) }));
  return { ...sidesFromCard(card), comment: `Довоз по перемещению № ${card.displayId}`, items };
}

export type PreviewLine = TransferPreviewResponse['lines'][number];

/**
 * Указано по той же позиции во всех строках: сервер сравнивает с остатком сумму, и
 * «Доступно 12, указано 8» при двух строках по 8 сбивало бы с толку.
 */
export function requestedTotal(
  items: DraftItem[],
  lines: PreviewLine[],
  index: number,
): { total: number; rows: number } {
  const keyOf = (n: number) =>
    `${items[n]?.holder ?? ''}|${items[n]?.fromStorage === true}|${lines[n]?.sourceKey ?? items[n]?.sourceKey ?? `#${n}`}`;
  const own = keyOf(index);
  let total = 0;
  let rows = 0;
  items.forEach((i, n) => {
    if (keyOf(n) !== own) return;
    total += Number(i.qty ?? 0);
    rows += 1;
  });
  return { total: Math.round(total * 10000) / 10000, rows };
}

export function shortageText(available: string | null, req: { total: number; rows: number }): string {
  return `Доступно ${qtyRu(available ?? '0')}, указано ${qtyRu(String(req.total))}${req.rows > 1 ? ' (во всех строках позиции)' : ''}`;
}
