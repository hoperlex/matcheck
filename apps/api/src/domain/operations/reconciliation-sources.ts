/**
 * Источники сверки строк УПД приёмки — ответ
 * `GET /api/v1/deliveries/:id/reconciliation-sources`.
 *
 * Здесь только ИСТОЧНИКИ: распознанный документ, второе чтение того же УПД с
 * фото, более полная загрузка того же УПД и УПД из ЭДО. Выводы считает чистая
 * `reconcileDocument` (contracts/delivery-reconciliation.ts) в браузере — по
 * текущей форме, с несохранёнными правками. Посчитанные здесь выводы висели бы
 * рядом с новыми числами как устаревшие.
 *
 * Каждое правило выбора — повтор существующего, а не новое:
 *   - фото к документу — `pickLinkedDocument` (окно распознавания фото);
 *   - пара «документ ↔ УПД ЭДО» — блок документа, иначе `computeEdoSummary`
 *     (шапка, список и Excel приёмки);
 *   - строки ЭДО — `readExportItems`/`readImportedItems` (блок материалов
 *     карточки и PDF), с тем же пределом времени;
 *   - факт других приёмок общей УПД — область связи, как в `sharedEdoFacts`.
 *
 * Ничего не пишет.
 */
import { and, asc, eq, inArray, isNull, ne, sql as drSql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { FastifyBaseLogger } from 'fastify';
import type {
  PhotoRecognitionItem,
  ReconDocRow,
  ReconDocumentSources,
  ReconEdoRow,
  ReconFactRow,
  ReconPhotoRow,
  ReconciliationSources,
} from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import {
  deliveryItems,
  deliveryPhotos,
  deliverySources,
  edoExportDocuments,
  photoRecognizedItems,
  sourceDocumentItems,
  sourceDocuments,
  suppliers,
} from '../../db/schema.js';
import { edoDocGroup } from '../edo/export-twins.js';
import {
  readExportItems,
  readImportedItems,
  type LinkedEdoItemsResult,
} from '../edo/linked-edo-items.js';
import { pickLinkedDocument, type LinkedDocumentCandidate } from '../photos/linked-document.js';
import { normalizeInn } from '../sourceDocuments/resolve-contractor.js';
import {
  computeEdoSummary,
  docNumberPairKey,
  type EdoSummaryInput,
} from './edo-effective-totals.js';
import { validInns } from './edo-match.js';
import { loadEdoSummaryInputs, loadScanDocumentInputs } from './edo-summary-load.js';
import { docSetKey, loadDocumentCompositions } from '../expenses/composition.js';

// ─── Идентичность пары «документ ↔ УПД ЭДО» ─────────────────────────────────

export type EdoIdentityInput = {
  /** Распознанный документ приёмки. Даты — YYYY-MM-DD. */
  document: { docNumber: string | null; docDate: string | null; supplierInn: string | null };
  /** УПД из ЭДО: ИНН продавца — из реестра (`supplier_inn` и `seller_inns`) или карточки. */
  edo: {
    docNumber: string | null;
    docDate: string | null;
    sellerInns: readonly (string | null | undefined)[];
  };
  /** Пара привязана человеком к блоку этого документа (`section_document_id`). */
  linkedToSection: boolean;
};

export type EdoIdentity = { identity: 'confirmed' | 'unconfirmed'; reasons: string[] };

/** «2031-10-23» → «23.10.2031»; не дата — как есть. */
function ruDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : iso;
}

/**
 * Та ли это УПД. Без подтверждённой идентичности `reconcileDocument` выводов
 * из ЭДО не делает: строки чужой УПД дали бы уверенные «недовоз» и «лишнее».
 *
 * confirmed:
 *   - полный номер (`docNumberPairKey` — тот же ключ, по которому шапка
 *     приёмки сводит пару) И дата И ИНН продавца ЭДО равен проверенному ИНН
 *     поставщика документа;
 *   - ЛИБО пара привязана человеком к блоку документа и полный номер совпал:
 *     дату и ИНН человек видел, когда выбирал блок.
 * Иначе unconfirmed, в `reasons` — что именно не сошлось, словами для
 * менеджера; порядок «документ / ЭДО».
 */
