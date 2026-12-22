/**
 * Тело приёмки для 1С версии 3 — то, что диспетчер проверяет «② Проверено».
 *
 * В 1С уходят только юридические УПД приёмки: УПД из ЭДО (строка реестра
 * Диадока/СБИС или импортированная карточка Диадока) и УПД, загруженная вручную
 * вместо ЭДО (0165). Их строки — из самой УПД: XML реестра (S3) или строки
 * карточки в базе. Факт приёмки со сканов из «Документов» не уходит.
 *
 * Один построитель для трёх вещей, иначе они разойдутся:
 *   - снимок (`full`: строки XML реестра прочитаны из хранилища) — что хранит
 *     ② и что получает 1С;
 *   - отпечаток — хеш того, что уйдёт в 1С, без строк XML реестра: они заданы
 *     sha256 файла, поэтому отпечаток считается только по базе (`light`);
 *     проверка действительна, пока живой отпечаток равен сохранённому;
 *   - хеш снимка — то, что 1С подтверждает ack.
 *
 * Названия из справочников в отпечаток не входят: переименование поставщика
 * не делает проверку устаревшей. Деньги и количества — строками, как в
 * документе; суммы УПД не пересчитываются, если документ их дал.
 *
 * Категории строк (автокатегоризация УПД, этап Э3) — только у документов «в
 * работе» (`categorizationScopeSql`): состояние документа и ревизия, а у строк —
 * коды и статус. У старых документов полей нет (`undefined`): `canonicalJson`
 * их пропускает, поэтому хеш и отпечаток всего, что было до включения, прежние.
 * Названия категорий — в снимке, но не в ядре.
 */
import { createHash } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import {
  DELIVERY_PURPOSE_LABELS,
  isOnecExcludedPurpose,
  ONEC_EXCLUDED_PURPOSES,
  type DeliveryPurpose,
  type DocumentComposition,
  type OnecContract,
  type OnecInvoice,
  type OnecLine,
  type OnecLineWarning,
  type OnecRecipient,
  type OnecUpdDocument,
  type OnecVerifiedBody,
} from '@matcheck/contracts';
import { loadEnv } from '../../lib/env.js';
import {
  bodyDocumentState,
  bodyLineCategories,
  loadBodyCategories,
  type BodyCategories,
  type BodyCategoryRef,
  type BodyLineStatus,
} from '../upd-categorization/body-categories.js';
import type { PortalCategorizationState } from '../upd-categorization/portal.js';
import { loadDeliveryBundles, uuidList, type Executor } from '../onec/export-loader.js';
import {
  buildTotals,
  documentRecipient,
  partyOf,
  recipientOf,
  toContract,
  type RawBundle,
  type RawEdo,
} from '../onec/export-payload.js';
import { canonicalJson } from '../onec/content-hash.js';
import { parseExportSince } from '../onec/queue.js';
import { add, divRound, format, isZero, mul, parseDec, round, shift, sub, type Dec } from '../onec/money.js';
import { vatMismatch, vatRateKind, type VatRateKind } from '../onec/vat.js';
import type { LinkedEdoItemsResult } from '../edo/linked-edo-items.js';
import {
  exportComposition,
  loadIndexedLines,
  loadMarkSets,
  sourceComposition,
  type MarkSets,
} from '../expenses/composition.js';
import { marksVersionOf, type ExpenseLineInput } from '../expenses/marks.js';
import { invoiceStatus, mergeInvoiceMeta, type InvoiceMeta } from '../edo/invoice-meta.js';

/** Версия тела, которое хранит снимок проверки. */
export const VERIFIED_BODY_VERSION = 3 as const;

/**
 * Состояние автокатегоризации документа в теле: `running` и «строки очереди ещё нет» — `pending`.
 * Поле есть только у документа «в работе»; у старого — `undefined`.
 */
export type DocumentCategorization = { state: PortalCategorizationState; revision: number };

/**
 * Строка ХРАНИМОГО тела (снимок ②) — ВНУТРЕННИЙ вид, не ответ 1С: поля категорий есть только у строк
 * документа «в работе», у старых снимков их нет вовсе. Ответ 1С (`OnecLineV3`) требует эти поля
 * всегда — их подставляет `withCategoryDefaults` (domain/onec/v3.ts) только при выдаче, в снимок
 * значения по умолчанию не пишутся: иначе повторная ② старой приёмки дала бы другой хеш. Названия
 * берутся из справочника на момент ②.
 */
export type VerifiedLine = OnecLine & {
  category?: BodyCategoryRef | null;
  subcategory?: BodyCategoryRef | null;
  categoryStatus?: BodyLineStatus;
};

export type VerifiedDocument = Omit<OnecUpdDocument, 'lines' | 'categorization'> & {
  categorization?: DocumentCategorization;
  lines: VerifiedLine[];
};

/**
 * Тело, которое строит диспетчер и хранит снимок ②. От `OnecVerifiedBody` (ответ 1С) отличается
 * только документами: категории необязательны (`VerifiedDocument` / `VerifiedLine`). В ответ 1С
 * оно превращается в `withCategoryDefaults` (domain/onec/v3.ts).
 */
export type VerifiedBody = Omit<OnecVerifiedBody, 'documents'> & { documents: VerifiedDocument[] };

/** Строка УПД перед сборкой строки 1С: всё строками, как в документе. */
export type UpdRow = {
  lineNo: number;
  name: string;
  unit: string | null;
  okei: string | null;
  qty: string | null;
  price: string | null;
  sumExVat: string | null;
  vatRate: string | null;
  /** «Без НДС» прямо в XML ЭДО (vatRate при этом null). */
  vatExempt?: boolean;
  vatSum: string | null;
  /** С НДС. */
  sum: string | null;
  /** ПрТовРаб: 1 — имущество, 2 — работа, 3 — услуга, 4 — права, 5 — иное. */
  itemKind: number | null;
  /**
   * ПрТовРаб для ключа категоризации, если он не совпадает с `itemKind` строки 1С: у строк
   * ручной / импортированной УПД вид строки для 1С не берётся из базы (всегда «товар»), а
   * исполнитель и портал ключуют их по `source_document_items.item_kind`. Нет поля — `itemKind`.
   * В строку 1С и в хеш не попадает.
   */
  categoryItemKind?: number | null;
};

