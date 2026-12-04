/**
 * Тело версии 3 (снимок ② «Проверено»): отпечаток, хеш снимка и строки УПД.
 *
 * Отпечаток — «то, что уйдёт в 1С»: любая правка этого обязана его менять,
 * иначе 1С получит не то, что проверил диспетчер; названия из справочников —
 * не обязаны (переименование поставщика не делает проверку устаревшей).
 * Строки реестра в отпечаток не входят — их задаёт sha256 файла.
 */
import { describe, expect, it } from 'vitest';
import type { OnecLine, OnecUpdDocument, OnecVerifiedBody } from '@matcheck/contracts';
import {
  buildUpdLine,
  decString,
  onecBody,
  snapshotHash,
  verificationFingerprint,
  type UpdRow,
  type VerifiedBodyResult,
} from '../src/domain/dispatcher/verified-body.js';
import { dispatcherBlockers, type DispatcherHeader } from '../src/domain/dispatcher/stages.js';

const row: UpdRow = {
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

const line = (over: Partial<OnecLine> = {}): OnecLine => ({ ...buildUpdLine(row), ...over });

const doc = (over: Partial<OnecUpdDocument> = {}): OnecUpdDocument => ({
  key: 'manual:11111111-1111-4111-8111-111111111111',
  matchId: 'm1',
  operator: 'manual',
  number: '153',
  date: '2026-12-02',
  correctionNumber: null,
  supplier: { inn: '7716965027', kpp: null, name: null },
  printedTotals: { totalSum: '90000.00', vatSum: '15000.00' },
  sectionDocumentId: 'scan-153',
  recipient: { kind: 'contractor', inn: '7701000001', kpp: null, name: 'ООО «Подрядчик»', molId: null },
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

const body = (over: Partial<OnecVerifiedBody> = {}): OnecVerifiedBody => ({
  bodyVersion: 3,
  id: 'd1',
  displayId: 28903,
  status: 'confirmed_mol',
  confirmedAt: '2026-12-02T10:00:00.000000Z',
  arrivedAt: '2026-12-02T08:00:00.000000Z',
  site: { code: 'ИНДЖ', name: 'ЖК ИНДЖОЙ', fotSiteId: 7 },
  purpose: 'tolling_act',
  purposeLabel: 'Давальческий акт',
  supplier: { inn: '7716965027', kpp: null, name: 'ООО «Поставщик»' },
  recipient: { kind: 'contractor', inn: '7701000001', kpp: null, name: 'ООО «Подрядчик»', molId: null },
  contract: null,
  documents: [doc()],
  totals: doc().totals,
  ...over,
});

describe('строка УПД для 1С', () => {
  it('суммы — как в документе, без пересчёта; факт не передаётся', () => {
    expect(buildUpdLine(row)).toMatchObject({
      qty: '12.5',
      qtyPlanned: '12.5',
      qtyActual: null,
      price: '6000',
      sumExVat: '75000.00',
      vatSum: '15000.00',
      sumWithVat: '90000.00',
      vatRateKind: 'percent',
      material: null,
      itemKind: 'goods',
      warnings: [],
    });
  });

  it('нет суммы без НДС — «с НДС минус НДС»; нет и её — количество × цена', () => {
    expect(buildUpdLine({ ...row, sumExVat: null }).sumExVat).toBe('75000.00');
    expect(buildUpdLine({ ...row, sumExVat: null, sum: null }).sumExVat).toBe('75000.00');
    // Документ дал сумму с копейками иначе, чем количество × цена, — берём документ.
    expect(buildUpdLine({ ...row, sumExVat: '74999.99' }).sumExVat).toBe('74999.99');
  });

  it('вид строки по ПрТовРаб; без НДС — НДС ноль, без ставки — предупреждение', () => {
    expect(buildUpdLine({ ...row, itemKind: 3 }).itemKind).toBe('service');
    expect(buildUpdLine({ ...row, vatRate: '0', vatSum: null }).vatSum).toBe('0.00');
    expect(buildUpdLine({ ...row, vatRate: null, vatSum: null }).warnings).toEqual(
      expect.arrayContaining(['no_vat_rate', 'no_vat_sum']),
    );
  });

  it('число из XML — в строку без арифметики и без экспоненты', () => {
    expect(decString(25593.86)).toBe('25593.86');
    expect(decString(0.125)).toBe('0.125');
    expect(decString(1e-7)).toBe('0.0000001');
    expect(decString(null)).toBeNull();
    expect(decString(Number.NaN)).toBeNull();
  });
});

describe('отпечаток и хеш снимка', () => {
  const base = body();
  const f0 = verificationFingerprint(base);

  it.each<[string, OnecVerifiedBody]>([
    ['признак', body({ purpose: 'realization' })],
    ['получатель', body({ recipient: { ...base.recipient, inn: '7701000002' } })],
    ['договор', body({ contract: { onecId: 'c1', counterpartyOnecId: null, number: '1', date: null, name: 'Д' } })],
    ['объект', body({ site: { ...base.site, code: 'АЛ13' } })],
    ['признак УПД', body({ documents: [doc({ purpose: 'own_forces' })] })],
    ['получатель УПД', body({ documents: [doc({ recipient: { ...doc().recipient, kind: 'mol', molId: 'm1' } })] })],
    ['блок УПД', body({ documents: [doc({ sectionDocumentId: null })] })],
    ['отвязка УПД', body({ documents: [] })],
    ['замена УПД', body({ documents: [doc({ key: 'manual:22222222-2222-4222-8222-222222222222' })] })],
    ['файл УПД', body({ documents: [doc({ file: { kind: 'original', sha256: 'bbb', sizeBytes: 100 } })] })],
    ['строка ручной УПД (повторное распознавание)', body({ documents: [doc({ lines: [line({ qty: '13' })] })] })],
    ['владелец строк общей УПД', body({ documents: [doc({ linesIn: { id: 'd0', displayId: 1 }, lines: [] })] })],
    ['статус', body({ status: 'filled' })],
  ])('меняется: %s', (_name, changed) => {
    expect(verificationFingerprint(changed)).not.toBe(f0);
    expect(snapshotHash(changed)).not.toBe(snapshotHash(base));
  });

  it.each<[string, OnecVerifiedBody]>([
    ['название поставщика', body({ supplier: { ...base.supplier!, name: 'ООО «Поставщик» (новое)' } })],
    ['название объекта', body({ site: { ...base.site, name: 'ЖК ИНДЖОЙ, корп. 2' } })],
    ['название получателя', body({ recipient: { ...base.recipient, name: 'Подрядчик' } })],
    ['подпись признака', body({ purposeLabel: 'Давальческий' })],
    ['итоги (производные строк)', body({ totals: { ...base.totals, sumWithVat: '1.00' } })],
    ['порядок не задан — тот же набор', body({ documents: [...base.documents] })],
  ])('не меняется: %s', (_name, same) => {
    expect(verificationFingerprint(same)).toBe(f0);
  });

  it('строки УПД реестра: в отпечатке нет (их задаёт sha256 файла), в хеше снимка — есть', () => {
    const registry = (lines: OnecLine[]) =>
      body({
        documents: [doc({ key: 'edo:33333333-3333-4333-8333-333333333333', operator: 'sbis', file: { kind: 'xml', sha256: 'x', sizeBytes: 1 }, lines })],
      });
    expect(verificationFingerprint(registry([line()]))).toBe(verificationFingerprint(registry([])));
    expect(snapshotHash(registry([line()]))).not.toBe(snapshotHash(registry([])));
  });
});

describe('тело для 1С без «Материалов подрядчика»', () => {
  const realization = doc();
  const cm = doc({
    key: 'manual:44444444-4444-4444-8444-444444444444',
    purpose: 'contractor_materials',
    purposeLabel: 'Материалы подрядчика',
    lines: [line({ sumWithVat: '1.00' })],
  });

  it('нет УПД «МП» — тело то же', () => {
    const b = body();
    expect(onecBody(b)).toBe(b);
  });

  it('смешанная: остаётся УПД с другим признаком, итоги — по ней; хеш снимка — другой', () => {
    const full = body({ documents: [realization, cm], totals: { ...realization.totals, linesTotal: 2 } });
    const out = onecBody(full);
    expect(out.documents.map((d) => d.key)).toEqual([realization.key]);
    expect(out.totals).toEqual(body().totals);
    expect(snapshotHash(out)).toBe(snapshotHash(body()));
    expect(snapshotHash(out)).not.toBe(snapshotHash(full));
    // Полное тело не тронуто: отпечаток считается по нему.
    expect(full.documents).toHaveLength(2);
  });

  it('все УПД «МП» — documents пустой, итоги нулевые', () => {
    const out = onecBody(body({ purpose: 'contractor_materials', documents: [cm] }));
    expect(out.documents).toEqual([]);
    expect(out.totals).toMatchObject({ linesTotal: 0, sumWithVat: null });
  });

  it('решает признак УПД, а не приёмки: у приёмки «МП», у УПД свой — уходит', () => {
    const out = onecBody(body({ purpose: 'contractor_materials', documents: [realization] }));
    expect(out.documents).toHaveLength(1);
  });
});

describe('② без получателя', () => {
  const header: DispatcherHeader = {
    id: 'd1',
    displayId: 28903,
    siteId: 's1',
    statusCode: 'confirmed_mol',
    pendingDeletion: false,
    transfer: false,
    stage1At: '2026-12-04T08:00:00.000Z',
    stage1By: null,
    stage2At: null,
    stage2By: null,
    verificationId: null,
    verificationFingerprint: null,
    verificationSnapshotHash: null,
    verificationSnapshotExcluded: false,
  };
  const none = { kind: 'none' as const, inn: null, kpp: null, name: null, molId: null };
  const codes = (documents: OnecUpdDocument[]) => {
    const result: VerifiedBodyResult = {
      body: body({ documents }),
      upds: documents.map((d) => ({
        key: d.key,
        matchId: d.matchId,
        operator: d.operator,
        label: `УПД № ${d.number}`,
        state: 'ready',
        number: d.number,
        sectionDocumentId: d.sectionDocumentId,
      })),
    };
    return dispatcherBlockers(header, result);
  };

  it('у УПД для 1С нет получателя — no_recipient с номером УПД', () => {
    expect(codes([doc({ recipient: none })])).toEqual([
      { code: 'no_recipient', message: 'Укажите получателя — подрядчика или МОЛ (УПД № 153)' },
    ]);
  });

  it('получатель — подрядчик или МОЛ — ② доступна', () => {
    expect(codes([doc()])).toEqual([]);
    expect(codes([doc({ recipient: { ...none, kind: 'mol', name: 'Иванов', molId: 'm1' } })])).toEqual([]);
  });

  it('«Материалы подрядчика» без получателя — ② доступна, в том числе в смешанной', () => {
    const cm = doc({ key: 'manual:5', number: '154', purpose: 'contractor_materials', recipient: none });
    expect(codes([cm])).toEqual([]);
    expect(codes([doc(), cm])).toEqual([]);
    expect(codes([doc({ recipient: none }), cm]).map((b) => b.message)).toEqual([
      'Укажите получателя — подрядчика или МОЛ (УПД № 153)',
    ]);
  });

  it('нет ни признака, ни получателя — обе причины', () => {
    expect(codes([doc({ purpose: null, recipient: none })]).map((b) => b.code)).toEqual(['no_purpose', 'no_recipient']);
  });
});
