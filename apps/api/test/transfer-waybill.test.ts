/**
 * Накладная MatCheck на перемещение: что напечатано по каждому виду перемещения, кто
 * расписывается, что до подтверждения факта нет. Документ строится из карточки, поэтому
 * карточки здесь — такие, какими их отдаёт loadTransferCard; движения заданы явно.
 */
import { describe, expect, it } from 'vitest';
import { PDFParse } from 'pdf-parse';
import type { Transfer } from '@matcheck/contracts';
import {
  buildWaybillDefinition,
  isPrintable,
  renderWaybillPdf,
  waybillFileName,
  waybillSignatures,
} from '../src/domain/transfers/print/waybill.js';

type Side = Transfer['from'];
type Item = Transfer['items'][number];
type Movement = Transfer['movements'][number];
type Holder = NonNullable<Movement['from']['holder']>;

const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const D56 = { id: uid(1), code: 'Д56', name: 'ЖК «Дом 56»' };
const AL13 = { id: uid(2), code: 'АЛ13', name: 'Алексеевская 13' };
const VA = { id: uid(11), name: 'Ващук В.П.' };
const ABD = { id: uid(12), name: 'Абдурахмонов У.У.' };
const KEN = { id: uid(13), name: 'Кенгашев У.А.' };
const KS = { id: uid(21), name: 'ООО "КС"', inn: '7700000001' };
const FX = { id: uid(22), name: 'ООО «ФОРТЭКС»', inn: '7700000002' };