/** Состояние строк юридической УПД — для причин, по которым ② недоступна. */
export type UpdLinesState = 'ready' | 'incomplete' | 'processing' | 'failed' | 'storage_failed' | 'not_read';

export type VerifiedUpdInfo = {
  key: string;
  matchId: string;
  operator: string;
  label: string;
  state: UpdLinesState;
  /** Номер — для предупреждения «две УПД с одним номером». */
  number: string | null;
  sectionDocumentId: string | null;
  /**
   * Состав УПД (материалы / доп. услуги) — только при `withComposition` (карточка и ②); в лёгкой
   * сборке для списка и API 1С его нет (`undefined`: состав не считался, на решения не влияет).
   * Свойство документа, а не приёмки: у общей УПД одинаков во всех приёмках, `linesIn` не влияет.
   * В тело, отпечаток и хеш снимка не входит.
   */
  composition?: DocumentComposition;
  /** Версия правок «доп. услуга / материал» документа (`marksVersionOf`) — там же, где `composition`. */
  marksVersion?: string;
};

export type VerifiedBodyResult = {
  body: VerifiedBody;
  upds: VerifiedUpdInfo[];
  /**
   * Строки УПД реестра, прочитанные из XML этой сборкой (по id документа реестра): XML неизменяем,
   * поэтому ② под блокировкой берёт их же вместо индекса, который мог не записаться. Только полная
   * сборка с `withComposition`.
   */
  exportLines?: ReadonlyMap<string, readonly ExpenseLineInput[]>;
  /**
   * Включена ли автокатегоризация (`sorting.auto_upd_enabled`): причина `categories_pending`
   * действует только при включённой. Нет значения — выключена.
   */
  autoUpdEnabled?: boolean;
};

/** Чтение строк УПД реестра из хранилища (full); нет — строки не читаются (light). */
export type ReadExportLines = (edo: RawEdo) => Promise<LinkedEdoItemsResult>;

const ITEM_KIND: Record<number, string> = {
  1: 'goods',
  2: 'work',
  3: 'service',
  4: 'rights',
  5: 'other',
};

/**
 * Число из разбора XML — в строку без арифметики. `String` даёт кратчайшее
 * точное представление (25593.86 → "25593.86"); экспоненту не пропускаем.
 */
export function decString(value: number | null | undefined): string | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const text = String(value);
  if (!/e/i.test(text)) return text;
  return value.toFixed(10).replace(/0+$/, '').replace(/\.$/, '');
}

function fmt2(d: Dec | null): string | null {
  return d ? format(round(d, 2), 2) : null;
}

/**
 * Строка 1С из строки УПД. Суммы — из документа; нет суммы без НДС — «с НДС
 * минус НДС», нет и её — количество × цена. Ставка 0 / без НДС — НДС ноль,
 * цена с НДС = цене. «Без НДС» из XML — свой вид ставки `exempt`.
 */
export function buildUpdLine(row: UpdRow): OnecLine {
  const qty = parseDec(row.qty);
  const price = parseDec(row.price);
  const rate = parseDec(row.vatRate);
  const kind: VatRateKind = row.vatExempt ? 'exempt' : vatRateKind(row.vatRate);
  const noVat = kind === 'zero_or_exempt' || kind === 'exempt';
  const docVat = parseDec(row.vatSum);
  const docSum = parseDec(row.sum);
  const docExVat = parseDec(row.sumExVat);
  const sumExVat: Dec | null =
    docExVat ?? (docSum && docVat ? sub(docSum, docVat) : qty && price ? round(mul(qty, price), 2) : null);
  const vatSum: Dec | null = docVat ?? (noVat ? { v: 0n, s: 2 } : null);
  const sumWithVat: Dec | null = docSum ?? (sumExVat && vatSum ? add(sumExVat, vatSum) : null);
  const warnings: OnecLineWarning[] = [];
  if (!qty) warnings.push('no_qty');
  if (!price) warnings.push('no_price');
  if (kind === 'unknown') warnings.push('no_vat_rate');
  if (!vatSum) warnings.push('no_vat_sum');
  if (sumExVat && rate && kind === 'percent' && docVat && vatMismatch(sumExVat, rate, docVat)) {
    warnings.push('vat_mismatch');
  }
  return {
    lineNo: row.lineNo,
    name: row.name,
    material: null,
    unit: row.unit,
    okei: row.okei,
    qty: qty ? row.qty : null,
    // Количество по УПД; факт приёмки в 1С не передаётся.
    qtyPlanned: row.qty,
    qtyActual: null,
    price: row.price,
    priceWithVat: priceWithVatOf({
      qty: qty ? row.qty : null,
      price: row.price,
      vatRate: row.vatRate,
      vatRateKind: kind,
      sumWithVat: fmt2(sumWithVat),
    }),
    vatRate: row.vatRate,
    vatRateKind: kind,
    sumExVat: fmt2(sumExVat),
    vatSum: fmt2(vatSum),
    sumWithVat: fmt2(sumWithVat),
    itemKind: ITEM_KIND[row.itemKind ?? 1] ?? 'goods',
    inventoryNumber: null,
    serialNumber: null,
    warnings,
  };
}

/**
 * Цена с НДС для 1С, 4 знака. Сумма с НДС / количество — так она сходится с
 * документом: 40600 / 7 = 5800.0000, тогда как «цена без НДС × 1,22» от
 * округлённой в УПД цены 4754.1 даёт 5800.0020. Нет суммы или количества
 * (или количество 0) — от цены: «0 %» и «Без НДС» — сама цена, процент —
 * цена × (100 + ставка) / 100; иначе null.
 */
