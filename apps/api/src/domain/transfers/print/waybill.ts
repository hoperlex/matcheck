// Накладная MatCheck на перемещение — внутренний печатный документ, не М-11/М-15/ОС-2
// (их ждём от бухгалтерии). Чистая функция «карточка → документ»: данные только из
// Transfer, который и так отдаёт сервер, поэтому печатается ровно то, что видно в карточке.
//
// Кто что отпускает и принимает — из movements карточки (формула — в ../movements.ts), здесь
// движения не пересчитываются.
//
// До подтверждения факта нет: печатается «—» и пометка «ПРЕДВАРИТЕЛЬНО», даже если на
// планшете приёмку уже начали. Счёт 1С, цены и суммы в документ не попадают.

import {
  MATERIAL_TYPE_LABELS,
  type Transfer,
  type TransferHolder,
  type TransferItem,
  type TransferSide,
} from '@matcheck/contracts';
import type { PdfContent, PdfDocumentDefinition } from 'pdfmake';
import { renderPdf } from '../../../lib/pdf.js';

const DASH = '—';
const BLANK = '________________';
const GREY = '#555555';

// Ширина — всегда числом, не '*': такую колонку pdfmake растягивает под самое длинное
// слово, и наименование без пробелов вытолкнуло бы количество за край листа.
const PAGE_MARGIN = 28;
const CONTENT_WIDTH = 841.89 - 2 * PAGE_MARGIN; // A4 поперёк
/** Поля ячейки и линия справа. */
const CELL_EXTRA = 8.5;

/** Печатать можно всё, кроме отклонённого и отменённого. */
export function isPrintable(t: Pick<Transfer, 'state'>): boolean {
  return t.state !== 'rejected' && t.state !== 'cancelled';
}

export function waybillFileName(t: Pick<Transfer, 'displayId'>): string {
  return `Накладная на перемещение № ${t.displayId}.pdf`;
}