export function edoPairIdentity(input: EdoIdentityInput): EdoIdentity {
  const { document: doc, edo } = input;
  const reasons: string[] = [];

  const docKey = docNumberPairKey(doc.docNumber);
  const edoKey = docNumberPairKey(edo.docNumber);
  const numberOk = docKey !== null && docKey === edoKey;
  if (!numberOk) {
    if (docKey === null) reasons.push('номер документа не прочитан');
    else if (edoKey === null) reasons.push('в ЭДО нет номера');
    else reasons.push(`номер другой: ${doc.docNumber!.trim()} / ${edo.docNumber!.trim()}`);
  }

  const dateOk = doc.docDate !== null && doc.docDate === edo.docDate;
  if (!dateOk) {
    if (doc.docDate === null) reasons.push('дата документа не прочитана');
    else if (edo.docDate === null) reasons.push('в ЭДО нет даты');
    else reasons.push(`дата другая: ${ruDate(doc.docDate)} / ${ruDate(edo.docDate)}`);
  }

  const docInn = normalizeInn(doc.supplierInn);
  const sellerInns = validInns(edo.sellerInns).inns;
  const innOk = docInn !== null && sellerInns.includes(docInn);
  if (!innOk) {
    if (docInn === null) reasons.push('ИНН поставщика документа не проверен');
    else if (sellerInns.length === 0) reasons.push('в ЭДО нет проверенного ИНН продавца');
    else reasons.push(`продавец другой: ИНН ${docInn} / ${sellerInns.join(', ')}`);
  }

  const confirmed = (numberOk && dateOk && innOk) || (input.linkedToSection && numberOk);
  return confirmed ? { identity: 'confirmed', reasons: [] } : { identity: 'unconfirmed', reasons };
}

/**
 * Проверенный ИНН поставщика документа: прочитанный с документа, иначе ИНН
 * справочника поставщиков. Каждый проверяется отдельно — битый прочитанный
 * (КПП вместо ИНН, переставленные цифры) не перекрывает верный справочный.
 */
export function verifiedSupplierInn(
  innRaw: string | null | undefined,
  directoryInn: string | null | undefined,
): string | null {
  return normalizeInn(innRaw) ?? normalizeInn(directoryInn);
}

const MSK_STAMP = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow',
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/**
 * «24.11 09:14, Счёт.pdf» — время загрузки по Москве и имя файла. Слово
 * «из загрузки» добавляет портал («из загрузки 24.11 09:14, Счёт.pdf»).
 */
export function fullerLabel(uploadedAt: Date, filename: string | null): string {
  const parts = Object.fromEntries(
    MSK_STAMP.formatToParts(uploadedAt).map((p) => [p.type, p.value]),
  );
  const stamp = `${parts.day}.${parts.month} ${parts.hour}:${parts.minute}`;
  const name = filename?.trim();
  return name ? `${stamp}, ${name}` : stamp;
}

// ─── Загрузка ───────────────────────────────────────────────────────────────

/** Виды документов, у которых есть что сверять построчно. */
const RECON_KINDS = ['upd', 'transport_waybill'] as const;
/** Статусы загрузки, годной в «более полную»: разобрана целиком. */
const FULLER_STATUSES = ['parsed', 'needs_resolution'] as const;

function num(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function intOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null;
}

function uuidArray(values: readonly string[]): SQL {
  return values.length
    ? drSql`ARRAY[${drSql.join(
        values.map((v) => drSql`${v}`),
        drSql`, `,
      )}]::uuid[]`
    : drSql`ARRAY[]::uuid[]`;
}

/** Документ строки — то, что нужно, чтобы решить, видит ли его пользователь. */
export type FullerVisibilityInput = {
  siteId: string | null;
  contractorId: string | null;
  recipientSource: string | null;
  isTechnical: boolean;
};

export type ReconciliationSourcesArgs = {
  deliveryId: string;
  /** Статус приёмки `confirmed_mol`. */
  confirmed: boolean;
  /** Право чтения ЭДО (возможность `operations.edit.link_source`). */
  edoAllowed: boolean;
  /**
   * Видит ли пользователь документ «более полной загрузки» — она может лежать
   * на другом объекте или у другого подрядчика. Правило — `sourceDocumentVisible`.
   */
  fullerVisible: (doc: FullerVisibilityInput) => Promise<boolean>;
  log: FastifyBaseLogger;
};

type DocHead = {
  id: string;
  kind: string;
  docNumber: string | null;
  docDate: string | null;
  supplierInn: string | null;
};