export function priceWithVatOf(
  line: Pick<OnecLine, 'qty' | 'price' | 'vatRate' | 'vatRateKind' | 'sumWithVat'>,
): string | null {
  const qty = parseDec(line.qty);
  const sum = parseDec(line.sumWithVat);
  if (qty && sum && !isZero(qty)) {
    const fromSum = divRound(sum, qty, 4);
    if (fromSum) return format(fromSum, 4);
  }
  const price = parseDec(line.price);
  if (!price) return null;
  if (line.vatRateKind === 'zero_or_exempt' || line.vatRateKind === 'exempt') return format(round(price, 4), 4);
  const rate = parseDec(line.vatRate);
  if (line.vatRateKind === 'percent' && rate) {
    return format(round(shift(mul(price, add({ v: 100n, s: 0 }, rate)), 2), 4), 4);
  }
  return null;
}

/** Строки XML реестра → строки УПД для 1С. Экспорт — для сквозного теста. */
export function rowsFromExport(result: LinkedEdoItemsResult): UpdRow[] {
  return result.items.map((item, index) => ({
    lineNo: item.lineNo ?? index + 1,
    name: item.nameRaw,
    unit: item.unit,
    okei: item.unitCode,
    qty: decString(item.qty),
    price: decString(item.price),
    sumExVat: decString(item.sumExVat),
    vatRate: decString(item.vatRate),
    vatExempt: item.vatExempt === true,
    vatSum: decString(item.vatSum),
    sum: decString(item.sum),
    itemKind: item.itemKind,
  }));
}

/**
 * Реквизиты счёта-фактуры УПД для 1С (блок `invoice`, с 09.12.2026): статус по
 * функции (СЧФДОП/СЧФ — 1, ДОП — 2, иначе null), исправление, ИНН/КПП продавца.
 * Шапка XML реестра (полная сборка ②) важнее сохранённого в БД. КПП — только
 * если ИНН продавца из XML совпал с поставщиком документа: иначе это КПП другого
 * продавца (в XML их бывает несколько).
 */
export function buildInvoice(edo: RawEdo, header: InvoiceMeta | undefined): OnecInvoice {
  const meta = mergeInvoiceMeta(header, edo.invoiceMeta ?? null);
  const status = invoiceStatus(meta.function);
  const digits = (v: string | null) => (v ? v.replace(/\D/g, '') : '');
  const sameSeller =
    !meta.sellerInn || !edo.supplierInn || digits(meta.sellerInn) === digits(edo.supplierInn);
  return {
    isInvoice: status === null ? null : status === 1,
    status,
    function: meta.function,
    number: edo.number,
    date: edo.date,
    correction:
      meta.correction ??
      (edo.correctionNumber ? { number: edo.correctionNumber, date: null } : null),
    seller: { inn: edo.supplierInn ?? meta.sellerInn, kpp: sameSeller ? meta.sellerKpp : null },
    totalSum: edo.totalSum,
    vatSum: edo.vatSum,
  };
}

function purposeLabel(purpose: string | null): string | null {
  return purpose ? (DELIVERY_PURPOSE_LABELS[purpose as DeliveryPurpose] ?? purpose) : null;
}

function updLabel(edo: RawEdo, legal: boolean): string {
  const source = legal ? 'вручную' : edo.operator === 'sbis' ? 'ЭДО · СБИС' : 'ЭДО · Диадок';
  return `УПД № ${edo.number ?? 'без номера'} (${source})`;
}

function docKey(edo: RawEdo, legal: boolean): string {
  if (edo.exportDocumentId) return `edo:${edo.exportDocumentId}`;
  return legal ? `manual:${edo.sourceDocumentId}` : `edo-import:${edo.sourceDocumentId}`;
}

type SourceLine = {
  source_document_id: string;
  line_no: number;
  name_raw: string;
  qty: string | null;
  unit: string | null;
  price: string | null;
  sum: string | null;
  vat_rate: string | null;
  vat_sum: string | null;
  /** ПрТовРаб позиции (0170): только для ключа категоризации, в строку 1С не идёт. */
  item_kind: number | null;
};

/** Признаки, с которыми УПД в 1С не уходит, — параметром SQL (text[]). */
export function onecExcludedPurposesSql(): SQL {
  return sql`string_to_array(${ONEC_EXCLUDED_PURPOSES.join(',')}, ',')::text[]`;
}

/**
 * Владелец строк общей УПД: приёмка с наименьшим номером среди привязанных к
 * этой УПД и годных для 1С (подтверждена, не в корзине, не перемещение, не
 * раньше начала выгрузки, у этой УПД признак не из ONEC_EXCLUDED_PURPOSES).
 * Ключ — `edo:<id>` или `src:<id>`.
 *
 * Признак УПД у приёмки — правило `buildOne` + effectiveDocumentRecipient:
 * у УПД к блоку — блока (delivery_sources), иначе свой у привязки; не свой —
 * общий признак приёмки. Своего признака у привязки к блоку не бывает
 * (delivery_edo_matches_section_chk). Теоретически правило расходится с
 * `buildOne` только у технического документа пакета со своим признаком в
 * delivery_sources: `buildOne` такой документ блоком не считает.
 */
