// Склады, этап Э2: загрузка остатков держателю (план temp/warehouse/plan-2026-12-17.md,
// «Загрузка остатков человеку»). Загрузка задаёт остатки МОЛ или подрядчика «на начало
// дня» и заменяет его целиком; пустая — явный ноль. Разбор Excel ничего не сохраняет:
// форма показывает строки с ошибками и «было → станет», человек правит и сохраняет.

import { createHash } from 'node:crypto';
import ExcelJS from 'exceljs';
import { sql } from 'drizzle-orm';
import {
  DELIVERY_PURPOSE_LABELS,
  WAREHOUSE_UPLOAD_MAX_ROWS,
  type DeliveryPurpose,
  type WarehouseUpload,
  type WarehouseUploadCreate,
  type WarehouseUploadParseResponse,
  type WarehouseUploadParseRow,
} from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import type { DbOrTx } from '../transfers/service.js';
import { canonQty, unknownUnits } from '../transfers/service.js';
import { addUnitList, cellText, norm, parseKind, parseQty, unitResolver } from '../transfers/items-import.js';
import { holderRef, mskDayEnd, mskDayOf, mskDayStart, mskToday, type HolderRef } from './key.js';
import { loadHolderNames, loadPositions } from './ledger.js';

export class WarehouseError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type Exec = Pick<DbOrTx, 'execute'>;
async function rows<T>(ex: Exec, q: ReturnType<typeof sql>): Promise<T[]> {
  return (await ex.execute(q)) as unknown as T[];
}

// ─── Шаблон и разбор ────────────────────────────────────────────────────────

const COLUMNS = [
  { key: 'site', header: 'Объект (код)', width: 14, aliases: ['объект (код)', 'объект', 'код объекта', 'площадка'] },
  { key: 'name', header: 'Наименование', width: 50, aliases: ['наименование', 'название', 'позиция', 'материал', 'номенклатура'] },
  { key: 'unit', header: 'Ед.', width: 10, aliases: ['ед', 'ед.', 'единица', 'ед. изм.', 'ед.изм.', 'единица измерения'] },
  { key: 'qty', header: 'Кол-во', width: 12, aliases: ['кол-во', 'количество', 'кол', 'кол.', 'остаток'] },
  { key: 'kind', header: 'Тип (материал/ОС)', width: 18, aliases: ['тип', 'тип (материал/ос)'] },
  { key: 'inv', header: 'Инв. №', width: 16, aliases: ['инв. №', 'инв.№', 'инв №', 'инвентарный номер', 'инв. номер'] },
  { key: 'serial', header: 'Сер. №', width: 16, aliases: ['сер. №', 'сер.№', 'сер №', 'серийный номер', 'сер. номер'] },
  { key: 'purpose', header: 'Признак', width: 24, aliases: ['признак', 'признак приёмки', 'признак приемки', 'назначение'] },
] as const;
type ColKey = (typeof COLUMNS)[number]['key'];