export async function loadReconciliationSources(
  db: Db,
  args: ReconciliationSourcesArgs,
): Promise<ReconciliationSources> {
  const { deliveryId } = args;
  const directory = alias(suppliers, 'recon_directory');

  const heads = await db
    .select({
      id: sourceDocuments.id,
      kind: sourceDocuments.kind,
      docNumber: sourceDocuments.docNumber,
      docDate: drSql<string | null>`to_char(${sourceDocuments.docDate}, 'YYYY-MM-DD')`,
      supplierInnRaw: sourceDocuments.supplierInnRaw,
      directoryInn: directory.inn,
    })
    .from(deliverySources)
    .innerJoin(sourceDocuments, eq(sourceDocuments.id, deliverySources.sourceDocumentId))
    .leftJoin(directory, eq(directory.id, sourceDocuments.supplierDirectoryId))
    .where(
      and(
        eq(deliverySources.deliveryId, deliveryId),
        eq(sourceDocuments.isTechnical, false),
        inArray(sourceDocuments.kind, [...RECON_KINDS]),
      ),
    )
    .orderBy(asc(sourceDocuments.createdAt), asc(sourceDocuments.id));

  const rowsByDoc = await loadDocRows(
    db,
    heads.map((h) => h.id),
  );
  // Накладная без строк сверять нечего; УПД без строк остаётся — «документ
  // потерял строки» сверка как раз и показывает.
  const docs: DocHead[] = heads
    .filter((h) => h.kind === 'upd' || (rowsByDoc.get(h.id)?.length ?? 0) > 0)
    .map((h) => ({
      id: h.id,
      kind: h.kind,
      docNumber: h.docNumber,
      docDate: h.docDate,
      supplierInn: verifiedSupplierInn(h.supplierInnRaw, h.directoryInn),
    }));

  const photos = await loadDocumentPhotos(db, deliveryId, docs, rowsByDoc);
  const edoByDoc = args.edoAllowed ? await loadEdoSources(db, args.log, deliveryId, docs) : null;

  const documents: ReconDocumentSources[] = [];
  for (const doc of docs) {
    const rows = rowsByDoc.get(doc.id) ?? [];
    const photo = photos.get(doc.id);
    const fuller = await findFuller(db, deliveryId, doc, rows.length, args.fullerVisible);
    const item: ReconDocumentSources = {
      documentId: doc.id,
      docNumber: doc.docNumber,
      rows,
      photos: photo?.shots ?? [],
      photoByNumber: photo?.byNumber ?? false,
      fuller,
    };
    // Без права поле отсутствует вовсе: null значил бы «ЭДО не привязан».
    if (edoByDoc) item.edo = edoByDoc.get(doc.id) ?? null;
    documents.push(item);
  }

  return { edoAllowed: args.edoAllowed, confirmed: args.confirmed, documents };
}

async function loadDocRows(
  db: Db,
  documentIds: readonly string[],
): Promise<Map<string, ReconDocRow[]>> {
  const byDoc = new Map<string, ReconDocRow[]>();
  if (documentIds.length === 0) return byDoc;
  const rows = await db
    .select({
      id: sourceDocumentItems.id,
      sourceDocumentId: sourceDocumentItems.sourceDocumentId,
      rowNo: sourceDocumentItems.rowNo,
      nameRaw: sourceDocumentItems.nameRaw,
      qty: sourceDocumentItems.qty,
      unit: sourceDocumentItems.unit,
      price: sourceDocumentItems.price,
      sum: sourceDocumentItems.sum,
    })
    .from(sourceDocumentItems)
    .where(inArray(sourceDocumentItems.sourceDocumentId, [...documentIds]))
    .orderBy(asc(sourceDocumentItems.lineNo), asc(sourceDocumentItems.id));
  for (const row of rows) {
    const list = byDoc.get(row.sourceDocumentId) ?? [];
    list.push({
      id: row.id,
      rowNo: row.rowNo,
      nameRaw: row.nameRaw,
      qty: num(row.qty),
      unit: row.unit || null,
      price: num(row.price),
      sum: num(row.sum),
    });
    byDoc.set(row.sourceDocumentId, list);
  }
  return byDoc;
}

// ─── Фото ───────────────────────────────────────────────────────────────────