async function lineOwners(
  db: Executor,
  exportIds: readonly string[],
  sourceIds: readonly string[],
): Promise<Map<string, { id: string; displayId: number }>> {
  const out = new Map<string, { id: string; displayId: number }>();
  if (!exportIds.length && !sourceIds.length) return out;
  const since = parseExportSince(loadEnv().ONEC_EXPORT_SINCE);
  const rows = [
    ...(await db.execute(sql`
    select distinct on (k.key) k.key, d.id::text as id, d.display_id::int as display_id
      from (
        select case when m.export_document_id is not null then 'edo:' || m.export_document_id
                    else 'src:' || m.source_document_id end as key,
               m.delivery_id, m.section_document_id, m.own_purpose, m.purpose
          from delivery_edo_matches m
         where m.export_document_id = any(${uuidList(exportIds)})
            or m.source_document_id = any(${uuidList(sourceIds)})
      ) k
      join deliveries d on d.id = k.delivery_id
      join statuses s on s.id = d.status_id and s.entity_type = 'delivery' and s.code = 'confirmed_mol'
      left join delivery_sources ds
        on ds.delivery_id = k.delivery_id and ds.source_document_id = k.section_document_id
     where d.pending_deletion_at is null
       and d.source_shipment_id is null
       and d.transfer_id is null
       and (${since}::timestamptz is null or d.confirmed_by_mol_at >= ${since}::timestamptz)
       and not coalesce(
             (case when k.section_document_id is not null
                   then (case when ds.own_purpose then ds.purpose else d.purpose end)
                   else (case when k.own_purpose then k.purpose else d.purpose end)
              end) = any(${onecExcludedPurposesSql()}),
             false)
     order by k.key, d.display_id`)),
  ] as unknown as { key: string; id: string; display_id: number }[];
  for (const row of rows) out.set(row.key, { id: row.id, displayId: Number(row.display_id) });
  return out;
}

/** Вход состава УПД, загруженный пачкой на все приёмки сборки (`withComposition`). */
type CompositionCtx = {
  /** Строки индекса реестра; нет записи — документ не индексирован. */
  indexLines: ReadonlyMap<string, readonly ExpenseLineInput[]>;
  marks: MarkSets;
  /** Строки реестра, уже прочитанные из XML другой сборкой (② под блокировкой). */
  knownExportLines?: ReadonlyMap<string, readonly ExpenseLineInput[]>;
};

/**
 * Тела версии 3 для приёмок. `readExport` есть — строки УПД реестра читаются
 * из хранилища (снимок); нет — не читаются (отпечаток, только база).
 *
 * `withComposition` — состав каждой УПД и версия её правок (`VerifiedUpdInfo`): нужен ТОЛЬКО
 * карточке (`dispatcherState`) и ② (`verifyDelivery`); список приёмок и API 1С его не считают
 * (состав не влияет на устаревание ②, решение ① ред. 3), поэтому по умолчанию — выключен. Вход
 * грузится пачкой: индекс строк реестра и правки — по одному запросу на все приёмки. Источник строк
 * реестра: полная сборка — только что прочитанный XML, лёгкая — индекс (нет индекса — `unknown`).
 * `knownExportLines` — строки реестра, прочитанные раньше (проход ② вне транзакции): XML
 * неизменяем, а индекс мог не записаться, поэтому проход под блокировкой не должен быть слабее.
 */
export async function buildVerifiedBodies(
  db: Executor,
  deliveryIds: readonly string[],
  opts: {
    readExport?: ReadExportLines;
    withComposition?: boolean;
    knownExportLines?: ReadonlyMap<string, readonly ExpenseLineInput[]>;
  } = {},
): Promise<Map<string, VerifiedBodyResult>> {
  const out = new Map<string, VerifiedBodyResult>();
  if (!deliveryIds.length) return out;
  const bundles = await loadDeliveryBundles(db, deliveryIds, { includeLegalUploads: true });

  const sourceIds = new Set<string>();
  const exportIds = new Set<string>();
  for (const bundle of bundles.values()) {
    for (const edo of bundle.edo) {
      if (edo.exportDocumentId) exportIds.add(edo.exportDocumentId);
      else if (edo.sourceDocumentId) sourceIds.add(edo.sourceDocumentId);
    }
  }
  const srcList = [...sourceIds];
  const statusRows = srcList.length
    ? ([
        ...(await db.execute(sql`
          select id::text as id, status::text as status
            from source_documents where id = any(${uuidList(srcList)})`)),
      ] as unknown as { id: string; status: string }[])
    : [];
  const statusById = new Map(statusRows.map((r) => [r.id, r.status]));
  const lineRows = srcList.length
    ? ([
        ...(await db.execute(sql`
          select source_document_id::text as source_document_id, line_no, name_raw,
                 qty::text as qty, unit, price::text as price, sum::text as sum,
                 vat_rate::text as vat_rate, vat_sum::text as vat_sum, item_kind
            from source_document_items
           where source_document_id = any(${uuidList(srcList)})
           order by source_document_id, line_no, id`)),
      ] as unknown as SourceLine[])
    : [];
  const linesBySource = new Map<string, SourceLine[]>();
  for (const row of lineRows) {
    const list = linesBySource.get(row.source_document_id) ?? [];
    list.push(row);
    linesBySource.set(row.source_document_id, list);
  }
  const owners = await lineOwners(db, [...exportIds], srcList);
  // Категории строк: один набор запросов на все приёмки (без чтения строк XML реестра в лёгком режиме).
  const categories = await loadBodyCategories(
    db,
    { exportIds: [...exportIds], sourceIds: srcList },
    { exportLines: opts.readExport !== undefined },
  );

  let composition: CompositionCtx | undefined;
  if (opts.withComposition) {
    const known = opts.knownExportLines;
    composition = {
      indexLines: await loadIndexedLines(
        db,
        [...exportIds].filter((id) => !known?.has(id)),
      ),
      marks: await loadMarkSets(db, { exportIds: [...exportIds], sourceIds: srcList }),
      knownExportLines: known,
    };
  }

  for (const [deliveryId, bundle] of bundles) {
    out.set(
      deliveryId,
      await buildOne(bundle, {
        statusById,
        linesBySource,
        owners,
        categories,
        readExport: opts.readExport,
        composition,
      }),
    );
  }
  return out;
}

