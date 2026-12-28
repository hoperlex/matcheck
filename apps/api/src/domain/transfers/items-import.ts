// Позиции заявки из Excel (этап 1c): шаблон и разбор. Разбор ничего не сохраняет —
// форма показывает строки с ошибками, человек правит, сохраняется заявка целиком.
//
// Колонки ищутся по заголовку (регистр и пробелы не важны, порядок свободный),
// единица — по коду или названию из справочника единиц (в строках — код, правило
// совместимости №10), количество — с запятой или точкой; ОС — строка на экземпляр,
// количество 1 (пусто → 1).

import ExcelJS from 'exceljs';
import { asc, eq } from 'drizzle-orm';
import type { TransferItemsImportResponse, TransferItemsImportRow } from '@matcheck/contracts';
import { units } from '../../db/schema.js';
import type { DbOrTx } from './service.js';
import { TransferError, canonQty } from './service.js';

export const ITEMS_IMPORT_MAX_ROWS = 500;

const COLUMNS = [
  { key: 'name', header: 'Наименование', width: 50, aliases: ['наименование', 'название', 'позиция', 'материал'] },
  { key: 'unit', header: 'Ед.', width: 10, aliases: ['ед', 'ед.', 'единица', 'ед. изм.', 'ед.изм.', 'единица измерения'] },
  { key: 'qty', header: 'Кол-во', width: 12, aliases: ['кол-во', 'количество', 'кол', 'кол.'] },
  { key: 'kind', header: 'Тип (материал/ОС)', width: 18, aliases: ['тип', 'тип (материал/ос)', 'вид'] },
  { key: 'inv', header: 'Инв. №', width: 16, aliases: ['инв. №', 'инв.№', 'инв №', 'инвентарный номер', 'инв. номер'] },
  { key: 'serial', header: 'Сер. №', width: 16, aliases: ['сер. №', 'сер.№', 'сер №', 'серийный номер', 'сер. номер'] },
  { key: 'comment', header: 'Комментарий', width: 40, aliases: ['комментарий', 'примечание'] },
] as const;

type ColKey = (typeof COLUMNS)[number]['key'];

/**
 * Выпадающий список единиц в столбце шаблона: коды — на отдельном листе «Единицы» после
 * листа позиций (разбор берёт первый непустой лист). Список подсказывает, а не запрещает:
 * «м2» или «компл.» человек допишет сам, и разбор их узнает.
 */
export async function addUnitList(
  db: DbOrTx,
  wb: ExcelJS.Workbook,
  ws: ExcelJS.Worksheet,
  column: string,
  maxRows: number,
): Promise<void> {
  const list = await activeUnits(db);
  if (!list.length) return;
  const sheet = wb.addWorksheet('Единицы');
  sheet.columns = [
    { header: 'Ед.', key: 'code', width: 12 },
    { header: 'Название', key: 'name', width: 40 },
  ];
  sheet.getRow(1).font = { bold: true };
  for (const u of list) sheet.addRow(u);
  const letter = ws.getColumn(column).letter;
  // Правило одно на весь столбец; в типах exceljs диапазонов нет, в файл они пишутся.
  (ws as unknown as { dataValidations: { add(range: string, rule: ExcelJS.DataValidation): void } }).dataValidations.add(
    `${letter}2:${letter}${maxRows + 1}`,
    {
      type: 'list',
      allowBlank: true,
      formulae: [`'Единицы'!$A$2:$A$${list.length + 1}`],
      showErrorMessage: true,
      errorStyle: 'warning',
      errorTitle: 'Единица',
      error: 'Такой единицы нет в списке. Выберите из списка — иначе строка не загрузится.',
    },
  );
}