/** Строка фото из jsonb — то, что сверке нужно; мусорные элементы отбрасываются. */
function photoItems(raw: unknown): PhotoRecognitionItem[] {
  if (!Array.isArray(raw)) return [];
  const out: PhotoRecognitionItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.nameRaw !== 'string') continue;
    out.push({
      nameRaw: e.nameRaw,
      qty: typeof e.qty === 'number' || typeof e.qty === 'string' ? num(e.qty) : null,
      unit: typeof e.unit === 'string' && e.unit ? e.unit : null,
      rowNo: intOrNull(e.rowNo),
    });
  }
  return out;
}

function toPhotoRow(item: PhotoRecognitionItem): ReconPhotoRow {
  return {
    rowNo: intOrNull(item.rowNo),
    nameRaw: item.nameRaw,
    qty: num(item.qty ?? null),
    unit: item.unit ?? null,
  };
}

/**
 * Распознавания фото приёмки (только `upd_vision`, без ошибки) — к документам
 * тем же выбором, что окно распознавания фото (`pickLinkedDocument`).
 *
 * Кандидаты — УПД этого ответа со строками. Окно фото берёт только `parsed`;
 * здесь и `needs_resolution`: у такой УПД строки разобраны, не определён
 * поставщик, и сверять её с фото так же нужно. Больше кандидатов — только
 * больше неоднозначности, а неоднозначное фото не попадает никуда.
 *
 * `byNumber` — все снимки документа опознаны по номеру: только тогда
 * сопоставлению строк можно доверять номер позиции.
 */
async function loadDocumentPhotos(
  db: Db,
  deliveryId: string,
  docs: readonly DocHead[],
  rowsByDoc: ReadonlyMap<string, ReconDocRow[]>,
): Promise<Map<string, { shots: ReconPhotoRow[][]; byNumber: boolean }>> {
  const result = new Map<string, { shots: ReconPhotoRow[][]; byNumber: boolean }>();
  const candidates: LinkedDocumentCandidate[] = docs
    .filter((d) => d.kind === 'upd')
    .map((d) => ({
      id: d.id,
      docNumber: d.docNumber,
      items: (rowsByDoc.get(d.id) ?? []).map((r) => ({
        rowNo: r.rowNo,
        nameRaw: r.nameRaw,
        qty: r.qty,
        unit: r.unit,
      })),
    }));
  if (!candidates.some((c) => c.items.length > 0)) return result;

  const recognitions = await db
    .select({ docNumber: photoRecognizedItems.docNumber, items: photoRecognizedItems.items })
    .from(photoRecognizedItems)
    .innerJoin(deliveryPhotos, eq(deliveryPhotos.id, photoRecognizedItems.deliveryPhotoId))
    .where(
      and(
        eq(deliveryPhotos.deliveryId, deliveryId),
        eq(photoRecognizedItems.parser, 'upd_vision'),
        isNull(photoRecognizedItems.errorMessage),
      ),
    )
    .orderBy(asc(deliveryPhotos.takenAt), asc(deliveryPhotos.id));

  for (const rec of recognitions) {
    const items = photoItems(rec.items);
    const linked = pickLinkedDocument(
      { parser: 'upd_vision', docNumber: rec.docNumber, items },
      candidates,
    );
    if (!linked) continue;
    const entry = result.get(linked.id) ?? { shots: [], byNumber: true };
    entry.shots.push(items.map(toPhotoRow));
    entry.byNumber = entry.byNumber && linked.matchedBy === 'number';
    result.set(linked.id, entry);
  }
  return result;
}

// ─── Более полная загрузка ──────────────────────────────────────────────────

/**
 * Другая загрузка того же УПД, не привязанная к этой приёмке: тот же вид,
 * полный номер (`docNumberPairKey`), дата и проверенный ИНН поставщика,
 * разобрана, не служебная, строк строго больше. Из нескольких — с наибольшим
 * числом строк, при равенстве — свежая.
 */