const MSK = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
function msk(at: string | Date): { date: string; dateTime: string } {
  const p = Object.fromEntries(MSK.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  const date = `${p.day}.${p.month}.${p.year}`;
  return { date, dateTime: `${date} ${p.hour}:${p.minute}` };
}

/**
 * «2693.5» → «2 693,5». По строке, а не через Number: количество хранится с 18 знаками.
 * Разделитель разрядов — неразрывный пробел: число не рвётся в узкой колонке.
 */
function qty(value: string | null): string {
  if (value === null) return DASH;
  const m = /^(-?)(\d+)(?:\.(\d*?)0*)?$/.exec(value);
  if (!m) return value;
  const int = m[2]!.replace(/\B(?=(\d{3})+$)/g, '\u00a0');
  return `${m[1]}${int}${m[3] ? `,${m[3]}` : ''}`;
}

const holderTitle = (h: Pick<TransferHolder, 'kind' | 'name'>) => (h.kind === 'mol' ? `МОЛ ${h.name}` : h.name);
const siteTitle = (s: TransferSide['site']) => `${s.code} · ${s.name}`;

function sideTitle(s: TransferSide): string {
  if (s.kind === 'central') return `Центральный склад${s.mol ? ` · принимает МОЛ ${s.mol.name}` : ''}`;
  if (s.kind === 'mol') return s.mol ? `МОЛ ${s.mol.name}` : 'МОЛ не указан';
  if (!s.contractor) return 'подрядчик не указан';
  return `${s.contractor.name}${s.contractor.inn ? ` (ИНН ${s.contractor.inn})` : ''}`;
}

/** Последнее подтверждение: приёмка на портале, планшете или привязка готовой приёмки. */
function confirmation(t: Transfer): Transfer['events'][number] | null {
  if (t.state !== 'received') return null;
  const last = (name: string) => {
    const all = t.events.filter((e) => e.event === name);
    return all.filter((e) => e.deliveryId !== null && e.deliveryId === t.delivery?.id).at(-1) ?? all.at(-1);
  };
  return last('received') ?? last('linked') ?? null;
}

function preliminaryText(t: Transfer): string {
  const what =
    t.state === 'requested'
      ? 'заявка ещё не согласована'
      : t.sameSite
        ? 'передача ещё не подтверждена'
        : 'приёмка ещё не подтверждена';
  return `ПРЕДВАРИТЕЛЬНО — ${what}`;
}

function custodyLine(t: Transfer): string | null {
  if (!t.centralCustody) return null;
  const names = t.from.contractor
    ? [t.from.contractor.name]
    : t.items.flatMap((i) => (i.holder?.kind === 'contractor' ? [i.holder.name] : []));
  const owners = [...new Set(names)].join(', ') || 'подрядчиком';
  if (t.centralCustody === 'owner') return `Материал остаётся за: ${owners}`;
  const mol = t.viaCentral ? t.viaMol : t.to.mol;
  return `Материал подрядчика (${owners}) передаётся СУ-10${mol ? `, на МОЛ ${mol.name}` : ''}`;
}

export type WaybillSignature = { role: string; name: string | null; org: boolean };

/**
 * Подписи — каждая один раз: все, с кого уходит материал; МОЛ склада, если материал
 * проходит через него; получатель. Хранение подрядчика принимает и выдаёт работник
 * склада, на котором материал не числится: его имени в заявке нет, строка пустая.
 */
export function waybillSignatures(t: Transfer): WaybillSignature[] {
  const out = new Map<string, WaybillSignature>();
  const add = (role: string, h: Pick<TransferHolder, 'kind' | 'id' | 'name'> | null) => {
    const key = `${role}|${h ? `${h.kind}:${h.id}` : ''}`;
    if (!out.has(key)) out.set(key, { role, name: h?.name ?? null, org: h?.kind === 'contractor' });
  };
  const steps = (first: boolean) => t.movements.filter((m) => (m.seq === 1) === first);
  for (const m of steps(true)) {
    if (m.kind === 'storage' && m.from.storage) add('Выдал со склада', null);
    else add('Отпустил', m.from.holder);
  }
  for (const m of steps(false)) add('Принял и выдал со склада', m.from.holder);
  if (t.to.kind === 'central') add('Принял на склад', t.to.mol && { kind: 'mol', ...t.to.mol });
  else if (t.to.kind === 'mol') add('Получил', t.to.mol && { kind: 'mol', ...t.to.mol });
  else add('Получил', t.to.contractor && { kind: 'contractor', id: t.to.contractor.id, name: t.to.contractor.name });
  return [...out.values()];
}

function headTable(t: Transfer): PdfContent {
  const rows: [string, string][] = [];
  if (t.sameSite) {
    rows.push(['Объект', `${siteTitle(t.from.site)} — переход по документам, без вывоза`]);
    rows.push(['От кого', sideTitle(t.from)]);
    rows.push(['Кому', sideTitle(t.to)]);
  } else {
    rows.push(['Откуда', `${siteTitle(t.from.site)} — ${sideTitle(t.from)}`]);
    rows.push(['Куда', `${siteTitle(t.to.site)} — ${sideTitle(t.to)}`]);
    rows.push(['Госномер', t.shipment?.vehiclePlate || (t.state === 'received' ? DASH : BLANK)]);
  }
  if (t.viaCentral) {
    rows.push([
      'Через',
      `Центральный склад ${t.viaSite?.code ?? ''}${t.viaMol ? ` · МОЛ ${t.viaMol.name}` : ''}`.trim(),
    ]);
  }
  const custody = custodyLine(t);
  if (custody) rows.push(['На складе', custody]);
  if (t.movements.some((m) => m.to.holder === null)) rows.push(['МОЛ склада', 'выберет согласующий']);
  return {
    table: {
      widths: [62, CONTENT_WIDTH - 62 - 2 * CELL_EXTRA],
      body: rows.map(([label, value]) => [{ text: label, color: GREY }, { text: value, bold: true }]),
    },
    layout: 'noBorders',
    margin: [0, 6, 0, 8],
  };
}

function itemName(i: TransferItem): PdfContent {
  if (i.itemKind !== 'asset') return { text: i.nameRaw };
  const ids = [
    'ОС',
    i.inventoryNumber ? `инв. № ${i.inventoryNumber}` : null,
    i.serialNumber ? `сер. № ${i.serialNumber}` : null,
  ].filter(Boolean);
  return { stack: [i.nameRaw, { text: ids.join(', '), color: GREY, fontSize: 8 }] };
}

function itemsTable(t: Transfer): PdfContent {
  const received = t.state === 'received';
  const shipped = received || t.state === 'shipped' || t.state === 'arrived';
  const num = (text: string) => ({ text, alignment: 'right' });
  const columns: { title: string; width: number | null; num?: boolean; cell: (i: TransferItem, n: number) => PdfContent }[] = [
    { title: '№', width: 22, cell: (i) => String(i.lineNo) },
    { title: 'Наименование', width: null, cell: itemName },
    { title: 'Тип', width: 110, cell: (i) => i.types.map((x) => MATERIAL_TYPE_LABELS[x] ?? x).join(', ') || DASH },
    { title: 'Ед.', width: 32, cell: (i) => i.unit },
    { title: 'Заявлено', width: 62, num: true, cell: (i) => num(qty(i.qty)) },
    // Автоотгрузка: количество взято из приёмки, при отгрузке его никто не считал.
    ...(t.sameSite
      ? []
      : [{ title: t.shipment?.auto ? 'Отгружено (по приёмке)' : 'Отгружено', width: 62, num: true, cell: (i: TransferItem) => num(qty(shipped ? i.shippedQty : null)) }]),
    {
      title: t.sameSite ? 'Передано' : 'Принято',
      width: 62,
      num: true,
      cell: (i) => num(qty(received ? i.receivedQty : null)),
    },
    ...(t.from.kind === 'central'
      ? [
          {
            title: 'Чья позиция',
            width: 130,
            cell: (i: TransferItem) =>
              i.holder ? `${holderTitle(i.holder)}${i.fromStorage ? ' (с хранения)' : ''}` : DASH,
          },
        ]
      : []),
  ];
  // Наименование — всё, что осталось от остальных колонок.
  const nameWidth =
    CONTENT_WIDTH - columns.reduce((sum, c) => sum + (c.width ?? 0) + CELL_EXTRA, 0.5);
  return {
    table: {
      headerRows: 1,
      dontBreakRows: true,
      widths: columns.map((c) => c.width ?? nameWidth),
      body: [
        columns.map((c) => ({
          text: c.title,
          bold: true,
          fillColor: '#f0f0f0',
          ...(c.num ? { alignment: 'right' } : {}),
        })),
        ...t.items.map((i, n) => columns.map((c) => c.cell(i, n))),
      ],
    },
    layout: {
      hLineWidth: () => 0.5,
      vLineWidth: () => 0.5,
      hLineColor: () => '#999999',
      vLineColor: () => '#999999',
    },
  };
}

function whoDid(t: Transfer): PdfContent {
  const by = (who: { name: string } | null, at: string | null) =>
    at ? `${who?.name ?? DASH}, ${msk(at).dateTime}` : DASH;
  const done = confirmation(t);
  const approved =
    !t.approvedAt && t.flags.withoutPriorApproval
      ? 'без предварительного согласования'
      : by(t.approvedBy, t.approvedAt);
  return {
    columns: [
      { text: [{ text: 'Создал: ', color: GREY }, by(t.createdBy, t.createdAt)] },
      { text: [{ text: 'Согласовал: ', color: GREY }, approved] },
      { text: [{ text: 'Подтвердил: ', color: GREY }, by(done?.actor ?? null, done?.occurredAt ?? null)] },
    ],
    columnGap: 12,
    margin: [0, 8, 0, 10],
  };
}

const SIGNATURES_PER_ROW = 3;

/** Имена и линии — разными строками таблицы: длинное имя не сдвигает линию соседа. */
function signatures(t: Transfer): PdfContent[] {
  const all = waybillSignatures(t);
  const out: PdfContent[] = [];
  for (let i = 0; i < all.length; i += SIGNATURES_PER_ROW) {
    const row = all.slice(i, i + SIGNATURES_PER_ROW);
    const cells = (f: (s: WaybillSignature) => PdfContent) =>
      Array.from({ length: SIGNATURES_PER_ROW }, (_, n) => (row[n] ? f(row[n]) : ''));
    out.push({
      unbreakable: true,
      stack: [
        {
          table: {
            widths: Array.from({ length: SIGNATURES_PER_ROW }, () => CONTENT_WIDTH / SIGNATURES_PER_ROW - CELL_EXTRA),
            body: [
              cells((s) => ({ text: [{ text: `${s.role}: `, color: GREY }, { text: s.name ?? '', bold: true }] })),
              cells((s) => ({
                stack: [
                  // Линия — графикой: подчёркивания из текста не тянутся на ширину колонки.
                  { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 235, y2: 0, lineWidth: 0.7 }], margin: [0, 18, 0, 0] },
                  {
                    text: s.org || s.name === null ? 'должность, подпись, ФИО, дата' : 'подпись, дата',
                    color: GREY,
                    fontSize: 7,
                  },
                ],
              })),
            ],
          },
          layout: 'noBorders',
        },
      ],
      margin: [0, 0, 0, 8],
    });
  }
  return out;
}

