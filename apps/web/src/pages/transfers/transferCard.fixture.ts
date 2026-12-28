// Карточка перемещения для тестов: заявка МОЛ → МОЛ между объектами, остальное — patch.
import type { Transfer } from '@matcheck/contracts';

type Card = Transfer;
type Item = Transfer['items'][number];

export const FX = {
  id: '22222222-2222-4222-8222-222222222222',
  author: '33333333-3333-4333-8333-333333333333',
  siteA: { id: '44444444-4444-4444-8444-444444444444', code: 'САД', name: 'Сад' },
  siteB: { id: '55555555-5555-4555-8555-555555555555', code: 'ПРИМ14', name: 'Приморский' },
  molA: { id: '66666666-6666-4666-8666-666666666666', name: 'Бегас Д.Ф.' },
  molB: { id: '77777777-7777-4777-8777-777777777777', name: 'Асроров А.А.' },
  ks: { id: 'cccccccc-0000-4000-8000-000000000001', name: 'ООО "КС"', inn: null },
  fx: { id: 'cccccccc-0000-4000-8000-000000000002', name: 'ООО «ФОРТЭКС»', inn: null },
};

export const molSide = (site: Card['from']['site'], mol: { id: string; name: string } | null): Card['from'] => ({
  kind: 'mol',
  site,
  mol,
  contractor: null,
});
export const conSide = (site: Card['from']['site'], contractor: Card['from']['contractor']): Card['from'] => ({
  kind: 'contractor',
  site,
  mol: null,
  contractor,
});
export const centralSide = (site: Card['from']['site'], mol: { id: string; name: string } | null = null): Card['from'] => ({
  kind: 'central',
  site,
  mol,
  contractor: null,
});

export const cardItem = (patch: Partial<Item> = {}): Item => ({
  id: '88888888-8888-4888-8888-888888888888',
  lineNo: 1,
  itemKind: 'material',
  materialId: null,
  assetId: null,
  inventoryNumber: null,
  serialNumber: null,
  nameRaw: 'Труба',
  unit: 'шт',
  qty: '12',
  comment: null,
  shippedQty: null,
  receivedQty: null,
  sourceKey: null,
  purpose: null,
  holder: null,
  fromStorage: false,
  types: [],
  ...patch,
});

export const NO_ACTIONS: Card['allowedActions'] = {
  edit: false,
  approve: false,
  confirm: false,
  reject: false,
  cancel: false,
  correct: false,
  revoke: false,
};

export function transferCard(patch: Partial<Card> = {}): Card {
  const from = patch.from ?? molSide(FX.siteA, FX.molA);
  const to = patch.to ?? molSide(FX.siteB, FX.molB);
  return {
    id: FX.id,
    displayId: 12,
    ownerKind: from.kind === 'contractor' ? 'contractor' : 'mol',
    state: 'requested',
    flags: {
      withoutPriorApproval: false,
      factAfterClose: false,
      discrepancy: false,
      autoShipment: false,
      hasDuplicate: false,
      stockWarning: false,
    },
    from,
    to,
    sameSite: from.site.id === to.site.id,
    viaCentral: false,
    viaSite: null,
    viaMol: null,
    centralCustody: null,
    movements: [],
    fromSite: from.site,
    toSite: to.site,
    fromMol: from.mol,
    toMol: to.mol,
    contractor: null,
    comment: null,
    createdBy: { id: FX.author, name: 'Менеджер А' },
    createdAt: '2026-12-15T10:00:00.000Z',
    updatedAt: '2026-12-15T10:00:00.000Z',
    version: 1,
    approvedBy: null,
    approvedAt: null,
    rejectedBy: null,
    rejectedAt: null,
    rejectedReason: null,
    cancelledBy: null,
    cancelledAt: null,
    cancelledReason: null,
    shipment: null,
    delivery: null,
    duplicates: [],
    items: [cardItem()],
    attachments: [],
    events: [],
    allowedActions: NO_ACTIONS,
    ...patch,
  };
}