async function findFuller(
  db: Db,
  deliveryId: string,
  doc: DocHead,
  ownRows: number,
  visible: ReconciliationSourcesArgs['fullerVisible'],
): Promise<ReconDocumentSources['fuller']> {
  const key = docNumberPairKey(doc.docNumber);
  if (key === null || doc.docDate === null || doc.supplierInn === null) return null;

  const directory = alias(suppliers, 'fuller_directory');
  const rowsCount = drSql<number>`(
    select count(*)::int from source_document_items i where i.source_document_id = ${sourceDocuments.id}
  )`;
  const candidates = await db
    .select({
      id: sourceDocuments.id,
      docNumber: sourceDocuments.docNumber,
      supplierInnRaw: sourceDocuments.supplierInnRaw,
      directoryInn: directory.inn,
      siteId: sourceDocuments.siteId,
      contractorId: sourceDocuments.contractorId,
      recipientSource: sourceDocuments.recipientSource,
      originalFilename: sourceDocuments.originalFilename,
      createdAt: sourceDocuments.createdAt,
      rowsCount,
    })
    .from(sourceDocuments)
    .leftJoin(directory, eq(directory.id, sourceDocuments.supplierDirectoryId))
    .where(
      and(
        eq(sourceDocuments.kind, doc.kind as (typeof RECON_KINDS)[number]),
        // Диапазон, а не to_char: по doc_date есть индекс.
        drSql`${sourceDocuments.docDate} >= ${doc.docDate}::date`,
        drSql`${sourceDocuments.docDate} < ${doc.docDate}::date + 1`,
        inArray(sourceDocuments.status, [...FULLER_STATUSES]),
        eq(sourceDocuments.isTechnical, false),
        ne(sourceDocuments.id, doc.id),
        drSql`not exists (
          select 1 from delivery_sources ds
           where ds.delivery_id = ${deliveryId} and ds.source_document_id = ${sourceDocuments.id}
        )`,
        drSql`${rowsCount} > ${ownRows}`,
      ),
    );

  const matching = candidates
    .filter(
      (c) =>
        docNumberPairKey(c.docNumber) === key &&
        verifiedSupplierInn(c.supplierInnRaw, c.directoryInn) === doc.supplierInn,
    )
    .sort(
      (a, b) =>
        b.rowsCount - a.rowsCount ||
        b.createdAt.getTime() - a.createdAt.getTime() ||
        a.id.localeCompare(b.id),
    );

  for (const c of matching) {
    if (!(await visible({ ...c, isTechnical: false }))) continue;
    const rows = (await loadDocRows(db, [c.id])).get(c.id) ?? [];
    // Строки могли смениться между запросами (повторный разбор) — правило «строк больше» держим по факту.
    if (rows.length <= ownRows) continue;
    return { documentId: c.id, label: fullerLabel(c.createdAt, c.originalFilename), rows };
  }
  return null;
}

// ─── ЭДО ────────────────────────────────────────────────────────────────────

type EdoSource = NonNullable<ReconDocumentSources['edo']>;

/**
 * УПД из ЭДО для каждого документа: привязанная к его блоку, иначе пара из
 * `computeEdoSummary` (по номеру, затем по итогу и дате). Только единственная:
 * две УПД на один документ сверке не годятся — какую из них считать
 * «правильной», решает человек привязкой к блоку.
 */
async function loadEdoSources(
  db: Db,
  log: FastifyBaseLogger,
  deliveryId: string,
  docs: readonly DocHead[],
): Promise<Map<string, EdoSource | null>> {
  const result = new Map<string, EdoSource | null>();
  const allInputs = (await loadEdoSummaryInputs(db, [deliveryId])).get(deliveryId) ?? [];
  // УПД целиком из доп. услуг («Доставка» отдельной УПД) строк материалов блока не даёт и пару
  // с ним не занимает: убираем её ДО `computeEdoSummary` (пары один к одному) и до выбора эталона
  // блока, иначе при двух УПД блока эталона не было бы. Состав — общая функция (индекс строк и
  // правки диспетчера, без чтения XML): нет индекса — `unknown`, УПД остаётся. Сводка ЭДО карточки
  // и итоги списка этим не меняются (план ред. 3, B1.4).
  const edoInputs = await withoutExpenseOnly(db, allInputs);
  if (edoInputs.length === 0 || docs.length === 0) return result;

  // Документы приёмки для правила — как у карточки: связанные плюс упомянутые
  // в происхождении позиций (иначе пара «по номеру» нашлась бы не та).
  const links = await db
    .select({
      deliveryId: deliverySources.deliveryId,
      sourceDocumentId: deliverySources.sourceDocumentId,
    })
    .from(deliverySources)
    .where(eq(deliverySources.deliveryId, deliveryId));
  const itemDocs = await db
    .selectDistinct({
      deliveryId: deliveryItems.deliveryId,
      sourceDocumentId: deliveryItems.sourceDocumentId,
    })
    .from(deliveryItems)
    .where(eq(deliveryItems.deliveryId, deliveryId));
  const scanDocs = (await loadScanDocumentInputs(db, links, itemDocs)).get(deliveryId) ?? [];
  const summary = computeEdoSummary({ edo: edoInputs, documents: scanDocs, items: [] });
  const inputByMatch = new Map(edoInputs.map((e) => [e.matchId, e]));

  const picks: { doc: DocHead; input: EdoSummaryInput; section: boolean }[] = [];
  for (const doc of docs) {
    const bySection = edoInputs.filter((e) => e.sectionDocumentId === doc.id);
    if (bySection.length === 1) {
      picks.push({ doc, input: bySection[0]!, section: true });
      continue;
    }
    if (bySection.length > 1) {
      result.set(doc.id, null);
      continue;
    }
    const paired = (summary?.documents ?? []).filter((d) => d.pairedSourceDocumentId === doc.id);
    const input = paired.length === 1 ? inputByMatch.get(paired[0]!.matchId) : undefined;
    if (input) picks.push({ doc, input, section: false });
    else result.set(doc.id, null);
  }

  await Promise.all(
    picks.map(async ({ doc, input, section }) => {
      result.set(doc.id, await loadEdoSource(db, log, deliveryId, doc, input, section));
    }),
  );
  return result;
}