/** @param printedAt время печати: после исправления количества версии на бумаге различимы. */
export function buildWaybillDefinition(t: Transfer, printedAt: Date): PdfDocumentDefinition {
  // Дата заявки, как в карточке: у одного номера одна дата. Когда передано — строкой «Подтвердил».
  const title = `НАКЛАДНАЯ НА ПЕРЕМЕЩЕНИЕ № ${t.displayId} от ${msk(t.createdAt).date}`;
  return {
    pageSize: 'A4',
    pageOrientation: 'landscape',
    pageMargins: [PAGE_MARGIN, 28, PAGE_MARGIN, 36],
    info: { title, creator: 'MatCheck', producer: 'MatCheck' },
    defaultStyle: { font: 'Roboto', fontSize: 9 },
    content: [
      { text: title, fontSize: 14, bold: true },
      ...(t.state === 'received' ? [] : [{ text: preliminaryText(t), bold: true, color: '#cf1322', margin: [0, 3, 0, 0] }]),
      headTable(t),
      itemsTable(t),
      whoDid(t),
      ...signatures(t),
    ],
    footer: (currentPage: number, pageCount: number) => ({
      columns: [
        {
          text: `Перемещение № ${t.displayId} · внутренний документ MatCheck, сформирован ${msk(printedAt).dateTime} МСК`,
          fontSize: 7,
          color: '#777777',
        },
        { text: `стр. ${currentPage} из ${pageCount}`, alignment: 'right', fontSize: 7, color: '#777777' },
      ],
      margin: [PAGE_MARGIN, 12, PAGE_MARGIN, 0],
    }),
  };
}

export function renderWaybillPdf(t: Transfer, printedAt = new Date()): Promise<Buffer> {
  return renderPdf(buildWaybillDefinition(t, printedAt));
}
