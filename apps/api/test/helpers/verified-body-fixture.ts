/**
 * Образцы тела версии 3 (снимок ② «Проверено») для юнит-тестов хеша, отпечатка и причин.
 * Без базы: строки собираются тем же `buildUpdLine`, что и боевой код.
 */
import {
  buildUpdLine,
  type UpdRow,
  type VerifiedBody,
  type VerifiedDocument,
  type VerifiedLine,
} from '../../src/domain/dispatcher/verified-body.js';

export const ROW: UpdRow = {
  lineNo: 1,
  name: 'Газобетонный блок D500',
  unit: 'м3',
  okei: '113',
  qty: '12.5',
  price: '6000',
  sumExVat: '75000',
  vatRate: '20',
  vatSum: '15000',
  sum: '90000',
  itemKind: 1,
};

export const line = (over: Partial<VerifiedLine> = {}): VerifiedLine => ({
  ...buildUpdLine(ROW),
  ...over,
});

/** Вторая строка: другое наименование и единица — другой ключ строки. */
export const ROW_2: UpdRow = {
  ...ROW,
  lineNo: 2,
  name: 'Арматура А500С d12',
  unit: 'т',
  qty: '2',
  price: '60000',
  sumExVat: '120000',
  vatSum: '24000',
  sum: '144000',
};

export const MANUAL_KEY = 'manual:11111111-1111-4111-8111-111111111111';
export const EDO_KEY = 'edo:33333333-3333-4333-8333-333333333333';

export const doc = (over: Partial<VerifiedDocument> = {}): VerifiedDocument => ({
  key: MANUAL_KEY,
  matchId: 'm1',
  operator: 'manual',
  number: '153',
  date: '2026-12-02',
  correctionNumber: null,
  supplier: { inn: '7716965027', kpp: null, name: null },
  printedTotals: { totalSum: '90000.00', vatSum: '15000.00' },
  sectionDocumentId: 'scan-153',
  recipient: {
    kind: 'contractor',
    inn: '7701000001',
    kpp: null,
    name: 'ООО «Подрядчик»',
    molId: null,
  },
  purpose: 'tolling_act',
  purposeLabel: 'Давальческий акт',
  contract: null,
  file: { kind: 'original', sha256: 'aaa', sizeBytes: 100 },
  linesIn: null,
  lines: [line()],
  totals: {
    linesTotal: 1,
    linesWithSum: 1,
    linesWithVat: 1,
    linesComplete: 1,
    sumExVat: '75000.00',
    vatSum: '15000.00',
    sumWithVat: '90000.00',
    complete: true,
  },
  ...over,
});

/** УПД из реестра ЭДО (строки XML читаются только в полном режиме — в отпечатке их нет). */
export const edoDoc = (over: Partial<VerifiedDocument> = {}): VerifiedDocument =>
  doc({
    key: EDO_KEY,
    matchId: 'm2',
    operator: 'sbis',
    number: '2894',
    sectionDocumentId: null,
    file: { kind: 'xml', sha256: 'bbb', sizeBytes: 200 },
    lines: [line(), { ...buildUpdLine(ROW_2) }],
    ...over,
  });

export const body = (over: Partial<VerifiedBody> = {}): VerifiedBody => ({
  bodyVersion: 3,
  id: 'd1',
  displayId: 28903,
  status: 'confirmed_mol',
  confirmedAt: '2026-12-02T10:00:00.000000Z',
  arrivedAt: '2026-12-02T08:00:00.000000Z',
  vehiclePlate: 'А123ВС777',
  site: { code: 'ИНДЖ', name: 'ЖК ИНДЖОЙ', fotSiteId: 7 },
  purpose: 'tolling_act',
  purposeLabel: 'Давальческий акт',
  supplier: { inn: '7716965027', kpp: null, name: 'ООО «Поставщик»' },
  recipient: {
    kind: 'contractor',
    inn: '7701000001',
    kpp: null,
    name: 'ООО «Подрядчик»',
    molId: null,
  },
  contract: null,
  documents: [doc()],
  totals: doc().totals,
  ...over,
});