const mol = (m: typeof VA, site = D56): Side => ({ kind: 'mol', site, mol: m, contractor: null });
const con = (c: typeof KS, site = D56): Side => ({ kind: 'contractor', site, mol: null, contractor: c });
const central = (m: typeof VA | null = null, site = D56): Side => ({ kind: 'central', site, mol: m, contractor: null });
const H = {
  mol: (m: typeof VA): Holder => ({ kind: 'mol', ...m }),
  con: (c: typeof KS): Holder => ({ kind: 'contractor', id: c.id, name: c.name }),
};
const item = (n: number, patch: Partial<Item> = {}): Item => ({
  id: uid(100 + n),
  lineNo: n,
  itemKind: 'material',
  materialId: null,
  assetId: null,
  inventoryNumber: null,
  serialNumber: null,
  nameRaw: `Материал ${n}`,
  unit: 'шт',
  qty: '1',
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
const step = (
  n: number,
  from: Holder | null,
  to: Holder | null,
  o: { seq?: number; kind?: Movement['kind']; fromStorage?: boolean; toStorage?: boolean } = {},
): Movement => ({
  seq: o.seq ?? 1,
  kind: o.kind ?? 'move',
  transferItemId: uid(100 + n),
  lineNo: n,
  from: { holder: from, siteId: D56.id, storage: o.fromStorage ?? false },
  to: { holder: to, siteId: D56.id, storage: o.toStorage ?? false },
});
const event = (patch: Partial<Transfer['events'][number]>): Transfer['events'][number] => ({
  id: 1,
  event: 'received',
  source: 'portal',
  actor: { id: uid(33), name: 'Пост КПП' },
  mol: null,
  shipmentId: null,
  deliveryId: null,
  details: {},
  occurredAt: '2026-12-22T21:30:00.000Z',
  recordedAt: '2026-12-22T21:30:00.000Z',
  ...patch,
});
function card(patch: Partial<Transfer>): Transfer {
  const from = patch.from ?? mol(VA);
  const to = patch.to ?? con(FX);
  return {
    id: uid(500),
    displayId: 57,
    from,
    to,
    sameSite: from.site.id === to.site.id,
    viaCentral: false,
    viaSite: null,
    viaMol: null,
    centralCustody: null,
    ownerKind: 'mol',
    state: 'received',
    flags: {
      withoutPriorApproval: false,
      factAfterClose: false,
      discrepancy: false,
      autoShipment: false,
      hasDuplicate: false,
      stockWarning: false,
    },
    fromSite: from.site,
    toSite: to.site,
    fromMol: from.mol,
    toMol: to.mol,
    contractor: null,
    comment: null,
    createdBy: { id: uid(31), name: 'Фаттахов Тимур' },
    createdAt: '2026-12-20T09:00:00.000Z',
    updatedAt: '2026-12-20T09:00:00.000Z',
    version: 1,
    approvedBy: { id: uid(32), name: 'Орлова Анна' },
    approvedAt: '2026-12-21T09:00:00.000Z',
    rejectedBy: null,
    rejectedAt: null,
    rejectedReason: null,
    cancelledBy: null,
    cancelledAt: null,
    cancelledReason: null,
    shipment: null,
    delivery: null,
    duplicates: [],
    items: [item(1, { receivedQty: '1' })],
    movements: [step(1, H.mol(VA), H.con(FX))],
    attachments: [],
    events: [event({})],
    allowedActions: { edit: false, approve: false, reject: false, cancel: false, correct: false, revoke: false },
    ...patch,
  };
}

const NOW = new Date('2026-12-23T12:48:00.000Z');
/** Весь текст документа без рендера: PDF переносит слова, здесь — как задано. */
function text(t: Transfer): string {
  const walk = (n: unknown): string => {
    if (typeof n === 'string') return n;
    if (Array.isArray(n)) return n.map(walk).join(' | ');
    if (!n || typeof n !== 'object') return '';
    const o = n as Record<string, unknown>;
    return [o.text, o.stack, o.columns, (o.table as { body?: unknown } | undefined)?.body].filter(Boolean).map(walk).join(' | ');
  };
  return walk(buildWaybillDefinition(t, NOW).content).replace(/\u00a0/g, ' ');
}
/** Таблица позиций: заголовки и строки. */
function rows(t: Transfer): string[][] {
  const tables = (buildWaybillDefinition(t, NOW).content as { table?: { headerRows?: number; body: unknown[][] } }[])
    .map((c) => c.table)
    .filter((x) => x?.headerRows === 1);
  const cell = (c: unknown): string => {
    if (typeof c === 'string') return c;
    const o = c as { text?: string; stack?: unknown[] };
    return (o.text ?? o.stack!.map(cell).join(' ')).replace(/\u00a0/g, ' ');
  };
  return tables[0]!.body.map((r) => r.map(cell));
}
const signs = (t: Transfer) => waybillSignatures(t).map((s) => `${s.role}: ${s.name ?? '…'}`);

describe('накладная на перемещение', () => {
  it('со склада на одном объекте: чья строка, ОС с номером, подпись каждого держателя — один раз', () => {
    const t = card({
      from: central(),
      items: [
        item(1, { nameRaw: 'Кабель', unit: 'м', qty: '2693.5', receivedQty: '2693.5', holder: H.mol(VA), types: ['construction_materials'] }),
        item(2, { nameRaw: 'Перфоратор', itemKind: 'asset', inventoryNumber: '105564', receivedQty: '1', holder: H.mol(ABD), types: ['construction_equipment'] }),
        item(3, { nameRaw: 'Анкер', qty: '1200', receivedQty: '1200', holder: H.mol(VA), types: ['construction_materials', 'low_value'] }),
      ],
      movements: [step(1, H.mol(VA), H.con(FX)), step(2, H.mol(ABD), H.con(FX)), step(3, H.mol(VA), H.con(FX))],
    });
    expect(rows(t)).toEqual([
      ['№', 'Наименование', 'Тип', 'Ед.', 'Заявлено', 'Передано', 'Чья позиция'],
      ['1', 'Кабель', 'Строительные материалы', 'м', '2 693,5', '2 693,5', 'МОЛ Ващук В.П.'],
      ['2', 'Перфоратор ОС, инв. № 105564', 'Строительное оборудование', 'шт', '1', '1', 'МОЛ Абдурахмонов У.У.'],
      ['3', 'Анкер', 'Строительные материалы, МБП', 'шт', '1 200', '1 200', 'МОЛ Ващук В.П.'],
    ]);
    expect(signs(t)).toEqual(['Отпустил: Ващук В.П.', 'Отпустил: Абдурахмонов У.У.', 'Получил: ООО «ФОРТЭКС»']);
    const s = text(t);
    expect(s).toContain('Д56 · ЖК «Дом 56» — переход по документам, без вывоза');
    expect(s).toContain('ООО «ФОРТЭКС» (ИНН 7700000002)');
    expect(s).not.toContain('ПРЕДВАРИТЕЛЬНО');
    expect(s).not.toContain('Госномер');
  });

  it('дата — заявки, по Москве; подтверждено — строкой; до подтверждения факт пустой, пометка', () => {
    expect(text(card({}))).toContain('№ 57 от 20.12.2026');
    expect(text(card({}))).toContain('Подтвердил:  | Пост КПП, 23.12.2026 00:30');
    // Приёмку уже начали на планшете: до подтверждения это ещё не факт.
    const t = card({ state: 'approved', events: [], items: [item(1, { receivedQty: '1' })] });
    expect(text(t)).toContain('№ 57 от 20.12.2026');
    expect(text(t)).toContain('ПРЕДВАРИТЕЛЬНО — передача ещё не подтверждена');
    expect(rows(t)[1]).toEqual(['1', 'Материал 1', '—', 'шт', '1', '—']);
    expect(text(card({ state: 'requested', approvedAt: null, approvedBy: null, events: [] }))).toContain(
      'ПРЕДВАРИТЕЛЬНО — заявка ещё не согласована',
    );
  });

  it('подтверждение — по основной приёмке, а привязанная готовая приёмка — по дате привязки', () => {
    const delivery = { id: uid(601), displayId: 9, statusCode: 'confirmed_mol' };
    const main = event({ id: 1, deliveryId: uid(601), occurredAt: '2026-12-21T10:00:00.000Z' });
    const dup = event({ id: 2, deliveryId: uid(602), occurredAt: '2026-12-22T10:00:00.000Z' });
    expect(text(card({ delivery, events: [main, dup] }))).toMatch(/Подтвердил: [^\n]*21\.12\.2026 13:00/);
    const linked = event({ event: 'linked', deliveryId: uid(601), occurredAt: '2026-12-22T10:00:00.000Z' });
    const ship = event({ id: 3, event: 'linked', shipmentId: uid(603), occurredAt: '2026-12-23T10:00:00.000Z' });
    expect(text(card({ delivery, events: [linked, ship] }))).toMatch(/Подтвердил: [^\n]*22\.12\.2026 13:00/);
  });

  it('рейс: оба объекта, госномер, отгружено и принято; в пути — отгружено есть, принято пусто', () => {
    const base = {
      to: con(FX, AL13),
      items: [item(1, { qty: '100', shippedQty: '100', receivedQty: '90' })],
      shipment: { id: uid(600), displayId: 1, statusCode: 'shipped', auto: false, vehiclePlate: 'А123ВС77', shippedAt: null },
    };
    const done = card(base);
    expect(rows(done)[0]).toEqual(['№', 'Наименование', 'Тип', 'Ед.', 'Заявлено', 'Отгружено', 'Принято']);
    expect(rows(done)[1]!.slice(4)).toEqual(['100', '100', '90']);
    expect(text(done)).toContain('Откуда | Д56 · ЖК «Дом 56» — МОЛ Ващук В.П.');
    expect(text(done)).toContain('Куда | АЛ13 · Алексеевская 13 — ООО «ФОРТЭКС»');
    expect(text(done)).toContain('Госномер | А123ВС77');
    // Отгрузку оформила система — количество из приёмки, так и сказано.
    expect(rows(card({ ...base, shipment: { ...base.shipment, auto: true } }))[0]).toContain('Отгружено (по приёмке)');
    const way = card({ ...base, state: 'shipped', events: [] });
    expect(rows(way)[1]!.slice(4)).toEqual(['100', '100', '—']);
    expect(text(way)).toContain('ПРЕДВАРИТЕЛЬНО — приёмка ещё не подтверждена');
    // Рейса ещё нет: место под номер, который впишут от руки.
    expect(text(card({ ...base, state: 'approved', events: [], shipment: null }))).toContain('Госномер | ____');
  });

  it('через склад — пометка: строка «Через», подписывают только отдавший и получивший', () => {
    const t = card({ from: con(KS), viaCentral: true, viaSite: D56, movements: [step(1, H.con(KS), H.con(FX))] });
    expect(signs(t)).toEqual(['Отпустил: ООО "КС"', 'Получил: ООО «ФОРТЭКС»']);
    expect(text(t)).toContain('Через | Центральный склад Д56');
    expect(text(t)).not.toContain('МОЛ склада');
    expect(text(t)).not.toContain('На складе');
  });

  it('прежняя заявка через склад, передаётся СУ-10: подписывает и МОЛ склада', () => {
    const t = card({
      from: con(KS),
      viaCentral: true,
      viaSite: D56,
      viaMol: KEN,
      centralCustody: 'su10',
      movements: [step(1, H.con(KS), H.mol(KEN)), step(1, H.mol(KEN), H.con(FX), { seq: 2 })],
    });
    expect(signs(t)).toEqual([
      'Отпустил: ООО "КС"',
      'Принял и выдал со склада: Кенгашев У.А.',
      'Получил: ООО «ФОРТЭКС»',
    ]);
    expect(text(t)).toContain('Через | Центральный склад Д56 · МОЛ Кенгашев У.А.');
    expect(text(t)).toContain('Материал подрядчика (ООО "КС") передаётся СУ-10, на МОЛ Кенгашев У.А.');
  });

  it('прежняя заявка через склад, остаётся за подрядчиком: МОЛ не расписывается', () => {
    const t = card({ from: con(KS), viaCentral: true, viaSite: D56, centralCustody: 'owner', movements: [step(1, H.con(KS), H.con(FX))] });
    expect(signs(t)).toEqual(['Отпустил: ООО "КС"', 'Получил: ООО «ФОРТЭКС»']);
    expect(text(t)).toContain('Материал остаётся за: ООО "КС"');
  });

  it('хранение: сдать и забрать — строка работника склада без имени', () => {
    const put = card({
      from: con(KS),
      to: central(),
      centralCustody: 'owner',
      movements: [step(1, H.con(KS), H.con(KS), { kind: 'storage', toStorage: true })],
    });
    expect(signs(put)).toEqual(['Отпустил: ООО "КС"', 'Принял на склад: …']);
    expect(text(put)).toContain('Материал остаётся за: ООО "КС"');
    const take = card({
      from: central(),
      to: con(KS),
      items: [item(1, { receivedQty: '1', holder: H.con(KS), fromStorage: true })],
      movements: [step(1, H.con(KS), H.con(KS), { kind: 'storage', fromStorage: true })],
    });
    expect(signs(take)).toEqual(['Выдал со склада: …', 'Получил: ООО "КС"']);
    expect(rows(take)[1]!.at(-1)).toBe('ООО "КС" (с хранения)');
  });

  it('МОЛ склада ещё не выбран — сказано прямо, подпись без имени', () => {
    const t = card({
      state: 'requested',
      approvedAt: null,
      approvedBy: null,
      events: [],
      to: central(),
      movements: [step(1, H.mol(VA), null)],
    });
    expect(text(t)).toContain('МОЛ склада | выберет согласующий');
    expect(signs(t)).toEqual(['Отпустил: Ващук В.П.', 'Принял на склад: …']);
  });

  it('отклонённая и отменённая не печатаются, остальные — да; имя файла', () => {
    expect((['requested', 'approved', 'shipped', 'arrived', 'received'] as const).every((state) => isPrintable({ state }))).toBe(true);
    expect((['rejected', 'cancelled'] as const).some((state) => isPrintable({ state }))).toBe(false);
    expect(waybillFileName({ displayId: 57 })).toBe('Накладная на перемещение № 57.pdf');
  });

  it('таблица не шире листа, какой бы ни была строка: ширины — числами', () => {
    for (const from of [mol(VA), central()]) {
      for (const to of [con(FX), con(FX, AL13)]) {
        const def = buildWaybillDefinition(card({ from, to, items: [item(1, { nameRaw: 'Х'.repeat(500) })] }), NOW);
        const { widths } = (def.content as { table?: { headerRows?: number; widths: unknown[] } }[]).find((c) => c.table?.headerRows)!.table!;
        expect(widths.every((w) => typeof w === 'number' && w > 0), JSON.stringify(widths)).toBe(true);
        const total = (widths as number[]).reduce((a, w) => a + w + 8.5, 0.5);
        expect(total).toBeCloseTo(841.89 - 56, 1);
      }
    }
  });

  it('файл: 500 строк с длинными названиями, кириллица читается, служебных ключей нет', async () => {
    const long = 'Кабель силовой огнестойкий с медными жилами '.repeat(9).trim() + 'БезПробелов'.repeat(9);
    const t = card({
      from: central(),
      items: Array.from({ length: 500 }, (_, i) =>
        item(i + 1, { receivedQty: '1', holder: H.mol(VA), sourceKey: 'KEY|10.08|x', ...(i % 7 ? {} : { nameRaw: long }) }),
      ),
      movements: Array.from({ length: 500 }, (_, i) => step(i + 1, H.mol(VA), H.con(FX))),
    });
    const started = Date.now();
    const pdf = await renderWaybillPdf(t, NOW);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const parser = new PDFParse({ data: new Uint8Array(pdf) });
    const out = (await parser.getText()).text.replace(/\s+/g, ' ');
    await parser.destroy().catch(() => undefined);
    expect(out).toContain('НАКЛАДНАЯ НА ПЕРЕМЕЩЕНИЕ № 57 от 20.12.2026');
    expect(out).toContain('Материал 499');
    expect(out).toContain('сформирован 23.12.2026 15:48 МСК');
    expect(out).toContain('Получил: ООО «ФОРТЭКС»');
    expect(out).not.toContain('10.08');
  }, 30_000);
});