async function buildOne(
  bundle: RawBundle,
  ctx: {
    statusById: Map<string, string>;
    linesBySource: Map<string, SourceLine[]>;
    owners: Map<string, { id: string; displayId: number }>;
    categories: BodyCategories;
    readExport?: ReadExportLines;
    composition?: CompositionCtx;
  },
): Promise<VerifiedBodyResult> {
  const { header } = bundle;
  const linkByDoc = new Map(bundle.links.map((l) => [l.sourceDocumentId, l]));
  const generalContract = bundle.contracts.find((c) => c.sourceDocumentId === null) ?? null;
  const contractByDoc = new Map(
    bundle.contracts.filter((c) => c.sourceDocumentId !== null).map((c) => [c.sourceDocumentId!, c]),
  );

  const documents: VerifiedDocument[] = [];
  const upds: VerifiedUpdInfo[] = [];
  const exportLines = new Map<string, readonly ExpenseLineInput[]>();
  for (const edo of bundle.edo) {
    const file = bundle.edoFiles?.get(edo.matchId);
    const legal = file?.legalUpload === true;
    const key = docKey(edo, legal);
    const section =
      edo.sectionDocumentId && bundle.documents.has(edo.sectionDocumentId) ? edo.sectionDocumentId : null;

    // Получатель, признак и договор — тем же правилом, что тело версии 2: у
    // УПД к блоку — блока (режим «Разные получатели»), иначе общие; у УПД ко
    // всей приёмке — свои (0152), иначе общие.
    let recipient: OnecRecipient;
    let purpose: string | null;
    let contract: OnecContract | null;
    if (section) {
      ({ recipient, purpose } = documentRecipient(header, linkByDoc.get(section)));
      const own = contractByDoc.get(section) ?? generalContract;
      contract = own ? toContract(own) : null;
    } else {
      ({ recipient, purpose } = documentRecipient(header, {
        ownRecipient: edo.ownRecipient,
        contractor: edo.contractor,
        mol: edo.mol,
        ownPurpose: edo.ownPurpose,
        purpose: edo.purpose,
      }));
      contract = edo.contract ?? (generalContract ? toContract(generalContract) : null);
    }

    const ownerKey = edo.exportDocumentId ? `edo:${edo.exportDocumentId}` : `src:${edo.sourceDocumentId}`;
    const owner = ctx.owners.get(ownerKey);
    const linesIn = owner && owner.id !== header.id ? owner : null;

    let state: UpdLinesState = 'ready';
    let rows: UpdRow[] = [];
    // Реквизиты счёта-фактуры из шапки XML реестра (только полная сборка ②).
    let xmlInvoice: InvoiceMeta | undefined;
    // Строки XML реестра, прочитанные этой сборкой, — вход состава (полный режим). Только при
    // разобранном XML: исход чтения иной (сбой, предел) — состав из индекса или `unknown`,
    // никогда не `empty` из пустого `items`.
    let freshLines: readonly ExpenseLineInput[] | null = null;
    if (edo.exportDocumentId) {
      if (ctx.readExport && !linesIn) {
        const result = await ctx.readExport(edo);
        if (result.state === 'storage_failed') state = 'storage_failed';
        else if (result.state === 'parse_failed' || result.state === 'too_large') state = 'failed';
        else {
          state = result.state === 'incomplete' ? 'incomplete' : 'ready';
          rows = rowsFromExport(result);
          xmlInvoice = result.header;
          freshLines = result.items;
        }
      } else if (ctx.readExport && linesIn) {
        // Общая УПД: строки уходят с другой приёмкой, но счёт-фактура — свойство
        // документа, шапка нужна и здесь. Сбой чтения ② не блокирует: строк здесь
        // нет, реквизиты тогда — из реестра (функция), без КПП и даты исправления.
        // Состав — тоже свойство документа: строки, если XML разобран, нужны для него.
        const result = await ctx.readExport(edo);
        xmlInvoice = result.header;
        if (result.state === 'ready' || result.state === 'incomplete') freshLines = result.items;
      } else if (!linesIn) {
        state = 'not_read';
      }
    } else if (edo.sourceDocumentId) {
      const status = ctx.statusById.get(edo.sourceDocumentId);
      if (status === 'queued' || status === 'processing') state = 'processing';
      else if (status === 'parse_failed' || status === 'archived') state = 'failed';
      else if (status === 'needs_resolution') state = 'incomplete';
      if (!linesIn) {
        rows = (ctx.linesBySource.get(edo.sourceDocumentId) ?? []).map((line, index) => ({
          lineNo: line.line_no ?? index + 1,
          name: line.name_raw,
          unit: line.unit,
          okei: line.unit ? (bundle.okeiByUnit.get(line.unit.trim().toLowerCase()) ?? null) : null,
          qty: line.qty,
          price: line.price,
          sumExVat: null,
          vatRate: line.vat_rate,
          vatSum: line.vat_sum,
          sum: line.sum,
          itemKind: null,
          categoryItemKind: line.item_kind,
        }));
      }
    }

    // Категории — у документа «в работе», который уходит в 1С. У УПД с признаком из
    // ONEC_EXCLUDED_PURPOSES их нет: в снимок она не попадает, а итог её категоризации не должен
    // делать ② устаревшей.
    const categoryDoc = isOnecExcludedPurpose(purpose)
      ? undefined
      : ctx.categories.docs.get(ownerKey);
    let categorization: DocumentCategorization | undefined;
    let toLine = (row: UpdRow): VerifiedLine => buildUpdLine(row);
    if (categoryDoc) {
      categorization = bodyDocumentState(categoryDoc);
      const { state } = categorization;
      // Ключ строки — ровно как у исполнителя: наименование, единица и признак «услуга» (ПрТовРаб 2/3).
      toLine = (row) => ({
        ...buildUpdLine(row),
        ...bodyLineCategories(
          categoryDoc,
          state,
          { nameRaw: row.name, unit: row.unit, itemKind: row.categoryItemKind ?? row.itemKind },
          ctx.categories.names,
        ),
      });
    }
    const lines = rows
      .map(toLine)
      .sort((a, b) => a.lineNo - b.lineNo || a.name.localeCompare(b.name));
    const invoice = buildInvoice(edo, xmlInvoice);
    documents.push({
      key,
      matchId: edo.matchId,
      operator: edo.operator,
      number: edo.number,
      date: edo.date,
      correctionNumber: edo.correctionNumber,
      supplier: { inn: edo.supplierInn, kpp: invoice.seller.kpp, name: edo.supplierName },
      printedTotals: { totalSum: edo.totalSum, vatSum: edo.vatSum },
      sectionDocumentId: section,
      recipient,
      purpose,
      purposeLabel: purposeLabel(purpose),
      contract,
      file: {
        kind: edo.exportDocumentId || edo.operator !== 'manual' ? 'xml' : 'original',
        sha256: file?.sha256 ?? edo.sha256,
        sizeBytes: edo.sizeBytes,
      },
      linesIn,
      lines,
      totals: buildTotals(lines),
      invoice,
      ...(categorization ? { categorization } : {}),
    });
    let composition: DocumentComposition | undefined;
    let marksVersion: string | undefined;
    const compCtx = ctx.composition;
    if (compCtx) {
      if (edo.exportDocumentId) {
        const lines = freshLines ?? compCtx.knownExportLines?.get(edo.exportDocumentId);
        composition = exportComposition(edo.exportDocumentId, lines, compCtx.indexLines, compCtx.marks);
        if (freshLines) exportLines.set(edo.exportDocumentId, freshLines);
      } else if (edo.sourceDocumentId) {
        // Сырые строки позиций (как `loadExpenseLines`), а не `rows`: у них номер строки подменён
        // на порядковый, а ПрТовРаб — null; у общей УПД (`linesIn`) `rows` пуст, состав — нет.
        composition = sourceComposition(
          edo.sourceDocumentId,
          ctx.statusById.get(edo.sourceDocumentId),
          ctx.linesBySource.get(edo.sourceDocumentId),
          compCtx.marks,
        );
      }
      marksVersion = marksVersionOf(compCtx.marks.get(ownerKey)?.values() ?? []);
    }
    upds.push({
      key,
      matchId: edo.matchId,
      operator: edo.operator,
      label: updLabel(edo, legal),
      state,
      number: edo.number,
      sectionDocumentId: section,
      ...(composition ? { composition, marksVersion } : {}),
    });
  }
  documents.sort((a, b) => a.key.localeCompare(b.key));

  const body: VerifiedBody = {
    bodyVersion: VERIFIED_BODY_VERSION,
    id: header.id,
    displayId: header.displayId,
    status: header.statusCode,
    confirmedAt: header.confirmedAt,
    arrivedAt: header.arrivedAt,
    vehiclePlate: header.vehiclePlate,
    site: { code: header.siteCode, name: header.siteName, fotSiteId: header.fotSiteId },
    purpose: header.purpose,
    purposeLabel: purposeLabel(header.purpose),
    supplier: partyOf(header.supplier),
    recipient: recipientOf(header.contractor, header.mol),
    contract: generalContract ? toContract(generalContract) : null,
    documents,
    totals: bodyTotals(documents),
  };
  return {
    body,
    upds,
    autoUpdEnabled: ctx.categories.enabled,
    ...(ctx.composition && ctx.readExport ? { exportLines } : {}),
  };
}

