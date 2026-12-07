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
  forOnec,
  onecBody,
  priceWithVatOf,
  rowsFromExport,
  snapshotHash,
  verificationFingerprint,
  type UpdRow,
  type VerifiedBodyResult,
} from '../src/domain/dispatcher/verified-body.js';
import { dispatcherBlockers, type DispatcherHeader } from '../src/domain/dispatcher/stages.js';
import { fromParsed } from '../src/domain/edo/linked-edo-items.js';
import { parseUpdXml } from '../src/domain/edo/upd.parser.js';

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
  vehiclePlate: 'А123ВС777',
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

  it('цена с НДС: 20 % — цена × 1,2; «0 %» и «без НДС» из XML — равна цене, НДС ноль', () => {
    expect(buildUpdLine(row).priceWithVat).toBe('7200.0000');
    const zero = buildUpdLine({ ...row, vatRate: '0', vatSum: null, sum: '75000' });
    expect(zero).toMatchObject({ vatRateKind: 'zero_or_exempt', vatRate: '0', vatSum: '0.00', priceWithVat: '6000.0000' });
    const exempt = buildUpdLine({ ...row, vatRate: null, vatExempt: true, vatSum: '0', sum: '75000' });
    expect(exempt).toMatchObject({
      vatRateKind: 'exempt',
      vatRate: null,
      vatSum: '0.00',
      sumWithVat: '75000.00',
      priceWithVat: '6000.0000',
      warnings: [],
    });
    // В XML «без НДС» и старая форма без суммы налога — НДС всё равно ноль.
    expect(buildUpdLine({ ...row, vatRate: null, vatExempt: true, vatSum: null, sum: '75000' }).vatSum).toBe('0.00');
    // Ставки нет и «без НДС» не написано — вид «неизвестно»; цена с НДС — из суммы, без суммы — нет.
    expect(buildUpdLine({ ...row, vatRate: null })).toMatchObject({ vatRateKind: 'unknown', priceWithVat: '7200.0000' });
    expect(
      buildUpdLine({ ...row, vatRate: null, vatSum: null, sum: null, sumExVat: null }).priceWithVat,
    ).toBeNull();
  });

  it('цена с НДС = сумма с НДС / количество — сходится с УПД (приёмка 22952)', () => {
    // В УПД цена без НДС округлена (4754.1): «цена × 1,22» дала бы 5800.0020.
    const mortar = { ...row, qty: '7', price: '4754.1', vatRate: '22', vatSum: '7321.31', sumExVat: null, sum: '40600' };
    expect(buildUpdLine(mortar).priceWithVat).toBe('5800.0000');
    const loading = { ...row, qty: '3', price: '737.7', vatRate: '22', vatSum: '486.89', sumExVat: null, sum: '2700' };
    expect(buildUpdLine(loading).priceWithVat).toBe('900.0000');
    // Нет количества (или ноль) — от цены по ставке.
    const base = { qty: null, price: '4754.1', vatRate: '22', vatRateKind: 'percent', sumWithVat: '40600.00' } as const;
    expect(priceWithVatOf(base)).toBe('5800.0020');
    expect(priceWithVatOf({ ...base, qty: '0' })).toBe('5800.0020');
    expect(priceWithVatOf({ ...base, qty: null, vatRateKind: 'exempt', vatRate: null })).toBe('4754.1000');
    expect(priceWithVatOf({ ...base, qty: null, price: null })).toBeNull();
  });

  it('сквозь XML ЭДО: материал, единица, количество, цены, ставка, НДС и суммы строки', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Файл ИдФайл="ON_NSCHFDOPPR_T">
  <Документ КНД="1115131" Функция="СЧФДОП">
    <СвСчФакт НомерСчФ="УТ-1" ДатаСчФ="01.12.2026">
      <СвПрод><ИдСв><СвЮЛУч НаимОрг="ООО «Поставщик»" ИННЮЛ="7716965027" КПП="771601001"/></ИдСв></СвПрод>
      <СвПокуп><ИдСв><СвЮЛУч НаимОрг="ООО «СУ-10»" ИННЮЛ="7736030001" КПП="773601001"/></ИдСв></СвПокуп>
    </СвСчФакт>
    <ТаблСчФакт>
      <СведТов НомСтр="1" НаимТов="Блок газобетонный D500" ОКЕИ_Тов="796" НаимЕдИзм="шт"
               КолТов="10" ЦенаТов="150" СтТовБезНДС="1500" НалСт="20%" СтТовУчНал="1800">
        <СумНал><СумНал>300</СумНал></СумНал>
      </СведТов>
      <СведТов НомСтр="2" НаимТов="Доставка" ОКЕИ_Тов="796" НаимЕдИзм="шт"
               КолТов="1" ЦенаТов="500" СтТовБезНДС="500" НалСт="без НДС" СтТовУчНал="500">
        <СумНал><БезНДС>без НДС</БезНДС></СумНал>
      </СведТов>
      <ВсегоОпл СтТовБезНДСВсего="2000" СтТовУчНалВсего="2300">
        <СумНалВсего><СумНал>300</СумНал></СумНалВсего>
      </ВсегоОпл>
    </ТаблСчФакт>
  </Документ>
</Файл>`;
    const lines = rowsFromExport(fromParsed(parseUpdXml(Buffer.from(xml)))).map(buildUpdLine);
    expect(lines[0]).toMatchObject({
      name: 'Блок газобетонный D500',
      unit: 'шт',
      okei: '796',
      qty: '10',
      price: '150',
      priceWithVat: '180.0000',
      vatRate: '20',
      vatRateKind: 'percent',
      vatSum: '300.00',
      sumExVat: '1500.00',
      sumWithVat: '1800.00',
      warnings: [],
    });
    expect(lines[1]).toMatchObject({
      vatRate: null,
      vatRateKind: 'exempt',
      vatSum: '0.00',
      priceWithVat: '500.0000',
      sumWithVat: '500.00',
      warnings: [],
    });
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
    ['номер машины', body({ vehiclePlate: 'В456ОР799' })],
    ['номер машины стёрли', body({ vehiclePlate: null })],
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

  it('снимок ② до номера машины (поля нет): хеш прежний, а отпечаток живого тела другой — ② устаревает', () => {
    const { vehiclePlate: _plate, ...rest } = body({ vehiclePlate: null });
    const old = rest as OnecVerifiedBody;
    expect(snapshotHash(old)).toBe(snapshotHash({ ...old, vehiclePlate: undefined } as unknown as OnecVerifiedBody));
    expect(verificationFingerprint(body({ vehiclePlate: null }))).not.toBe(verificationFingerprint(old));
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

  it('нет УПД «МП» — тело то же (в виде для 1С)', () => {
    const b = body();
    expect(onecBody(b)).toEqual(forOnec(b));
    expect(onecBody(b).documents).toHaveLength(1);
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

describe('вид для 1С: МОЛ без ФИО, цена с НДС из суммы', () => {
  const mol = { kind: 'mol', inn: null, kpp: null, name: 'Асроров Азиз Анварович', molId: 'm-1' } as const;
  // Снимок до 07.12: ФИО МОЛ и цена с НДС «по ставке».
  const old = body({
    recipient: mol,
    documents: [doc({ recipient: mol, lines: [line({ priceWithVat: '7200.0020' })] })],
  });

  it('у МОЛ ФИО не уходит ни у приёмки, ни у УПД, molId остаётся; подрядчик — с названием', () => {
    const out = forOnec(old);
    expect(out.recipient).toEqual({ ...mol, name: null });
    expect(out.documents[0]!.recipient).toEqual({ ...mol, name: null });
    expect(forOnec(body()).recipient.name).toBe('ООО «Подрядчик»');
  });

  it('цена с НДС пересчитывается из суммы; повторный вызов ничего не меняет', () => {
    const out = forOnec(old);
    expect(out.documents[0]!.lines[0]!.priceWithVat).toBe('7200.0000');
    expect(forOnec(out)).toEqual(out);
  });

  it('хеш снимка и отпечаток не меняются — сохранённые ② не устаревают', () => {
    expect(snapshotHash(forOnec(old))).toBe(snapshotHash(old));
    expect(verificationFingerprint(forOnec(old))).toBe(verificationFingerprint(old));
  });

  it('новый снимок (onecBody) уже без ФИО МОЛ', () => {
    expect(onecBody(old).recipient.name).toBeNull();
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
