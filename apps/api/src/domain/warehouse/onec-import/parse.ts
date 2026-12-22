// Разовый импорт остатков МОЛ из выгрузки 1С «остатки материалов и ОС в разрезе МОЛ»
// (план temp/warehouse-1c/plan-2026-12-22.md, scripts/import-warehouse-1c.ts): разбор файла.
//
// Файл — один лист, 9 колонок с заголовками 1С (порядок не важен). Единицы отдельной колонкой
// нет: она в названии — «Анкер (шт)», «Трос 8,3мм (м) (см)»; у ОС в конце инвентарный номер —
// «Ноутбук Dell (см) (93643)». Читаем SheetJS: exceljs на этом файле падает (drawing.anchors).
//
// Точные копии строк (все 9 значений совпадают) — артефакт выгрузки, считаются одной строкой
// (решение владельца 22.12.2026): после удаления копий инв. № у человека на объекте не
// повторяется.

import XLSX from 'xlsx';
import { canonQty } from '../../transfers/service.js';
import { norm } from '../../transfers/items-import.js';

export const ONEC_COLUMNS = [
  { key: 'account', header: 'Счет' },
  { key: 'name', header: 'Материал_или_ОсновноеСредство' },
  { key: 'store', header: 'Склад' },
  { key: 'person', header: 'ФизЛицо' },
  { key: 'personId', header: 'ФизЛицо_id_all' },
  { key: 'object', header: 'ОбъектСтроительства_Группа' },
  { key: 'objectId', header: 'ОбъектСтроительства_Группа_id_all' },
  { key: 'sum', header: 'СуммаОстаток' },
  { key: 'qty', header: 'КоличествоОстаток' },
] as const;
type ColKey = (typeof ONEC_COLUMNS)[number]['key'];

/** Строка файла (после удаления копий). rowNo — номер строки в Excel. */
export type OnecRow = {
  rowNo: number;
  account: string;
  name: string;
  store: string;
  person: string;
  personId: string | null;
  object: string | null;
  objectId: string | null;
  sum: number | null;
  qty: number | null;
};

export type OnecSheet = {
  sheetName: string;
  /** Строк с данными в файле (без заголовка и пустых). */
  totalRows: number;
  /** Сколько строк убрано как точные копии. */
  duplicates: number;
  rows: OnecRow[];
};

export class OnecFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OnecFileError';
  }
}

const text = (v: unknown): string =>
  v === null || v === undefined ? '' : String(v).replace(/\s+/g, ' ').trim();
const textOrNull = (v: unknown): string | null => text(v) || null;

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).replace(/\s/g, '').replace(',', '.');
  if (!/^[+-]?\d+(\.\d+)?$/.test(s)) return null;
  return Number(s);
}

/** Чтение листа: заголовок — первая строка, все 9 колонок обязательны. */
export function readOnecSheet(buffer: Buffer): OnecSheet {
  let wb: XLSX.WorkBook;
  try {
    wb = XLSX.read(buffer, { type: 'buffer' });
  } catch {
    throw new OnecFileError('Не удалось прочитать файл — нужен Excel (.xlsx) из 1С');
  }
  const sheetName = wb.SheetNames[0];
  if (!sheetName) throw new OnecFileError('В книге нет листов');
  const grid = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[sheetName]!, {
    header: 1,
    raw: true,
    defval: null,
  });
  const header = (grid[0] ?? []).map((h) => text(h));
  const colOf = new Map<ColKey, number>();
  for (const c of ONEC_COLUMNS) {
    const idx = header.indexOf(c.header);
    if (idx >= 0) colOf.set(c.key, idx);
  }
  const missing = ONEC_COLUMNS.filter((c) => !colOf.has(c.key)).map((c) => c.header);
  if (missing.length) {
    throw new OnecFileError(`В первой строке нет колонок: ${missing.join(', ')}`);
  }
  const at = (r: unknown[], k: ColKey) => r[colOf.get(k)!] ?? null;

  const seen = new Set<string>();
  const rows: OnecRow[] = [];
  let totalRows = 0;
  let duplicates = 0;
  for (let i = 1; i < grid.length; i++) {
    const r = grid[i] ?? [];
    const raw = ONEC_COLUMNS.map((c) => at(r, c.key));
    if (raw.every((v) => v === null || text(v) === '')) continue;
    totalRows++;
    const key = JSON.stringify(raw);
    if (seen.has(key)) {
      duplicates++;
      continue;
    }
    seen.add(key);
    rows.push({
      rowNo: i + 1,
      account: text(at(r, 'account')),
      name: text(at(r, 'name')),
      store: text(at(r, 'store')),
      person: text(at(r, 'person')),
      personId: textOrNull(at(r, 'personId'))?.toLowerCase() ?? null,
      object: textOrNull(at(r, 'object')),
      objectId: textOrNull(at(r, 'objectId'))?.toLowerCase() ?? null,
      sum: num(at(r, 'sum')),
      qty: num(at(r, 'qty')),
    });
  }
  return { sheetName, totalRows, duplicates, rows };
}

// ─── Разбор позиции ─────────────────────────────────────────────────────────

/** Пометки в скобках, которые не единица: «(см)», «(смД)» — служба механизации. */
const MARKERS = new Set(['см', 'смд']);

/** Как единицы пишут в названиях 1С → код справочника (сверх общего резолвера). */
export const ONEC_UNIT_ALIASES: Record<string, string> = {
  компл: 'комп',
  'компл.': 'комп',
  копмл: 'комп',
  'копмл.': 'комп',
  'к-т': 'комп',
  комплект: 'комп',
  тн: 'т',
  пара: 'пар',
  'м/п': 'пог.м',
  'м.п': 'пог.м',
  'м.п.': 'пог.м',
  'пог.м.': 'пог.м',
  'м.пог': 'пог.м',
  'м.пог.': 'пог.м',
};