/** Итоги приёмки: строки документов, кроме ссылок на чужие строки (linesIn). */
function bodyTotals(documents: readonly VerifiedDocument[]) {
  return buildTotals(documents.flatMap((d) => (d.linesIn ? [] : d.lines)));
}

/**
 * То, что из проверенного тела уходит в 1С: без УПД с признаком из
 * ONEC_EXCLUDED_PURPOSES, итоги — по оставшимся, и в виде forOnec. Снимок ② и
 * его хеш — от этого тела; проверка диспетчера (причины, отпечаток) — по
 * полному: правка исключённой УПД тоже делает ② устаревшей.
 */
export function onecBody(body: VerifiedBody): VerifiedBody {
  const documents = body.documents.filter((d) => !isOnecExcludedPurpose(d.purpose));
  const kept = documents.length === body.documents.length ? body : { ...body, documents, totals: bodyTotals(documents) };
  return forOnec(kept);
}

/**
 * Вид тела для 1С; хеш снимка и отпечаток не меняет (в core() нет ни имени
 * получателя, ни priceWithVat). Поэтому применяется и к новым снимкам
 * (onecBody), и к уже сохранённым — при выдаче (onec/v3.ts):
 *  - цена с НДС — по priceWithVatOf (в снимках до 07.12 — «цена × ставка»).
 * ФИО МОЛ-получателя с 09.12.2026 снова передаётся (решение владельца; 07.12 его
 * стирали) — в снимке хранится, а при выдаче проставляется по molId из справочника
 * (onec/v3.ts `withMolNames`): у снимков 07.12–09.12 его нет.
 * Повторный вызов ничего не меняет.
 */
export function forOnec(body: VerifiedBody): VerifiedBody {
  return {
    ...body,
    documents: body.documents.map((d) => ({
      ...d,
      lines: d.lines.map((l) => ({ ...l, priceWithVat: priceWithVatOf(l) })),
    })),
  };
}

// ─────────────────────────── Отпечаток и хеш ─────────────────────────────

function contractCore(c: OnecContract | null) {
  return c ? { onecId: c.onecId, number: c.number, date: c.date } : null;
}

function recipientCore(r: OnecRecipient) {
  return { kind: r.kind, inn: r.inn, kpp: r.kpp, molId: r.molId };
}

function invoiceCore(i: OnecInvoice) {
  return {
    status: i.status,
    function: i.function,
    number: i.number,
    date: i.date,
    correction: i.correction,
    seller: i.seller,
    totalSum: i.totalSum,
    vatSum: i.vatSum,
  };
}

