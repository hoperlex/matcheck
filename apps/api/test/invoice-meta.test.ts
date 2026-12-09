/**
 * Реквизиты счёта-фактуры в самой УПД для 1С (domain/edo/invoice-meta.ts,
 * `buildInvoice` в domain/dispatcher/verified-body.ts): статус по функции,
 * слияние источников, КПП только «своего» продавца, хеш и отпечаток ②.
 */
import { describe, expect, it } from 'vitest';
import type { OnecVerifiedBody } from '@matcheck/contracts';
import { invoiceMetaOf, invoiceStatus, mergeInvoiceMeta } from '../src/domain/edo/invoice-meta.js';
import {
  buildInvoice,
  snapshotHash,
  verificationFingerprint,
} from '../src/domain/dispatcher/verified-body.js';
import type { RawEdo } from '../src/domain/onec/export-payload.js';

describe('invoiceStatus', () => {
  it.each([
    ['СЧФДОП', 1],
    ['СЧФ', 1],
    ['ДОП', 2],
    [' счфдоп ', 1],
    ['', null],
    [null, null],
    ['ИНОЕ', null],
  ] as const)('%j → %j', (fn, status) => {
    expect(invoiceStatus(fn)).toBe(status);
  });
});

describe('invoiceMetaOf / mergeInvoiceMeta', () => {
  it('из разбора XML: функция, исправление, ИНН/КПП продавца; пустое — null', () => {
    expect(
      invoiceMetaOf({
        function: 'СЧФДОП',
        correction: { number: '1', date: '2026-11-02' },
        supplier: { inn: '7743429410', kpp: '774301001', name: 'ООО' } as never,
      }),
    ).toEqual({
      function: 'СЧФДОП',
      correction: { number: '1', date: '2026-11-02' },
      sellerInn: '7743429410',
      sellerKpp: '774301001',
    });
    expect(
      invoiceMetaOf({
        function: ' ',
        correction: { number: null, date: null },
        supplier: { inn: '', kpp: null } as never,
      }),
    ).toEqual({ function: null, correction: null, sellerInn: null, sellerKpp: null });
  });

  it('слияние: первый непустой по каждому полю', () => {
    expect(
      mergeInvoiceMeta(
        { function: null, sellerKpp: '774301001' },
        { function: 'ДОП', sellerKpp: '000000000' },
        null,
      ),
    ).toEqual({ function: 'ДОП', correction: null, sellerInn: null, sellerKpp: '774301001' });
  });
});

const edo = (over: Partial<RawEdo> = {}): RawEdo =>
  ({
    matchId: 'm1',
    exportDocumentId: 'x1',
    sourceDocumentId: null,
    operator: 'diadoc',
    number: '25909',
    date: '2026-10-30',
    correctionNumber: null,
    supplierInn: '7701677700',
    supplierName: 'ООО «ЭРКОН»',
    totalSum: '68250.00',
    vatSum: '12307.37',
    invoiceMeta: null,
    ...over,
  }) as RawEdo;

describe('buildInvoice', () => {
  it('СЧФДОП из шапки XML: счёт-фактура, КПП продавца', () => {
    expect(
      buildInvoice(edo(), {
        function: 'СЧФДОП',
        correction: null,
        sellerInn: '7701677700',
        sellerKpp: '770101001',
      }),
    ).toEqual({
      isInvoice: true,
      status: 1,
      function: 'СЧФДОП',
      number: '25909',
      date: '2026-10-30',
      correction: null,
      seller: { inn: '7701677700', kpp: '770101001' },
      totalSum: '68250.00',
      vatSum: '12307.37',
    });
  });

  it('ДОП из реестра (без чтения XML): не счёт-фактура, КПП неизвестен', () => {
    expect(
      buildInvoice(
        edo({
          invoiceMeta: { function: 'ДОП', correction: null, sellerInn: null, sellerKpp: null },
        }),
        undefined,
      ),
    ).toMatchObject({
      isInvoice: false,
      status: 2,
      function: 'ДОП',
      seller: { inn: '7701677700', kpp: null },
    });
  });

  it('статус неизвестен (ручная PDF): isInvoice и status — null', () => {
    expect(
      buildInvoice(edo({ exportDocumentId: null, sourceDocumentId: 's1' }), undefined),
    ).toMatchObject({
      isInvoice: null,
      status: null,
      function: null,
    });
  });

  it('КПП другого продавца из XML не подставляется', () => {
    const inv = buildInvoice(edo(), {
      function: 'СЧФДОП',
      correction: null,
      sellerInn: '7743429410',
      sellerKpp: '774301001',
    });
    expect(inv.seller).toEqual({ inn: '7701677700', kpp: null });
  });

  it('исправление: из XML с датой, иначе номер из реестра без даты', () => {
    expect(
      buildInvoice(edo({ correctionNumber: '1' }), {
        function: 'СЧФДОП',
        correction: { number: '1', date: '2026-11-02' },
        sellerInn: null,
        sellerKpp: null,
      }).correction,
    ).toEqual({ number: '1', date: '2026-11-02' });
    expect(buildInvoice(edo({ correctionNumber: '2' }), undefined).correction).toEqual({
      number: '2',
      date: null,
    });
  });
});

describe('хеш и отпечаток ②', () => {
  const body = (invoice?: object): OnecVerifiedBody =>
    ({
      bodyVersion: 3,
      id: 'd1',
      displayId: 1,
      status: 'confirmed_mol',
      confirmedAt: null,
      arrivedAt: null,
      vehiclePlate: null,
      site: { code: 'S', name: 'S', fotSiteId: null },
      purpose: null,
      purposeLabel: null,
      supplier: null,
      recipient: { kind: 'none', inn: null, kpp: null, name: null, molId: null },
      contract: null,
      documents: [
        {
          key: 'edo:x1',
          matchId: 'm1',
          operator: 'diadoc',
          number: '25909',
          date: '2026-10-30',
          correctionNumber: null,
          supplier: { inn: '7701677700', kpp: null, name: null },
          printedTotals: { totalSum: '68250.00', vatSum: '12307.37' },
          sectionDocumentId: null,
          recipient: { kind: 'none', inn: null, kpp: null, name: null, molId: null },
          purpose: null,
          purposeLabel: null,
          contract: null,
          file: { kind: 'xml', sha256: 'a'.repeat(64), sizeBytes: 1 },
          linesIn: null,
          lines: [],
          totals: { linesTotal: 0 },
          ...(invoice ? { invoice } : {}),
        },
      ],
      totals: { linesTotal: 0 },
    }) as unknown as OnecVerifiedBody;
  const inv = buildInvoice(edo(), {
    function: 'СЧФДОП',
    correction: null,
    sellerInn: null,
    sellerKpp: null,
  });

  it('блок счёта-фактуры меняет хеш снимка, но не отпечаток (лёгкий режим ② шапку XML не читает)', () => {
    expect(snapshotHash(body(inv))).not.toBe(snapshotHash(body()));
    expect(verificationFingerprint(body(inv))).toBe(verificationFingerprint(body()));
  });

  it('снимок без блока (до 09.12.2026) — хеш прежний: поле не появляется само', () => {
    expect(snapshotHash(body())).toBe(snapshotHash(body(undefined)));
  });
});