/** Единицы, которых нет в справочнике, но это точно единицы — сохраняются как написаны. */
const AS_WRITTEN_UNITS = new Set(['набор', 'пач']);

export type UnitVia = 'directory' | 'alias' | 'as_written' | 'default' | 'asset';

export type OnecSkipReason =
  | 'account'
  | 'qty_empty'
  | 'qty_nonpositive'
  | 'asset_qty'
  | 'name_empty'
  | 'name_too_long';

export const SKIP_REASON_LABELS: Record<OnecSkipReason, string> = {
  account: 'Счёт не 10.* и не 01.*',
  qty_empty: 'Количество не указано',
  qty_nonpositive: 'Количество ноль или меньше',
  asset_qty: 'ОС с количеством не 1',
  name_empty: 'Нет наименования',
  name_too_long: 'Наименование длиннее 500 символов',
};

export type OnecItem = {
  itemKind: 'material' | 'asset';
  nameRaw: string;
  unit: string;
  unitVia: UnitVia;
  /** Что было в скобках (для отчёта «Единицы»); null — единица не найдена или ОС. */
  unitText: string | null;
  inventoryNumber: string | null;
  qty: string;
};

export type OnecItemResult = { ok: true; item: OnecItem } | { ok: false; reason: OnecSkipReason };

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

type Group = { start: number; end: number; content: string };
function groups(name: string): Group[] {
  const out: Group[] = [];
  const re = /\(([^()]*)\)/g;
  for (let m = re.exec(name); m; m = re.exec(name)) {
    out.push({ start: m.index, end: m.index + m[0].length, content: m[1]! });
  }
  return out;
}

/** Единица материала: последняя группа в скобках, которая — единица (пометки пропускаются). */
function materialUnit(
  name: string,
  resolveUnit: (raw: string) => string | null,
): { name: string; unit: string; via: UnitVia; text: string | null } {
  const gs = groups(name);
  for (let i = gs.length - 1; i >= 0; i--) {
    const g = gs[i]!;
    const t = norm(g.content);
    if (!t || MARKERS.has(t)) continue;
    let unit: string | null = null;
    let via: UnitVia = 'directory';
    const alias = ONEC_UNIT_ALIASES[t];
    if (alias) {
      unit = resolveUnit(alias) ?? alias;
      via = 'alias';
    } else {
      unit = resolveUnit(g.content);
      if (!unit && AS_WRITTEN_UNITS.has(t)) {
        unit = t;
        via = 'as_written';
      }
    }
    if (unit) {
      return {
        name: squash(name.slice(0, g.start) + ' ' + name.slice(g.end)),
        unit,
        via,
        text: g.content.trim(),
      };
    }
  }
  return { name: squash(name), unit: 'шт', via: 'default', text: null };
}

/** Инвентарный номер ОС: последняя группа «(119785)», «(10358П)»; без «(» — «… 19479)». */
function assetInventory(name: string): { name: string; inv: string | null } {
  const closed = /\(\s*(\d+[ПпPp]?)\s*\)\s*$/.exec(name);
  if (closed) return { name: squash(name.slice(0, closed.index)), inv: closed[1]! };
  const opens = (name.match(/\(/g) ?? []).length;
  const closes = (name.match(/\)/g) ?? []).length;
  const unclosed = /\s(\d{3,}[ПпPp]?)\)\s*$/.exec(name);
  if (unclosed && closes > opens)
    return { name: squash(name.slice(0, unclosed.index)), inv: unclosed[1]! };
  return { name: squash(name), inv: null };
}

/** Количество с плавающей точкой Excel → строка numeric(18,4): 0.28000000000000003 → «0.28». */
export function onecQty(v: number): string {
  return canonQty(v.toFixed(4));
}

export function parseOnecItem(
  row: OnecRow,
  resolveUnit: (raw: string) => string | null,
): OnecItemResult {
  const account = row.account.trim();
  const kind = /^10(\.|$)/.test(account) ? 'material' : /^01(\.|$)/.test(account) ? 'asset' : null;
  if (!kind) return { ok: false, reason: 'account' };
  if (row.qty === null) return { ok: false, reason: 'qty_empty' };
  if (!(row.qty > 0)) return { ok: false, reason: 'qty_nonpositive' };
  const qty = onecQty(row.qty);
  if (qty === '0') return { ok: false, reason: 'qty_nonpositive' };
  if (!row.name) return { ok: false, reason: 'name_empty' };

  let item: OnecItem;
  if (kind === 'asset') {
    if (qty !== '1') return { ok: false, reason: 'asset_qty' };
    const { name, inv } = assetInventory(row.name);
    item = {
      itemKind: 'asset',
      nameRaw: name,
      unit: 'шт',
      unitVia: 'asset',
      unitText: null,
      inventoryNumber: inv,
      qty,
    };
  } else {
    const u = materialUnit(row.name, resolveUnit);
    item = {
      itemKind: 'material',
      nameRaw: u.name,
      unit: u.unit,
      unitVia: u.via,
      unitText: u.text,
      inventoryNumber: null,
      qty,
    };
  }
  if (!item.nameRaw) return { ok: false, reason: 'name_empty' };
  if (item.nameRaw.length > 500) return { ok: false, reason: 'name_too_long' };
  return { ok: true, item };
}