function lineCore(l: VerifiedLine) {
  return {
    lineNo: l.lineNo,
    name: l.name,
    unit: l.unit,
    okei: l.okei,
    qty: l.qty,
    price: l.price,
    vatRate: l.vatRate,
    vatSum: l.vatSum,
    sumExVat: l.sumExVat,
    sumWithVat: l.sumWithVat,
    itemKind: l.itemKind,
    // Категории — только у строк документа «в работе»; у остальных `undefined` (canonicalJson
    // пропускает), поэтому хеш прежний. Названия не входят: их задаёт справочник.
    categoryCode: l.category === undefined ? undefined : (l.category?.code ?? null),
    subcategoryCode: l.subcategory === undefined ? undefined : (l.subcategory?.code ?? null),
    categoryStatus: l.categoryStatus,
  };
}

/**
 * Ядро тела: то, что уходит в 1С и что проверил диспетчер. Названия из
 * справочников не входят. `withExportLines` — с строками XML реестра (хеш
 * снимка); без них — отпечаток (строки реестра заданы sha256 файла).
 */
function core(body: VerifiedBody, withExportLines: boolean) {
  return {
    v: body.bodyVersion,
    id: body.id,
    status: body.status,
    confirmedAt: body.confirmedAt,
    arrivedAt: body.arrivedAt,
    // Снимки ② до 07.12 поля не имеют: undefined canonicalJson пропускает, их
    // хеш прежний, а отпечаток живого тела с номером другой — ② устаревает.
    vehiclePlate: body.vehiclePlate,
    site: { code: body.site.code, fotSiteId: body.site.fotSiteId },
    purpose: body.purpose,
    // Поставщик приёмки. В ответе 1С шапку заменяет поставщик первой УПД
    // (onec/v3.ts withSuppliers, решение 15.12.2026); из ядра не убирать —
    // изменился бы отпечаток всех ②, и они стали бы устаревшими.
    supplier: body.supplier ? { inn: body.supplier.inn, kpp: body.supplier.kpp } : null,
    recipient: recipientCore(body.recipient),
    contract: contractCore(body.contract),
    documents: body.documents.map((d) => ({
      key: d.key,
      sectionDocumentId: d.sectionDocumentId,
      operator: d.operator,
      number: d.number,
      date: d.date,
      correctionNumber: d.correctionNumber,
      supplierInn: d.supplier.inn,
      printedTotals: d.printedTotals,
      recipient: recipientCore(d.recipient),
      purpose: d.purpose,
      contract: contractCore(d.contract),
      fileSha256: d.file.sha256,
      linesIn: d.linesIn?.id ?? null,
      // Счёт-фактура — только в хеше снимка: у реестра шапка XML читается лишь
      // полной сборкой ②; в снимках до 09.12.2026 блока нет (undefined — хеш прежний).
      invoice: withExportLines && d.invoice ? invoiceCore(d.invoice) : undefined,
      // Состояние и ревизия категоризации — только у документа «в работе». Строк реестра в
      // отпечатке нет, поэтому его меняет именно ревизия: «Повторить» после сбоя — другой отпечаток.
      categorization: d.categorization
        ? { state: d.categorization.state, revision: d.categorization.revision }
        : undefined,
      lines: withExportLines || !d.key.startsWith('edo:') ? d.lines.map(lineCore) : null,
    })),
  };
}

/**
 * Классификация полей тела версии 3 — страховка от забытого поля (как CORE_PATHS / EXCLUDED_PATHS у
 * версии 2). Каждый листовой путь тела (и ответа 1С версии 3) стоит ровно в одном списке: в ядре
 * (`core()` — его меняют хеш снимка и отпечаток), в `V3_HASH_ONLY_PATHS` (только хеш снимка: у
 * отпечатка этих полей нет) или в `V3_EXCLUDED_PATHS` с причиной. Тест
 * `test/dispatcher-v3-classification.test.ts` не только сверяет списки с образцом тела, но и
 * меняет каждое поле и проверяет, что `core()` ведёт себя так, как сказано здесь. Новое поле без
 * решения роняет тест.
 */
export const V3_CORE_PATHS: readonly string[] = [
  'bodyVersion',
  'id',
  'status',
  'confirmedAt',
  'arrivedAt',
  'vehiclePlate',
  'site.code',
  'site.fotSiteId',
  'purpose',
  'supplier.inn',
  'supplier.kpp',
  'recipient.kind',
  'recipient.inn',
  'recipient.kpp',
  'recipient.molId',
  'contract.onecId',
  'contract.number',
  'contract.date',
  'documents[].key',
  'documents[].sectionDocumentId',
  'documents[].operator',
  'documents[].number',
  'documents[].date',
  'documents[].correctionNumber',
  'documents[].supplier.inn',
  'documents[].printedTotals.totalSum',
  'documents[].printedTotals.vatSum',
  'documents[].recipient.kind',
  'documents[].recipient.inn',
  'documents[].recipient.kpp',
  'documents[].recipient.molId',
  'documents[].purpose',
  'documents[].contract.onecId',
  'documents[].contract.number',
  'documents[].contract.date',
  'documents[].file.sha256',
  'documents[].linesIn.id',
  // Автокатегоризация (Э3): только у документа «в работе», у старого полей нет.
  'documents[].categorization.state',
  'documents[].categorization.revision',
  'documents[].lines[].lineNo',
  'documents[].lines[].name',
  'documents[].lines[].unit',
  'documents[].lines[].okei',
  'documents[].lines[].qty',
  'documents[].lines[].price',
  'documents[].lines[].vatRate',
  'documents[].lines[].vatSum',
  'documents[].lines[].sumExVat',
  'documents[].lines[].sumWithVat',
  'documents[].lines[].itemKind',
  'documents[].lines[].category.code',
  'documents[].lines[].subcategory.code',
  'documents[].lines[].categoryStatus',
];

const V3_INVOICE =
  'счёт-фактура УПД (0171): шапка XML реестра читается только полной сборкой ② — в хеше снимка, в отпечатке нет';