/** Шаблон: лист «Позиции» с заголовком, списком единиц и лист «Как заполнить». */
export async function itemsTemplate(db: DbOrTx): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Позиции', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = COLUMNS.map((c) => ({ header: c.header, key: c.key, width: c.width }));
  ws.getRow(1).font = { bold: true };
  await addUnitList(db, wb, ws, 'unit', ITEMS_IMPORT_MAX_ROWS);
  const help = wb.addWorksheet('Как заполнить');
  help.columns = [{ header: 'Правило', key: 'r', width: 110 }];
  help.getRow(1).font = { bold: true };
  for (const r of [
    'Одна строка — одна позиция. Пустые строки пропускаются. Не больше 500 строк.',
    'Наименование, Ед. и Кол-во обязательны. Единица — из списка в столбце «Ед.».',
    'Тип: «материал» (по умолчанию) или «ОС» — оборудование. ОС — одна строка на экземпляр, количество 1.',
    'У ОС укажите инвентарный или серийный номер — по нему вторая сторона найдёт ту же единицу.',
    'Количество — число больше нуля, дробная часть через запятую или точку.',
  ]) {
    help.addRow({ r });
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
}

export function cellText(v: ExcelJS.CellValue): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? 'да' : 'нет';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if ('richText' in v && Array.isArray(v.richText)) return v.richText.map((p) => p.text).join('').trim();
    if ('text' in v && typeof v.text === 'string') return v.text.trim();
    if ('result' in v) return cellText(v.result as ExcelJS.CellValue);
  }
  return String(v).trim();
}

/** Как единицы пишут в Excel → код справочника (коды с надстрочными знаками). */
export const UNIT_ALIASES: Record<string, string> = {
  м2: 'м²',
  'кв.м': 'м²',
  'кв. м': 'м²',
  'кв м': 'м²',
  'м.кв': 'м²',
  м3: 'м³',
  'куб.м': 'м³',
  'куб. м': 'м³',
  'куб м': 'м³',
  'м.куб': 'м³',
  'п.м': 'пог.м',
  'п/м': 'пог.м',
  пм: 'пог.м',
  'пог. м': 'пог.м',
  'м/п': 'пог.м',
  'м.п': 'пог.м',
  'м.пог': 'пог.м',
  компл: 'комп',
  копмл: 'комп',
  'к-т': 'комп',
  комплект: 'комп',
  тн: 'т',
  пара: 'пар',
  уп: 'упак',
  штук: 'шт',
  штука: 'шт',
  штуки: 'шт',
};

export function parseQty(raw: string): string | null {
  const s = raw.replace(/\s/g, '').replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) return null;
  const [, frac = ''] = s.split('.');
  if (frac.length > 4) return null;
  return canonQty(s);
}

export function parseKind(raw: string): 'material' | 'asset' | null {
  const k = norm(raw);
  if (!k || ['материал', 'материалы', 'м', 'material'].includes(k)) return 'material';
  if (['ос', 'о.с.', 'оборудование', 'основное средство', 'основные средства', 'asset'].includes(k)) {
    return 'asset';
  }
  return null;
}

/**
 * Единица как её пишут (код, название, «м2», «п.м») → код справочника; не нашлась — null.
 * Общая для импорта позиций заявки и загрузки остатков склада.
 */
export async function unitResolver(db: DbOrTx): Promise<(raw: string) => string | null> {
  return buildUnitResolver(await activeUnits(db));
}

function activeUnits(db: DbOrTx): Promise<{ code: string; name: string }[]> {
  return db
    .select({ code: units.code, name: units.name })
    .from(units)
    .where(eq(units.isActive, true))
    .orderBy(asc(units.code));
}

/** То же по готовому списку единиц (код, название) — без базы, для разборов и тестов. */
export function buildUnitResolver(unitRows: { code: string; name: string }[]): (raw: string) => string | null {
  const unitByKey = new Map<string, string>();
  for (const u of unitRows) {
    unitByKey.set(norm(u.code), u.code);
    unitByKey.set(norm(u.code).replace(/\.$/, ''), u.code);
    if (!unitByKey.has(norm(u.name))) unitByKey.set(norm(u.name), u.code);
  }
  return (raw: string) => {
    if (!raw) return null;
    const key = norm(raw).replace(/\.$/, '');
    return (
      unitByKey.get(norm(raw)) ??
      unitByKey.get(key) ??
      unitByKey.get(norm(UNIT_ALIASES[key] ?? '')) ??
      null
    );
  };
}