/** УПД приёмки без тех, что целиком из доп. услуг (`expenses_only`). */
async function withoutExpenseOnly(
  db: Db,
  inputs: readonly EdoSummaryInput[],
): Promise<EdoSummaryInput[]> {
  if (inputs.length === 0) return [];
  const compositions = await loadDocumentCompositions(db, {
    exportIds: inputs.filter((e) => e.source === 'export').map((e) => e.documentId),
    sourceIds: inputs.filter((e) => e.source === 'import').map((e) => e.documentId),
  });
  return inputs.filter(
    (e) =>
      compositions.get(
        docSetKey(
          e.source === 'export'
            ? { kind: 'export', id: e.documentId }
            : { kind: 'source', id: e.documentId },
        ),
      ) !== 'expenses_only',
  );
}

const UNAVAILABLE = { state: 'unavailable' as const, rows: [] as ReconEdoRow[] };

function edoRows(result: LinkedEdoItemsResult): Pick<EdoSource, 'state' | 'rows'> {
  // incomplete — пустой разбор: сверять по нему нельзя, как и при сбое.
  if (result.state !== 'ready') return UNAVAILABLE;
  return {
    state: 'ready',
    rows: result.items.map((item) => ({
      rowNo: intOrNull(item.lineNo) ?? item.position + 1,
      nameRaw: item.nameRaw,
      qty: num(item.qty),
      unit: item.unit,
      price: num(item.price),
      sum: num(item.sum),
    })),
  };
}