/**
 * Поля тела вне отпечатка, но в хеше снимка: `core(body, true)` кладёт `documents[].invoice` только
 * при полной сборке (`withExportLines`), `core(body, false)` — нет. Меняются только вместе с
 * повторной ②, а не сами делают её устаревшей (в снимках до 09.12.2026 блока нет — хеш прежний).
 */
export const V3_HASH_ONLY_PATHS: Readonly<Record<string, string>> = {
  'documents[].invoice.status': V3_INVOICE,
  'documents[].invoice.function': V3_INVOICE,
  'documents[].invoice.number': V3_INVOICE,
  'documents[].invoice.date': V3_INVOICE,
  'documents[].invoice.correction.number': V3_INVOICE,
  'documents[].invoice.correction.date': V3_INVOICE,
  'documents[].invoice.seller.inn': V3_INVOICE,
  'documents[].invoice.seller.kpp': V3_INVOICE,
  'documents[].invoice.totalSum': V3_INVOICE,
  'documents[].invoice.vatSum': V3_INVOICE,
};

const V3_NAME = 'название из справочника: переименование не должно делать ② устаревшей';
const V3_DERIVED = 'производное от полей ядра';
const V3_LIVE = 'живое состояние выдачи, не содержимое приёмки';
const V3_ALWAYS_NULL = 'в УПД для 1С всегда null (заполняет 1С), поэтому в ядре не нужно';

/** Поля тела и ответа версии 3 вне ядра — с причиной. */
export const V3_EXCLUDED_PATHS: Readonly<Record<string, string>> = {
  displayId: 'номер приёмки, производное от её id (id в ядре)',
  'site.name': V3_NAME,
  purposeLabel: V3_DERIVED,
  'supplier.name': V3_NAME,
  'recipient.name': V3_NAME,
  'contract.counterpartyOnecId': 'контрагент определяется договором (onecId договора уже в ядре)',
  'contract.name': V3_NAME,
  'documents[].matchId': 'id привязки меняется при перепривязке той же УПД',
  'documents[].supplier.kpp':
    'КПП поставщика УПД — копия invoice.seller.kpp (в хеше снимка); поставщика задаёт ИНН',
  'documents[].invoice.isInvoice': V3_DERIVED,
  'documents[].supplier.name': V3_NAME,
  'documents[].recipient.name': V3_NAME,
  'documents[].purposeLabel': V3_DERIVED,
  'documents[].contract.counterpartyOnecId':
    'контрагент определяется договором (onecId договора уже в ядре)',
  'documents[].contract.name': V3_NAME,
  'documents[].file.kind': 'определяется оператором и ключом документа (оба в ядре)',
  'documents[].file.sizeBytes': 'размер файла определяется его sha256 (уже в ядре)',
  'documents[].file.path': 'адрес файла, подставляется при выдаче',
  'documents[].linesIn.displayId': 'номер приёмки-владельца, производное от её id (в ядре)',
  'documents[].lines[].material': V3_ALWAYS_NULL,
  'documents[].lines[].qtyPlanned': V3_DERIVED,
  'documents[].lines[].qtyActual': 'факт приёмки в 1С не передаётся (всегда null)',
  'documents[].lines[].priceWithVat': V3_DERIVED,
  'documents[].lines[].vatRateKind': V3_DERIVED,
  'documents[].lines[].inventoryNumber': V3_ALWAYS_NULL,
  'documents[].lines[].serialNumber': V3_ALWAYS_NULL,
  'documents[].lines[].warnings': V3_DERIVED,
  'documents[].lines[].category.name': V3_NAME,
  'documents[].lines[].subcategory.name': V3_NAME,
  'documents[].totals.linesTotal': V3_DERIVED,
  'documents[].totals.linesWithSum': V3_DERIVED,
  'documents[].totals.linesWithVat': V3_DERIVED,
  'documents[].totals.linesComplete': V3_DERIVED,
  'documents[].totals.sumExVat': V3_DERIVED,
  'documents[].totals.vatSum': V3_DERIVED,
  'documents[].totals.sumWithVat': V3_DERIVED,
  'documents[].totals.complete': V3_DERIVED,
  'totals.linesTotal': V3_DERIVED,
  'totals.linesWithSum': V3_DERIVED,
  'totals.linesWithVat': V3_DERIVED,
  'totals.linesComplete': V3_DERIVED,
  'totals.sumExVat': V3_DERIVED,
  'totals.vatSum': V3_DERIVED,
  'totals.sumWithVat': V3_DERIVED,
  'totals.complete': V3_DERIVED,
  // Ответ 1С версии 3 сверх тела (readDeliveriesV3).
  snapshotAt: 'момент чтения, меняется при каждом запросе',
  'deletion.pendingSince': 'удаление ведёт очередь (причина deleted), а не хеш',
  operation: V3_LIVE,
  'dispatcher.updPresentAt': V3_LIVE,
  'dispatcher.verifiedAt': V3_LIVE,
  'dispatcher.verifiedBy': V3_LIVE,
  'dispatcher.stale': V3_LIVE,
  contentHash: V3_LIVE,
  hashVersion: V3_LIVE,
  'export.state': V3_LIVE,
  'export.exportedAt': V3_LIVE,
  'export.exportedHash': V3_LIVE,
  'export.queueReason': V3_LIVE,
  'export.lastError': V3_LIVE,
  'export.lastErrorAt': V3_LIVE,
};

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Отпечаток проверки: одинаков у снимка и у тела без строк реестра. */
export function verificationFingerprint(body: VerifiedBody): string {
  return `f1:${sha256(canonicalJson(core(body, false)))}`;
}

/**
 * Хеш снимка — то, что 1С подтверждает ack (contentHash версии 3). Формат —
 * как у версии 2: 64 hex (ack проверяет /^[0-9a-f]{64}$/), версия — внутри.
 */
export function snapshotHash(body: VerifiedBody): string {
  return sha256(`matcheck-onec-v3\n${canonicalJson(core(body, true))}`);
}