export async function uploadTemplate(db: Db): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Остатки', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = COLUMNS.map((c) => ({ header: c.header, key: c.key, width: c.width }));
  ws.getRow(1).font = { bold: true };
  await addUnitList(db, wb, ws, 'unit', WAREHOUSE_UPLOAD_MAX_ROWS);
  const help = wb.addWorksheet('Как заполнить');
  help.columns = [{ header: 'Правило', key: 'r', width: 110 }];
  help.getRow(1).font = { bold: true };
  for (const r of [
    'Один файл — остатки одного человека (МОЛ) или подрядчика на дату, которую вы укажете при загрузке.',
    'Загрузка заменяет все его остатки целиком: объекты и позиции, которых нет в файле, станут нулём.',
    'Одна строка — одна позиция. Пустые строки пропускаются. Не больше 5000 строк.',
    'Объект — код объекта, как в справочнике (Д56, ПРИМ14…). Наименование, Ед. и Кол-во обязательны.',
    'Единица — из списка в столбце «Ед.». Нужной нет — её добавляют в «Справочники → Ед-ы изм.».',
    'Тип: «материал» (по умолчанию) или «ОС» — оборудование: одна строка на экземпляр, количество 1.',
    `Признак (необязательно): ${Object.values(DELIVERY_PURPOSE_LABELS).join(', ')}.`,
  ]) {
    help.addRow({ r });
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

const PURPOSE_BY_TEXT = new Map<string, DeliveryPurpose>(
  Object.entries(DELIVERY_PURPOSE_LABELS).flatMap(([code, label]) => [
    [norm(code), code as DeliveryPurpose],
    [norm(label), code as DeliveryPurpose],
  ]),
);

/** Ключ позиции для счёта «станет» (как в SQL: имя, единица, признак; ОС — инв. номер). */
function previewKey(r: WarehouseUploadParseRow): string {
  if (r.itemKind === 'asset' && r.inventoryNumber) return `inv:${r.inventoryNumber.toLowerCase()}`;
  const unit = r.unit.toLowerCase().replace(/[\s.]/g, '').replace(/²/g, '2').replace(/³/g, '3');
  return `${norm(r.nameRaw)}|${unit}|${r.purpose ?? ''}`;
}

export async function parseUploadXlsx(
  db: Db,
  buffer: Buffer,
  opts: { holder: HolderRef; asOfDate: string; defaultSiteId?: string; start: Date | null },
): Promise<WarehouseUploadParseResponse> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer as unknown as ArrayBuffer);
  } catch {
    throw new WarehouseError(400, 'bad_xlsx', 'Не удалось прочитать файл — нужен Excel (.xlsx) по шаблону');
  }
  const ws = wb.worksheets.find((w) => w.rowCount > 0);
  if (!ws) throw new WarehouseError(400, 'empty_xlsx', 'В файле нет строк');

  let headerRow = 0;
  const colOf = new Map<ColKey, number>();
  for (let r = 1; r <= Math.min(ws.rowCount, 10) && headerRow === 0; r++) {
    ws.getRow(r).eachCell((cell, col) => {
      const h = norm(cellText(cell.value));
      for (const c of COLUMNS) {
        if (!colOf.has(c.key) && (c.aliases as readonly string[]).includes(h)) colOf.set(c.key, col);
      }
    });
    if (colOf.size > 0) headerRow = r;
  }
  const missing = (['name', 'unit', 'qty'] as const).filter((k) => !colOf.has(k));
  if (headerRow === 0 || missing.length) {
    throw new WarehouseError(400, 'bad_header', 'Нет обязательных колонок «Наименование», «Ед.», «Кол-во» — скачайте шаблон');
  }
  const siteColumn = colOf.has('site');
  if (!siteColumn && !opts.defaultSiteId) {
    throw new WarehouseError(400, 'site_required', 'В файле нет колонки «Объект» — выберите объект для всех строк');
  }

  const siteRows = await rows<{ id: string; code: string; name: string }>(
    db,
    sql`SELECT id, code, name FROM sites WHERE is_active`,
  );
  const siteByCode = new Map<string, { id: string; code: string; name: string }>();
  for (const s of siteRows) {
    siteByCode.set(norm(s.code), s);
    if (!siteByCode.has(norm(s.name))) siteByCode.set(norm(s.name), s);
  }
  const defaultSite = opts.defaultSiteId ? siteRows.find((s) => s.id === opts.defaultSiteId) : undefined;
  if (opts.defaultSiteId && !defaultSite) {
    throw new WarehouseError(400, 'site_not_found', 'Объект не найден или в архиве');
  }
  const resolveUnit = await unitResolver(db);

  const out: WarehouseUploadParseRow[] = [];
  for (let r = headerRow + 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const get = (k: ColKey) => {
      const col = colOf.get(k);
      return col ? cellText(row.getCell(col).value) : '';
    };
    const siteRaw = get('site');
    const name = get('name');
    const unitRaw = get('unit');
    const qtyRaw = get('qty');
    const kindRaw = get('kind');
    const inv = get('inv');
    const serial = get('serial');
    const purposeRaw = get('purpose');
    if (![siteRaw, name, unitRaw, qtyRaw, kindRaw, inv, serial, purposeRaw].some(Boolean)) continue;
    if (out.length >= WAREHOUSE_UPLOAD_MAX_ROWS) {
      throw new WarehouseError(400, 'too_many_rows', `Не больше ${WAREHOUSE_UPLOAD_MAX_ROWS} строк в одной загрузке`);
    }
    const errors: string[] = [];
    const site = siteColumn ? (siteRaw ? siteByCode.get(norm(siteRaw)) : defaultSite) : defaultSite;
    if (!site) errors.push(siteRaw ? `Объект «${siteRaw}» не найден` : 'Нет объекта');
    if (!name) errors.push('Нет наименования');
    if (name.length > 500) errors.push('Наименование длиннее 500 символов');
    const unitCode = resolveUnit(unitRaw);
    const unitError = !unitRaw
      ? 'Нет единицы'
      : unitCode
        ? null
        : `Единица «${unitRaw}» не из справочника — выберите из списка`;
    if (unitError) errors.push(unitError);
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
    if (kind === 'asset' && qty !== null && qty !== '1') errors.push('ОС — одна строка на экземпляр, количество 1');
    if (inv.length > 200) errors.push('Инвентарный номер длиннее 200 символов');
    if (serial.length > 200) errors.push('Серийный номер длиннее 200 символов');
    const purpose = purposeRaw ? (PURPOSE_BY_TEXT.get(norm(purposeRaw)) ?? null) : null;
    if (purposeRaw && !purpose) errors.push(`Признак «${purposeRaw}» не распознан`);
    out.push({
      rowNo: r,
      siteId: site?.id ?? null,
      siteCode: site?.code ?? siteRaw,
      nameRaw: name,
      unit: unitCode ?? unitRaw,
      unitError,
      qty,
      itemKind: kind ?? 'material',
      inventoryNumber: inv || null,
      serialNumber: serial || null,
      purpose,
      errors,
    });
  }

  // «Было → станет» по объектам на начало asOfDate.
  const before = new Map<string, number>();
  if (opts.start) {
    const now = await loadPositions(db, {
      start: opts.start,
      end: mskDayStart(opts.asOfDate),
      holder: opts.holder,
      current: false,
      limit: 1,
      offset: 0,
    });
    for (const s of now.sites) before.set(s.id, s.positions);
  }
  const after = new Map<string, Set<string>>();
  for (const r of out) {
    if (r.errors.length || !r.siteId) continue;
    if (!after.has(r.siteId)) after.set(r.siteId, new Set());
    after.get(r.siteId)!.add(previewKey(r));
  }
  const siteIds = new Set([...before.keys(), ...after.keys()]);
  const preview = [...siteIds]
    .map((id) => {
      const s = siteRows.find((x) => x.id === id) ?? { id, code: '—', name: '—' };
      return { ...s, before: before.get(id) ?? 0, after: after.get(id)?.size ?? 0 };
    })
    .sort((a, b) => a.code.localeCompare(b.code));
  return {
    rows: out,
    withErrors: out.filter((r) => r.errors.length > 0).length,
    sha256: createHash('sha256').update(buffer).digest('hex'),
    preview,
  };
}