async function loadEdoSource(
  db: Db,
  log: FastifyBaseLogger,
  deliveryId: string,
  doc: DocHead,
  input: EdoSummaryInput,
  section: boolean,
): Promise<EdoSource | null> {
  let header: { docNumber: string | null; docDate: string | null; sellerInns: (string | null)[] };
  let read: () => Promise<LinkedEdoItemsResult>;
  let groupStart: { exportIds?: string[]; sourceIds?: string[] };

  if (input.source === 'export') {
    const [row] = await db
      .select({
        id: edoExportDocuments.id,
        status: edoExportDocuments.status,
        s3Key: edoExportDocuments.s3Key,
        sizeBytes: edoExportDocuments.sizeBytes,
        docNumber: edoExportDocuments.documentNumber,
        docDate: drSql<string | null>`to_char(${edoExportDocuments.documentDate}, 'YYYY-MM-DD')`,
        supplierInn: edoExportDocuments.supplierInn,
        sellerInns: edoExportDocuments.sellerInns,
      })
      .from(edoExportDocuments)
      .where(eq(edoExportDocuments.id, input.documentId))
      .limit(1);
    if (!row) return null;
    header = {
      docNumber: row.docNumber,
      docDate: row.docDate,
      sellerInns: [row.supplierInn, ...row.sellerInns],
    };
    read = () => readExportItems(row, { log });
    groupStart = { exportIds: [row.id] };
  } else {
    const directory = alias(suppliers, 'edo_card_directory');
    const [card] = await db
      .select({
        docNumber: sourceDocuments.docNumber,
        docDate: drSql<string | null>`to_char(${sourceDocuments.docDate}, 'YYYY-MM-DD')`,
        supplierInnRaw: sourceDocuments.supplierInnRaw,
        directoryInn: directory.inn,
        totalSum: sourceDocuments.totalSum,
        vatSum: sourceDocuments.vatSum,
      })
      .from(sourceDocuments)
      .leftJoin(directory, eq(directory.id, sourceDocuments.supplierDirectoryId))
      .where(eq(sourceDocuments.id, input.documentId))
      .limit(1);
    if (!card) return null;
    header = {
      docNumber: card.docNumber,
      docDate: card.docDate,
      sellerInns: [card.supplierInnRaw, card.directoryInn],
    };
    read = () => readImportedItems(db, input.documentId, card);
    groupStart = { sourceIds: [input.documentId] };
  }

  const identity = edoPairIdentity({
    document: { docNumber: doc.docNumber, docDate: doc.docDate, supplierInn: doc.supplierInn },
    edo: header,
    linkedToSection: section,
  });

  let rows: Pick<EdoSource, 'state' | 'rows'>;
  try {
    // Предел времени — внутри readExportItems (EDO_ITEMS_DEADLINE_MS), как у
    // блока материалов карточки.
    rows = edoRows(await read());
  } catch (err) {
    log.warn({ err, matchId: input.matchId }, 'reconciliation: edo items read failed');
    rows = UNAVAILABLE;
  }

  return {
    matchId: input.matchId,
    docNumber: header.docNumber,
    docDate: header.docDate,
    identity: identity.identity,
    identityReasons: identity.reasons,
    ...rows,
    shared: await loadSharedFacts(db, deliveryId, groupStart),
  };
}

/**
 * Факт других приёмок той же УПД ЭДО (любой её копией) — по области связи,
 * как `sharedEdoFacts`: блок документа соседа или вся его приёмка. Соседи,
 * помеченные на удаление, не считаются. В отличие от «Факт по всем» здесь нет
 * предела числа приёмок: усечённый факт дал бы ложное «меньше».
 */
async function loadSharedFacts(
  db: Db,
  deliveryId: string,
  start: { exportIds?: string[]; sourceIds?: string[] },
): Promise<EdoSource['shared']> {
  const group = await edoDocGroup(db, start);
  const exp = uuidArray(group.exportIds);
  const src = uuidArray(group.sourceIds);
  const links = await db.execute<{ delivery_id: string; scope_doc: string | null }>(drSql`
    with links as (
      select dem.delivery_id, dem.section_document_id as scope_doc
        from delivery_edo_matches dem
       where dem.export_document_id = any(${exp}) or dem.source_document_id = any(${src})
      union
      select ds.delivery_id, ds.source_document_id
        from delivery_sources ds where ds.source_document_id = any(${src})
    )
    select distinct on (d.id) d.id as delivery_id, l.scope_doc
      from links l join deliveries d on d.id = l.delivery_id
     where d.id <> ${deliveryId} and d.pending_deletion_at is null
     order by d.id, l.scope_doc nulls last`);
  if (links.length === 0) return null;

  const scopeByDelivery = new Map(links.map((l) => [l.delivery_id, l.scope_doc]));
  const items = await db
    .select({
      id: deliveryItems.id,
      deliveryId: deliveryItems.deliveryId,
      sourceDocumentId: deliveryItems.sourceDocumentId,
      sourceDocumentItemId: deliveryItems.sourceDocumentItemId,
      nameRaw: deliveryItems.nameRaw,
      qtyActual: deliveryItems.qtyActual,
      unit: deliveryItems.unit,
    })
    .from(deliveryItems)
    .where(inArray(deliveryItems.deliveryId, [...scopeByDelivery.keys()]))
    .orderBy(asc(deliveryItems.deliveryId), asc(deliveryItems.lineNo), asc(deliveryItems.id));

  const factRows: ReconFactRow[] = items
    .filter((item) => {
      const scope = scopeByDelivery.get(item.deliveryId) ?? null;
      return scope === null || item.sourceDocumentId === scope;
    })
    .map((item) => ({
      key: item.id,
      sourceDocumentId: item.sourceDocumentId,
      sourceDocumentItemId: item.sourceDocumentItemId,
      nameRaw: item.nameRaw,
      qtyActual: num(item.qtyActual),
      unit: item.unit || null,
    }));
  return { deliveries: links.length, factRows };
}