export async function parseItemsXlsx(db: DbOrTx, buffer: Buffer): Promise<TransferItemsImportResponse> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer as unknown as ArrayBuffer);
  } catch {
    throw new TransferError(400, 'bad_xlsx', 'Не удалось прочитать файл — нужен Excel (.xlsx) по шаблону');
  }
  const ws = wb.worksheets.find((w) => w.rowCount > 0);
  if (!ws) throw new TransferError(400, 'empty_xlsx', 'В файле нет строк');

  // Заголовок — первая непустая строка.
  let headerRow = 0;
  const colOf = new Map<ColKey, number>();
  for (let r = 1; r <= Math.min(ws.rowCount, 10) && headerRow === 0; r++) {
    const row = ws.getRow(r);
    row.eachCell((cell, col) => {
      const h = norm(cellText(cell.value));
      for (const c of COLUMNS) {
        if (!colOf.has(c.key) && (c.aliases as readonly string[]).includes(h)) colOf.set(c.key, col);
      }
    });
    if (colOf.size > 0) headerRow = r;
  }
  const missing = (['name', 'unit', 'qty'] as const).filter((k) => !colOf.has(k));
  if (headerRow === 0 || missing.length) {
    throw new TransferError(
      400,
      'bad_header',
      'Нет обязательных колонок «Наименование», «Ед.», «Кол-во» — скачайте шаблон',
    );
  }

  const resolveUnit = await unitResolver(db);

  const rows: TransferItemsImportRow[] = [];
  for (let r = headerRow + 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const get = (k: ColKey) => {
      const col = colOf.get(k);
      return col ? cellText(row.getCell(col).value) : '';
    };
    const name = get('name');
    const unitRaw = get('unit');
    const qtyRaw = get('qty');
    const kindRaw = get('kind');
    const inv = get('inv');
    const serial = get('serial');
    const comment = get('comment');
    if (![name, unitRaw, qtyRaw, kindRaw, inv, serial, comment].some(Boolean)) continue;
    if (rows.length >= ITEMS_IMPORT_MAX_ROWS) {
      throw new TransferError(400, 'too_many_rows', `Не больше ${ITEMS_IMPORT_MAX_ROWS} строк в одной заявке`);
    }

    const errors: string[] = [];
    if (!name) errors.push('Нет наименования');
    if (name.length > 500) errors.push('Наименование длиннее 500 символов');
    const unit = resolveUnit(unitRaw);
    if (!unitRaw) errors.push('Нет единицы');
    else if (!unit) errors.push(`Единица «${unitRaw}» не из справочника`);
    const kind = parseKind(kindRaw);
    if (!kind) errors.push(`Тип «${kindRaw}»: укажите «материал» или «ОС»`);
    let qty: string | null;
    if (kind === 'asset' && !qtyRaw) {
      qty = '1';
    } else {
      qty = qtyRaw ? parseQty(qtyRaw) : null;
      if (!qtyRaw) errors.push('Нет количества');
      else if (!qty) errors.push(`Количество «${qtyRaw}»: нужно число больше нуля`);
    }
    if (kind === 'asset' && qty !== null && qty !== '1') {
      errors.push('ОС — одна строка на экземпляр, количество 1');
    }
    if (inv.length > 200) errors.push('Инвентарный номер длиннее 200 символов');
    if (serial.length > 200) errors.push('Серийный номер длиннее 200 символов');
    if (comment.length > 1000) errors.push('Комментарий длиннее 1000 символов');

    rows.push({
      rowNo: r,
      nameRaw: name,
      unit,
      unitRaw,
      qty,
      itemKind: kind ?? 'material',
      inventoryNumber: inv || null,
      serialNumber: serial || null,
      comment: comment || null,
      errors,
    });
  }
  if (rows.length === 0) throw new TransferError(400, 'empty_xlsx', 'В файле нет позиций');
  return { rows, withErrors: rows.filter((r) => r.errors.length > 0).length };
}