// ─── Сохранение, список, отмена ─────────────────────────────────────────────

function holderColumns(h: HolderRef): { molId: string | null; contractorCustomerId: string | null } {
  if (h.kind === 'mol') return { molId: h.id, contractorCustomerId: null };
  if (h.kind === 'contractor') return { molId: null, contractorCustomerId: h.id };
  throw new WarehouseError(400, 'holder_not_uploadable', 'Остатки загружаются МОЛ или подрядчику из справочника');
}

/**
 * Хеш тела сохранения: повтор с тем же id и тем же телом — та же загрузка. Экспортирован
 * для разового импорта из 1С (scripts/import-warehouse-1c.ts): сухой прогон по нему
 * отличает «уже записано» от «id занят другим содержимым».
 */
export function uploadRequestHash(h: HolderRef, input: WarehouseUploadCreate): string {
  const body = {
    holder: holderRef(h),
    asOfDate: input.asOfDate,
    fileName: input.fileName ?? null,
    sha256: input.sha256 ?? null,
    comment: input.comment ?? null,
    rows: input.rows.map((r) => ({
      siteId: r.siteId,
      itemKind: r.itemKind,
      nameRaw: r.nameRaw,
      unit: r.unit,
      qty: canonQty(String(r.qty)),
      inventoryNumber: r.inventoryNumber ?? null,
      serialNumber: r.serialNumber ?? null,
      purpose: r.purpose ?? null,
    })),
  };
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

/**
 * Проверки загрузки до записи: держатель, начало учёта, дата, ОС = 1, объекты, единицы.
 * asInOnec — только для разового импорта из 1С (решение владельца 22.12.2026: остатки
 * грузятся, как в 1С): объекты и в архиве, единицы и не из справочника («набор»). Ручная
 * загрузка — только действующие объекты и единицы.
 */
export async function validateUpload(
  ex: DbOrTx,
  h: HolderRef,
  input: WarehouseUploadCreate,
  start: Date | null,
  opts: { asInOnec?: boolean } = {},
): Promise<void> {
  holderColumns(h);
  if (!start) throw new WarehouseError(409, 'not_started', 'Учёт ещё не начат — сначала задайте дату начала учёта');
  const asOf = mskDayStart(input.asOfDate);
  if (asOf < start) {
    throw new WarehouseError(400, 'before_start', `Дата остатков раньше начала учёта (${mskDayOf(start)})`);
  }
  if (input.asOfDate > mskToday()) {
    throw new WarehouseError(400, 'future_date', 'Дата остатков не может быть позже сегодняшней');
  }
  const bad = input.rows.findIndex((r) => r.itemKind === 'asset' && canonQty(String(r.qty)) !== '1');
  if (bad >= 0) {
    throw new WarehouseError(400, 'asset_qty', `Строка ${bad + 1}: ОС — одна строка на экземпляр, количество 1`);
  }
  const siteIds = [...new Set(input.rows.map((r) => r.siteId))];
  if (siteIds.length) {
    const found = await rows<{ id: string }>(
      ex,
      sql`SELECT id FROM sites WHERE id = ANY(${sql.param(siteIds)}::uuid[])
            ${opts.asInOnec ? sql`` : sql`AND is_active`}`,
    );
    if (found.length !== siteIds.length) {
      throw new WarehouseError(400, 'site_not_found', 'Объект строки не найден или в архиве');
    }
  }
  const unknown = opts.asInOnec ? [] : await unknownUnits(ex, input.rows.map((r) => r.unit));
  if (unknown.length) {
    throw new WarehouseError(400, 'unknown_unit', `Единица не из справочника: ${unknown.join(', ')}`);
  }
}

/**
 * Запись загрузки внутри транзакции вызывающего: блокировка держателя, идемпотентность
 * по id + хешу тела (повтор — changed: false, другое тело — 409), вставка строк пачками.
 * Проверки — validateUpload, до вызова.
 */
export async function writeUploadTx(
  tx: Exec,
  h: HolderRef,
  input: WarehouseUploadCreate,
  actorId: string | null,
  // Счета и исходные названия 1С строк (по порядку input.rows) — только от импорта из 1С.
  // Отдельно от тела: из запроса API они прийти не могут и в request_hash не входят.
  onec: { accounts: readonly (string | null)[]; names: readonly string[] } = { accounts: [], names: [] },
): Promise<{ id: string; changed: boolean }> {
  const cols = holderColumns(h);
  const asOf = mskDayStart(input.asOfDate);
  const hash = uploadRequestHash(h, input);
  // Загрузки одного держателя — по очереди: порядок на одну дату решает created_at.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`warehouse:${holderRef(h)}`}, 0))`);
  const [existing] = await rows<{ request_hash: string }>(
    tx,
    sql`SELECT request_hash FROM warehouse_uploads WHERE id = ${input.id}`,
  );
  if (existing) {
    if (existing.request_hash === hash) return { id: input.id, changed: false };
    throw new WarehouseError(409, 'upload_id_conflict', 'Загрузка с этим id уже сохранена с другим содержимым');
  }
  await tx.execute(sql`
    INSERT INTO warehouse_uploads (id, mol_id, contractor_customer_id, as_of, file_name, sha256, request_hash,
                                   rows_count, comment, uploaded_by_user_id)
    VALUES (${input.id}, ${cols.molId}, ${cols.contractorCustomerId}, ${asOf.toISOString()}::timestamptz,
            ${input.fileName ?? null}, ${input.sha256 ?? null}, ${hash}, ${input.rows.length},
            ${input.comment ?? null}, ${actorId})`);
  for (let i = 0; i < input.rows.length; i += 500) {
    const chunk = input.rows.slice(i, i + 500);
    const values = chunk.map(
      (r, j) => sql`(${input.id}, ${i + j + 1}, ${r.siteId}, ${r.itemKind}::item_kind, ${r.nameRaw}, ${r.unit},
                     ${canonQty(String(r.qty))}::numeric, ${r.inventoryNumber ?? null}, ${r.serialNumber ?? null},
                     ${r.purpose ?? null}, ${onec.accounts[i + j] ?? null}, ${onec.names[i + j] ?? null})`,
    );
    await tx.execute(sql`
      INSERT INTO warehouse_upload_items (upload_id, row_no, site_id, item_kind, name_raw, unit, qty,
                                          inventory_number, serial_number, purpose, account_code, onec_name)
      VALUES ${sql.join(values, sql`, `)}`);
  }
  return { id: input.id, changed: true };
}

export async function saveUpload(
  db: Db,
  h: HolderRef,
  input: WarehouseUploadCreate,
  actorId: string,
  start: Date | null,
): Promise<{ id: string; changed: boolean }> {
  // Повтор уже сохранённой загрузки (ответ не дошёл) — та же загрузка, даже если с тех пор
  // объект ушёл в архив или единицу выключили: проверяется только новое.
  const [saved] = await rows<{ request_hash: string }>(
    db,
    sql`SELECT request_hash FROM warehouse_uploads WHERE id = ${input.id}`,
  );
  if (saved && saved.request_hash === uploadRequestHash(h, input)) return { id: input.id, changed: false };
  await validateUpload(db, h, input, start);
  return db.transaction((tx) => writeUploadTx(tx, h, input, actorId));
}

type UploadRow = {
  id: string;
  holder: string;
  as_of: Date | string;
  file_name: string | null;
  comment: string | null;
  rows_count: number;
  sites: { id: string; code: string; name: string; rows: number }[] | null;
  uploaded_by_id: string | null;
  uploaded_by_name: string | null;
  created_at: Date | string;
  cancelled_at: Date | string | null;
  cancelled_by_id: string | null;
  cancelled_by_name: string | null;
  active: boolean;
};

export async function listUploads(db: Db, opts: { holder?: HolderRef; id?: string }): Promise<WarehouseUpload[]> {
  const today = mskToday();
  const cond = opts.id
    ? sql`u.id = ${opts.id}`
    : opts.holder!.kind === 'mol'
      ? sql`u.mol_id = ${opts.holder!.id}`
      : sql`u.contractor_customer_id = ${opts.holder!.id}`;
  const list = await rows<UploadRow>(
    db,
    sql`WITH u AS (
          SELECT u.*, CASE WHEN u.mol_id IS NOT NULL THEN 'mol:' || u.mol_id
                           ELSE 'contractor:' || u.contractor_customer_id END AS holder
            FROM warehouse_uploads u WHERE ${cond}
        ),
        anchor AS (
          SELECT DISTINCT ON (a.holder) a.id FROM (
            SELECT w.id, w.as_of, w.created_at,
                   CASE WHEN w.mol_id IS NOT NULL THEN 'mol:' || w.mol_id
                        ELSE 'contractor:' || w.contractor_customer_id END AS holder
              FROM warehouse_uploads w
             WHERE w.cancelled_at IS NULL AND w.as_of < ${mskDayEnd(today).toISOString()}::timestamptz
          ) a WHERE a.holder IN (SELECT holder FROM u)
          ORDER BY a.holder, a.as_of DESC, a.created_at DESC
        )
        SELECT u.id, u.holder, u.as_of, u.file_name, u.comment, u.rows_count,
               (SELECT json_agg(json_build_object('id', s.id, 'code', s.code, 'name', s.name, 'rows', x.n)
                                ORDER BY s.code)
                  FROM (SELECT site_id, count(*)::int AS n FROM warehouse_upload_items
                         WHERE upload_id = u.id GROUP BY site_id) x
                  JOIN sites s ON s.id = x.site_id) AS sites,
               ub.id AS uploaded_by_id, COALESCE(NULLIF(btrim(ub.full_name), ''), 'Сотрудник') AS uploaded_by_name,
               u.created_at, u.cancelled_at,
               cb.id AS cancelled_by_id, COALESCE(NULLIF(btrim(cb.full_name), ''), 'Сотрудник') AS cancelled_by_name,
               EXISTS (SELECT 1 FROM anchor WHERE anchor.id = u.id) AS active
          FROM u
          LEFT JOIN users ub ON ub.id = u.uploaded_by_user_id
          LEFT JOIN users cb ON cb.id = u.cancelled_by_user_id
         ORDER BY u.as_of DESC, u.created_at DESC`,
  );
  const names = await loadHolderNames(db, [...new Set(list.map((r) => r.holder))]);
  return list.map((r) => ({
    id: r.id,
    holder: names.get(r.holder)!,
    asOfDate: mskDayOf(new Date(r.as_of)),
    fileName: r.file_name,
    comment: r.comment,
    rowsCount: Number(r.rows_count),
    sites: (r.sites ?? []).map((s) => ({ ...s, rows: Number(s.rows) })),
    uploadedBy: r.uploaded_by_id ? { id: r.uploaded_by_id, name: r.uploaded_by_name ?? 'Сотрудник' } : null,
    createdAt: new Date(r.created_at).toISOString(),
    cancelledAt: r.cancelled_at ? new Date(r.cancelled_at).toISOString() : null,
    cancelledBy: r.cancelled_by_id ? { id: r.cancelled_by_id, name: r.cancelled_by_name ?? 'Сотрудник' } : null,
    active: Boolean(r.active),
  }));
}

/** Отмена загрузки: снова действует предыдущая (или ноль). Повтор — без изменений. */
export async function cancelUpload(db: Exec, id: string, actorId: string | null): Promise<{ changed: boolean }> {
  const done = await rows<{ id: string }>(
    db,
    sql`UPDATE warehouse_uploads SET cancelled_at = clock_timestamp(), cancelled_by_user_id = ${actorId}
         WHERE id = ${id} AND cancelled_at IS NULL RETURNING id`,
  );
  if (done.length) return { changed: true };
  const [exists] = await rows<{ id: string }>(db, sql`SELECT id FROM warehouse_uploads WHERE id = ${id}`);
  if (!exists) throw new WarehouseError(404, 'not_found', 'Загрузка не найдена');
  return { changed: false };
}
