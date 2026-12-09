import { createHash, randomUUID } from 'node:crypto';
import { siteInScope, siteScopeCondition, siteScopeOf } from '../lib/site-scope.js';
import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { and, desc, eq, inArray, isNull, or, sql as drSql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { asZod } from '../lib/fastify.js';
import { classificationForRead } from '../domain/sorting/service.js';
import {
  LlmCallListResponseSchema,
  ManualUpdUploadRequestSchema,
  ManualUpdUploadResponseSchema,
  SourceDocumentBulkDeleteRequestSchema,
  SourceDocumentBulkDeleteResponseSchema,
  SourceDocumentDirectionUpdateSchema,
  SourceDocumentListResponseSchema,
  SourceDocumentDetailSchema,
  SourceDocumentFileResponseSchema,
  SourceDocumentPagesResponseSchema,
  UpdAcknowledgeMismatchRequestSchema,
  UpdDuplicateConflictSchema,
  UpdPdfQueueRequestSchema,
  UpdPdfQueueResponseSchema,
  UpdResolveDuplicateRequestSchema,
  SourceDuplicateInfoSchema,
  type SourceDuplicateInfo,
  type SourceDuplicateTrail,
  SourceReparseResponseSchema,
  SourceRecoverResponseSchema,
  type SourceWorkHealth,
  UploadDocumentsResponseSchema,
  ImportResultSchema,
  ExtraOnlyBundleListResponseSchema,
  ErrorResponseSchema,
  CalendarDateSchema,
  getDocumentDisplayStatus,
  getDocumentDisplayStatusLabel,
  isActionableStub,
  SortingReadQuerySchema,
} from '@matcheck/contracts';
import {
  counterparties,
  customerCounterparties,
  deliveries,
  entityDeletions,
  ingestEvents,
  llmCalls,
  materials,
  responsiblePersons,
  sites,
  sourceBundles,
  sourceDocuments,
  sourceDocumentItems,
  sourceDocumentAttachments,
  bundleImportItems,
  bundleSegments,
  suppliers,
  users,
} from '../db/schema.js';
import { parseUpdXml } from '../domain/edo/upd.parser.js';
import { vatFieldsOf } from '../domain/edo/vat-fields.js';
import { mergePersistentUpdWarnings, validateUpdTotals } from '../domain/edo/upd-validation.js';
import { withSupplierInnWarning } from '../domain/sourceDocuments/supplier-inn-check.js';
import { withPartyRolesWarning } from '../domain/sourceDocuments/party-roles.js';
import { carryItemKinds } from '../domain/sourceDocuments/item-kind-carry.js';
import { deriveUpdParseOutcome, expectedItemsCountOf } from '../domain/edo/upd-outcome.js';
import {
  partyCanonicalDisplayOn,
  partyDisplayNameSql,
  partyMatchFields,
} from '../domain/directories/party-display.js';
import { canonicalCounterpartyId, canonicalParty } from '../domain/directories/party-canonical.js';
import type { PartyCanonicalTrace } from '../db/schema.js';
import { loadPartyDirectoryIndex } from '../domain/directories/party-canonical-load.js';
import { presign, putObject } from '../domain/storage/s3.signer.js';
import { discardBody, fetchPresignedForStream } from '../domain/storage/s3.retry.js';
import { buildS3Key } from '../domain/storage/s3.path.js';
import { publishEvent } from './events.js';
import { matchOrCreateSupplier } from '../domain/sourceDocuments/supplierMatcher.js';
import {
  collectUploadParts,
  uploadLimitMessage,
} from '../domain/sourceDocuments/collect-upload.js';
import { ingestDocumentsBundle } from '../domain/sourceDocuments/ingest-bundle.js';
import {
  bumpGroupRevision,
  documentGroupIdSql,
  documentGroupRevisionSql,
  machineHeadOfRootSql,
  portalDocumentGroupIdSql,
  portalDocumentGroupSizeSql,
} from '../domain/sourceDocuments/document-group.js';
import {
  recordSiteTransfer,
  recordVisibilityTransitions,
} from '../domain/sourceDocuments/visibility-events.js';
import {
  isBundleScopeUniqueViolation,
  transferSite,
  type SiteTransfer,
  type SiteTransferConflict,
} from '../domain/sourceDocuments/site-transfer.js';
import {
  machineDocumentIdsOf,
  machineSummaries,
  type MachineSummary,
} from '../domain/sourceDocuments/machine-summary.js';
import {
  lockMachine,
  lockMachineHead,
  lockMachinesOrdered,
  resyncMachineBundleKeys,
  type MachineHeadLock,
} from '../domain/sourceDocuments/machine-lock.js';
import {
  KEEP_REASON_MESSAGES,
  countDocumentReferences,
  duplicateExistingIdOf,
  duplicateKeepVerdict,
  outcomeFromSavedParse,
  isAcceptedForTablet,
  loadDocumentOperations,
  replaceVerdict,
  type DuplicateResolutionTrace,
} from '../domain/sourceDocuments/duplicate-keep.js';
import {
  transferExpectedDate,
  type ExpectedDateTransfer,
} from '../domain/sourceDocuments/expected-date-transfer.js';
import { loadEnv } from '../lib/env.js';
import { fromSupplierPortalSql } from '../domain/sourceDocuments/public-origin.js';
import {
  manualRecipientSource,
  normalizeInn,
} from '../domain/sourceDocuments/resolve-contractor.js';
import { findOrCreateCounterparty as findOrCreatePartyCounterparty } from '../domain/edo/counterparty.js';
import {
  assemblyServedRowSql,
  selectExtraFiles,
  selectRegistryRows,
  type RegistryRow,
} from '../domain/sourceDocuments/bundle-import-registry.js';
import { closeRegistryRowsForDeletedDocument } from '../domain/sourceDocuments/stub-documents.js';
import {
  REPARSE_BLOCK_MESSAGES,
  isBlocked,
  resolveReparsePlan,
  type ReparsePlanKind,
} from '../domain/sourceDocuments/reparse-plan.js';
import {
  bundleDispatchKeyOf,
  dispatchKeyOf,
  documentSecondPassKeyOf,
  enqueueJob,
} from '../domain/jobs/job-outbox.js';
import { inspectWorkHealth } from '../domain/jobs/job-health.js';
import { recoverDocumentAttempt } from '../domain/jobs/recognition-recovery.js';
import { UPD_PARSE_QUEUE } from '../plugins/queue.js';
import type { Db } from '../db/client.js';
import { sourceDocumentVisible } from '../lib/contractor-scope.js';
import { buildSourceDocumentFilters } from '../domain/sourceDocuments/list-filters.js';
import { pageOfGroupedRows } from '../domain/sourceDocuments/group-paging.js';
import {
  SOURCE_DOCUMENT_SORT_FIELDS,
  buildSourceDocumentOrderBy,
  type SortAliasColumns,
} from '../domain/sourceDocuments/list-order.js';
import { parseUuidCsv } from '../lib/uuid-csv.js';
import { imageMimeOfKey } from '../lib/image-kind.js';

const KIND_VALUES = ['upd', 'request', 'transport_waybill', 'os2_transfer'] as const;
type KindValue = (typeof KIND_VALUES)[number];

// kind принимает либо одно значение, либо CSV-список значений
// (например kind=upd,transport_waybill) — нужно для «Ожидаемые» в
// КПП/Отгрузках, где должны попадать и УПД, и ТН одновременно.
const KindFilterSchema = z
  .string()
  .transform((s, ctx) => {
    const parts = s
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
    if (parts.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'empty kind' });
      return z.NEVER;
    }
    for (const p of parts) {
      if (!(KIND_VALUES as readonly string[]).includes(p)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `unknown kind: ${p}` });
        return z.NEVER;
      }
    }
    return parts as KindValue[];
  })
  .optional();

// Поля серверной сортировки и выражения порядка живут в domain/list-order.ts:
// список и выгрузка обязаны сортировать одинаково.
const SORT_FIELDS = SOURCE_DOCUMENT_SORT_FIELDS;

const ListQuerySchema = z.object({
  kind: KindFilterSchema,
  direction: z.enum(['inbound', 'outbound']).optional(),
  q: z.string().trim().min(1).max(200).optional(),
  unaccepted: z.coerce.boolean().optional(),
  // Волна 1C — серверные фильтры/сортировка под будущую серверную пагинацию
  // Inbox. ВСЕ опциональные: при отсутствии параметров поведение эндпоинта
  // (фильтры/сортировка/offset/total) не меняется. Текущий Inbox их не шлёт.
  contractorIds: z.string().optional(),
  supplierIds: z.string().optional(),
  siteIds: z.string().optional(),
  // Строго календарная дата: голая строка уходила в `::date` и роняла запрос
  // пятисоткой вместо внятного 400. CalendarDateSchema ловит и формат, и
  // несуществующее число вроде 2026-02-30.
  docDateFrom: CalendarDateSchema.optional(),
  docDateTo: CalendarDateSchema.optional(),
  expectedDateFrom: CalendarDateSchema.optional(),
  expectedDateTo: CalendarDateSchema.optional(),
  sort: z.enum(SORT_FIELDS).optional(),
  order: z.enum(['asc', 'desc']).optional(),
  // Очередь ручной проверки: документы, где арифметика сошлась, но числа
  // выглядят подставленными (validation.warnings). Фильтр серверный, иначе
  // страница показывала бы «5 из 50», а не пятерых из всего потока.
  needsAttention: z.coerce.boolean().optional(),
  // Документы, где разбор нашёл расхождение в арифметике УПД. Дип-линк из
  // плашки «Требует внимания» ведёт именно сюда.
  mismatch: z.coerce.boolean().optional(),
  limit: z.coerce.number().int().positive().max(2000).default(50),
  offset: z.coerce.number().int().nonnegative().default(0),
});

async function findOrCreateMaterial(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app: any,
  { name, unit }: { name: string; unit?: string | null },
): Promise<string> {
  const trimmed = name.trim();
  if (!trimmed) throw new Error('material name is empty');
  const existing = await app.db
    .select({ id: materials.id })
    .from(materials)
    .where(drSql`lower(${materials.name}) = lower(${trimmed})`)
    .limit(1);
  if (existing[0]) return existing[0].id;
  const [created] = await app.db
    .insert(materials)
    .values({ name: trimmed, unit: unit && unit.trim() ? unit.trim() : 'шт' })
    .returning({ id: materials.id });
  if (!created) throw new Error('Failed to create material');
  return created.id;
}

// Поддерживаемые форматы для /upload-upd-pdf endpoint.
//   pdf  — электронный PDF, парсится через pdf-parse + LLM;
//   xlsx — Excel, парсится локально регулярками;
//   jpg/png/webp — фото или скан, парсится через vision-LLM (Gemini);
// PDF-сканы без текстового слоя автоматически переключаются на vision-LLM
// в worker.ts (см. PdfNoTextError → parseUpdVision fallback).
//
// Хранение в БД использует один origin='manual_pdf' независимо от формата
// — enum намеренно не расширяем, чтобы не делать миграцию ради метаданных.
// Контракт SourceDocumentSchema тоже не трогаем — мобила и веб-портал
// продолжают видеть source_documents без новых полей.
type UpdFileFormat = {
  ext: 'pdf' | 'xlsx' | 'xls' | 'jpg' | 'png' | 'webp';
  mimeType: string;
};

/**
 * MIME по имени файла — для вложений, у которых он не сохранён в БД.
 *
 * Картинки отдаёт imageMimeOfKey (там же учтены .jfif и .heic — список
 * писался после боевого инцидента с распознаванием), здесь добавлены только
 * документные форматы. Неизвестное расширение — честный octet-stream:
 * угадывать тип по содержимому на этом маршруте нечем, файл стримится.
 */
function mimeByFilename(filename: string): string {
  const image = imageMimeOfKey(filename);
  if (image) return image;
  if (/\.pdf$/i.test(filename)) return 'application/pdf';
  if (/\.xlsx$/i.test(filename)) {
    return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  }
  if (/\.xls$/i.test(filename)) return 'application/vnd.ms-excel';
  return 'application/octet-stream';
}

export function detectUpdFileFormat(mime: string, filename: string): UpdFileFormat | null {
  const m = (mime ?? '').toLowerCase();
  const f = (filename ?? '').toLowerCase();
  if (m.includes('pdf') || f.endsWith('.pdf')) {
    return { ext: 'pdf', mimeType: 'application/pdf' };
  }
  // .xlsx — OOXML (zip-based). Сигнатура: 'PK' (50 4B 03 04).
  // mime: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet
  // или короткое 'spreadsheetml' в варианте от браузеров.
  if (m.includes('spreadsheetml') || f.endsWith('.xlsx')) {
    return {
      ext: 'xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    };
  }
  // .xls — BIFF / OLE2 Compound Document. Сигнатура: D0 CF 11 E0 (LE
  // = 0xe011cfd0), та самая, что ExcelJS отвергает с invalid signature.
  // mime: application/vnd.ms-excel. Обрабатываем отдельно — в worker
  // сначала конвертируется в xlsx-буфер через SheetJS, затем уходит
  // в обычный parseUpdXlsx. Раньше всё валилось сюда же что и xlsx,
  // ExcelJS падал на BIFF-сигнатуре с internal_error.
  if (m === 'application/vnd.ms-excel' || f.endsWith('.xls')) {
    return { ext: 'xls', mimeType: 'application/vnd.ms-excel' };
  }
  if (m === 'image/jpeg' || m === 'image/jpg' || f.endsWith('.jpg') || f.endsWith('.jpeg')) {
    return { ext: 'jpg', mimeType: 'image/jpeg' };
  }
  if (m === 'image/png' || f.endsWith('.png')) {
    return { ext: 'png', mimeType: 'image/png' };
  }
  if (m === 'image/webp' || f.endsWith('.webp')) {
    return { ext: 'webp', mimeType: 'image/webp' };
  }
  return null;
}

async function findOrCreateCounterparty(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app: any,
  party: { inn: string; kpp: string | null; name: string },
  role: 'supplier' | 'customer',
): Promise<string> {
  const existing = await app.db
    .select({ id: counterparties.id })
    .from(counterparties)
    .where(
      and(
        eq(counterparties.inn, party.inn),
        party.kpp ? eq(counterparties.kpp, party.kpp) : drSql`${counterparties.kpp} is null`,
      ),
    )
    .limit(1);
  if (existing[0]) return existing[0].id;
  const [created] = await app.db
    .insert(counterparties)
    .values({
      inn: party.inn,
      kpp: party.kpp,
      name: party.name,
      isSupplier: role === 'supplier',
      isCustomer: role === 'customer',
    })
    .returning({ id: counterparties.id });
  if (!created) throw new Error('Failed to create counterparty');
  return created.id;
}

/**
 * Колонки стороны документа (покупатель, грузополучатель) по ручной правке.
 *
 * Имя пишется в *_name_raw: это источник показа, и COALESCE отдаст ровно то,
 * что выбрал человек, а не одно из названий контрагента по ИНН (у СУ-10 их
 * больше десятка). *_inn_raw обнуляется — по прецеденту поставщика: колонка
 * отвечает на вопрос «что стояло в документе», а ИНН DTO возьмёт по FK.
 *
 * Контрагент — общим помощником ЭДО, а не локальным findOrCreateCounterparty
 * выше: тот не переживает гонку на частичном уникальном индексе и не добавляет
 * найденной записи роль покупателя. Вызывать внутри транзакции PATCH: при
 * откате контрагент и роль уходят вместе с правкой. ИНН к этому моменту уже
 * проверен обработчиком.
 */
async function documentPartyColumns(
  db: Db,
  party: { name: string; inn?: string | null } | null,
): Promise<{ id: string | null; nameRaw: string | null; innRaw: null }> {
  if (party === null) return { id: null, nameRaw: null, innRaw: null };
  const inn = normalizeInn(party.inn);
  const id = inn
    ? await findOrCreatePartyCounterparty(db, { inn, kpp: null, name: party.name }, 'customer')
    : null;
  return { id, nameRaw: party.name, innRaw: null };
}

type SdNames = {
  supplierName?: string | null;
  contractorName?: string | null;
  recipientName?: string | null;
  recipientMolName?: string | null;
  siteName?: string | null;
  // Стороны самого документа. Имя приходит из COALESCE(*_name_raw, имя
  // контрагента): графу 4 печатают без ИНН, и тогда FK у стороны нет,
  // а показать её всё равно нужно.
  buyerName?: string | null;
  consigneeName?: string | null;
  // ИНН сторон из СПРАВОЧНИКА (suppliers.inn / counterparties.inn по FK).
  // Распознанный ИНН лежит в самом документе и в sdRow идёт первым — здесь
  // только запасной путь для документов, разобранных до миграции 0095.
  supplierInn?: string | null;
  buyerInn?: string | null;
  consigneeInn?: string | null;
  // Email и телефон автора УПД (того, кто загрузил через /upload-upd*).
  // Для EDO/mail-полученных — null. Используется мобильным клиентом
  // для кнопки звонка в шапке списка материалов.
  createdByUserEmail?: string | null;
  createdByUserPhone?: string | null;
  // Документ пришёл с публичной страницы (от поставщика). Считается по
  // наличию ingest_event с channel='public' у КОРНЕВОГО пакета.
  fromSupplierPortal?: boolean;
  // «Машина»: id корневого пакета и версия состава группы. Непустые только для
  // logical_v1-сборки. См. domain/sourceDocuments/document-group.ts.
  groupId?: string | null;
  groupRevision?: number | null;
  // «Машина» глазами менеджера: та же поставка, но видимая до сборки и
  // публикации. Только для загрузок с публичного портала.
  portalGroupId?: string | null;
  // Размер машины — сколько строк переедет вместе с документом при смене
  // объекта (см. transferSite).
  portalGroupSize?: number | null;
  // УПД, загруженная вручную вместо ЭДО (0165): номер приёмки. Только портал.
  legalUploadDeliveryDisplayId?: number | null;
  // Сводка машины для строки группы в списке (скобка «−/+»); только список.
  machine?: MachineSummary | null;
  // Объединённая вручную машина: сколько отправок и полный состав — только
  // detail, для «Разъединить».
  machineMergedUploads?: number | null;
  machineDocumentIds?: string[];
  workHealth?: SourceWorkHealth;
};

/**
 * Пустая строка — это отсутствие значения, а не значение.
 *
 * И распознавание, и справочники отдают ИНН строкой: модель может вернуть '',
 * а suppliers.inn объявлен NOT NULL DEFAULT '' — в справочнике заказчика таких
 * записей много. Без нормализации '' выиграл бы у `??` и заблокировал
 * запасной источник, показав пустую вторую строку там, где ИНН на самом деле
 * известен.
 */
function cleanInn(v: string | null | undefined): string | null {
  const t = v?.trim();
  return t ? t : null;
}

function sdRow(sd: typeof sourceDocuments.$inferSelect, names: SdNames = {}) {
  return {
    id: sd.id,
    kind: sd.kind,
    direction: sd.direction,
    status: sd.status,
    supplierId: sd.supplierId,
    recipientId: sd.recipientId,
    contractorId: sd.contractorId,
    recipientMolId: sd.recipientMolId,
    recipientSource: sd.recipientSource ?? null,
    siteId: sd.siteId,
    supplierName: names.supplierName ?? null,
    contractorName: names.contractorName ?? null,
    recipientName: names.recipientName ?? null,
    recipientMolName: names.recipientMolName ?? null,
    siteName: names.siteName ?? null,
    buyerId: sd.buyerId,
    buyerName: names.buyerName ?? sd.buyerNameRaw ?? null,
    consigneeId: sd.consigneeId,
    consigneeName: names.consigneeName ?? sd.consigneeNameRaw ?? null,
    // Распознанный ИНН первым, справочный вторым. Порядок обратен именам выше
    // не по недосмотру: names.*Name уже приходят COALESCE-выражением, где raw
    // стоит первым, а names.*Inn из loadSdNames — чисто справочные, и они
    // перебили бы то, что напечатано в документе.
    supplierInn: cleanInn(sd.supplierInnRaw) ?? cleanInn(names.supplierInn),
    buyerInn: cleanInn(sd.buyerInnRaw) ?? cleanInn(names.buyerInn),
    consigneeInn: cleanInn(sd.consigneeInnRaw) ?? cleanInn(names.consigneeInn),
    ...partyMatchFields(sd),
    createdByUserId: sd.createdByUserId,
    createdByUserEmail: names.createdByUserEmail ?? null,
    createdByUserPhone: names.createdByUserPhone ?? null,
    docNumber: sd.docNumber,
    docDate: sd.docDate?.toISOString().slice(0, 10) ?? null,
    totalSum: sd.totalSum,
    vatSum: sd.vatSum,
    expectedDate: sd.expectedDate?.toISOString().slice(0, 10) ?? null,
    origin: sd.origin,
    llmProviderId: sd.llmProviderId,
    llmConfidence: sd.llmConfidence,
    parsedAt: sd.parsedAt.toISOString(),
    queuedAt: sd.queuedAt?.toISOString() ?? null,
    processedAt: sd.processedAt?.toISOString() ?? null,
    parseErrorCode:
      (sd.parseErrorCode as
        | 'duplicate_upd'
        | 'validation_mismatch'
        | 'pdf_no_text'
        | 'parse_failed'
        | 'internal_error'
        | 'partial_parse'
        | 'unrecognized_type'
        | 'recovery_exhausted'
        | null) ?? null,
    parseErrorDetails: sd.parseErrorDetails ?? null,
    workHealth: names.workHealth,
    originalFilename: sd.originalFilename,
    contentHash: sd.contentHash,
    jobAttempts: sd.jobAttempts,
    version: sd.version,
    createdAt: sd.createdAt.toISOString(),
    updatedAt: sd.updatedAt.toISOString(),
    validation: sd.validation ?? null,
    supplierInnCheck: sd.supplierInnCheck ?? null,
    fromSupplierPortal: names.fromSupplierPortal ?? false,
    // Через detail-роут планшет дотягивает документы, которых не хватает после
    // дельты (reconcile и backfill привязанных УПД). Пропустить здесь поля
    // группы — значит оставить их NULL навсегда у всего, что уже закэшировано:
    // дельта по updated_at новую колонку не привозит.
    groupId: names.groupId ?? null,
    groupRevision: names.groupRevision ?? null,
    portalGroupId: names.portalGroupId ?? null,
    portalGroupSize: names.portalGroupSize ?? null,
    ...(names.legalUploadDeliveryDisplayId !== undefined
      ? { legalUploadDeliveryDisplayId: names.legalUploadDeliveryDisplayId }
      : {}),
    ...(names.machine !== undefined ? { machine: names.machine } : {}),
    ...(names.machineMergedUploads !== undefined
      ? { machineMergedUploads: names.machineMergedUploads }
      : {}),
    ...(names.machineDocumentIds !== undefined
      ? { machineDocumentIds: names.machineDocumentIds }
      : {}),
  };
}

/**
 * Состояние работы по документу — основание для кнопки «Восстановить».
 *
 * При выключенном рубильнике поле не отдаётся вовсе (оно optional): кнопка
 * рисуется по его наличию, и одного места достаточно, чтобы фронт и сервер не
 * разошлись во мнении, доступно ли ручное восстановление.
 */
async function sourceDocumentWorkHealth(
  app: FastifyInstance,
  sd: typeof sourceDocuments.$inferSelect,
): Promise<SourceWorkHealth | undefined> {
  if (!loadEnv().RECOGNITION_RECOVERY_MANUAL) return undefined;
  if (sd.status !== 'queued' && sd.status !== 'processing') return 'terminal';

  const pendingSecondPass = (sd.secondPass as { state?: string } | null)?.state === 'queued';
  const jobId =
    sd.jobId ??
    (pendingSecondPass
      ? documentSecondPassKeyOf(sd.id, sd.dispatchGeneration)
      : dispatchKeyOf(sd.id, sd.dispatchGeneration));
  const health = await inspectWorkHealth({
    db: app.db,
    queue: app.queues.updParse,
    jobId,
  });
  switch (health.state) {
    case 'alive_transport':
    case 'alive':
      return 'alive';
    case 'stranded':
    case 'missing':
      return 'missing';
    case 'terminal':
      return 'terminal';
    case 'overdue':
      return 'overdue';
    case 'unknown':
      return 'unknown';
  }
}

function itemDto(i: typeof sourceDocumentItems.$inferSelect) {
  return {
    id: i.id,
    materialId: i.materialId,
    nameRaw: i.nameRaw,
    qty: i.qty,
    unit: i.unit,
    price: i.price,
    sum: i.sum,
    vatRate: i.vatRate,
    vatSum: i.vatSum,
    expectedDate: i.expectedDate?.toISOString().slice(0, 10) ?? null,
    lineNo: i.lineNo,
    volumeM3: i.volumeM3,
    massKg: i.massKg,
    volumeConfidence: i.volumeConfidence as 'low' | 'medium' | 'high' | null,
    groupName: i.groupName,
    inventoryNumber: i.inventoryNumber,
  };
}

function attachmentDto(a: typeof sourceDocumentAttachments.$inferSelect) {
  return {
    id: a.id,
    s3Key: a.s3Key,
    filename: a.filename,
    mimeType: a.mimeType,
    sizeBytes: a.sizeBytes,
    role: a.role,
  };
}

// Файл поставки, сохранённый без распознавания. s3Key наружу не отдаём: ссылку
// выдаёт отдельный маршрут, который заново проверяет права.
function extraFileDto(r: RegistryRow) {
  return {
    id: r.id,
    bundleId: r.bundleId,
    filename: r.filename,
    mimeType: r.mimeType,
    sizeBytes: r.sizeBytes,
    detectedKind: r.detectedKind,
    reason: r.reason,
  };
}

/**
 * Общая выдача ссылки на дополнительный файл — для маршрута от документа и для
 * маршрута от пакета.
 *
 * Права вызывающий проверяет сам, здесь — принадлежность файла: строка обязана
 * входить в ЭФФЕКТИВНЫЙ набор корневого пакета и быть терминальным `skipped` с
 * живым ключом S3. Иначе по угаданному itemId достали бы файл брошенной попытки
 * загрузки или чужого статуса.
 */
async function presignExtraFile(
  app: FastifyInstance,
  log: { warn: (o: unknown, m?: string) => void },
  bundleId: string | null,
  itemId: string,
): Promise<
  | { ok: true; url: string; filename: string; mimeType: string | null }
  | { ok: false; error: 'not_found' | 'presign_failed' }
> {
  if (!bundleId) return { ok: false, error: 'not_found' };
  const files = await selectExtraFiles(app.db, bundleId);
  const file = files.find((f) => f.id === itemId);
  if (!file || !file.s3Key) return { ok: false, error: 'not_found' };
  try {
    const url = await presign({ method: 'GET', key: file.s3Key, expiresIn: 3600 });
    return { ok: true, url, filename: file.filename, mimeType: file.mimeType };
  } catch (err) {
    log.warn({ err, key: file.s3Key }, 'presign failed (extra)');
    return { ok: false, error: 'presign_failed' };
  }
}

// Подтягивает имена supplier/contractor/site по ID документа. Используется
// в обработчиках, где sd получен без JOIN (insert/update/single fetch).
async function loadCanonicalPartyNames(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app: any,
  sd: typeof sourceDocuments.$inferSelect,
): Promise<{ buyer: string | null; consignee: string | null }> {
  const ids = [sd.buyerCustomerCounterpartyId, sd.consigneeCustomerCounterpartyId].filter(
    (v): v is string => v != null,
  );
  if (!partyCanonicalDisplayOn() || ids.length === 0) return { buyer: null, consignee: null };
  const rows: { id: string; name: string }[] = await app.db
    .select({ id: customerCounterparties.id, name: customerCounterparties.name })
    .from(customerCounterparties)
    .where(inArray(customerCounterparties.id, ids));
  const byId = new Map(rows.map((r) => [r.id, r.name]));
  return {
    buyer: sd.buyerCustomerCounterpartyId ? (byId.get(sd.buyerCustomerCounterpartyId) ?? null) : null,
    consignee: sd.consigneeCustomerCounterpartyId
      ? (byId.get(sd.consigneeCustomerCounterpartyId) ?? null)
      : null,
  };
}

async function loadSdNames(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app: any,
  sd: typeof sourceDocuments.$inferSelect,
): Promise<SdNames> {
  const [supplier, contractor, recipient, buyer, consignee, mol, site, createdBy] =
    await Promise.all([
      // Поставщик: приоритет — справочник `suppliers` (для распознанных УПД
      // после миграции 0064). Fallback — counterparties (исторические УПД и
      // manual XML). Один из ID должен быть заполнен; если оба null — supplier
      // в шапке покажется как «не указан».
      sd.supplierDirectoryId
        ? app.db
            .select({ name: suppliers.name, inn: suppliers.inn })
            .from(suppliers)
            .where(eq(suppliers.id, sd.supplierDirectoryId))
            .limit(1)
        : sd.supplierId
          ? app.db
              .select({ name: counterparties.name, inn: counterparties.inn })
              .from(counterparties)
              .where(eq(counterparties.id, sd.supplierId))
              .limit(1)
          : Promise.resolve([] as { name: string; inn: string | null }[]),
      sd.contractorId
        ? app.db
            .select({ name: counterparties.name })
            .from(counterparties)
            .where(eq(counterparties.id, sd.contractorId))
            .limit(1)
        : Promise.resolve([] as { name: string }[]),
      sd.recipientId
        ? app.db
            .select({ name: counterparties.name })
            .from(counterparties)
            .where(eq(counterparties.id, sd.recipientId))
            .limit(1)
        : Promise.resolve([] as { name: string }[]),
      // Стороны документа: запрашиваем имя только когда сторона нормализована.
      // Если ИНН в документе не было, FK пустой — имя возьмётся из *_name_raw
      // ниже, в sdRow.
      sd.buyerId
        ? app.db
            .select({ name: counterparties.name, inn: counterparties.inn })
            .from(counterparties)
            .where(eq(counterparties.id, sd.buyerId))
            .limit(1)
        : Promise.resolve([] as { name: string; inn: string | null }[]),
      sd.consigneeId
        ? app.db
            .select({ name: counterparties.name, inn: counterparties.inn })
            .from(counterparties)
            .where(eq(counterparties.id, sd.consigneeId))
            .limit(1)
        : Promise.resolve([] as { name: string; inn: string | null }[]),
      sd.recipientMolId
        ? app.db
            .select({ name: responsiblePersons.fullName })
            .from(responsiblePersons)
            .where(eq(responsiblePersons.id, sd.recipientMolId))
            .limit(1)
        : Promise.resolve([] as { name: string }[]),
      sd.siteId
        ? app.db.select({ name: sites.name }).from(sites).where(eq(sites.id, sd.siteId)).limit(1)
        : Promise.resolve([] as { name: string }[]),
      sd.createdByUserId
        ? app.db
            .select({ email: users.email, phone: users.phone })
            .from(users)
            .where(eq(users.id, sd.createdByUserId))
            .limit(1)
        : Promise.resolve([] as { email: string; phone: string | null }[]),
    ]);
  // Машина глазами менеджера. Detail-роут берёт эти поля своим select'ом, а
  // сюда они не попадали — и ответ PATCH возвращал карточке пустую машину, из-за
  // чего после сохранения исчезала подсказка «объект сменится у всей поставки».
  // Те же фрагменты, что у detail: машина считается от головы объединения, и
  // своя копия правила здесь разошлась бы с ними при первой же правке.
  const portalRows = sd.bundleId
    ? await app.db
        .select({
          portal_group_id: portalDocumentGroupIdSql,
          portal_group_size: portalDocumentGroupSizeSql,
        })
        .from(sourceDocuments)
        .where(eq(sourceDocuments.id, sd.id))
        .limit(1)
    : [];
  const portal = portalRows[0] as
    | { portal_group_id: string | null; portal_group_size: number | null }
    | undefined;

  // Название стороны из «Контрагентов заказчика» (миграция 0158) — то же
  // правило, что partyDisplayNameSql в списке.
  const canonical = await loadCanonicalPartyNames(app, sd);

  return {
    supplierName: supplier[0]?.name ?? null,
    contractorName: contractor[0]?.name ?? null,
    recipientName: recipient[0]?.name ?? null,
    // Источник истины — распознанный текст; имя контрагента лишь fallback для
    // исторических строк, где *_name_raw пуст (см. бэкфилл в миграции 0083).
    buyerName:
      (partyCanonicalDisplayOn() ? canonical.buyer : null) ??
      sd.buyerNameRaw ??
      buyer[0]?.name ??
      null,
    consigneeName:
      (partyCanonicalDisplayOn() ? canonical.consignee : null) ??
      sd.consigneeNameRaw ??
      consignee[0]?.name ??
      null,
    // Только справочная часть: распознанный ИНН приоритетнее, и его подставит
    // sdRow. Здесь плейсхолдер '' из suppliers.inn не отсеиваем — это делает
    // cleanInn в sdRow, единым правилом для всех трёх сборщиков DTO.
    supplierInn: supplier[0]?.inn ?? null,
    buyerInn: buyer[0]?.inn ?? null,
    consigneeInn: consignee[0]?.inn ?? null,
    recipientMolName: mol[0]?.name ?? null,
    siteName: site[0]?.name ?? null,
    createdByUserEmail: createdBy[0]?.email ?? null,
    createdByUserPhone: createdBy[0]?.phone ?? null,
    portalGroupId: portal?.portal_group_id ?? null,
    portalGroupSize: portal?.portal_group_size ?? null,
  };
}

async function findOriginalAttachment(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app: any,
  sourceDocumentId: string,
) {
  return findOriginalAttachmentIn(app.db, sourceDocumentId);
}

// То же внутри транзакции вызывающего (разрешение дубликата).
async function findOriginalAttachmentIn(db: Db, sourceDocumentId: string) {
  const [att] = await db
    .select()
    .from(sourceDocumentAttachments)
    .where(
      and(
        eq(sourceDocumentAttachments.sourceDocumentId, sourceDocumentId),
        eq(sourceDocumentAttachments.role, 'original'),
      ),
    )
    .orderBy(desc(sourceDocumentAttachments.createdAt))
    .limit(1);
  return att ?? null;
}

class HasReferencesError extends Error {
  constructor(
    public readonly deliveries: number,
    public readonly shipments: number,
  ) {
    super(
      `УПД используется в приёмках (${deliveries}) или отгрузках (${shipments}) — сначала отвяжите её от операций`,
    );
  }
}

// Поиск дубля УПД по тройке (supplier_id, doc_number, doc_date). Учитывается
// только kind='upd'. Используется и при /upload-upd, и при /confirm-upd-pdf.
async function findUpdDuplicate(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app: any,
  {
    supplierId,
    docNumber,
    docDate,
  }: { supplierId: string | null; docNumber: string | null; docDate: Date | null },
): Promise<typeof sourceDocuments.$inferSelect | null> {
  if (!supplierId || !docNumber || !docDate) return null;
  const [existing] = await app.db
    .select()
    .from(sourceDocuments)
    .where(
      and(
        eq(sourceDocuments.kind, 'upd'),
        eq(sourceDocuments.supplierId, supplierId),
        eq(sourceDocuments.docNumber, docNumber),
        eq(sourceDocuments.docDate, docDate),
      ),
    )
    .limit(1);
  return existing ?? null;
}

function duplicateConflictPayload(sd: typeof sourceDocuments.$inferSelect) {
  return {
    error: 'duplicate_upd' as const,
    existing: {
      id: sd.id,
      docNumber: sd.docNumber,
      docDate: sd.docDate?.toISOString().slice(0, 10) ?? null,
      supplierId: sd.supplierId,
      totalSum: sd.totalSum,
      createdAt: sd.createdAt.toISOString(),
    },
  };
}

/**
 * Дубликаты в карточке документа: решение «оставлена как новая поставка» по
 * нему самому и копии такого же документа, оставленные другими. null — ни того,
 * ни другого.
 *
 * Копии ищутся по ключу дедупликации (вид, поставщик из справочника, номер,
 * дата) сравнением колонок, как и братья в duplicate-keep.ts.
 */
async function loadDuplicateTrail(
  db: Db,
  sd: typeof sourceDocuments.$inferSelect,
): Promise<SourceDuplicateTrail | null> {
  const trace = sd.duplicateResolution ?? null;
  let copies: { id: string; docNumber: string | null; expectedDate: string | null; siteName: string | null; at: string | null; userId: string | null }[] = [];
  if (sd.supplierDirectoryId && sd.docNumber && sd.docDate) {
    const self = alias(sourceDocuments, 'self');
    copies = await db
      .select({
        id: sourceDocuments.id,
        docNumber: sourceDocuments.docNumber,
        expectedDate: drSql<string | null>`to_char(${sourceDocuments.expectedDate}, 'YYYY-MM-DD')`,
        siteName: sites.name,
        at: drSql<string | null>`${sourceDocuments.duplicateResolution} ->> 'at'`,
        userId: drSql<string | null>`${sourceDocuments.duplicateResolution} ->> 'userId'`,
      })
      .from(sourceDocuments)
      .innerJoin(
        self,
        and(
          eq(self.id, sd.id),
          eq(sourceDocuments.kind, self.kind),
          eq(sourceDocuments.supplierDirectoryId, self.supplierDirectoryId),
          eq(sourceDocuments.docNumber, self.docNumber),
          eq(sourceDocuments.docDate, self.docDate),
        ),
      )
      .leftJoin(sites, eq(sites.id, sourceDocuments.siteId))
      .where(
        and(
          drSql`${sourceDocuments.id} <> ${sd.id}`,
          eq(sourceDocuments.isTechnical, false),
          drSql`${sourceDocuments.duplicateResolution} is not null`,
        ),
      )
      .orderBy(sourceDocuments.createdAt);
  }
  if (!trace && copies.length === 0) return null;

  const userIds = [trace?.userId, ...copies.map((c) => c.userId)].filter(
    (v): v is string => typeof v === 'string' && v.length > 0,
  );
  const userNames = new Map<string, string>();
  if (userIds.length > 0) {
    const rows = await db
      .select({ id: users.id, fullName: users.fullName, email: users.email })
      .from(users)
      .where(inArray(users.id, [...new Set(userIds)]));
    for (const u of rows) userNames.set(u.id, u.fullName?.trim() || u.email);
  }
  const ops = await loadDocumentOperations(db, [sd.id]);

  return {
    resolution: trace
      ? {
          action: 'kept',
          existingId: trace.existingId,
          existingDocNumber: trace.existingDocNumber,
          operations: trace.siblings.flatMap((s) => s.operations),
          comment: trace.comment,
          userName: trace.userId ? (userNames.get(trace.userId) ?? null) : null,
          at: trace.at,
        }
      : null,
    keptCopies: copies.map((c) => ({
      id: c.id,
      docNumber: c.docNumber,
      expectedDate: c.expectedDate,
      siteName: c.siteName,
      at: c.at ?? '',
      userName: c.userId ? (userNames.get(c.userId) ?? null) : null,
    })),
    selfAccepted: isAcceptedForTablet(ops.get(sd.id)),
  };
}

// Удаление документа ВНУТРИ транзакции вызывающего. Бросает HasReferencesError,
// если есть привязки (приёмки и отгрузки, в том числе в корзине, и связи ЭДО) —
// подсчёт тоже внутри транзакции, вместе с удалением. Позиции, attachments и
// llm_calls удаляются каскадно по FK. Возвращает S3-ключи: ставить их в очередь
// чистки вызывающий обязан ПОСЛЕ коммита.
//
// Блокировок здесь нет — порядок задаёт вызывающий: замок машины (`machine`)
// он берёт ПЕРВЫМ действием транзакции. Разрешение дубликата передаёт замок из
// lockMachinesOrdered, одиночное и массовое удаление — из lockMachineHead.
async function deleteSourceDocumentTx(
  tx: Db,
  id: string,
  deletedByUserId: string | null,
  machine: MachineHeadLock,
): Promise<{ s3Keys: string[] }> {
  const refs = await countDocumentReferences(tx, id);
  if (refs.deliveries > 0 || refs.shipments > 0) {
    throw new HasReferencesError(refs.deliveries, refs.shipments);
  }

  // Забираем s3-ключи ДО hard delete (cascade удалит строки attachments)
  // и siteId — для журнала удалений.
  const attachments = await tx
    .select({ s3Key: sourceDocumentAttachments.s3Key })
    .from(sourceDocumentAttachments)
    .where(eq(sourceDocumentAttachments.sourceDocumentId, id));
  const [doc] = await tx
    .select({ siteId: sourceDocuments.siteId })
    .from(sourceDocuments)
    .where(eq(sourceDocuments.id, id))
    .limit(1);
  const rollout = loadEnv().GROUPS_ROLLOUT;
  // Журнал hard-delete + физическое удаление одной транзакцией:
  // офлайн-клиент узнаёт об удалении через /sync.deletedIds.
  await tx.insert(entityDeletions).values({
    entityType: 'source_document',
    entityId: id,
    siteId: doc?.siteId ?? null,
    deletedByUserId,
  });
  // Ревизию машины поднимаем ДО удаления, пока документ ещё связан с пакетом.
  // Удаление меняет СОСТАВ машины, и планшет обязан узнать об этом: без бампа
  // у соседей не меняется ни updated_at, ни version, дельта их не привозит, и
  // на форме приёмки остаётся документ, которого больше нет.
  //
  // Под рубильником: это ИСПРАВЛЕНИЕ, но заметное инспектору. Соседи приедут
  // заново, и если у него открыта форма по этой машине, он получит диалог
  // «состав машины изменился». До выката новой модели интерфейс инспектора не
  // должен меняться вообще.
  if (rollout) await bumpGroupRevision(tx, machine);
  // Закрываем строку реестра ДО удаления документа, в той же транзакции.
  // Иначе проверка «у каждого принятого файла есть документ» увидит файл без
  // документа и заведёт заглушку заново — причём призраком: ключи этого
  // документа уходят ниже в очередь на физическое удаление из S3.
  await closeRegistryRowsForDeletedDocument(tx, id, deletedByUserId);
  await tx.delete(sourceDocuments).where(eq(sourceDocuments.id, id));
  // Переход видимости — ПОСЛЕДНЕЙ операцией транзакции: событие помечается
  // временем записи, а становится видимым только после коммита. Чем ближе
  // запись к коммиту, тем меньше окно, в котором курсор /sync успеет уйти
  // вперёд метки (см. visibility-events).
  //
  // Скоуп по машине, а не по удалённому документу: гаснет или, наоборот,
  // открывается именно СОСЕД — удалённого в выборке уже нет.
  if (rollout && machine.headId) {
    await recordVisibilityTransitions(tx, {
      machine,
      reason: 'документ удалён менеджером',
    });
  }

  return { s3Keys: attachments.map((a) => a.s3Key).filter((k): k is string => Boolean(k)) };
}

// Очередь чистки S3 — после коммита. Падение enqueue не роняет удаление: БД уже
// консистентна, объекты при необходимости можно почистить вручную.
async function enqueueS3Cleanup(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app: any,
  id: string,
  s3Keys: string[],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  log?: { warn: (...args: any[]) => void },
): Promise<void> {
  if (s3Keys.length === 0) return;
  try {
    await app.queues.s3Cleanup.add('cleanup', { s3Keys }, { jobId: `sd-${id}` });
  } catch (err) {
    log?.warn({ err, sourceDocumentId: id, s3Keys }, 'failed to enqueue s3 cleanup');
  }
}

// Удаление УПД с проверкой привязок к приёмкам/отгрузкам — своей транзакцией.
// Бросает HasReferencesError, если есть привязки. Реальная чистка S3-объектов
// выполняется асинхронно через очередь s3-cleanup (см. worker.ts), чтобы
// HTTP-ответ возвращался мгновенно.
async function deleteUpdWithRefsCheck(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app: any,
  id: string,
  deletedByUserId: string | null,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  log?: { warn: (...args: any[]) => void },
): Promise<void> {
  const { s3Keys } = await app.db.transaction(async (tx: Db) =>
    deleteSourceDocumentTx(tx, id, deletedByUserId, await lockMachineHead(tx, { documentId: id })),
  );
  await enqueueS3Cleanup(app, id, s3Keys, log);
}

export async function sourceDocumentRoutes(rawApp: FastifyInstance): Promise<void> {
  const app = asZod(rawApp);

  /**
   * Объединённая вручную машина — для карточки на портале: сколько отправок и
   * полный состав (его «Разъединить» шлёт как expectedDocumentIds). Планшету
   * не отдаём: ему это не нужно, а ответ detail он кэширует.
   */
  async function machineMergeFields(
    portalGroupId: string | null | undefined,
    role: string | undefined,
  ): Promise<{ machineMergedUploads?: number | null; machineDocumentIds?: string[] }> {
    if (!portalGroupId || role === 'inspector_kpp') return {};
    const summary = (await machineSummaries(app.db as unknown as Db, [portalGroupId])).get(
      portalGroupId,
    );
    if (!summary || summary.uploadCount <= 1) return { machineMergedUploads: null };
    return {
      machineMergedUploads: summary.uploadCount,
      machineDocumentIds: await machineDocumentIdsOf(app.db as unknown as Db, portalGroupId),
    };
  }
  app.get(
    '/api/v1/source-documents',
    {
      preHandler: [app.authenticate],
      schema: { querystring: ListQuerySchema, response: { 200: SourceDocumentListResponseSchema } },
    },
    async (req) => {
      const {
        kind,
        q,
        unaccepted,
        limit,
        offset,
        contractorIds,
        supplierIds,
        siteIds,
        docDateFrom,
        docDateTo,
        expectedDateFrom,
        expectedDateTo,
        sort,
        order,
        needsAttention,
        mismatch,
      } = req.query;
      // Условия выборки — общие со «Скачать Excel»: см. buildSourceDocumentFilters.
      // Пока их было два набора, экран и файл показывали разное.
      const conditions = await buildSourceDocumentFilters(app, req.query, req.user);
      // Тот же разбор, что внутри фильтра: ниже по объекту сужается ещё и
      // выборка принятых файлов (у них своя сырая выборка).
      const fSite = parseUuidCsv(siteIds);
      const where = conditions.length ? and(...conditions) : undefined;
      const supplier = alias(counterparties, 'supplier');
      const supplierDir = alias(suppliers, 'supplier_dir');
      const contractor = alias(counterparties, 'contractor');
      const recipient = alias(counterparties, 'recipient');
      // Стороны документа: покупатель (графа 6) и грузополучатель (графа 4).
      const buyer = alias(counterparties, 'buyer');
      const consignee = alias(counterparties, 'consignee');
      // Порядок — общий с выгрузкой Excel (domain/list-order.ts): приоритеты для
      // kind/status, NULLS LAST, tie-breaker по id. Сортируем по тем же
      // выражениям, что показываем.
      const sortAliases: SortAliasColumns = {
        siteName: sites.name,
        contractorName: contractor.name,
        buyerName: partyDisplayNameSql(sourceDocuments.buyerCustomerCounterpartyId, sourceDocuments.buyerNameRaw, buyer.name),
        consigneeName: partyDisplayNameSql(sourceDocuments.consigneeCustomerCounterpartyId, sourceDocuments.consigneeNameRaw, consignee.name),
        supplierName: drSql`coalesce(${supplierDir.name}, ${supplier.name})`,
      };
      const orderByArgs = buildSourceDocumentOrderBy(sort, order, sortAliases);
      // Принятые файлы без документа — только на первой странице и только
      // менеджеру с админом (тот же круг, что у вкладки «Без документов»: это
      // инструмент разбора, а не витрина для объекта).
      //
      // «Документные» фильтры выдачу выключают: у файла нет ни типа, ни номера,
      // ни поставщика, и показывать его в ответ на запрос «УПД такого-то
      // поставщика» значит выдавать заведомо не то, что искали.
      // Условие про страницу здесь больше не нужно: файлы делят окно с
      // документами, и на какой странице они окажутся, решает арифметика окна.
      const pendingAllowed =
        (req.user?.role === 'admin' || req.user?.role === 'manager') &&
        !kind?.length &&
        !q &&
        !unaccepted &&
        // «Требуют внимания» — очередь документов с подозрениями. У принятого
        // файла подозрений нет по определению: показывать его в этой очереди
        // значит подмешивать строки мимо включённого фильтра.
        !needsAttention &&
        !mismatch &&
        !contractorIds?.length &&
        !supplierIds?.length &&
        !docDateFrom &&
        !docDateTo &&
        !expectedDateFrom &&
        !expectedDateTo;

      // Источник строк «принятый файл, документа ещё нет» — один и тот же для
      // счётчика и для выборки: разойтись им нельзя, иначе окно страницы
      // поедет и документы начнут пропадать между страницами.
      //
      // Условие «нет документа» то же, что у инварианта видимости
      // (stub-documents.ts): вложение с этим ключом у нетехнического документа.
      // Строка без ключа проходит его сама собой — объекта нет, значит и
      // документа быть не может. `content_sha256 is not null` у строк без ключа
      // отделяет наши недогруженные файлы от legacy-строк, где ключа нет просто
      // потому, что реестр тогда не заполняли.
      const pendingFromSql = drSql`
        from bundle_import_items bi
        join source_bundles b on b.id = bi.bundle_id
        left join sites s on s.id = b.site_id
       where bi.resolved_at is null
         and bi.status <> 'skipped'
         and (bi.input_s3_key is not null or bi.content_sha256 is not null)
         and (bi.upload_generation = b.active_upload_generation
              or bi.upload_generation is null)
         and not exists (
           select 1
             from source_document_attachments a
             join source_documents d on d.id = a.source_document_id
            where a.s3_key = bi.input_s3_key
              and d.is_technical = false
         )
         -- Сопоставления по ключу мало: сборка склеивает несколько входных
         -- файлов в один документ, и вложение остаётся лишь у одного из них.
         -- Остальные строки комплекта иначе висят «в очереди» вечно, хотя
         -- работа по ним закончена.
         and not ${assemblyServedRowSql()}
         ${
           fSite.length > 0
             ? drSql`and b.site_id in ${drSql`(${drSql.join(
                 fSite.map((id) => drSql`${id}::uuid`),
                 drSql`, `,
               )})`}`
             : drSql``
         }
      `;

      // items, total и pendingFiles — из ОДНОГО снимка базы.
      //
      // Без этого воркер, создавший документ между двумя запросами, показал бы
      // файл дважды (строкой «ожидает» и строкой документа) или не показал бы
      // вовсе — в зависимости от того, какой запрос успел раньше. REPEATABLE
      // READ фиксирует состояние на первом чтении, и обе выборки говорят об
      // одном моменте времени.
      const snapshot = await app.db.transaction(
        async (tx) => {
          // Файлы и документы — один общий список: сначала все ожидающие файлы,
          // затем документы. Страница режет этот список целиком, поэтому окно
          // считается заранее.
          //
          // Пока файлы приходили СВЕРХ лимита, на странице оказывалось больше
          // строк, чем pageSize, и таблица молча срезала столько документов,
          // сколько пришло файлов, — они не показывались вообще нигде.
          const pendingTotal = pendingAllowed
            ? Number(
                (
                  await tx.execute<{ n: number }>(
                    drSql`select count(*)::int as n ${pendingFromSql}`,
                  )
                )[0]?.n ?? 0,
              )
            : 0;

          // Окно страницы считается по ПОСТАВКАМ, а не по документам: пять
          // УПД, приехавшие одной машиной, не должны разъезжаться по разным
          // страницам (см. domain/group-paging.ts). Поэтому сначала берём
          // «скелет» выборки — только id и поставку, в нужном порядке, —
          // раскладываем его на страницы, и лишь потом читаем полные строки.
          const docBundle = alias(sourceBundles, 'doc_bundle');
          const rootBundle = alias(sourceBundles, 'root_bundle');
          const skeleton = await tx
            .select({
              id: sourceDocuments.id,
              // Поставка — корневой пакет загрузки. Документ без пакета (таких
              // ~190 из исторических и XML-загрузок) сам себе поставка, иначе
              // все они слиплись бы в одну гигантскую группу.
              // Объединённая машина — одна поставка: ключ — её голова.
              groupId: drSql<string>`coalesce((${machineHeadOfRootSql(drSql`${rootBundle.id}`)})::text, ${sourceDocuments.id}::text)`,
            })
            .from(sourceDocuments)
            .leftJoin(docBundle, eq(docBundle.id, sourceDocuments.bundleId))
            .leftJoin(
              rootBundle,
              eq(rootBundle.id, drSql`coalesce(${docBundle.parentBundleId}, ${docBundle.id})`),
            )
            // Джоины ровно те же, что у полной выборки: от них зависят
            // выражения сортировки (имена сторон и объекта).
            .leftJoin(supplier, eq(sourceDocuments.supplierId, supplier.id))
            .leftJoin(supplierDir, eq(sourceDocuments.supplierDirectoryId, supplierDir.id))
            .leftJoin(contractor, eq(sourceDocuments.contractorId, contractor.id))
            .leftJoin(buyer, eq(sourceDocuments.buyerId, buyer.id))
            .leftJoin(consignee, eq(sourceDocuments.consigneeId, consignee.id))
            .leftJoin(sites, eq(sourceDocuments.siteId, sites.id))
            .where(where)
            .orderBy(...orderByArgs);

          // Скелет принятых файлов: тот же ключ поставки, порядок прежний —
          // свежие сверху. Файл своей поставки встанет внутрь её группы.
          const pendingSkeleton = pendingAllowed
            ? await tx.execute<{ item_id: string; group_id: string }>(drSql`
                select bi.id::text as item_id,
                       (${machineHeadOfRootSql(drSql.raw('coalesce(b.parent_bundle_id, b.id)'))})::text as group_id
                  ${pendingFromSql}
                 order by bi.created_at desc, bi.id
              `)
            : [];

          // Файлы идут перед документами, как и раньше: свежая машина, ещё не
          // разобранная, должна быть видна сверху. Но если её документы уже
          // появились, место поставки задаёт её первый документ, а файл встаёт
          // внутрь неё (group-paging.ts). Иначе застрявший навсегда файл тянул
          // бы наверх всю старую поставку.
          const pageRows = pageOfGroupedRows(
            [
              ...[...pendingSkeleton].map((p) => ({
                id: p.item_id,
                groupId: p.group_id,
                kind: 'pending' as const,
              })),
              ...skeleton.map((r) => ({ id: r.id, groupId: r.groupId, kind: 'doc' as const })),
            ],
            // Клиент листает страницами, поэтому offset всегда кратен limit.
            Math.floor(offset / limit) + 1,
            limit,
          );
          const pageDocIds = pageRows.rows.filter((r) => r.kind === 'doc').map((r) => r.id);
          const pagePendingIds = pageRows.rows.filter((r) => r.kind === 'pending').map((r) => r.id);

          const rows = await tx
            .select({
              sd: sourceDocuments,
              // Поставщик — приоритет справочника (новый путь), fallback на
              // counterparties (исторические УПД до миграции 0064).
              supplierName: drSql<string | null>`COALESCE(${supplierDir.name}, ${supplier.name})`,
              contractorName: contractor.name,
              recipientName: recipient.name,
              // Показываем распознанный текст, имя контрагента — fallback для
              // исторических строк (бэкфилл миграции 0083 заполнил только FK).
              buyerName: partyDisplayNameSql(sourceDocuments.buyerCustomerCounterpartyId, sourceDocuments.buyerNameRaw, buyer.name),
              consigneeName: partyDisplayNameSql(sourceDocuments.consigneeCustomerCounterpartyId, sourceDocuments.consigneeNameRaw, consignee.name),
              // Только справочная часть ИНН: распознанный подставит sdRow, у него
              // приоритет. NULLIF(BTRIM(…)) обязателен — suppliers.inn объявлен
              // NOT NULL DEFAULT '', и без него пустая строка справочника выиграла
              // бы у legacy-контрагента с настоящим ИНН.
              supplierInn: drSql<
                string | null
              >`COALESCE(NULLIF(BTRIM(${supplierDir.inn}), ''), NULLIF(BTRIM(${supplier.inn}), ''))`,
              buyerInn: drSql<string | null>`NULLIF(BTRIM(${buyer.inn}), '')`,
              consigneeInn: drSql<string | null>`NULLIF(BTRIM(${consignee.inn}), '')`,
              recipientMolName: responsiblePersons.fullName,
              siteName: sites.name,
              fromSupplierPortal: fromSupplierPortalSql,
              groupId: documentGroupIdSql(),
              groupRevision: documentGroupRevisionSql(),
              portalGroupId: portalDocumentGroupIdSql,
            })
            .from(sourceDocuments)
            .leftJoin(supplier, eq(sourceDocuments.supplierId, supplier.id))
            .leftJoin(supplierDir, eq(sourceDocuments.supplierDirectoryId, supplierDir.id))
            .leftJoin(contractor, eq(sourceDocuments.contractorId, contractor.id))
            .leftJoin(recipient, eq(sourceDocuments.recipientId, recipient.id))
            .leftJoin(buyer, eq(sourceDocuments.buyerId, buyer.id))
            .leftJoin(consignee, eq(sourceDocuments.consigneeId, consignee.id))
            .leftJoin(responsiblePersons, eq(sourceDocuments.recipientMolId, responsiblePersons.id))
            .leftJoin(sites, eq(sourceDocuments.siteId, sites.id))
            // Страницу задал скелет выше — здесь читаем ровно её строки.
            .where(pageDocIds.length > 0 ? inArray(sourceDocuments.id, pageDocIds) : drSql`false`);
          // Порядок восстанавливаем по скелету: `in (...)` его не сохраняет.
          const docOrder = new Map(pageDocIds.map((id, i) => [id, i]));
          rows.sort((a, b) => (docOrder.get(a.sd.id) ?? 0) - (docOrder.get(b.sd.id) ?? 0));
          // total — по-прежнему число ДОКУМЕНТОВ: надпись «Всего» на экране
          // считает документы, а не поставки.
          const count = skeleton.length;

          // Сами строки файлов — из того же окна: смещение общее с запросом,
          // а сколько их влезло, посчитано выше.
          const pendingRows =
            pagePendingIds.length > 0
              ? await tx.execute<{
                  item_id: string;
                  bundle_id: string;
                  portal_group_id: string | null;
                  filename: string;
                  mime_type: string | null;
                  size_bytes: number | null;
                  site_name: string | null;
                  expected_date: Date | null;
                  created_at: Date;
                  stored: boolean;
                }>(drSql`
                  select bi.id as item_id,
                         bi.bundle_id,
                         case when exists (
                                select 1 from ingest_events ie
                                 where ie.bundle_id = ${machineHeadOfRootSql(drSql.raw('coalesce(b.parent_bundle_id, b.id)'))}
                                   and ie.channel = 'public'
                              )
                              then ${machineHeadOfRootSql(drSql.raw('coalesce(b.parent_bundle_id, b.id)'))}
                         end as portal_group_id,
                         bi.source_filename as filename,
                         bi.mime_type,
                         bi.size_bytes,
                         s.name as site_name,
                         b.expected_date,
                         bi.created_at,
                         (bi.input_s3_key is not null) as stored
                    ${pendingFromSql}
                     and bi.id::text in ${drSql`(${drSql.join(
                       pagePendingIds.map((id) => drSql`${id}`),
                       drSql`, `,
                     )})`}
                   order by bi.created_at desc, bi.id
                `)
              : [];

          return {
            rows,
            count,
            pendingRows: [...pendingRows],
            pendingTotal,
            pageCount: pageRows.pageCount,
            rowOffset: pageRows.rowOffset,
          };
        },
        { isolationLevel: 'repeatable read' },
      );
      const { rows, count, pendingRows, pendingTotal, pageCount, rowOffset } = snapshot;
      // Ручные УПД страницы (0165): номер приёмки — одним запросом.
      const legalIds = [
        ...new Set(rows.map((r) => r.sd.legalUploadDeliveryId).filter((id): id is string => !!id)),
      ];
      const legalDisplay = new Map(
        (legalIds.length
          ? await app.db
              .select({ id: deliveries.id, displayId: deliveries.displayId })
              .from(deliveries)
              .where(inArray(deliveries.id, legalIds))
          : []
        ).map((d: { id: string; displayId: number }) => [d.id, d.displayId] as const),
      );
      // Сводка машин страницы — одним запросом, по всей машине (не по фильтру).
      const summaries = await machineSummaries(
        app.db as unknown as Db,
        rows.map((r) => r.portalGroupId).filter((id): id is string => !!id),
      );
      return {
        items: await Promise.all(
          rows.map(async (r) => {
            const workHealth = await sourceDocumentWorkHealth(app, r.sd);
            return sdRow(r.sd, {
              supplierName: r.supplierName,
              contractorName: r.contractorName,
              recipientName: r.recipientName,
              buyerName: r.buyerName,
              consigneeName: r.consigneeName,
              supplierInn: r.supplierInn,
              buyerInn: r.buyerInn,
              consigneeInn: r.consigneeInn,
              recipientMolName: r.recipientMolName,
              siteName: r.siteName,
              fromSupplierPortal: r.fromSupplierPortal,
              groupId: r.groupId,
              groupRevision: r.groupRevision,
              portalGroupId: r.portalGroupId,
              machine: r.portalGroupId ? (summaries.get(r.portalGroupId) ?? null) : null,
              legalUploadDeliveryDisplayId: r.sd.legalUploadDeliveryId
                ? (legalDisplay.get(r.sd.legalUploadDeliveryId) ?? null)
                : null,
              workHealth,
            });
          }),
        ),
        total: count,
        // Сколько страниц получилось при упаковке по поставкам: пагинатор не
        // может вывести это из total, потому что страницы плавающие.
        pageCount,
        // С какого номера считать «№» на этой странице — по той же упаковке.
        rowOffset,
        ...(pendingAllowed
          ? {
              pendingFiles: pendingRows.map((p) => ({
                // Префикс отделяет строку файла от строки документа: список
                // рисует их вместе, и одинаковый ключ заставил бы React
                // переиспользовать DOM-узел с чужим состоянием.
                key: `registry:${p.item_id}`,
                itemId: p.item_id,
                bundleId: p.bundle_id,
                portalGroupId: p.portal_group_id,
                filename: p.filename,
                mimeType: p.mime_type,
                sizeBytes: p.size_bytes,
                siteName: p.site_name,
                expectedDate: p.expected_date
                  ? new Date(p.expected_date).toISOString().slice(0, 10)
                  : null,
                createdAt: new Date(p.created_at).toISOString(),
                state: p.stored ? ('awaiting_processing' as const) : ('not_stored' as const),
              })),
              // Настоящее число ожидающих файлов, а не размер среза: клиент
              // складывает его с total, чтобы пагинатор знал длину общего списка.
              pendingTotal,
            }
          : {}),
      };
    },
  );

  // Экспорт документов с фильтрами в .xlsx. Каждый документ — строка
  // верхнего уровня; его позиции — строки с outlineLevel=1 (свёрнуты по
  // умолчанию, раскрываются по «+» в Excel). Фильтры — те же, что у списка:
  // общий buildSourceDocumentFilters.
  {
    const fmtDateRu = (d: Date | string | null): string => {
      if (!d) return '';
      const date = d instanceof Date ? d : new Date(d);
      if (Number.isNaN(date.getTime())) return '';
      const dd = String(date.getUTCDate()).padStart(2, '0');
      const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
      const yyyy = date.getUTCFullYear();
      return `${dd}.${mm}.${yyyy}`;
    };
    const kindLabel = (k: string): string =>
      k === 'upd'
        ? 'УПД'
        : k === 'transport_waybill' || k === 'os2_transfer'
          ? 'Накладная'
          : k === 'request'
            ? 'Заявка'
            : k;
    // Используем общий helper из contracts: пересчитывает status в
    // отображаемый («Черновик» / «обработано» / т.д.) по тем же правилам,
    // что и UI. Это даёт согласованный статус в Excel-выгрузке.
    const statusLabelFor = (sd: typeof sourceDocuments.$inferSelect): string => {
      const display = getDocumentDisplayStatus({
        status: sd.status,
        contractorId: sd.contractorId,
        recipientMolId: sd.recipientMolId,
        expectedDate: sd.expectedDate ? sd.expectedDate.toISOString() : null,
        siteId: sd.siteId,
      });
      return getDocumentDisplayStatusLabel(display).label;
    };

    // Набор параметров совпадает со списком: выгрузка обязана повторять экран,
    // а не «примерно то же». Раньше здесь не было kind, дат и «требуют
    // внимания» — и файл приходил шире того, что человек видел.
    const ExportQuerySchema = z.object({
      direction: z.enum(['inbound', 'outbound']),
      kind: KindFilterSchema,
      contractorIds: z.string().optional(),
      supplierIds: z.string().optional(),
      siteIds: z.string().optional(),
      q: z.string().trim().min(1).max(200).optional(),
      // unaccepted=true — только документы без привязки к delivery/shipment
      // (то, что показывается во вкладке «Ожидаемые» Приёмки/Отгрузки).
      unaccepted: z.coerce.boolean().optional(),
      mismatch: z.coerce.boolean().optional(),
      docDateFrom: CalendarDateSchema.optional(),
      docDateTo: CalendarDateSchema.optional(),
      expectedDateFrom: CalendarDateSchema.optional(),
      expectedDateTo: CalendarDateSchema.optional(),
      needsAttention: z.coerce.boolean().optional(),
      // Порядок тот же, что на экране: менеджер сортирует по сумме, скачивает
      // файл — и первым в нём обязан быть тот же документ. Раньше схема эти
      // параметры не принимала, выгрузка молча шла по parsed_at desc.
      // limit/offset здесь нет намеренно: файл — весь набор, а не страница.
      sort: z.enum(SORT_FIELDS).optional(),
      order: z.enum(['asc', 'desc']).optional(),
    });

    app.get(
      '/api/v1/source-documents/export.xlsx',
      {
        preHandler: [app.authenticate],
        schema: { querystring: ExportQuerySchema },
      },
      async (req, reply) => {
        const { direction, sort, order } = req.query;
        // Тот же набор условий, что у списка (включая скоуп роли) — см.
        // buildSourceDocumentFilters.
        const conditions = await buildSourceDocumentFilters(app, req.query, req.user);

        const supplier = alias(counterparties, 'supplier');
        const supplierDir = alias(suppliers, 'supplier_dir');
        const contractor = alias(counterparties, 'contractor');
        // Стороны документа — те же колонки, что на экране Документов.
        const buyer = alias(counterparties, 'buyer');
        const consignee = alias(counterparties, 'consignee');
        const rows = await app.db
          .select({
            sd: sourceDocuments,
            supplierName: drSql<string | null>`COALESCE(${supplierDir.name}, ${supplier.name})`,
            contractorName: contractor.name,
            buyerName: partyDisplayNameSql(sourceDocuments.buyerCustomerCounterpartyId, sourceDocuments.buyerNameRaw, buyer.name),
            consigneeName: partyDisplayNameSql(sourceDocuments.consigneeCustomerCounterpartyId, sourceDocuments.consigneeNameRaw, consignee.name),
            siteName: sites.name,
          })
          .from(sourceDocuments)
          .leftJoin(supplier, eq(sourceDocuments.supplierId, supplier.id))
          .leftJoin(supplierDir, eq(sourceDocuments.supplierDirectoryId, supplierDir.id))
          .leftJoin(contractor, eq(sourceDocuments.contractorId, contractor.id))
          .leftJoin(buyer, eq(sourceDocuments.buyerId, buyer.id))
          .leftJoin(consignee, eq(sourceDocuments.consigneeId, consignee.id))
          .leftJoin(sites, eq(sourceDocuments.siteId, sites.id))
          .where(and(...conditions))
          // Тот же порядок, что у списка — см. domain/list-order.ts.
          .orderBy(
            ...buildSourceDocumentOrderBy(sort, order, {
              siteName: sites.name,
              contractorName: contractor.name,
              buyerName: partyDisplayNameSql(sourceDocuments.buyerCustomerCounterpartyId, sourceDocuments.buyerNameRaw, buyer.name),
              consigneeName: partyDisplayNameSql(sourceDocuments.consigneeCustomerCounterpartyId, sourceDocuments.consigneeNameRaw, consignee.name),
              supplierName: drSql`coalesce(${supplierDir.name}, ${supplier.name})`,
            }),
          );

        const sdIds = rows.map((r) => r.sd.id);
        const itemsBySd = new Map<string, (typeof sourceDocumentItems.$inferSelect)[]>();
        if (sdIds.length > 0) {
          const items = await app.db
            .select()
            .from(sourceDocumentItems)
            .where(inArray(sourceDocumentItems.sourceDocumentId, sdIds))
            .orderBy(sourceDocumentItems.sourceDocumentId, sourceDocumentItems.lineNo);
          for (const it of items) {
            const arr = itemsBySd.get(it.sourceDocumentId) ?? [];
            arr.push(it);
            itemsBySd.set(it.sourceDocumentId, arr);
          }
        }

        // exceljs импортируем динамически — большая либа, грузить только
        // когда реально нужно (не в холодном старте Fastify).
        const ExcelJS = (await import('exceljs')).default;
        const wb = new ExcelJS.Workbook();
        const ws = wb.addWorksheet('Документы', {
          views: [{ state: 'frozen', ySplit: 1 }],
          properties: { defaultRowHeight: 16 },
        });

        ws.columns = [
          { header: '№', key: 'idx', width: 6 },
          { header: 'Тип', key: 'kind', width: 11 },
          { header: 'Статус', key: 'status', width: 14 },
          { header: '№ документа', key: 'docNumber', width: 16 },
          { header: 'Дата', key: 'docDate', width: 12 },
          { header: 'Дата поставки', key: 'expectedDate', width: 14 },
          { header: 'Объект', key: 'siteName', width: 24 },
          { header: 'Покупатель', key: 'buyerName', width: 28 },
          { header: 'Грузополучатель', key: 'consigneeName', width: 28 },
          { header: 'Поставщик', key: 'supplierName', width: 28 },
          { header: 'Наименование', key: 'nameRaw', width: 40 },
          { header: 'Кол-во', key: 'qty', width: 10 },
          { header: 'Ед.', key: 'unit', width: 7 },
          { header: 'Цена', key: 'price', width: 12 },
          { header: 'Сумма НДС', key: 'vatSum', width: 14 },
          { header: 'Сумма', key: 'sum', width: 16 },
        ];
        const headerRow = ws.getRow(1);
        headerRow.font = { bold: true };
        headerRow.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
        headerRow.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FFEDEDED' },
        };

        const MONEY_FMT = '# ##0.00 "₽"';
        // QTY: формат подбирается per-row — целые числа без разделителя
        // («30»), дробные с запятой («19,985», до 4 знаков). Раньше был
        // только `# ##0.####`, и в RU-локали для целого 30 Excel рисовал
        // «30,» с висящей запятой.
        const QTY_FMT_INT = '# ##0';
        const QTY_FMT_DEC = '# ##0.####';

        let idx = 0;
        for (const r of rows) {
          idx++;
          const sd = r.sd;
          const docRow = ws.addRow({
            idx,
            kind: kindLabel(sd.kind),
            status: statusLabelFor(sd),
            docNumber: sd.docNumber ?? '',
            docDate: fmtDateRu(sd.docDate),
            expectedDate: fmtDateRu(sd.expectedDate),
            siteName: r.siteName ?? '',
            buyerName: r.buyerName ?? '',
            consigneeName: r.consigneeName ?? '',
            supplierName: r.supplierName ?? '',
            nameRaw: '',
            qty: null,
            unit: '',
            price: null,
            vatSum: sd.vatSum != null ? Number(sd.vatSum) : null,
            sum: sd.totalSum != null ? Number(sd.totalSum) : null,
          });
          docRow.font = { bold: true };
          docRow.getCell('vatSum').numFmt = MONEY_FMT;
          docRow.getCell('sum').numFmt = MONEY_FMT;
          docRow.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: 'FFF7F7F7' },
          };

          const items = itemsBySd.get(sd.id) ?? [];
          for (const it of items) {
            const itemRow = ws.addRow({
              idx: it.lineNo,
              kind: '',
              status: '',
              docNumber: '',
              docDate: '',
              expectedDate: '',
              siteName: '',
              buyerName: '',
              consigneeName: '',
              supplierName: '',
              nameRaw: it.nameRaw,
              qty: Number(it.qty),
              unit: it.unit,
              price: it.price != null ? Number(it.price) : null,
              vatSum: it.vatSum != null ? Number(it.vatSum) : null,
              sum: it.sum != null ? Number(it.sum) : null,
            });
            itemRow.outlineLevel = 1; // строка позиции — внутри +/- группы
            const qtyNum = Number(it.qty);
            itemRow.getCell('qty').numFmt = Number.isInteger(qtyNum) ? QTY_FMT_INT : QTY_FMT_DEC;
            itemRow.getCell('price').numFmt = MONEY_FMT;
            itemRow.getCell('vatSum').numFmt = MONEY_FMT;
            itemRow.getCell('sum').numFmt = MONEY_FMT;
          }
        }

        // По умолчанию все группы свернуты — пользователь видит чистый
        // список документов, при необходимости разворачивает «+».
        ws.properties.outlineLevelRow = 1;

        const buf = await wb.xlsx.writeBuffer();
        const today = new Date().toISOString().slice(0, 10);
        const filename = `documents-${direction}-${today}.xlsx`;
        return reply
          .header(
            'Content-Type',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          )
          .header('Content-Disposition', `attachment; filename="${filename}"`)
          .send(Buffer.from(buf));
      },
    );
  }

  app.get(
    '/api/v1/source-documents/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        // `classify=1` / `debug=1` — сортировка строк (бета, только admin); прочие параметры, как и раньше, не отклоняются.
        querystring: SortingReadQuerySchema,
        response: { 200: SourceDocumentDetailSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const supplier = alias(counterparties, 'supplier');
      const supplierDir = alias(suppliers, 'supplier_dir');
      const contractor = alias(counterparties, 'contractor');
      const recipient = alias(counterparties, 'recipient');
      // Стороны документа: покупатель (графа 6) и грузополучатель (графа 4).
      const buyer = alias(counterparties, 'buyer');
      const consignee = alias(counterparties, 'consignee');
      const [row] = await app.db
        .select({
          sd: sourceDocuments,
          supplierName: drSql<string | null>`COALESCE(${supplierDir.name}, ${supplier.name})`,
          contractorName: contractor.name,
          recipientName: recipient.name,
          // Показываем распознанный текст, имя контрагента — fallback для
          // исторических строк (бэкфилл миграции 0083 заполнил только FK).
          buyerName: partyDisplayNameSql(sourceDocuments.buyerCustomerCounterpartyId, sourceDocuments.buyerNameRaw, buyer.name),
          consigneeName: partyDisplayNameSql(sourceDocuments.consigneeCustomerCounterpartyId, sourceDocuments.consigneeNameRaw, consignee.name),
          // Только справочная часть ИНН: распознанный подставит sdRow, у него
          // приоритет. NULLIF(BTRIM(…)) обязателен — suppliers.inn объявлен
          // NOT NULL DEFAULT '', и без него пустая строка справочника выиграла
          // бы у legacy-контрагента с настоящим ИНН.
          supplierInn: drSql<
            string | null
          >`COALESCE(NULLIF(BTRIM(${supplierDir.inn}), ''), NULLIF(BTRIM(${supplier.inn}), ''))`,
          buyerInn: drSql<string | null>`NULLIF(BTRIM(${buyer.inn}), '')`,
          consigneeInn: drSql<string | null>`NULLIF(BTRIM(${consignee.inn}), '')`,
          recipientMolName: responsiblePersons.fullName,
          siteName: sites.name,
          fromSupplierPortal: fromSupplierPortalSql,
          groupId: documentGroupIdSql(),
          groupRevision: documentGroupRevisionSql(),
          portalGroupId: portalDocumentGroupIdSql,
          portalGroupSize: portalDocumentGroupSizeSql,
          legalUploadDeliveryDisplayId: drSql<
            number | null
          >`(select ld.display_id::int from deliveries ld where ld.id = ${sourceDocuments.legalUploadDeliveryId})`,
        })
        .from(sourceDocuments)
        .leftJoin(supplier, eq(sourceDocuments.supplierId, supplier.id))
        .leftJoin(supplierDir, eq(sourceDocuments.supplierDirectoryId, supplierDir.id))
        .leftJoin(contractor, eq(sourceDocuments.contractorId, contractor.id))
        .leftJoin(recipient, eq(sourceDocuments.recipientId, recipient.id))
        .leftJoin(buyer, eq(sourceDocuments.buyerId, buyer.id))
        .leftJoin(consignee, eq(sourceDocuments.consigneeId, consignee.id))
        .leftJoin(responsiblePersons, eq(sourceDocuments.recipientMolId, responsiblePersons.id))
        .leftJoin(sites, eq(sourceDocuments.siteId, sites.id))
        .where(eq(sourceDocuments.id, req.params.id))
        .limit(1);
      if (!row) return reply.code(404).send({ error: 'not_found' });
      const sd = row.sd;
      if (!(await sourceDocumentVisible(app, req.user, sd))) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const items = await app.db
        .select()
        .from(sourceDocumentItems)
        .where(eq(sourceDocumentItems.sourceDocumentId, sd.id))
        .orderBy(sourceDocumentItems.lineNo);
      const attachments = await app.db
        .select()
        .from(sourceDocumentAttachments)
        .where(eq(sourceDocumentAttachments.sourceDocumentId, sd.id));
      // Validation на лету. В БД лежит snapshot первой проверки (момент
      // распознавания), но логика валидатора иногда меняется (например,
      // переход на price из графы 4 + sum из графы 9 с пересчётом
      // qty × price ≈ sum / (1 + ставка/100)). Чтобы Alert «Расхождения
      // в суммах» отражал актуальную логику, а не устарел вместе с
      // конкретным документом, пересчитываем validation по текущим
      // данным items + шапке. Стоимость операции — O(n) по строкам.
      const liveValidation = mergePersistentUpdWarnings(
        sd.validation,
        validateUpdTotals(
        {
          totalSum: sd.totalSum != null ? Number(sd.totalSum) : null,
          vatSum: sd.vatSum != null ? Number(sd.vatSum) : null,
          itemsCount: null,
          items: items.map((it) => ({
            qty: it.qty != null ? Number(it.qty) : null,
            price: it.price != null ? Number(it.price) : null,
            sum: it.sum != null ? Number(it.sum) : null,
            vatRate: it.vatRate != null ? Number(it.vatRate) : null,
            vatSum: it.vatSum != null ? Number(it.vatSum) : null,
          })),
        },
          // Эвристика подозрения — только для распознанных документов: у XML и
          // ручного ввода точная дробная цена ошибкой не является.
          { detectRecognitionWarnings: sd.llmProviderId != null },
        ),
      );
      const workHealth = await sourceDocumentWorkHealth(app, sd);
      const base = sdRow(sd, {
        supplierName: row.supplierName,
        contractorName: row.contractorName,
        recipientName: row.recipientName,
        buyerName: row.buyerName,
        consigneeName: row.consigneeName,
        supplierInn: row.supplierInn,
        buyerInn: row.buyerInn,
        consigneeInn: row.consigneeInn,
        recipientMolName: row.recipientMolName,
        siteName: row.siteName,
        fromSupplierPortal: row.fromSupplierPortal,
        groupId: row.groupId,
        groupRevision: row.groupRevision,
        portalGroupId: row.portalGroupId,
        portalGroupSize: row.portalGroupSize,
        legalUploadDeliveryDisplayId: row.legalUploadDeliveryDisplayId,
        ...(await machineMergeFields(row.portalGroupId, req.user?.role)),
        workHealth,
      });

      // Комментарий поставщика к поставке. Персональных данных здесь нет
      // (контактные поля убраны миграцией 0082), поэтому отдаём всем, кто
      // вообще видит документ — инспектору на объекте он тоже полезен.
      let submission: { comment: string | null; submittedAt: string } | null = null;
      if (row.fromSupplierPortal) {
        // Отправок на одном пакете может быть несколько (тот же комплект
        // прислали повторно) — показываем последнюю.
        const [ev] = await app.db
          .select({
            comment: ingestEvents.submissionComment,
            createdAt: ingestEvents.createdAt,
          })
          .from(ingestEvents)
          .where(
            and(
              eq(ingestEvents.channel, 'public'),
              drSql`${ingestEvents.bundleId} = (
                select coalesce(b.parent_bundle_id, b.id)
                  from ${sourceBundles} b
                 where b.id = ${sd.bundleId}
              )`,
            ),
          )
          .orderBy(desc(ingestEvents.createdAt))
          .limit(1);
        if (ev) {
          submission = { comment: ev.comment, submittedAt: ev.createdAt.toISOString() };
        }
      }

      // Файлы поставки, сохранённые без распознавания. Берутся с КОРНЕВОГО
      // пакета: накладные router разворачивает в дочерний, а сертификаты висят
      // на родителе — иначе в карточке накладной блок был бы пуст. У документа
      // без пакета (загружен поштучно) дополнительных файлов быть не может.
      //
      // Строку, из которой вырос САМ этот документ, из блока убираем: файл уже
      // показан как оригинал документа, и висеть приложением к себе же он не
      // должен. Актуально для заглушек — у них исход строки «документ есть», но
      // у исторических строк исход мог остаться прежним.
      const extraFiles = sd.bundleId
        ? (await selectExtraFiles(app.db, sd.bundleId)).filter(
            (r) => r.stubDocumentId !== sd.id && !r.createdDocumentIds.includes(sd.id),
          )
        : [];

      // Дубликаты — только порталу: планшет дотягивает документы этим же
      // маршрутом, а поле ему не нужно (лишние запросы на каждый документ).
      // Наблюдателю — тоже нет: копии ищутся по всей базе и несут название
      // чужого объекта.
      const duplicateTrail =
        req.user?.role === 'inspector_kpp' || req.user?.role === 'observer'
          ? null
          : await loadDuplicateTrail(app.db, sd);

      // Сортировка строк по флагу `classify=1` (только admin, сортировка включена). Без
      // флага поля нет вовсе: ответ не меняется ни на байт — его читает планшет.
      const classification = await classificationForRead({
        db: app.db,
        query: req.query,
        role: req.user?.role,
        source: 'source_document',
        log: req.log,
        loadRows: async () =>
          items.map((i) => ({ rowKey: `sdi:${i.id}`, name: i.nameRaw, unit: i.unit })),
      });

      return {
        ...base,
        validation: liveValidation,
        items: items.map(itemDto),
        attachments: attachments.map(attachmentDto),
        extraFiles: extraFiles.map(extraFileDto),
        submission,
        duplicateTrail,
        ...(classification ? { classification } : {}),
      };
    },
  );

  // Ссылка на дополнительный файл поставки, открытая из карточки документа.
  // Права те же, что у оригинала документа: сам файл ими и защищён.
  app.get(
    '/api/v1/source-documents/:id/extra/:itemId/url',
    {
      preHandler: [app.authenticate],
      schema: {
        params: z.object({ id: z.string().uuid(), itemId: z.string().uuid() }),
        response: { 200: SourceDocumentFileResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const [sd] = await app.db
        .select({
          bundleId: sourceDocuments.bundleId,
          siteId: sourceDocuments.siteId,
          contractorId: sourceDocuments.contractorId,
          recipientSource: sourceDocuments.recipientSource,
          isTechnical: sourceDocuments.isTechnical,
        })
        .from(sourceDocuments)
        .where(eq(sourceDocuments.id, req.params.id))
        .limit(1);
      if (!sd || !(await sourceDocumentVisible(app, req.user, sd))) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const link = await presignExtraFile(app, req.log, sd.bundleId, req.params.itemId);
      if (!link.ok) return reply.code(404).send({ error: link.error });
      return { url: link.url, filename: link.filename, mimeType: link.mimeType };
    },
  );

  // Скачивание дополнительного файла поставки: поток через бэкенд с
  // Content-Disposition: attachment. Presigned-ссылка (маршрут `/url` выше) для
  // этого не годится — S3 отдаёт файл inline, и браузер jpg/pdf показал бы
  // вкладкой вместо сохранения. Карточке документа нужно именно сохранение,
  // поэтому presigned URL наружу здесь не выходит вовсе.
  app.get(
    '/api/v1/source-documents/:id/extra/:itemId/raw',
    {
      preHandler: [app.authenticate],
      schema: {
        params: z.object({ id: z.string().uuid(), itemId: z.string().uuid() }),
      },
    },
    async (req, reply) => {
      // Права и принадлежность файла — теми же двумя проверками, что и у `/url`.
      const [sd] = await app.db
        .select({
          bundleId: sourceDocuments.bundleId,
          siteId: sourceDocuments.siteId,
          contractorId: sourceDocuments.contractorId,
          recipientSource: sourceDocuments.recipientSource,
          isTechnical: sourceDocuments.isTechnical,
        })
        .from(sourceDocuments)
        .where(eq(sourceDocuments.id, req.params.id))
        .limit(1);
      if (!sd || !(await sourceDocumentVisible(app, req.user, sd))) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const link = await presignExtraFile(app, req.log, sd.bundleId, req.params.itemId);
      if (!link.ok) return reply.code(404).send({ error: link.error });

      let upstream: Response;
      try {
        upstream = await fetchPresignedForStream(link.url, {
          log: req.log,
          logContext: { proxy: 'extra', itemId: req.params.itemId },
        });
      } catch (err) {
        req.log.warn({ err, itemId: req.params.itemId }, 'S3 fetch failed (extra)');
        return reply.code(502).send({ error: 's3_unavailable' });
      }
      // Условных заголовков не шлём, диапазонов не запрашиваем — 206/304 здесь
      // взяться неоткуда, любой не-2xx означает проблему на стороне S3. Пустое
      // тело при 200 — тоже: файлы нулевой длины отсеиваются ещё на приёме.
      if (!upstream.ok || !upstream.body) {
        req.log.warn(
          { status: upstream.status, itemId: req.params.itemId },
          'S3 returned non-OK for extra download',
        );
        await discardBody(upstream);
        return reply.code(502).send({ error: 's3_unavailable' });
      }

      const len = upstream.headers.get('content-length');
      if (len) reply.header('content-length', len);
      reply.header('content-type', link.mimeType ?? 'application/octet-stream');
      reply.header(
        'content-disposition',
        `attachment; filename*=UTF-8''${encodeURIComponent(link.filename)}`,
      );
      reply.header('cache-control', 'private, max-age=300');
      return reply.send(Readable.fromWeb(upstream.body as never));
    },
  );

  app.get(
    '/api/v1/source-documents/:id/file',
    {
      preHandler: [app.authenticate],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        response: { 200: SourceDocumentFileResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      // Права те же, что у карточки документа: одно правило на все маршруты,
      // иначе следующая правка ролей разойдётся с одной из копий.
      const [visible] = await app.db
        .select({
          siteId: sourceDocuments.siteId,
          contractorId: sourceDocuments.contractorId,
          // Без recipient_source проверка пропустила бы автоподставленного
          // подрядчика и отдала оригинал файла — см. contractor-scope.ts.
          recipientSource: sourceDocuments.recipientSource,
          isTechnical: sourceDocuments.isTechnical,
        })
        .from(sourceDocuments)
        .where(eq(sourceDocuments.id, req.params.id))
        .limit(1);
      if (!visible || !(await sourceDocumentVisible(app, req.user, visible))) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const att = await findOriginalAttachment(app, req.params.id);
      if (!att) return reply.code(404).send({ error: 'no_attachment' });
      try {
        const url = await presign({ method: 'GET', key: att.s3Key, expiresIn: 3600 });
        return { url, filename: att.filename, mimeType: att.mimeType };
      } catch (err) {
        req.log.warn({ err, key: att.s3Key }, 'presign failed');
        return reply.code(404).send({ error: 'presign_failed' });
      }
    },
  );

  // Стрим оригинала через бэкенд — same-origin для CSP `frame-src 'self' blob:`.
  // Браузер вызывает этот URL из <iframe>; presigned URL на S3 не покидает сервер.
  app.get(
    '/api/v1/source-documents/:id/file/raw',
    {
      preHandler: [app.authenticate],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        querystring: z.object({
          attachmentId: z.string().uuid().optional(),
          // download=1 — явно просим Content-Disposition: attachment вместо
          // inline. Используется кнопкой «Скачать оригинал» в модалке
          // деталей УПД (для xlsx attachment ставится автоматически по
          // mime-типу, см. ниже; флаг нужен в основном для PDF/изображений).
          download: z.enum(['1']).optional(),
        }),
      },
    },
    async (req, reply) => {
      // Права те же, что у карточки документа: одно правило на все маршруты,
      // иначе следующая правка ролей разойдётся с одной из копий.
      const [visible] = await app.db
        .select({
          siteId: sourceDocuments.siteId,
          contractorId: sourceDocuments.contractorId,
          // Без recipient_source проверка пропустила бы автоподставленного
          // подрядчика и отдала оригинал файла — см. contractor-scope.ts.
          recipientSource: sourceDocuments.recipientSource,
          isTechnical: sourceDocuments.isTechnical,
        })
        .from(sourceDocuments)
        .where(eq(sourceDocuments.id, req.params.id))
        .limit(1);
      if (!visible || !(await sourceDocumentVisible(app, req.user, visible))) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // Если передан attachmentId — отдаём именно его (нужно для пакетов
      // ТН, где несколько фото в одном source_document). Иначе fallback на
      // «первый original» (текущее поведение для УПД с одним PDF).
      let att: typeof sourceDocumentAttachments.$inferSelect | null = null;
      if (req.query.attachmentId) {
        const [a] = await app.db
          .select()
          .from(sourceDocumentAttachments)
          .where(
            and(
              eq(sourceDocumentAttachments.id, req.query.attachmentId),
              eq(sourceDocumentAttachments.sourceDocumentId, req.params.id),
            ),
          )
          .limit(1);
        att = a ?? null;
      } else {
        att = await findOriginalAttachment(app, req.params.id);
      }
      if (!att) return reply.code(404).send({ error: 'no_attachment' });

      let signedUrl: string;
      try {
        signedUrl = await presign({ method: 'GET', key: att.s3Key, expiresIn: 60 });
      } catch (err) {
        req.log.warn({ err, key: att.s3Key }, 'presign failed (raw)');
        return reply.code(404).send({ error: 'presign_failed' });
      }

      const upstreamHeaders: Record<string, string> = {};
      const range = req.headers.range;
      if (typeof range === 'string') upstreamHeaders.range = range;
      const inm = req.headers['if-none-match'];
      if (typeof inm === 'string') upstreamHeaders['if-none-match'] = inm;
      const ims = req.headers['if-modified-since'];
      if (typeof ims === 'string') upstreamHeaders['if-modified-since'] = ims;

      let upstream: Response;
      try {
        upstream = await fetchPresignedForStream(signedUrl, {
          headers: upstreamHeaders,
          log: req.log,
          logContext: { proxy: 'raw', key: att.s3Key },
        });
      } catch (err) {
        req.log.warn({ err, key: att.s3Key }, 'S3 fetch failed');
        return reply.code(502).send({ error: 's3_unavailable' });
      }

      const ok = upstream.ok || upstream.status === 206 || upstream.status === 304;
      if (!ok) {
        req.log.warn(
          { status: upstream.status, key: att.s3Key },
          'S3 returned non-OK for raw fetch',
        );
        await discardBody(upstream);
        return reply.code(502).send({ error: 's3_unavailable' });
      }

      reply.code(upstream.status);
      for (const h of [
        'content-length',
        'content-range',
        'accept-ranges',
        'etag',
        'last-modified',
      ]) {
        const v = upstream.headers.get(h);
        if (v) reply.header(h, v);
      }
      // mime_type в БД nullable: у старых вложений его нет, и заголовок
      // уходил пустым — браузер не открывал ни PDF, ни скан. Восстанавливаем
      // тип по расширению; неизвестное остаётся octet-stream.
      //
      // Один resolvedMimeType на оба заголовка: если оставить проверку Excel
      // на исходном att.mimeType, xlsx без mime получил бы верный
      // content-type, но inline-disposition — и загрузка в iframe снова
      // запустила бы автоскачивание, от которого эта ветка и защищает.
      const resolvedMimeType = att.mimeType ?? mimeByFilename(att.filename);
      reply.header('content-type', resolvedMimeType);
      // PDF и изображения встроены в iframe/<Image> на портале — отдаём
      // inline, чтобы Chrome открыл свой viewer. Excel браузер inline не
      // показывает (нет viewer'а) — при inline-CD загрузка iframe запускает
      // автоматическое скачивание файла. Фронт для xlsx и не подставляет
      // этот URL в iframe, но даже если по ошибке подставит — серверная
      // автозащита: для xlsx-mime отдаём attachment и явное `download=1`
      // — клиент сохранит файл через apiDownload, а не «как-будто-вьюер».
      const isExcelMime =
        resolvedMimeType.includes('spreadsheetml') ||
        resolvedMimeType === 'application/vnd.ms-excel';
      const wantAttachment = req.query.download === '1' || isExcelMime;
      reply.header(
        'content-disposition',
        `${wantAttachment ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(att.filename)}`,
      );
      reply.header('cache-control', 'private, max-age=300');

      if (upstream.status === 304 || !upstream.body) {
        return reply.send();
      }
      return reply.send(Readable.fromWeb(upstream.body as never));
    },
  );

  // Какие страницы исходного файла принадлежат этому документу.
  //
  // Пакет из одного PDF режется на несколько УПД, но вложением к каждой
  // карточке остаётся ФАЙЛ ЦЕЛИКОМ: страницы физически не вырезаются. Поэтому
  // вьюер открывал двадцатистраничный скан с первой страницы, а в позициях был
  // документ со страниц 17–20 — со стороны это выглядело как «распознало чужое».
  //
  // Отдельным маршрутом, а не полем SourceDocumentDetailSchema: ту же схему
  // отдаёт /sync, и новое поле уехало бы на планшет, которому оно не нужно.
  app.get(
    '/api/v1/source-documents/:id/pages',
    {
      preHandler: [app.authenticate],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        response: { 200: SourceDocumentPagesResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      // Права те же, что у карточки и у оригинала файла.
      const [sd] = await app.db
        .select({
          siteId: sourceDocuments.siteId,
          contractorId: sourceDocuments.contractorId,
          recipientSource: sourceDocuments.recipientSource,
          isTechnical: sourceDocuments.isTechnical,
        })
        .from(sourceDocuments)
        .where(eq(sourceDocuments.id, req.params.id))
        .limit(1);
      if (!sd || !(await sourceDocumentVisible(app, req.user, sd))) {
        return reply.code(404).send({ error: 'not_found' });
      }

      const segments = await app.db
        .select({ pageRefs: bundleSegments.pageRefs })
        .from(bundleSegments)
        .where(eq(bundleSegments.sourceDocumentId, req.params.id));
      const refs = segments.flatMap((seg) => seg.pageRefs ?? []);
      if (refs.length === 0) return { attachments: [] };

      const attachments = await app.db
        .select({ id: sourceDocumentAttachments.id, s3Key: sourceDocumentAttachments.s3Key })
        .from(sourceDocumentAttachments)
        .where(eq(sourceDocumentAttachments.sourceDocumentId, req.params.id));
      if (attachments.length === 0) return { attachments: [] };

      // Страница адресуется строкой реестра, а не вложением: registry_item_id →
      // input_s3_key → тот же ключ у вложения документа. Ключ переживает
      // пересборку, чего не даёт порядковый номер файла.
      const registryIds = [
        ...new Set(refs.map((r) => r.registryItemId).filter((v): v is string => v != null)),
      ];
      const registryRows = registryIds.length
        ? await app.db
            .select({ id: bundleImportItems.id, inputS3Key: bundleImportItems.inputS3Key })
            .from(bundleImportItems)
            .where(inArray(bundleImportItems.id, registryIds))
        : [];
      const keyByRegistry = new Map(registryRows.map((r) => [r.id, r.inputS3Key]));
      const attachmentByKey = new Map(attachments.map((a) => [a.s3Key, a.id]));

      const pagesByAttachment = new Map<string, Set<number>>();
      for (const ref of refs) {
        const key = ref.registryItemId != null ? keyByRegistry.get(ref.registryItemId) : null;
        // Пакеты старше реестра строки не имеют вовсе. Привязать страницу к
        // файлу там можно только когда файл один — иначе молчим, чтобы не
        // отправить вьюер на страницу чужого вложения.
        const attachmentId =
          (key != null ? attachmentByKey.get(key) : undefined) ??
          (attachments.length === 1 ? attachments[0]!.id : undefined);
        if (attachmentId == null) continue;
        const pages = pagesByAttachment.get(attachmentId) ?? new Set<number>();
        pages.add(ref.pageInFile);
        pagesByAttachment.set(attachmentId, pages);
      }

      return {
        attachments: [...pagesByAttachment.entries()].map(([attachmentId, pages]) => ({
          attachmentId,
          pages: [...pages].sort((a, b) => a - b),
        })),
      };
    },
  );

  app.post(
    '/api/v1/source-documents/upload-upd',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        body: ManualUpdUploadRequestSchema,
        response: {
          201: ManualUpdUploadResponseSchema,
          400: ErrorResponseSchema,
          409: UpdDuplicateConflictSchema.or(ErrorResponseSchema),
        },
      },
    },
    async (req, reply) => {
      let parsed;
      try {
        parsed = parseUpdXml(req.body.xml);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return reply.code(400).send({ error: 'upd_parse_failed', message: msg });
      }

      const supplierId = await findOrCreateCounterparty(app, parsed.supplier, 'supplier');
      const recipientId = parsed.recipient
        ? await findOrCreateCounterparty(app, parsed.recipient, 'customer')
        : null;
      const { contractorId, siteId, replaceExistingId, expectedDate } = req.body;

      const docDate = parsed.docDate ? new Date(parsed.docDate) : null;
      const duplicate = await findUpdDuplicate(app, {
        supplierId,
        docNumber: parsed.docNumber,
        docDate,
      });
      if (duplicate && duplicate.id !== replaceExistingId) {
        return reply.code(409).send(duplicateConflictPayload(duplicate));
      }
      if (duplicate && replaceExistingId === duplicate.id) {
        try {
          await deleteUpdWithRefsCheck(app, duplicate.id, req.user?.id ?? null, req.log);
        } catch (err) {
          if (err instanceof HasReferencesError) {
            return reply.code(409).send({ error: 'has_references', message: err.message });
          }
          throw err;
        }
      }

      const validation = validateUpdTotals({
        totalSum: parsed.totalSum,
        vatSum: parsed.vatSum,
        items: parsed.items,
      });

      const [created] = await app.db
        .insert(sourceDocuments)
        .values({
          kind: 'upd',
          direction: req.body.direction,
          origin: 'manual_xml',
          supplierId,
          supplierInnRaw: parsed.supplier.inn ?? null,
          recipientId,
          // Покупатель документа. Раньше XML-путь писал распознанного получателя
          // только в recipient_id, и в списке колонка «Покупатель» у таких
          // документов оставалась пустой: бэкфилл миграции 0083 закрыл лишь то,
          // что было в базе на момент миграции, а новые записи приходили без
          // buyer_*.
          //
          // Здесь копируем не «операционного получателя», а распознанную сторону:
          // recipientId на этом маршруте всегда собран из parsed.recipient, чем
          // и отличается от outbound-документов, где то же поле позже правит
          // человек в карточке. Поэтому копия безопасна для обоих направлений.
          buyerId: recipientId,
          buyerNameRaw: parsed.recipient?.name ?? null,
          buyerInnRaw: parsed.recipient?.inn ?? null,
          contractorId,
          recipientSource: manualRecipientSource({
            direction: req.body.direction,
            contractorId,
            recipientMolId: null,
          }),
          siteId,
          docNumber: parsed.docNumber,
          docDate,
          expectedDate: expectedDate ? new Date(expectedDate) : null,
          totalSum: parsed.totalSum?.toString() ?? null,
          vatSum: parsed.vatSum?.toString() ?? null,
          validation,
          status: 'parsed',
          // Привязываем УПД к пользователю, который её загрузил, — нужно
          // мобильному клиенту для кнопки «☎ менеджер» в шапке материалов.
          createdByUserId: req.user?.id ?? null,
        })
        .returning({ id: sourceDocuments.id });
      if (!created) throw new Error('Failed to insert source_document');

      if (parsed.items.length) {
        const itemsWithMaterial = await Promise.all(
          parsed.items.map(async (it) => ({
            sourceDocumentId: created.id,
            materialId: await findOrCreateMaterial(app, { name: it.nameRaw, unit: it.unit }),
            nameRaw: it.nameRaw,
            qty: it.qty.toString(),
            unit: it.unit,
            price: it.price?.toString() ?? null,
            sum: it.sum?.toString() ?? null,
            vatRate: it.vatRate?.toString() ?? null,
            vatSum: it.vatSum?.toString() ?? null,
            lineNo: it.lineNo,
          })),
        );
        await app.db.insert(sourceDocumentItems).values(itemsWithMaterial);
      }

      reply.code(201);
      return { id: created.id, itemsCount: parsed.items.length };
    },
  );

  // ──────────── PDF УПД: загрузка в очередь ────────────
  // Файл и метаданные принимаются multipart/form-data. Распознавание идёт
  // в фоне (apps/api/src/worker.ts), модалка на фронте закрывается сразу.
  // Идемпотентность: повторная загрузка того же файла у того же подрядчика
  // возвращает существующий документ с alreadyExists=true (нового джоба
  // не ставим).
  app.post(
    '/api/v1/source-documents/upload-upd-pdf',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
    },
    async (req, reply) => {
      const mp = req as unknown as {
        file: () => Promise<
          | {
              filename: string;
              mimetype: string;
              toBuffer: () => Promise<Buffer>;
              fields: Record<string, { value?: string } | undefined>;
            }
          | undefined
        >;
      };
      const fileData = await mp.file();
      if (!fileData) {
        return reply.code(400).send({ error: 'no_file', message: 'Файл не приложен' });
      }
      const format = detectUpdFileFormat(fileData.mimetype, fileData.filename);
      if (!format) {
        return reply.code(400).send({
          error: 'bad_mime',
          message: 'Ожидается PDF или Excel (xlsx) файл',
        });
      }

      const rawFields: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(fileData.fields)) {
        if (v && typeof v === 'object' && 'value' in v && typeof v.value === 'string') {
          rawFields[k] = v.value;
        }
      }
      const meta = UpdPdfQueueRequestSchema.safeParse(rawFields);
      if (!meta.success) {
        return reply.code(400).send({
          error: 'bad_request',
          message: meta.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        });
      }
      const { direction, contractorId, recipientMolId, siteId, expectedDate } = meta.data;

      const buffer = await fileData.toBuffer();
      if (buffer.length === 0) {
        return reply.code(400).send({ error: 'empty_file', message: 'Файл пустой' });
      }

      const contentHash = createHash('sha256').update(buffer).digest('hex');

      // Идемпотентность по content_hash среди живых документов.
      // parse_failed / archived не блокируют повторную загрузку
      // — пользователь мог исправить файл и хочет попробовать снова.
      // Если contractorId указан — дополнительно фильтруем по нему,
      // чтобы один и тот же шаблон у разных подрядчиков не сливался.
      const existingWhere = [
        eq(sourceDocuments.contentHash, contentHash),
        inArray(sourceDocuments.status, ['queued', 'processing', 'parsed', 'needs_resolution']),
      ];
      if (contractorId) {
        existingWhere.push(eq(sourceDocuments.contractorId, contractorId));
      }
      const [existing] = await app.db
        .select()
        .from(sourceDocuments)
        .where(and(...existingWhere))
        .limit(1);
      if (existing) {
        const names = await loadSdNames(app, existing);
        const body = {
          created: sdRow(existing, names),
          alreadyExists: true,
        };
        return UpdPdfQueueResponseSchema.parse(body);
      }

      // S3 загрузка перед INSERT — если упадёт, документа в БД не появится.
      // Ключ: {site.code}/{contractor.inn}__{slug(name)}/source-documents/{id}/source.pdf.
      // Когда получатель — МОЛ или не указан, подрядчика для пути нет;
      // buildS3Key падает обратно на 'unknown' в этом сегменте.
      const newId = randomUUID();
      const [pdfSite] = await app.db
        .select({ code: sites.code })
        .from(sites)
        .where(eq(sites.id, siteId))
        .limit(1);
      const [pdfCp] = contractorId
        ? await app.db
            .select({ inn: counterparties.inn, name: counterparties.name })
            .from(counterparties)
            .where(eq(counterparties.id, contractorId))
            .limit(1)
        : [];
      const s3Key = buildS3Key({
        site: pdfSite ?? null,
        counterparty: pdfCp ?? null,
        entityType: 'source-documents',
        entityId: newId,
        filename: `source.${format.ext}`,
      });
      try {
        await putObject(s3Key, buffer, format.mimeType);
      } catch (err) {
        req.log.error({ err }, 's3 putObject failed for upd file');
        return reply.code(503).send({ error: 's3_unavailable', message: 'S3 недоступен' });
      }

      const now = new Date();
      const [created] = await app.db
        .insert(sourceDocuments)
        .values({
          id: newId,
          kind: 'upd',
          direction,
          origin: 'manual_pdf',
          contractorId: contractorId ?? null,
          recipientMolId: recipientMolId ?? null,
          // Получателя выбрал человек в форме — см. manualRecipientSource.
          recipientSource: manualRecipientSource({
            direction,
            contractorId: contractorId ?? null,
            recipientMolId: recipientMolId ?? null,
          }),
          siteId,
          expectedDate: expectedDate ? new Date(expectedDate) : null,
          status: 'queued',
          contentHash,
          originalFilename: fileData.filename,
          queuedAt: now,
          parsedAt: now,
          // См. комментарий в /upload-upd: пробрасываем автора для мобильного.
          createdByUserId: req.user?.id ?? null,
        })
        .returning();
      if (!created) throw new Error('Failed to insert source_document');

      await app.db.insert(sourceDocumentAttachments).values({
        sourceDocumentId: created.id,
        s3Key,
        filename: fileData.filename || `source.${format.ext}`,
        mimeType: format.mimeType,
        sizeBytes: buffer.length,
        role: 'original',
      });

      const job = await app.queues.updParse.add('parse', {
        sourceDocumentId: created.id,
        s3Key,
      });
      if (job.id) {
        await app.db
          .update(sourceDocuments)
          .set({ jobId: job.id })
          .where(eq(sourceDocuments.id, created.id));
      }

      const names = await loadSdNames(app, created);
      reply.code(201);
      return UpdPdfQueueResponseSchema.parse({
        created: { ...sdRow(created, names), jobAttempts: 0 },
        alreadyExists: false,
      });
    },
  );

  // ──────────── Накладные (ТН-2116 + ОС-2): загрузка пакета файлов ─────────
  // Юзер кладёт ПАКЕТ изображений (лицевая+оборотная одной ТН, или две ОС-2,
  // или микс «ТН + ОС-2 + паспорт качества + рукописная»). Все файлы пишутся
  // в S3 и регистрируются в source_bundles. На пакет создаётся одна
  // техническая запись source_documents (kind='transport_waybill', status='queued') —
  // под ней висят attachments и сидит job в очереди. Worker (см.
  // handleWaybillBundleJob) запускает vision-LLM, получает массив документов
  // и:
  //   - если массив пустой → bundle=parse_failed, тех. документ помечается
  //     no_waybill_found, никаких реальных строк в «Ожидаемых» не появляется.
  //   - иначе создаёт N реальных source_documents (kind=transport_waybill
  //     или os2_transfer по форме), привязывает к каждому копию пакета
  //     attachments, удаляет техническую запись.
  app.post(
    '/api/v1/source-documents/upload-waybill',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
    },
    async (req, reply) => {
      const mp = req as unknown as {
        files: (opts?: { limits?: { files?: number; fileSize?: number } }) => AsyncIterable<{
          filename: string;
          mimetype: string;
          toBuffer: () => Promise<Buffer>;
          fields: Record<string, { value?: string } | undefined>;
        }>;
      };

      // Собираем все файлы пакета + поля метаданных. Поля multipart лежат
      // как «псевдо-файлы» с .value, разбираемся отдельно. Глобальный
      // лимит multipart — 1 файл; для пакета ТН переопределяем на 20
      // (типичный пакет — 2–5 фото, но мобильные клиенты могут пакетно
      // фотать оба разворота + сопроводилки).
      const collected: Array<{ filename: string; mimetype: string; buffer: Buffer }> = [];
      const rawFields: Record<string, string | undefined> = {};
      let lastFields: Record<string, { value?: string } | undefined> = {};
      for await (const part of mp.files({ limits: { files: 20, fileSize: 10 * 1024 * 1024 } })) {
        // Поля из формы тоже идут в .files() с заполненным fields.
        // Запоминаем последний набор fields — они одинаковы у всех parts.
        lastFields = part.fields;
        const buf = await part.toBuffer();
        if (buf.length === 0) continue;
        const mime = (part.mimetype ?? '').toLowerCase();
        const isImage =
          mime.startsWith('image/') || /\.(jpg|jpeg|png|webp|heic|heif)$/i.test(part.filename);
        const isPdf = mime.includes('pdf') || /\.pdf$/i.test(part.filename);
        if (!isImage && !isPdf) {
          // Молча пропускаем неподдерживаемые типы — это могут быть поля
          // form-data, ошибочно прилетевшие через .files().
          continue;
        }
        collected.push({ filename: part.filename, mimetype: part.mimetype, buffer: buf });
      }
      for (const [k, v] of Object.entries(lastFields)) {
        if (v && typeof v === 'object' && 'value' in v && typeof v.value === 'string') {
          rawFields[k] = v.value;
        }
      }

      if (collected.length === 0) {
        return reply.code(400).send({ error: 'no_files', message: 'Не приложен ни один файл' });
      }

      const meta = UpdPdfQueueRequestSchema.safeParse(rawFields);
      if (!meta.success) {
        return reply.code(400).send({
          error: 'bad_request',
          message: meta.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        });
      }
      const { direction, contractorId, recipientMolId, siteId, expectedDate } = meta.data;

      // Идемпотентность по совокупному хешу пакета: сортируем хеши отдельных
      // файлов и берём sha256 от их конкатенации. Тот же набор фоток в разном
      // порядке → тот же bundleHash → возвращаем технический документ
      // существующего пакета (как alreadyExists=true).
      const fileHashes = collected
        .map((f) => createHash('sha256').update(f.buffer).digest('hex'))
        .sort();
      const bundleHash = createHash('sha256').update(fileHashes.join('|')).digest('hex');

      // Уникальный индекс на source_bundles.bundle_hash гарантирует, что
      // повторная загрузка того же набора файлов попадёт в существующую
      // запись. Возможны три случая:
      //   1. Bundle есть, к нему привязан хотя бы один source_document
      //      (тех. или реальный) → возвращаем alreadyExists.
      //   2. Bundle есть, но все его документы удалены или сам он в
      //      parse_failed → «переиспользуем»: сбрасываем status='queued',
      //      создаём новый тех. документ + attachments, кладём в очередь.
      //   3. Bundle нет → INSERT нового.
      const [existingBundle] = await app.db
        .select()
        .from(sourceBundles)
        .where(eq(sourceBundles.bundleHash, bundleHash))
        .limit(1);
      if (existingBundle) {
        const [existingDoc] = await app.db
          .select()
          .from(sourceDocuments)
          .where(eq(sourceDocuments.bundleId, existingBundle.id))
          .limit(1);
        if (existingDoc) {
          const names = await loadSdNames(app, existingDoc);
          return UpdPdfQueueResponseSchema.parse({
            created: sdRow(existingDoc, names),
            alreadyExists: true,
          });
        }
        // Bundle есть, но «осиротевший» — перезапускаем распознавание.
      }

      const [wbSite] = await app.db
        .select({ code: sites.code })
        .from(sites)
        .where(eq(sites.id, siteId))
        .limit(1);
      const [wbCp] = contractorId
        ? await app.db
            .select({ inn: counterparties.inn, name: counterparties.name })
            .from(counterparties)
            .where(eq(counterparties.id, contractorId))
            .limit(1)
        : [];

      // 1) Создаём (или переиспользуем существующий «осиротевший») bundle.
      let bundle: typeof sourceBundles.$inferSelect;
      if (existingBundle) {
        // Переиспользование: сбрасываем статус и метаданные перезагрузки,
        // bundle_hash остаётся (уникальный индекс не пересоздаётся).
        const [updated] = await app.db
          .update(sourceBundles)
          .set({
            direction,
            siteId,
            contractorId: contractorId ?? null,
            recipientMolId: recipientMolId ?? null,
            expectedDate: expectedDate ? new Date(expectedDate) : null,
            status: 'queued',
            parseErrorCode: null,
            parseErrorMessage: null,
            docCount: 0,
            dispatchGeneration: drSql`${sourceBundles.dispatchGeneration} + 1`,
            createdByUserId: req.user?.id ?? existingBundle.createdByUserId,
            updatedAt: new Date(),
          })
          .where(eq(sourceBundles.id, existingBundle.id))
          .returning();
        if (!updated) throw new Error('Failed to update existing source_bundle');
        bundle = updated;
      } else {
        const [inserted] = await app.db
          .insert(sourceBundles)
          .values({
            bundleHash,
            direction,
            siteId,
            contractorId: contractorId ?? null,
            recipientMolId: recipientMolId ?? null,
            expectedDate: expectedDate ? new Date(expectedDate) : null,
            status: 'queued',
            createdByUserId: req.user?.id ?? null,
          })
          .returning();
        if (!inserted) throw new Error('Failed to insert source_bundles');
        bundle = inserted;
      }

      // 2) Грузим файлы в S3 под bundle.id.
      const attachmentsToInsert: Array<{
        s3Key: string;
        filename: string;
        mimeType: string;
        sizeBytes: number;
      }> = [];
      try {
        for (let i = 0; i < collected.length; i++) {
          const f = collected[i]!;
          const safeName = f.filename.replace(/[/\\]/g, '_').slice(-100) || `page-${i + 1}.bin`;
          const s3Key = buildS3Key({
            site: wbSite ?? null,
            counterparty: wbCp ?? null,
            entityType: 'source-documents',
            entityId: bundle.id,
            filename: `wb-${i + 1}-${safeName}`,
          });
          await putObject(s3Key, f.buffer, f.mimetype || 'application/octet-stream');
          attachmentsToInsert.push({
            s3Key,
            filename: safeName,
            mimeType: f.mimetype || 'application/octet-stream',
            sizeBytes: f.buffer.length,
          });
        }
      } catch (err) {
        req.log.error({ err }, 's3 putObject failed for waybill bundle');
        await app.db
          .update(sourceBundles)
          .set({
            status: 'parse_failed',
            parseErrorCode: 'internal_error',
            parseErrorMessage: 's3_unavailable',
            updatedAt: new Date(),
          })
          .where(eq(sourceBundles.id, bundle.id));
        return reply.code(503).send({ error: 's3_unavailable', message: 'S3 недоступен' });
      }

      // 3) Техническая source_document для пакета. Worker после распознавания
      // удалит её и вставит N реальных документов.
      const now = new Date();
      const [tech] = await app.db
        .insert(sourceDocuments)
        .values({
          kind: 'transport_waybill',
          // Служебная запись: исключается из /sync, списка и экспорта. Флагом,
          // а не по kind — у реальных накладных тот же kind.
          isTechnical: true,
          direction,
          origin: 'manual_pdf',
          contractorId: contractorId ?? null,
          recipientMolId: recipientMolId ?? null,
          // Получателя выбрал человек в форме — см. manualRecipientSource.
          recipientSource: manualRecipientSource({
            direction,
            contractorId: contractorId ?? null,
            recipientMolId: recipientMolId ?? null,
          }),
          siteId,
          expectedDate: expectedDate ? new Date(expectedDate) : null,
          status: 'queued',
          contentHash: bundleHash,
          originalFilename: collected[0]?.filename ?? null,
          queuedAt: now,
          parsedAt: now,
          bundleId: bundle.id,
          createdByUserId: req.user?.id ?? null,
        })
        .returning();
      if (!tech) throw new Error('Failed to insert technical source_document');

      await app.db.insert(sourceDocumentAttachments).values(
        attachmentsToInsert.map((a) => ({
          sourceDocumentId: tech.id,
          s3Key: a.s3Key,
          filename: a.filename,
          mimeType: a.mimeType,
          sizeBytes: a.sizeBytes,
          role: 'original' as const,
        })),
      );

      // 4) В очередь. Worker определит формат job по наличию bundleId.
      const jobId = bundleDispatchKeyOf(bundle.id, bundle.dispatchGeneration);
      await app.db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as Db;
        await tx
          .update(sourceBundles)
          .set({ jobId })
          .where(
            and(
              eq(sourceBundles.id, bundle.id),
              eq(sourceBundles.dispatchGeneration, bundle.dispatchGeneration),
            ),
          );
        await enqueueJob(tx, {
          queue: UPD_PARSE_QUEUE,
          jobName: 'parse',
          payload: { bundleId: bundle.id, bundleGeneration: bundle.dispatchGeneration },
          dedupeKey: jobId,
        });
      });

      const names = await loadSdNames(app, tech);
      reply.code(201);
      return UpdPdfQueueResponseSchema.parse({
        created: { ...sdRow(tech, names), jobAttempts: 0 },
        alreadyExists: false,
      });
    },
  );

  // ──────────── Единый вход «Загрузить документы» (router) ────────────
  // Экспериментальный общий вход: принимает любые поддерживаемые файлы
  // (PDF/Excel/изображения), кладёт пакет как source_bundle(kind='mixed') и
  // ставит job с mode:'router'. Worker (handleDocumentRouterJob) сам
  // классифицирует каждый файл и разворачивает в существующие парсеры,
  // записывая решение в bundle_import_items. Старые точечные эндпоинты не
  // трогаются. Структурно — форк upload-waybill с расширенным accept.
  app.post(
    '/api/v1/source-documents/upload-documents',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
    },
    async (req, reply) => {
      // Разбор тела и запись пакета вынесены в domain/sourceDocuments:
      // тем же ядром пользуется публичная страница поставщика. Здесь остаётся
      // только контракт HTTP. Режимы 'legacy' сохраняют прежнее поведение
      // внутреннего входа: молчаливое отбрасывание неподдерживаемых файлов,
      // перезапуск осиротевшего пакета без окна ожидания, queue.add напрямую.
      const collected = await collectUploadParts(
        req,
        {
          maxFiles: 20,
          maxFileBytes: 10 * 1024 * 1024,
          maxTotalBytes: 20 * 1024 * 1024,
          maxFields: 20,
          maxFieldBytes: 4096,
          maxParts: 50,
        },
        'legacy',
      );
      if (!collected.ok) {
        return reply.code(413).send({
          error: collected.error,
          message: uploadLimitMessage(collected.error),
        });
      }
      if (collected.accepted.length === 0) {
        return reply.code(400).send({ error: 'no_files', message: 'Не приложен ни один файл' });
      }

      const meta = UpdPdfQueueRequestSchema.safeParse(collected.fields);
      if (!meta.success) {
        return reply.code(400).send({
          error: 'bad_request',
          message: meta.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        });
      }
      const { direction, contractorId, recipientMolId, siteId, expectedDate } = meta.data;

      const result = await ingestDocumentsBundle(
        { db: app.db, queue: app.queues.updParse, log: req.log },
        {
          files: collected.accepted,
          direction,
          siteId,
          contractorId,
          recipientMolId,
          expectedDate,
          actorUserId: req.user?.id ?? null,
          dispatch: 'direct',
          concurrency: 'legacy',
        },
      );

      if (result.outcome === 's3_unavailable') {
        return reply.code(503).send({ error: 's3_unavailable', message: 'S3 недоступен' });
      }
      // Отказа cross_scope больше нет. Он появился как защита от «прилипания»
      // к чужому пакету, но лечил следствие: bundle_hash был чистым хешем
      // содержимого под UNIQUE, поэтому тот же комплект физически не мог
      // существовать на двух объектах. Теперь в bundle_hash лежит хеш scope +
      // содержимого, пакеты по построению разные, и прилипать не к чему.
      if (result.outcome === 'reused') {
        return UploadDocumentsResponseSchema.parse({
          bundleId: result.bundleId,
          status: result.status,
          alreadyExists: true,
        });
      }

      // Файлы, не долетевшие до хранилища. Пакет при этом живёт и разбирается:
      // менеджеру сообщаем, какие именно отправить ещё раз — повторная
      // загрузка дозаполнит пробел, не пересоздавая остальные документы.
      const notStored = 'storageRejected' in result ? result.storageRejected : [];
      if (notStored.length > 0) {
        req.log.error(
          { bundleId: result.bundleId, files: notStored.map((f) => f.filename) },
          'загрузка документов: часть файлов не сохранилась в хранилище',
        );
      }

      reply.code(201);
      return UploadDocumentsResponseSchema.parse({
        bundleId: result.bundleId,
        status: 'queued',
        alreadyExists: false,
        ...(notStored.length > 0 ? { notStored: notStored.map((f) => f.filename) } : {}),
      });
    },
  );

  // ──────────── Результат импорта пачки (журнал решений router) ────────────
  app.get(
    '/api/v1/source-documents/import-result/:bundleId',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
    },
    async (req, reply) => {
      const { bundleId } = req.params as { bundleId: string };
      const [bundle] = await app.db
        .select({
          id: sourceBundles.id,
          status: sourceBundles.status,
          activeUploadGeneration: sourceBundles.activeUploadGeneration,
          siteId: sourceBundles.siteId,
        })
        .from(sourceBundles)
        .where(eq(sourceBundles.id, bundleId))
        .limit(1);
      // Наблюдатель — только пакеты своих объектов; чужой — как несуществующий.
      if (!bundle || !siteInScope(siteScopeOf(req.user), bundle.siteId)) {
        return reply.code(404).send({ error: 'not_found', message: 'Пакет не найден' });
      }
      // Только строки живой загрузки. Раньше брались все строки пакета, и у
      // перезалитого пакета рядом с активным поколением оказались бы строки
      // прошлой попытки — сводка и список показали бы каждый файл дважды.
      const rows = await selectRegistryRows(app.db, bundleId, bundle.activeUploadGeneration);

      const items = [...rows]
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .map((r) => ({
          id: r.id,
          sourceFilename: r.filename,
          detectedKind: r.detectedKind,
          confidence: r.confidence != null ? Number(r.confidence) : null,
          parserUsed: r.parserUsed,
          status: r.status,
          reason: r.reason,
          createdDocumentIds: Array.isArray(r.createdDocumentIds) ? r.createdDocumentIds : [],
        }));
      const summary = {
        created: items.filter((i) => i.status === 'created').length,
        needsReview: items.filter((i) => i.status === 'needs_review').length,
        failed: items.filter((i) => i.status === 'failed').length,
        skipped: items.filter((i) => i.status === 'skipped').length,
      };
      return ImportResultSchema.parse({ bundleId, status: bundle.status, summary, items });
    },
  );

  // ──────────── Комплекты без распознанных документов ────────────
  //
  // Поставка, из которой не появилось ни одного документа: прислали только
  // сертификаты, либо тип ни одного файла определить не удалось. Карточки у неё
  // нет, и это единственный способ добраться до её файлов. Ограничено
  // admin/manager: инструмент разбора, а не витрина для объекта.
  app.get(
    '/api/v1/source-bundles/extra-only',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(200).default(50),
          offset: z.coerce.number().int().min(0).default(0),
        }),
        response: { 200: ExtraOnlyBundleListResponseSchema },
      },
    },
    async (req) => {
      // Пакет попадает сюда, когда у него нет документов ни своих, ни в
      // дочернем пакете (накладные разворачиваются именно туда), но есть хотя
      // бы один файл, сохранённый без распознавания. Дочерний пакет
      // адресуется алиасом прямо в SQL: alias() из drizzle рендерит только имя
      // алиаса и в сырой подзапрос не годится.
      // Технические записи (служебная строка router-пакета, заглушка дочернего
      // waybill-пакета) документом не считаются: пакет, где разбор кончился
      // ничем, отличается от разобранного именно наличием ЖИВОГО документа.
      // Без этого условия провалившаяся накладная прятала пакет целиком.
      const noDocuments = drSql`not exists (
        select 1 from ${sourceDocuments} sd
         where sd.bundle_id = ${sourceBundles.id} and not sd.is_technical
      ) and not exists (
        select 1
          from ${sourceDocuments} sd
          join ${sourceBundles} cb on cb.id = sd.bundle_id
         where cb.parent_bundle_id = ${sourceBundles.id} and not sd.is_technical
      ) and exists (
        select 1
          from ${bundleImportItems} bi
         where bi.bundle_id = ${sourceBundles.id}
           and (bi.effective_status = 'failed'
                or bi.status in ('skipped', 'failed', 'needs_review'))
           and bi.input_s3_key is not null
      )`;
      // Наблюдатель — только пакеты своих объектов.
      const siteScope = siteScopeOf(req.user);
      const where = and(
        isNull(sourceBundles.parentBundleId),
        noDocuments,
        siteScope ? siteScopeCondition(siteScope, sourceBundles.siteId) : undefined,
      );

      const [counted] = await app.db
        .select({ total: drSql<number>`count(*)::int` })
        .from(sourceBundles)
        .where(where);
      const total = counted?.total ?? 0;

      const rows = await app.db
        .select({
          bundleId: sourceBundles.id,
          activeUploadGeneration: sourceBundles.activeUploadGeneration,
          siteName: sites.name,
          expectedDate: sourceBundles.expectedDate,
          createdAt: sourceBundles.createdAt,
          comment: ingestEvents.submissionComment,
        })
        .from(sourceBundles)
        .leftJoin(sites, eq(sites.id, sourceBundles.siteId))
        // Публичных отправок на пакете может быть несколько — берём последнюю.
        .leftJoin(
          ingestEvents,
          drSql`${ingestEvents.id} = (
            select ie.id from ${ingestEvents} ie
             where ie.bundle_id = ${sourceBundles.id} and ie.channel = 'public'
             order by ie.created_at desc
             limit 1
          )`,
        )
        .where(where)
        .orderBy(desc(sourceBundles.createdAt))
        .limit(req.query.limit)
        .offset(req.query.offset);

      const items = await Promise.all(
        rows.map(async (b) => ({
          bundleId: b.bundleId,
          siteName: b.siteName,
          expectedDate: b.expectedDate ? new Date(b.expectedDate).toISOString().slice(0, 10) : null,
          createdAt: b.createdAt.toISOString(),
          comment: b.comment,
          files: (await selectExtraFiles(app.db, b.bundleId)).map(extraFileDto),
        })),
      );
      return { items, total: total ?? 0 };
    },
  );

  // Ссылка на дополнительный файл из раздела выше: документа, к которому можно
  // было бы привязать права, у такого пакета нет.
  app.get(
    '/api/v1/source-bundles/:bundleId/extra/:itemId/url',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ bundleId: z.string().uuid(), itemId: z.string().uuid() }),
        response: { 200: SourceDocumentFileResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      // Наблюдатель — только файлы пакетов своих объектов.
      const siteScope = siteScopeOf(req.user);
      if (siteScope) {
        const [b] = await app.db
          .select({ siteId: sourceBundles.siteId })
          .from(sourceBundles)
          .where(eq(sourceBundles.id, req.params.bundleId))
          .limit(1);
        if (!b || !siteInScope(siteScope, b.siteId)) {
          return reply.code(404).send({ error: 'not_found' });
        }
      }
      const link = await presignExtraFile(app, req.log, req.params.bundleId, req.params.itemId);
      if (!link.ok) return reply.code(404).send({ error: link.error });
      return { url: link.url, filename: link.filename, mimeType: link.mimeType };
    },
  );

  // ──────────── Разрешение дубликата (needs_resolution + duplicate_upd) ────────────
  //
  // Три действия, одна транзакция и один порядок блокировок:
  //   skip    — удалить копию;
  //   replace — удалить найденный документ и распознать копию заново;
  //   keep    — оставить копию как новую поставку: снять пометку, документ
  //             уходит на планшет (правило «одна карточка» — duplicate-keep.ts).
  //
  // ПЕРВЫМ действием — захват машины (machine-lock.ts: «пакет → документы»). У
  // replace машин две, копии и оригинала, и они берутся в фиксированном порядке.
  // Под захватом состояние копии перечитывается: двойной клик, вторая вкладка или
  // «оставить» одновременно с «удалить» получат 409 already_resolved, а не удалят
  // уже оставленную копию. Раньше проверка шла по прочитанной до записи строке.
  app.post(
    '/api/v1/source-documents/:id/resolve-duplicate',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: UpdResolveDuplicateRequestSchema,
        response: {
          200: SourceDocumentDetailSchema,
          204: z.object({ ok: z.literal(true) }),
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const userId = req.user?.id ?? null;
      const action = req.body.action;

      // Предварительное чтение БЕЗ блокировки — только чтобы знать, чьи машины
      // захватывать. Решение принимается ниже, по строке, перечитанной под
      // захватом.
      const [pre] = await app.db
        .select({
          id: sourceDocuments.id,
          isTechnical: sourceDocuments.isTechnical,
          parseErrorDetails: sourceDocuments.parseErrorDetails,
        })
        .from(sourceDocuments)
        .where(eq(sourceDocuments.id, req.params.id))
        .limit(1);
      // Служебная запись пакета снаружи не существует.
      if (!pre || pre.isTechnical) return reply.code(404).send({ error: 'not_found' });
      const preExistingId = duplicateExistingIdOf(pre.parseErrorDetails);

      type Attachment = NonNullable<Awaited<ReturnType<typeof findOriginalAttachmentIn>>>;
      type Outcome =
        | { kind: 'error'; code: 400 | 404 | 409; error: string; message?: string }
        | { kind: 'skip'; s3Keys: string[]; siteId: string | null }
        | {
            kind: 'replace';
            s3Keys: string[];
            deletedExistingId: string | null;
            deletedExistingSiteId: string | null;
            att: Attachment;
            siteId: string | null;
          }
        | { kind: 'keep'; updated: typeof sourceDocuments.$inferSelect }
        | {
            kind: 'replace_saved';
            s3Keys: string[];
            deletedExistingId: string | null;
            deletedExistingSiteId: string | null;
            updated: typeof sourceDocuments.$inferSelect;
          };

      let outcome: Outcome;
      try {
        outcome = await app.db.transaction(async (rawTx): Promise<Outcome> => {
          const tx = rawTx as unknown as Db;
          const locks = await lockMachinesOrdered(
            tx,
            action === 'replace' && preExistingId ? [pre.id, preExistingId] : [pre.id],
          );
          if (!locks.get(pre.id)) return { kind: 'error', code: 404, error: 'not_found' };

          const [sd] = await tx
            .select()
            .from(sourceDocuments)
            .where(eq(sourceDocuments.id, pre.id))
            .limit(1);
          if (!sd || sd.isTechnical) return { kind: 'error', code: 404, error: 'not_found' };
          if (sd.status !== 'needs_resolution' || sd.parseErrorCode !== 'duplicate_upd') {
            return {
              kind: 'error',
              code: 409,
              error: 'already_resolved',
              message: 'Документ уже обработан — обновите список',
            };
          }
          const existingId = duplicateExistingIdOf(sd.parseErrorDetails);

          if (action === 'skip') {
            // Удаляем загруженную копию (не существующий оригинал).
            const { s3Keys } = await deleteSourceDocumentTx(
              tx,
              sd.id,
              userId,
              locks.get(pre.id)!.head,
            );
            return { kind: 'skip', s3Keys, siteId: sd.siteId };
          }

          if (action === 'replace') {
            if (!existingId) {
              return {
                kind: 'error',
                code: 400,
                error: 'bad_request',
                message: 'В деталях ошибки нет existingId',
              };
            }
            // Пометка сменилась между чтением и захватом: захвачена не та машина.
            if (existingId !== preExistingId) {
              return {
                kind: 'error',
                code: 409,
                error: 'already_resolved',
                message: 'Документ изменился — обновите список',
              };
            }
            const verdict = await replaceVerdict(tx, existingId);
            if (!verdict.allowed) {
              const refs = await countDocumentReferences(tx, existingId);
              return {
                kind: 'error',
                code: 409,
                error: 'has_references',
                message: new HasReferencesError(refs.deliveries, refs.shipments).message,
              };
            }
            // Копия из сборки многостраничного УПД: её «файл» — целый PDF пакета,
            // а сам документ — лишь его страницы. Повторный разбор файла целиком
            // склеил бы все УПД пакета в один документ, а при обрыве текстовой
            // модели вешал копию «в очереди» до recovery_exhausted (бой, 26.10–
            // 24.11.2026: 5 случаев из 5 — именно после «Заменить»). Распознавать
            // копию заново незачем: она уже распознана — снимаем пометку дубля
            // и считаем исход по сохранённому разбору, как «Оставить».
            const [segmentRow] = await tx
              .select({ id: bundleSegments.id })
              .from(bundleSegments)
              .where(eq(bundleSegments.sourceDocumentId, sd.id))
              .limit(1);
            if (segmentRow) {
              const saved = await outcomeFromSavedParse(tx, sd);
              if (!saved) {
                return {
                  kind: 'error',
                  code: 409,
                  error: 'no_saved_parse',
                  message: 'У копии нет сохранённой сверки — распознайте документ повторно',
                };
              }
              let s3Keys: string[] = [];
              let deletedExistingSiteId: string | null = null;
              if (!verdict.existingMissing) {
                const [ex] = await tx
                  .select({ siteId: sourceDocuments.siteId })
                  .from(sourceDocuments)
                  .where(eq(sourceDocuments.id, existingId))
                  .limit(1);
                deletedExistingSiteId = ex?.siteId ?? null;
                const exLock = locks.get(existingId);
                if (!exLock) throw new Error('машина оригинала не захвачена');
                s3Keys = (await deleteSourceDocumentTx(tx, existingId, userId, exLock.head)).s3Keys;
              }
              const [updated] = await tx
                .update(sourceDocuments)
                .set({
                  status: saved.status,
                  parseErrorCode: saved.parseErrorCode,
                  parseErrorDetails: saved.parseErrorDetails,
                  ...(sd.totalSum == null && saved.totalSumSynthesized && saved.totalSum != null
                    ? { totalSum: saved.totalSum.toString() }
                    : {}),
                  updatedAt: drSql`statement_timestamp()`,
                })
                .where(eq(sourceDocuments.id, sd.id))
                .returning();
              if (!updated) throw new Error('Failed to update source_document');
              if (loadEnv().GROUPS_ROLLOUT) {
                await bumpGroupRevision(tx, locks.get(pre.id)!.head);
                await recordVisibilityTransitions(tx, {
                  documentIds: [sd.id],
                  reason: 'оригинал заменён копией из сборки',
                });
              }
              return {
                kind: 'replace_saved',
                s3Keys,
                deletedExistingId: verdict.existingMissing ? null : existingId,
                deletedExistingSiteId,
                updated,
              };
            }
            // Файл копии — ДО удаления оригинала: без него распознавать нечего, и
            // удалять оригинал тогда нельзя.
            const att = await findOriginalAttachmentIn(tx, sd.id);
            if (!att) {
              return { kind: 'error', code: 400, error: 'no_attachment', message: 'Файл не найден' };
            }
            let s3Keys: string[] = [];
            let deletedExistingSiteId: string | null = null;
            if (!verdict.existingMissing) {
              const [ex] = await tx
                .select({ siteId: sourceDocuments.siteId })
                .from(sourceDocuments)
                .where(eq(sourceDocuments.id, existingId))
                .limit(1);
              deletedExistingSiteId = ex?.siteId ?? null;
              // Оригинал существует (existingMissing = false), значит его
              // машина захвачена lockMachinesOrdered выше вместе с копией.
              const exLock = locks.get(existingId);
              if (!exLock) throw new Error('машина оригинала не захвачена');
              s3Keys = (await deleteSourceDocumentTx(tx, existingId, userId, exLock.head)).s3Keys;
            }
            await tx
              .update(sourceDocuments)
              .set({
                status: 'queued',
                parseErrorCode: null,
                parseErrorDetails: null,
                updatedAt: drSql`statement_timestamp()`,
              })
              .where(eq(sourceDocuments.id, sd.id));
            return {
              kind: 'replace',
              s3Keys,
              deletedExistingId: verdict.existingMissing ? null : existingId,
              deletedExistingSiteId,
              att,
              siteId: sd.siteId,
            };
          }

          // keep — оставить копию как новую поставку.
          const verdict = await duplicateKeepVerdict(tx, sd);
          if (!verdict.allowed) {
            return {
              kind: 'error',
              code: 409,
              error: verdict.reason,
              message: KEEP_REASON_MESSAGES[verdict.reason],
            };
          }
          const trace: DuplicateResolutionTrace = {
            action: 'kept',
            existingId,
            // Ключ дедупликации у копии и найденного документа общий, номер тот же.
            existingDocNumber: sd.docNumber,
            siblings: verdict.siblings.map((s) => ({
              id: s.id,
              docNumber: s.docNumber,
              operations: s.operations,
            })),
            duplicateCheck:
              (sd.parseErrorDetails as { duplicateCheck?: unknown } | null)?.duplicateCheck ?? null,
            comment: req.body.comment?.trim() || null,
            userId,
            at: new Date().toISOString(),
          };
          const o = verdict.outcome;
          const [updated] = await tx
            .update(sourceDocuments)
            .set({
              status: o.status,
              parseErrorCode: o.parseErrorCode,
              parseErrorDetails: o.parseErrorDetails,
              // Итог, посчитанный по строкам, — как при ручной правке: только если
              // шапочного итога не было.
              ...(sd.totalSum == null && o.totalSumSynthesized && o.totalSum != null
                ? { totalSum: o.totalSum.toString() }
                : {}),
              duplicateResolution: trace,
              updatedAt: drSql`statement_timestamp()`,
            })
            .where(eq(sourceDocuments.id, sd.id))
            .returning();
          if (!updated) throw new Error('Failed to update source_document');
          // Как в PATCH: под рубильником — ревизия машины (пакет уже захвачен
          // выше, порядок блокировок не нарушается) и переход видимости ПОСЛЕДНЕЙ
          // операцией транзакции (см. visibility-events).
          if (loadEnv().GROUPS_ROLLOUT) {
            await bumpGroupRevision(tx, locks.get(pre.id)!.head);
            await recordVisibilityTransitions(tx, {
              documentIds: [sd.id],
              reason: 'копия оставлена как новая поставка',
            });
          }
          return { kind: 'keep', updated };
        });
      } catch (err) {
        if (err instanceof HasReferencesError) {
          return reply.code(409).send({ error: 'has_references', message: err.message });
        }
        throw err;
      }

      if (outcome.kind === 'error') {
        return reply
          .code(outcome.code)
          .send({ error: outcome.error, ...(outcome.message ? { message: outcome.message } : {}) });
      }

      const ts = new Date().toISOString();
      if (outcome.kind === 'skip') {
        await enqueueS3Cleanup(app, pre.id, outcome.s3Keys, req.log);
        publishEvent(app, {
          type: 'source_document_deleted',
          entityId: pre.id,
          ...(outcome.siteId ? { siteId: outcome.siteId } : {}),
          ts,
        });
        return reply.code(204).send({ ok: true as const });
      }

      if (outcome.kind === 'replace') {
        if (outcome.deletedExistingId) {
          await enqueueS3Cleanup(app, outcome.deletedExistingId, outcome.s3Keys, req.log);
          publishEvent(app, {
            type: 'source_document_deleted',
            entityId: outcome.deletedExistingId,
            ...(outcome.deletedExistingSiteId ? { siteId: outcome.deletedExistingSiteId } : {}),
            ts,
          });
        }
        await app.queues.updParse.add('parse', {
          sourceDocumentId: pre.id,
          s3Key: outcome.att.s3Key,
        });
        const [refetched] = await app.db
          .select()
          .from(sourceDocuments)
          .where(eq(sourceDocuments.id, pre.id))
          .limit(1);
        if (!refetched) throw new Error('Failed to refetch source_document');
        const names = await loadSdNames(app, refetched);
        return SourceDocumentDetailSchema.parse({
          ...sdRow(refetched, names),
          items: [],
          attachments: [attachmentDto(outcome.att)],
        });
      }

      if (outcome.kind === 'replace_saved' && outcome.deletedExistingId) {
        await enqueueS3Cleanup(app, outcome.deletedExistingId, outcome.s3Keys, req.log);
        publishEvent(app, {
          type: 'source_document_deleted',
          entityId: outcome.deletedExistingId,
          ...(outcome.deletedExistingSiteId ? { siteId: outcome.deletedExistingSiteId } : {}),
          ts,
        });
      }

      // keep и replace_saved: копия осталась со своим разбором
      const updated = outcome.updated;
      publishEvent(app, {
        type: 'source_document_updated',
        entityId: updated.id,
        ...(updated.siteId ? { siteId: updated.siteId } : {}),
        ts,
      });
      const items = await app.db
        .select()
        .from(sourceDocumentItems)
        .where(eq(sourceDocumentItems.sourceDocumentId, updated.id))
        .orderBy(sourceDocumentItems.lineNo);
      const attachments = await app.db
        .select()
        .from(sourceDocumentAttachments)
        .where(eq(sourceDocumentAttachments.sourceDocumentId, updated.id));
      const names = await loadSdNames(app, updated);
      return {
        ...sdRow(updated, names),
        items: items.map(itemDto),
        attachments: attachments.map(attachmentDto),
        duplicateTrail: await loadDuplicateTrail(app.db, updated),
      };
    },
  );

  // ──────────── Окно разрешения дубликата ────────────
  //
  // Всё, что нужно окну: найденный документ и его «братья» (тот же ключ
  // дедупликации) с приёмками, и можно ли «Оставить» / «Заменить». Решения
  // считают ТЕ ЖЕ функции, что и переход выше, — кнопки и сервер не расходятся.
  app.get(
    '/api/v1/source-documents/:id/duplicate-info',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        response: {
          200: SourceDuplicateInfoSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const [sd] = await app.db
        .select()
        .from(sourceDocuments)
        .where(and(eq(sourceDocuments.id, req.params.id), eq(sourceDocuments.isTechnical, false)))
        .limit(1);
      if (!sd) return reply.code(404).send({ error: 'not_found' });
      if (sd.status !== 'needs_resolution' || sd.parseErrorCode !== 'duplicate_upd') {
        return reply
          .code(400)
          .send({ error: 'not_duplicate', message: 'Документ не в статусе дубликата' });
      }
      const existingId = duplicateExistingIdOf(sd.parseErrorDetails);
      const keep = await duplicateKeepVerdict(app.db, sd);
      const replace = await replaceVerdict(app.db, existingId);
      let existingMissing = false;
      if (existingId) {
        const [ex] = await app.db
          .select({ id: sourceDocuments.id })
          .from(sourceDocuments)
          .where(eq(sourceDocuments.id, existingId))
          .limit(1);
        existingMissing = !ex;
      }
      const names = await loadSdNames(app, sd);
      const check = (sd.parseErrorDetails as {
        duplicateCheck?: { verdict?: unknown; detail?: unknown };
      } | null)?.duplicateCheck;
      return {
        id: sd.id,
        supplierName: names.supplierName ?? null,
        docNumber: sd.docNumber,
        docDate: sd.docDate?.toISOString().slice(0, 10) ?? null,
        expectedDate: sd.expectedDate?.toISOString().slice(0, 10) ?? null,
        siteName: names.siteName ?? null,
        duplicateCheck:
          check && typeof check.verdict === 'string'
            ? {
                verdict: check.verdict,
                detail: typeof check.detail === 'string' ? check.detail : null,
              }
            : null,
        existingId,
        existingMissing,
        siblings: keep.siblings.map((s) => ({
          id: s.id,
          status: s.status as SourceDuplicateInfo['siblings'][number]['status'],
          parseErrorCode: s.parseErrorCode,
          docNumber: s.docNumber,
          expectedDate: s.expectedDate,
          siteName: s.siteName,
          isExisting: s.id === existingId,
          accepted: s.accepted,
          operations: s.operations,
          edoLinks: s.edoLinks,
        })),
        keep: keep.allowed
          ? { allowed: true, reason: null, message: null, missing: [], blockingIds: [] }
          : {
              allowed: false,
              reason: keep.reason,
              message: KEEP_REASON_MESSAGES[keep.reason],
              missing: keep.missing,
              blockingIds: keep.blockingIds,
            },
        replace: replace.allowed
          ? { allowed: true, reason: null }
          : { allowed: false, reason: replace.reason },
      };
    },
  );

  // ──────────── Восстановление зависшего распознавания ────────────
  app.post(
    '/api/v1/source-documents/:id/recover',
    {
      preHandler: [app.authenticate, app.authorize('admin')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        response: {
          200: SourceRecoverResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      // Рубильник проверяется ДО чтения документа: по плану выката ручное
      // восстановление включается последним, уже после того как сторож отработал
      // сутки без расхождений.
      if (!loadEnv().RECOGNITION_RECOVERY_MANUAL) {
        return reply.code(409).send({
          error: 'recovery_disabled',
          message: 'Ручное восстановление выключено',
        });
      }
      const [sd] = await app.db
        .select()
        .from(sourceDocuments)
        .where(and(eq(sourceDocuments.id, req.params.id), eq(sourceDocuments.isTechnical, false)))
        .limit(1);
      if (!sd || !(await sourceDocumentVisible(app, req.user, sd))) {
        return reply.code(404).send({ error: 'not_found' });
      }
      if (sd.status !== 'queued' && sd.status !== 'processing') {
        return reply.code(409).send({
          error: 'not_recoverable',
          message: 'Документ уже находится в конечном состоянии',
        });
      }

      const pendingSecondPass = (sd.secondPass as { state?: string } | null)?.state === 'queued';
      const jobId =
        sd.jobId ??
        (pendingSecondPass
          ? documentSecondPassKeyOf(sd.id, sd.dispatchGeneration)
          : dispatchKeyOf(sd.id, sd.dispatchGeneration));
      const health = await inspectWorkHealth({
        db: app.db,
        queue: app.queues.updParse,
        jobId,
      });
      if (health.state === 'alive' || health.state === 'alive_transport') {
        return reply.code(409).send({
          error: 'already_running',
          message: 'Актуальное задание ещё выполняется или ожидает доставки',
        });
      }
      if (health.state === 'unknown') {
        return reply.code(503).send({
          error: 'work_state_unknown',
          message: 'Не удалось надёжно определить состояние очереди',
        });
      }

      const recovered = await recoverDocumentAttempt({
        db: app.db,
        queueName: UPD_PARSE_QUEUE,
        sourceDocumentId: sd.id,
        expectedGeneration: sd.dispatchGeneration,
        health,
        actor: 'manual',
      });
      if (recovered.outcome === 'skipped') {
        return reply.code(409).send({
          error: 'concurrent_change',
          message: 'Состояние документа уже изменилось; обновите страницу',
        });
      }
      if (recovered.outcome === 'terminalized') {
        return {
          ok: true as const,
          outcome: recovered.outcome,
          generation: recovered.generation,
          jobId: null,
          reason: recovered.reason,
        };
      }
      return {
        ok: true as const,
        outcome: recovered.outcome,
        generation: recovered.generation,
        jobId: recovered.jobId,
      };
    },
  );

  // ──────────── Повторное распознавание ────────────
  //
  // Кнопка «Распознать повторно»: документ распознаётся заново ТЕМ ЖЕ путём,
  // каким появился (см. resolveReparsePlan). Исходный файл не трогается вовсе —
  // ни S3-объект, ни строка вложения; заменяются только распознанные данные.
  //
  // Позиции здесь НЕ удаляются: до конца разбора в списке видны прежние, а
  // замена происходит одной транзакцией в воркере. Так неудачный повтор не
  // оставляет документ без позиций.
  app.post(
    '/api/v1/source-documents/:id/reparse',
    {
      // Только admin в allow-list: в дефолте повтор не выдан никому, а роль,
      // которой администратор поставил галочку, проходит сюда расширением —
      // req.permissionExpanded снимает список ролей (см. plugins/auth.ts).
      preHandler: [app.authenticate, app.authorize('admin')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        response: {
          200: SourceReparseResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const userId = req.user?.id ?? null;
      type Outcome =
        | { ok: true; plan: ReparsePlanKind }
        | { ok: false; error: string; code: 404 | 409; message?: string };
      const result: Outcome = await app.db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as Db;
        // FOR UPDATE: два клика подряд и гонка с воркером иначе поставили бы два
        // задания на один документ. В соседнем resolve-duplicate этой защиты
        // нет — повторять пробел не нужно.
        const [sd] = await tx
          .select()
          .from(sourceDocuments)
          .where(
            and(
              eq(sourceDocuments.id, req.params.id),
              // Служебная запись пакета снаружи не существует.
              eq(sourceDocuments.isTechnical, false),
            ),
          )
          .for('update')
          .limit(1);
        if (!sd) return { ok: false, error: 'not_found', code: 404 };
        if (sd.status === 'queued' || sd.status === 'processing') {
          return {
            ok: false,
            error: 'already_running',
            code: 409,
            message: 'Документ уже в очереди на распознавание',
          };
        }

        const generation = sd.dispatchGeneration + 1;
        const plan = await resolveReparsePlan(tx, sd, generation, { reparse: true });
        if (isBlocked(plan)) {
          return {
            ok: false,
            error: plan.blocked,
            code: 409,
            message: REPARSE_BLOCK_MESSAGES[plan.blocked],
          };
        }

        // Снимок «что было до». Нужен не для истории, а для отката: ниже
        // меняются статус и second_pass, и без снимка неудачный повтор оставил
        // бы документ хуже, чем он был. Всё остальное (parse_error*, validation,
        // processed_at) не трогаем вовсе — их погасит успешный разбор.
        await tx
          .update(sourceDocuments)
          .set({
            status: 'queued',
            dispatchGeneration: generation,
            queuedAt: new Date(),
            jobId: plan.dedupeKey,
            jobAttempts: 0,
            // Иначе queueSecondPass сочтёт, что повтор картинкой уже был, и
            // слабый результат второго шанса не получит.
            secondPass: null,
            reparse: {
              state: 'queued',
              generation,
              at: new Date().toISOString(),
              by: userId,
              snapshot: {
                status: sd.status,
                parseErrorCode: sd.parseErrorCode,
                parseErrorDetails: sd.parseErrorDetails,
                validation: sd.validation,
                processedAt: sd.processedAt ? sd.processedAt.toISOString() : null,
                secondPass: sd.secondPass,
              },
            },
            updatedAt: new Date(),
          })
          .where(eq(sourceDocuments.id, sd.id));

        // Через outbox, а не queue.add: задание и новое состояние документа
        // попадают в БД одной транзакцией, и недоступность Redis не оставит
        // документ в queued без задания.
        await enqueueJob(tx, {
          queue: UPD_PARSE_QUEUE,
          jobName: 'parse',
          payload: plan.payload,
          dedupeKey: plan.dedupeKey,
        });

        return { ok: true, plan: plan.kind };
      });

      if (!result.ok) {
        return reply
          .code(result.code)
          .send({ error: result.error, ...(result.message ? { message: result.message } : {}) });
      }
      req.log.info({ sourceDocumentId: req.params.id, plan: result.plan }, 'reparse requested');
      return { ok: true as const, plan: result.plan };
    },
  );

  // ──────────── Принять расхождение сумм (needs_resolution+validation_mismatch) ────────────
  // Пользователь видел alert «суммы не сходятся», убедился, что в исходной
  // накладной так и должно быть (например, округление), и подтверждает
  // документ как есть. Сами поля validation/totalSum не меняются — только
  // статус и parse_error_code.
  app.post(
    '/api/v1/source-documents/:id/acknowledge-mismatch',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: UpdAcknowledgeMismatchRequestSchema,
        response: {
          200: SourceDocumentDetailSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const [sd] = await app.db
        .select()
        .from(sourceDocuments)
        .where(
          and(
            eq(sourceDocuments.id, req.params.id),
            // Служебная запись пакета — держатель вложений на время разбора и
            // промежуточный документ сборки логических УПД. Снаружи её не
            // существует, поэтому мутация по прямому id отвечает 404.
            eq(sourceDocuments.isTechnical, false),
          ),
        )
        .limit(1);
      if (!sd) return reply.code(404).send({ error: 'not_found' });
      if (sd.parseErrorCode !== 'validation_mismatch') {
        return reply.code(400).send({
          error: 'not_mismatch',
          message: 'Документ не в статусе расхождения сумм',
        });
      }
      const ackDetails = {
        ...(typeof sd.parseErrorDetails === 'object' && sd.parseErrorDetails !== null
          ? sd.parseErrorDetails
          : {}),
        acknowledgement: {
          reason: req.body.reason ?? null,
          userId: req.user?.id ?? null,
          at: new Date().toISOString(),
        },
      };
      const [updated] = await app.db
        .update(sourceDocuments)
        .set({
          status: 'parsed',
          parseErrorCode: null,
          parseErrorDetails: ackDetails,
          updatedAt: new Date(),
        })
        .where(eq(sourceDocuments.id, sd.id))
        .returning();
      if (!updated) throw new Error('Failed to update source_document');

      const items = await app.db
        .select()
        .from(sourceDocumentItems)
        .where(eq(sourceDocumentItems.sourceDocumentId, updated.id))
        .orderBy(sourceDocumentItems.lineNo);
      const attachments = await app.db
        .select()
        .from(sourceDocumentAttachments)
        .where(eq(sourceDocumentAttachments.sourceDocumentId, updated.id));
      const names = await loadSdNames(app, updated);
      return {
        ...sdRow(updated, names),
        items: items.map(itemDto),
        attachments: attachments.map(attachmentDto),
      };
    },
  );

  // ──────────── Журнал LLM-вызовов по документу (только админ) ────────────
  //
  // Поиск идёт по трём координатам, и это не расширение «на всякий случай».
  // Разбор ПАКЕТА накладных логируется на техническую запись документа, а её
  // воркер удаляет сразу после создания реальных документов: с миграции 0127
  // ссылка на документ у такой записи обнуляется, и найти вызов можно только по
  // пакету. Поэтому:
  //   * сам документ — обычный одиночный разбор;
  //   * его пакет — пакетный разбор накладных;
  //   * непосредственный корень этого пакета — router-классификация файла,
  //     которая пишется на корневую загрузку.
  //
  // Соседние дочерние пакеты той же загрузки НЕ включаются: у каждого файла
  // свой дочерний пакет, и окно одного документа показывало бы чужие вызовы.
  app.get(
    '/api/v1/source-documents/:id/llm-calls',
    {
      preHandler: [app.authenticate, app.authorize('admin')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        response: { 200: LlmCallListResponseSchema },
      },
    },
    async (req) => {
      const [doc] = await app.db
        .select({ bundleId: sourceDocuments.bundleId })
        .from(sourceDocuments)
        .where(eq(sourceDocuments.id, req.params.id))
        .limit(1);
      const bundleIds: string[] = [];
      if (doc?.bundleId) {
        bundleIds.push(doc.bundleId);
        const [ownBundle] = await app.db
          .select({ parentBundleId: sourceBundles.parentBundleId })
          .from(sourceBundles)
          .where(eq(sourceBundles.id, doc.bundleId))
          .limit(1);
        if (ownBundle?.parentBundleId) bundleIds.push(ownBundle.parentBundleId);
      }
      const rows = await app.db
        .select()
        .from(llmCalls)
        .where(
          bundleIds.length > 0
            ? or(
                eq(llmCalls.sourceDocumentId, req.params.id),
                inArray(llmCalls.bundleId, bundleIds),
              )
            : eq(llmCalls.sourceDocumentId, req.params.id),
        )
        .orderBy(desc(llmCalls.createdAt));
      return {
        items: rows.map((r) => ({
          id: r.id,
          sourceDocumentId: r.sourceDocumentId,
          providerId: r.providerId,
          promptId: r.promptId,
          docKind: r.docKind,
          model: r.model,
          requestMessages: r.requestMessages,
          requestSchema: r.requestSchema ?? null,
          responseRaw: r.responseRaw,
          responseParsed: r.responseParsed ?? null,
          promptTokens: r.promptTokens,
          completionTokens: r.completionTokens,
          latencyMs: r.latencyMs,
          errorCode: r.errorCode,
          errorMessage: r.errorMessage,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    },
  );

  // ──────────── PATCH редактирование полей УПД ────────────
  // Поправляет шапку и/или позиции уже распознанного документа. После
  // сохранения пересчитывается validation и, если расхождения исчезли —
  // статус needs_resolution/validation_mismatch автоматически переходит
  // в parsed.

  // Сторона самого документа (покупатель, грузополучатель), заданная человеком
  // в карточке. null — «стороны нет»: обнуляются имя, ИНН и FK разом, иначе
  // COALESCE(*_name_raw, имя по FK) вернул бы прежнего контрагента. ИНН здесь
  // только по форме — контрольную сумму проверяет обработчик, чтобы ответить
  // понятной ошибкой с названием стороны, а не общей ошибкой схемы.
  const DocumentPartyPatchSchema = z
    .object({
      name: z.string().trim().min(1).max(500),
      inn: z
        .string()
        .regex(/^\d{10}(\d{2})?$/)
        .nullable()
        .optional(),
    })
    .nullable()
    .optional();

  const UpdPatchSchema = z.object({
    docNumber: z.string().nullable().optional(),
    docDate: z.string().nullable().optional(),
    expectedDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional(),
    contractorId: z.string().uuid().nullable().optional(),
    // recipientId — внешний контрагент-получатель для outbound-документов
    // (например, ООО «ТЕПЛО»). Раньше не редактировался через UI, и mobile
    // на «Выезд» Stage1 получал docMeta.recipientId=null → POST shipment с
    // null receiverCounterpartyId → сервер 400. Поле уже есть в БД и в DTO,
    // не достаёт лишь возможности проставить из портала.
    recipientId: z.string().uuid().nullable().optional(),
    recipientMolId: z.string().uuid().nullable().optional(),
    siteId: z.string().uuid().nullable().optional(),
    totalSum: z.union([z.number(), z.string()]).nullable().optional(),
    supplier: z
      .object({
        inn: z.string().min(10).max(12),
        kpp: z.string().min(9).max(9).nullable().optional(),
        name: z.string().min(1),
      })
      .nullable()
      .optional(),
    // Поставщик, выбранный человеком из справочника `suppliers` — по id, а не
    // по ИНН: у справочника ИНН не уникален и бывает пустым, и повторный поиск
    // (как в ветке `supplier`) мог бы выбрать соседнюю запись. Очистки нет:
    // УПД без поставщика не бывает.
    supplierDirectoryId: z.string().uuid().optional(),
    // Покупатель (графа 6) и грузополучатель (графа 4). Ключ отсутствует —
    // сторона не меняется: форма шлёт её только после правки, и нетронутая
    // карточка не перезапишет распознанный текст именем из справочника.
    buyer: DocumentPartyPatchSchema,
    consignee: DocumentPartyPatchSchema,
    items: z
      .array(
        z.object({
          nameRaw: z.string().min(1),
          qty: z.union([z.number(), z.string()]),
          unit: z.string().default('шт'),
          price: z.union([z.number(), z.string()]).nullable().optional(),
          sum: z.union([z.number(), z.string()]).nullable().optional(),
          // Ставка НДС строки. Раньше её здесь не было, и PATCH стирал НДС у
          // всех позиций: строки заменяются целиком, а vat_rate/vat_sum в
          // новую запись не попадали. Поле необязательное — старые клиенты
          // продолжают работать как прежде.
          vatRate: z.union([z.number(), z.string()]).nullable().optional(),
        }),
      )
      .optional(),
    // «Разобрано вручную» — кнопка на документе, тип которого распознать не
    // удалось (unrecognized_type). Автоматически такой документ из
    // needs_resolution не выйдет: расхождений в нём нет, пересчитывать нечего,
    // а без явного завершения он остался бы «живым» навсегда и портал
    // опрашивал бы его каждые 4 секунды.
    resolveManually: z.boolean().optional(),
  });

  app.patch(
    '/api/v1/source-documents/:id',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: UpdPatchSchema,
        response: {
          200: SourceDocumentDetailSchema,
          // ИНН стороны документа не прошёл проверку контрольной суммы,
          // поставщика нет в справочнике или он задан двумя способами сразу.
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          // Смена объекта у поставки, по которой уже оформлена операция, и
          // столкновение с таким же комплектом на целевом объекте.
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const [sd] = await app.db
        .select()
        .from(sourceDocuments)
        .where(
          and(
            eq(sourceDocuments.id, req.params.id),
            // Служебная запись пакета — держатель вложений на время разбора и
            // промежуточный документ сборки логических УПД. Снаружи её не
            // существует, поэтому мутация по прямому id отвечает 404.
            eq(sourceDocuments.isTechnical, false),
          ),
        )
        .limit(1);
      if (!sd) return reply.code(404).send({ error: 'not_found' });

      // ИНН сторон проверяем ДО любой записи и обе стороны сразу. Контрагент
      // заводится позже, в транзакции, но отказ по одной стороне обязан
      // отменить весь запрос: ни шапка, ни позиции, ни контрагент второй
      // стороны его пережить не должны.
      const invalidInnSides = (['buyer', 'consignee'] as const).filter((side) => {
        const inn = req.body[side]?.inn;
        return inn != null && normalizeInn(inn) == null;
      });
      if (invalidInnSides.length > 0) {
        const label = invalidInnSides
          .map((side) => (side === 'buyer' ? 'покупателя' : 'грузополучателя'))
          .join(' и ');
        return reply.code(400).send({
          error: 'invalid_inn',
          message: `ИНН ${label} не прошёл проверку контрольной суммы — проверьте цифры`,
        });
      }

      // Поставщик из справочника — тоже до любой записи: ветка `supplier` ниже
      // заводит запись справочника своей транзакцией, и отказ после неё её бы
      // не откатил. Тот же id — не правка: распознанный ИНН остаётся на месте.
      if (req.body.supplier && req.body.supplierDirectoryId !== undefined) {
        return reply.code(400).send({
          error: 'supplier_conflict',
          message: 'Поставщик задан двумя способами сразу',
        });
      }
      const nextSupplierDirectoryId =
        req.body.supplierDirectoryId !== undefined &&
        req.body.supplierDirectoryId !== sd.supplierDirectoryId
          ? req.body.supplierDirectoryId
          : null;
      if (nextSupplierDirectoryId) {
        const [dir] = await app.db
          .select({ id: suppliers.id })
          .from(suppliers)
          .where(eq(suppliers.id, nextSupplierDirectoryId))
          .limit(1);
        if (!dir) {
          return reply.code(400).send({
            error: 'supplier_not_found',
            message: 'Поставщик не найден в справочнике',
          });
        }
      }

      // updatedAt здесь НЕ ставится: время берётся уже в транзакции
      // (statement_timestamp при UPDATE ниже). Значение, посчитанное сейчас,
      // оказалось бы РАНЬШЕ метки переноса машины, и правленый документ стал бы
      // «старше» своих соседей — а дельта /sync отбирает именно по updated_at.
      const upd: Partial<typeof sourceDocuments.$inferInsert> = {};
      if (req.body.docNumber !== undefined) upd.docNumber = req.body.docNumber;
      if (req.body.docDate !== undefined) {
        upd.docDate = req.body.docDate ? new Date(req.body.docDate) : null;
      }
      if (req.body.contractorId !== undefined) upd.contractorId = req.body.contractorId;
      if (req.body.recipientId !== undefined) upd.recipientId = req.body.recipientId;
      if (req.body.recipientMolId !== undefined) upd.recipientMolId = req.body.recipientMolId;
      // siteId и expectedDate здесь НЕ пишутся: и объект, и дата поставки —
      // свойства МАШИНЫ, и меняются отдельными операциями со своим порядком
      // блокировок (transferSite / transferExpectedDate ниже). Оставь мы поля
      // здесь, документ уехал бы на новый объект и новый день в одиночку, а
      // пакет и соседи остались бы на прежних.

      // Пометка «получателя задал человек» — только когда пара получателя
      // ДЕЙСТВИТЕЛЬНО изменилась. Форма карточки кладёт contractorId в тело при
      // каждом сохранении, даже если правили одну дату (см. onSave в
      // SourceDocumentDetailModal), поэтому проверка на `!== undefined` снимала
      // бы метку auto_buyer с любого документа при первом же открытии карточки.
      //
      // Только inbound: у outbound получатель — recipient_id, а contractor_id
      // там наш отправитель, и на «Черновик» он не влияет.
      if (sd.direction === 'inbound') {
        // Провенанс описывает происхождение ПОДРЯДЧИКА, и только его. МОЛ здесь
        // не при чём, хотя раньше учитывался: карточка больше не даёт выбирать
        // подрядчика, менеджер правит один МОЛ — и автоподставленный когда-то
        // contractor_id молча получал бы метку 'manual'. А RBAC исключает
        // подрядчика ровно по значению 'auto_buyer' (lib/contractor-scope.ts),
        // то есть недоверенная подстановка из содержимого чужого файла стала бы
        // основанием доступа к документу.
        const nextContractorId =
          upd.contractorId !== undefined ? upd.contractorId : sd.contractorId;
        if ((nextContractorId ?? null) !== (sd.contractorId ?? null)) {
          upd.recipientSource = 'manual';
        }
      }
      if (req.body.totalSum !== undefined) {
        upd.totalSum =
          req.body.totalSum === null
            ? null
            : typeof req.body.totalSum === 'number'
              ? req.body.totalSum.toString()
              : req.body.totalSum;
      }
      if (req.body.supplier) {
        // Ручная правка поставщика — пишем в справочник `suppliers` (тот же
        // путь, что у распознавания). counterparties не растёт, supplier_id
        // обнуляем — DTO supplierName собирается через COALESCE.
        const match = await matchOrCreateSupplier(app, {
          inn: req.body.supplier.inn ?? null,
          kpp: req.body.supplier.kpp ?? null,
          name: req.body.supplier.name,
        });
        upd.supplierId = null;
        upd.supplierDirectoryId = match?.id ?? null;
        // Распознанный ИНН больше не описывает эту сторону: поставщика назвал
        // человек. Обнуляем, а не пишем сюда введённое значение — колонка
        // отвечает на вопрос «что стояло в документе», и подмена сделала бы её
        // непригодной для сверки. DTO после этого возьмёт ИНН из справочной
        // записи, то есть ровно тот, который человек и выбрал.
        upd.supplierInnRaw = null;
      }
      if (nextSupplierDirectoryId) {
        // Те же три колонки и по той же причине, что в ветке выше. ИНН в
        // особенности: список приёмок и подбор ЭДО берут
        // coalesce(supplier_inn_raw, ИНН справочника), и оставленный
        // распознанный ИНН продолжал бы описывать прежнего поставщика.
        upd.supplierId = null;
        upd.supplierDirectoryId = nextSupplierDirectoryId;
        upd.supplierInnRaw = null;
      }

      // Позиции считаем ДО транзакции: findOrCreateMaterial ходит в базу
      // своим соединением, и держать ради него открытую транзакцию незачем.
      const itemRows =
        req.body.items && req.body.items.length > 0
          ? await Promise.all(
              req.body.items.map(async (it, idx) => ({
                sourceDocumentId: sd.id,
                materialId: await findOrCreateMaterial(app, { name: it.nameRaw, unit: it.unit }),
                nameRaw: it.nameRaw,
                qty: typeof it.qty === 'number' ? it.qty.toString() : it.qty,
                unit: it.unit,
                price:
                  it.price === null || it.price === undefined
                    ? null
                    : typeof it.price === 'number'
                      ? it.price.toString()
                      : it.price,
                sum:
                  it.sum === null || it.sum === undefined
                    ? null
                    : typeof it.sum === 'number'
                      ? it.sum.toString()
                      : it.sum,
                ...vatFieldsOf(it.vatRate, it.sum),
                lineNo: idx + 1,
              })),
            )
          : null;

      // Вся ЗАПИСЬ — одной транзакцией: позиции, шапка, отметка в реестре,
      // ревизия машины и переход видимости. Раньше это были четыре
      // независимых запроса, и между ними планшет успевал забрать документ с
      // новыми позициями, но со старой ревизией — то есть форма приёмки
      // считала состав неизменившимся.
      let transfer: SiteTransfer = { changed: false };
      let dateTransfer: ExpectedDateTransfer = { changed: false };
      type PatchOutcome =
        | { conflict: SiteTransferConflict }
        /** Документ исчез между чтением шапки и захватом машины. */
        | { gone: true }
        | {
            updated: typeof sourceDocuments.$inferSelect;
            updatedItems: (typeof sourceDocumentItems.$inferSelect)[];
            /**
             * Итоги переносов — наружу через результат, а не через замыкание.
             * Присваивание происходит ВНУТРИ колбэка, поток управления снаружи
             * этого не видит и сузил бы переменные до начального
             * { changed: false }. Возврат сохраняет реальный тип.
             */
            transfer: SiteTransfer;
            dateTransfer: ExpectedDateTransfer;
          };
      let result: PatchOutcome;
      try {
        result = await app.db.transaction(async (tx): Promise<PatchOutcome> => {
          // ПЕРВЫМ действием: захват машины берёт блокировки в порядке «пакет →
          // документ», и любая правка документа до него дала бы обратный порядок,
          // то есть взаимную блокировку с воркером (fenceBundleAttempt).
          //
          // Захват ОДИН на оба переноса: объект и дата поставки — свойства одной
          // машины, и второй заход за теми же строками только добавил бы кругов
          // ожидания.
          const lock = await lockMachine(tx as unknown as Db, sd.id);
          if (!lock) return { gone: true };
          if (req.body.siteId !== undefined) {
            const outcome = await transferSite(tx as unknown as Db, lock, req.body.siteId);
            if ('conflict' in outcome) return { conflict: outcome.conflict };
            transfer = outcome.transfer;
          }
          if (req.body.expectedDate !== undefined) {
            dateTransfer = await transferExpectedDate(
              tx as unknown as Db,
              lock,
              req.body.expectedDate ?? null,
            );
          }
          // Ключи корня несут и объект, и дату — пересчёт ОДИН, после обоих
          // переносов. Два пересчёта подряд второй раз читали бы строку, которую
          // первый уже переписал.
          await resyncMachineBundleKeys(tx as unknown as Db, lock, {
            ...(transfer.changed ? { siteId: transfer.toSiteId } : {}),
            ...(dateTransfer.changed ? { expectedDate: dateTransfer.toDateKey } : {}),
          });
          if (req.body.items) {
            // ПрТовРаб (0170) в теле запроса нет, а позиции заменяются целиком: переносим его у
            // совпавших строк того же документа (item-kind-carry.ts), иначе любое сохранение
            // стирало бы признак «услуга», и документ возвращался бы в категоризацию. Старые
            // позиции читаем в этой же транзакции до удаления.
            const oldItems =
              itemRows && itemRows.length > 0
                ? await tx
                    .select({
                      nameRaw: sourceDocumentItems.nameRaw,
                      unit: sourceDocumentItems.unit,
                      itemKind: sourceDocumentItems.itemKind,
                    })
                    .from(sourceDocumentItems)
                    .where(eq(sourceDocumentItems.sourceDocumentId, sd.id))
                    .orderBy(sourceDocumentItems.lineNo, sourceDocumentItems.id)
                : [];
            const carriedKinds = carryItemKinds(oldItems, itemRows ?? []);
            // Полная замена позиций. Старые удаляются каскадом по delete + insert.
            await tx
              .delete(sourceDocumentItems)
              .where(eq(sourceDocumentItems.sourceDocumentId, sd.id));
            if (itemRows && itemRows.length > 0) {
              await tx.insert(sourceDocumentItems).values(
                itemRows.map((row, index) => ({
                  ...row,
                  itemKind: carriedKinds[index] ?? null,
                })),
              );
            }
          }

          const updatedItems = await tx
            .select()
            .from(sourceDocumentItems)
            .where(eq(sourceDocumentItems.sourceDocumentId, sd.id))
            .orderBy(sourceDocumentItems.lineNo);

          // Пересчёт validation и исхода — только когда менялось то, из чего они
          // считаются: позиции, итог, номер. Иначе входы прежние, уточнить
          // пересчёту нечего, а стереть он может ручное решение: «Принять как
          // есть» ставит parsed без кода, правило исхода о принятии не знает и
          // вернуло бы validation_mismatch, затерев отметку. Правка стороны,
          // МОЛ, даты или объекта — ровно такой случай.
          //
          // «Разобрано вручную» — отдельное действие со своим порядком, и его
          // поведение остаётся прежним: validation пересчитывается, как раньше
          // (исход заглушке и так не пересчитывается — см. touchable).
          const outcomeInputsTouched =
            req.body.items !== undefined ||
            req.body.totalSum !== undefined ||
            req.body.docNumber !== undefined ||
            req.body.resolveManually === true;
          if (outcomeInputsTouched) {
            const totalSumForCheck = upd.totalSum !== undefined ? upd.totalSum : sd.totalSum;
            // Частичная накладная: «дополнить» доводит её до «обработана» тем же
            // правилом, что и УПД (решение 12.11.2026). Раньше исход у накладных
            // не пересчитывался вовсе, и дополненная накладная навсегда
            // оставалась «распознано частично» — на планшет не попадала.
            //
            // ТОЛЬКО из partial_parse: обработанные накладные (в том числе без
            // номера — пакетный путь ставит им parsed без этой проверки) правкой
            // не понижаются, иначе исчезли бы с планшета.
            const partialWaybill =
              sd.kind === 'transport_waybill' &&
              sd.status === 'needs_resolution' &&
              sd.parseErrorCode === 'partial_parse';
            // Число позиций с бланка («Всего наименований») берётся из прежнего
            // снимка: пересчёт идёт по строкам из БД, и без переноса правка
            // одного количества стирала бы признак неполного списка. Только у
            // копии дубликата (её исход потом посчитает «Оставить как новую
            // поставку») и у частичной накладной — для прочих документов
            // поведение PATCH прежнее.
            const carriedItemsCount =
              sd.parseErrorCode === 'duplicate_upd' || partialWaybill
                ? expectedItemsCountOf(sd.validation)
                : null;
            const validation = validateUpdTotals(
              {
                totalSum: totalSumForCheck != null ? Number(totalSumForCheck) : null,
                vatSum: sd.vatSum != null ? Number(sd.vatSum) : null,
                ...(carriedItemsCount != null ? { itemsCount: carriedItemsCount } : {}),
                items: updatedItems.map((i) => ({
                  qty: Number(i.qty),
                  price: i.price != null ? Number(i.price) : null,
                  sum: i.sum != null ? Number(i.sum) : null,
                  vatRate: i.vatRate != null ? Number(i.vatRate) : null,
                  vatSum: i.vatSum != null ? Number(i.vatSum) : null,
                })),
              },
              // Тот же признак, что и в live-пересчёте: распознанный документ —
              // эвристика уместна, XML и ручной ввод — нет.
              { detectRecognitionWarnings: sd.llmProviderId != null },
            );
            // Граница записи: пересчёт стирает всё, чего валидатор не считает.
            // Пакетные предупреждения относятся к нарезке файла, а не к числам
            // документа, и обязаны пережить правку позиций менеджером.
            upd.validation = mergePersistentUpdWarnings(sd.validation, validation);

            // Исход после правки считает то же правило, что и разбор
            // (domain/edo/upd-outcome.ts). Раньше здесь жила своя проверка, и она
            // умела только одно: снять `validation_mismatch`, когда суммы сошлись.
            // Менеджер, дописавший недостающие позиции или номер, оставался с
            // `partial_parse` — то есть его работа не доезжала до инспектора.
            //
            // Трогаем статус только у документов в работе: `archived` закрыт
            // человеком осознанно, а заглушки разбираются ниже по явному флагу.
            // Дубликат сюда не попадает: его снимает отдельное действие «разрешить»
            // (resolve-duplicate), где человек решает, какой из двух документов
            // настоящий. Пересчитав ему исход здесь, мы бы стёрли эту пометку при
            // любой правке поля — и второй экземпляр УПД тихо уехал бы инспектору.
            const touchable =
              ((sd.kind === 'upd' &&
                (sd.status === 'needs_resolution' || sd.status === 'parsed')) ||
                partialWaybill) &&
              sd.parseErrorCode !== 'duplicate_upd' &&
              !isActionableStub({ status: sd.status, parseErrorCode: sd.parseErrorCode });
            if (touchable) {
              const nextNumber = upd.docNumber !== undefined ? upd.docNumber : sd.docNumber;
              const outcome = deriveUpdParseOutcome(
                {
                  items: updatedItems.map((i) => ({
                    nameRaw: i.nameRaw,
                    qty: Number(i.qty),
                    price: i.price != null ? Number(i.price) : null,
                    sum: i.sum != null ? Number(i.sum) : null,
                    vatRate: i.vatRate != null ? Number(i.vatRate) : null,
                  })),
                  docNumber: nextNumber ?? null,
                  totalSum: totalSumForCheck != null ? Number(totalSumForCheck) : null,
                  confidence: sd.llmConfidence != null ? Number(sd.llmConfidence) : 0,
                  itemsCount: carriedItemsCount,
                },
                validation,
              );
              upd.status = outcome.status;
              upd.parseErrorCode = outcome.parseErrorCode;
              upd.parseErrorDetails = outcome.parseErrorDetails as never;
              // Итог, посчитанный по строкам, записываем только если менеджер не
              // задал его сам в этом же запросе.
              if (
                upd.totalSum === undefined &&
                outcome.totalSumSynthesized &&
                outcome.totalSum != null
              ) {
                upd.totalSum = outcome.totalSum.toString();
              }
            }
          }

          // Завершение ручного разбора заглушки. Только по явному флагу: правка
          // полей сама по себе не значит, что человек закончил.
          const resolvingManually =
            req.body.resolveManually === true &&
            isActionableStub({ status: sd.status, parseErrorCode: sd.parseErrorCode });
          if (resolvingManually) {
            // Куда переводить — решают сами данные, и выбора тут по сути нет:
            // ограничение source_upd_required запрещает УПД в статусе `parsed` без
            // номера, даты и суммы. Менеджер ввёл реквизиты (файл действительно был
            // документом) — `parsed`; закрыл как есть (сертификат, дубль, мусор) —
            // `archived`: документ уходит из работы, но остаётся видимым вместе с
            // файлом, а это и есть вся суть правки.
            const nextDocNumber = upd.docNumber !== undefined ? upd.docNumber : sd.docNumber;
            const nextDocDate = upd.docDate !== undefined ? upd.docDate : sd.docDate;
            const nextTotalSum = upd.totalSum !== undefined ? upd.totalSum : sd.totalSum;
            // Комплект реквизитов зависит от вида: CHECK source_upd_required
            // требует сумму только с УПД. В накладной суммы может не быть вовсе
            // (перемещение ОС, отпуск материалов), и требовать её значило бы
            // навсегда запереть такой документ в архиве.
            const needsTotalSum = sd.kind === 'upd';
            const complete =
              nextDocNumber != null &&
              nextDocDate != null &&
              (!needsTotalSum || nextTotalSum != null);
            upd.status = complete ? 'parsed' : 'archived';
            if (complete) {
              // Стал полноценным документом — прошлая ошибка распознавания больше
              // ни на что не влияет.
              upd.parseErrorCode = null;
              upd.parseErrorDetails = null;
            }
            // В архиве код СОХРАНЯЕТСЯ намеренно, и это не «забыли почистить»: по
            // нему такие записи не уезжают в /sync на планшет КПП (там документы
            // отбираются по объекту и дате, без оглядки на статус) и не попадают в
            // «Ожидаемые». Плюс он объясняет менеджеру, почему документ в архиве.
          }

          // Стороны документа — последними перед записью шапки, и не раньше:
          // ветка конфликта объекта выше ВОЗВРАЩАЕТ результат, то есть транзакция
          // фиксируется, и заведённый до неё контрагент пережил бы отказ. После
          // этой точки возможны только исключения, а они откатывают всё — и
          // нового контрагента, и добавленную ему роль покупателя.
          if (req.body.buyer !== undefined) {
            const party = await documentPartyColumns(tx as unknown as Db, req.body.buyer);
            upd.buyerId = party.id;
            upd.buyerNameRaw = party.nameRaw;
            upd.buyerInnRaw = party.innRaw;
          }
          if (req.body.consignee !== undefined) {
            const party = await documentPartyColumns(tx as unknown as Db, req.body.consignee);
            upd.consigneeId = party.id;
            upd.consigneeNameRaw = party.nameRaw;
            upd.consigneeInnRaw = party.innRaw;
          }
          // Единое название (миграция 0158): сторону назвал человек — ссылка на
          // запись справочника по тому же правилу, след «manual». Заполнение
          // истории (backfill-party-canonical) ручной выбор не перезаписывает.
          if (req.body.buyer !== undefined || req.body.consignee !== undefined) {
            const partyIndex = await loadPartyDirectoryIndex(tx as unknown as Db);
            const trace: PartyCanonicalTrace = { ...(sd.partyCanonical ?? {}) };
            if (req.body.buyer !== undefined) {
              const id = req.body.buyer
                ? canonicalCounterpartyId(
                    canonicalParty({ name: req.body.buyer.name, inn: req.body.buyer.inn ?? null }, partyIndex),
                  )
                : null;
              upd.buyerCustomerCounterpartyId = id;
              trace.buyer = { mode: 'manual', counterpartyId: id };
            }
            if (req.body.consignee !== undefined) {
              const id = req.body.consignee
                ? canonicalCounterpartyId(
                    canonicalParty(
                      { name: req.body.consignee.name, inn: req.body.consignee.inn ?? null },
                      partyIndex,
                    ),
                  )
                : null;
              upd.consigneeCustomerCounterpartyId = id;
              trace.consignee = { mode: 'manual', counterpartyId: id };
            }
            upd.partyCanonical = trace;
          }
          // Поставщика выбрал человек — предупреждение о непроверенном ИНН
          // снято. Последним: пересчёт позиций выше переносит устойчивые
          // предупреждения из прежнего снимка и вернул бы его.
          if (upd.supplierDirectoryId !== undefined) {
            const base = upd.validation ?? sd.validation;
            const next = base ? withSupplierInnWarning(base, null) : base;
            if (next !== base) upd.validation = next;
          }
          // Поставщика или покупателя назвал человек — пометка «покупатель =
          // поставщик» снята: стороны он сверил с документом. Тоже последним.
          if (upd.supplierDirectoryId !== undefined || req.body.buyer !== undefined) {
            const base = upd.validation ?? sd.validation;
            const next = base ? withPartyRolesWarning(base, false) : base;
            if (next !== base) upd.validation = next;
          }

          const [updated] = await tx
            .update(sourceDocuments)
            .set({ ...upd, updatedAt: drSql`statement_timestamp()` })
            .where(eq(sourceDocuments.id, sd.id))
            .returning();
          if (!updated) throw new Error('Failed to update source_document');

          // Отметка в реестре входных файлов: кто и когда закрыл вопрос по файлу.
          // Без неё повторная проверка инварианта считала бы файл незакрытым, а в
          // сверке (скрипт по бою) не было бы видно ручных разборов.
          if (resolvingManually && sd.bundleId) {
            await tx
              .update(bundleImportItems)
              .set({
                resolvedAt: new Date(),
                resolvedByUserId: req.user?.id ?? null,
                manualDocumentId: sd.id,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(bundleImportItems.bundleId, sd.bundleId),
                  drSql`${bundleImportItems.createdDocumentIds} @> ${JSON.stringify([sd.id])}::jsonb`,
                ),
              );
          }

          // Ревизию поднимаем только на то, что ВИДИТ инспектор. Правка
          // комментария, поставщика или сторон документа не должна выдавать ему
          // «состав машины изменился» на открытой форме.
          //
          // Сравниваем со значением в базе, а не проверяем наличие ключа: старая
          // вкладка портала шлёт в PATCH всю шапку при каждом сохранении, и
          // правка одного грузополучателя поднимала бы ревизию всей машины.
          const differs = (next: unknown, prev: unknown) =>
            next !== undefined && (next ?? null) !== (prev ?? null);
          const inspectorSees =
            req.body.items !== undefined ||
            transfer.changed ||
            dateTransfer.changed ||
            differs(upd.docNumber, sd.docNumber) ||
            differs(upd.status, sd.status) ||
            differs(upd.parseErrorCode, sd.parseErrorCode) ||
            differs(upd.contractorId, sd.contractorId) ||
            differs(upd.recipientId, sd.recipientId) ||
            differs(upd.recipientMolId, sd.recipientMolId);
          // Под рубильником по той же причине, что и при удалении: до выката
          // новой модели инспектор не должен видеть ни новых диалогов, ни
          // перезагрузки состава машины.
          if (inspectorSees && loadEnv().GROUPS_ROLLOUT) {
            await bumpGroupRevision(tx, lock.head);
          }
          // Метки переноса — БЕЗ рубильника: снятие карточки с планшета прежнего
          // объекта не групповая механика, а базовая корректность выдачи. Без них
          // документ, уехавший на другой объект, остаётся у прежнего инспектора
          // навсегда: дельта его больше не привозит, а сверка лишнее не удаляет.
          if (transfer.changed) {
            await recordSiteTransfer(tx, {
              documentIds: transfer.documentIds,
              fromSiteId: transfer.fromSiteId,
              toSiteId: transfer.toSiteId,
            });
          }
          if (inspectorSees && loadEnv().GROUPS_ROLLOUT) {
            // Последней операцией транзакции: событие видно только после
            // коммита, и чем ближе запись к нему, тем меньше окно, в котором
            // курсор /sync уйдёт вперёд метки (см. visibility-events).
            // Скоуп — вся машина, если менялся объект ИЛИ дата. Дата тут не
            // «за компанию»: снятая дата у одного документа гасит по
            // groupIsCompleteSql ВСЮ машину, и соседи без метки видимости
            // остались бы на планшете навсегда — дельта их больше не привозит,
            // а сверка лишнее не удаляет.
            // Машина та же, что захвачена lockMachine выше (её голова), —
            // охват по ней, а не по корню своей отправки: у объединённой машины
            // соседи живут и в других отправках.
            const machineScope =
              (transfer.changed && transfer.rootBundleId) ||
              (dateTransfer.changed && dateTransfer.rootBundleId)
                ? lock.head
                : null;
            await recordVisibilityTransitions(tx, {
              documentIds: [sd.id],
              ...(machineScope ? { machine: machineScope } : {}),
              reason: 'документ изменён менеджером',
            });
          }
          return { updated, updatedItems, transfer, dateTransfer };
        });
      } catch (err) {
        // Пересчитанный ключ пакета столкнулся с уже существующим: тот же
        // комплект файлов на целевом объекте уже загружен. 23505 обрывает
        // транзакцию целиком, поэтому обработка только здесь, снаружи.
        if (isBundleScopeUniqueViolation(err)) {
          return reply.code(409).send({
            error: 'bundle_exists_on_site',
            message:
              'Такой же комплект документов уже загружен на этот объект с этой датой поставки',
          });
        }
        throw err;
      }

      if ('gone' in result) {
        // Документ удалили между чтением шапки и захватом машины: писать больше
        // некуда, а 404 здесь честнее пустого 200.
        return reply.code(404).send({ error: 'not_found' });
      }
      if ('conflict' in result) {
        // Конфликт возвращается ДО единой записи: transferSite проверяет
        // занятость машины первым делом, поэтому коммит пустой транзакции
        // равнозначен откату, а остальные правки (реквизиты, позиции) не
        // применяются — менеджер не остаётся с «половиной сохранилось».
        if (result.conflict.error === 'target_site_not_ready') {
          return reply.code(409).send({
            error: result.conflict.error,
            message:
              'Машина собрана из нескольких отправок, а на выбранном объекте объединение не включено — сначала разъедините её',
          });
        }
        const { deliveries: dCount, shipments: shCount } = result.conflict;
        const parts = [
          dCount > 0 ? `приёмок: ${dCount}` : null,
          shCount > 0 ? `отгрузок: ${shCount}` : null,
        ].filter(Boolean);
        return reply.code(409).send({
          error: result.conflict.error,
          message: `По этой поставке уже оформлены операции (${parts.join(', ')}) — объект менять нельзя`,
        });
      }
      const { updated, updatedItems, transfer: siteTransfer } = result;

      const attachments = await app.db
        .select()
        .from(sourceDocumentAttachments)
        .where(eq(sourceDocumentAttachments.sourceDocumentId, updated.id));
      const names = await loadSdNames(app, updated);
      // SSE: мобила слушает source_document_updated и дёргает /sync, чтобы
      // обновить локальную копию документа. Без этого PATCH-эвента
      // изменения (дата поставки, получатель, реквизиты) долетали до
      // мобилы только через periodic Worker (15 мин) или onResume —
      // и УПД не перепрыгивала «Сегодня» ↔ «Остальные» вовремя.
      publishEvent(app, {
        type: 'source_document_updated',
        entityId: updated.id,
        ...(updated.siteId ? { siteId: updated.siteId } : {}),
        ts: new Date().toISOString(),
      });
      // Перенос машины на другой объект уведомляет и ПРЕЖНИЙ объект. Событие с
      // новым siteId до его инспектора не дойдёт (см. shouldDeliverSseEvent), а
      // снимать карточку с планшета надо именно там: дельта скрытый документ
      // больше не привозит. Метка переноса уже записана в транзакции
      // (recordSiteTransfer) — событие лишь ускоряет её доставку, поэтому его
      // потеря не ломает корректность, а только возвращает прежние 15 минут.
      if (
        siteTransfer.changed &&
        siteTransfer.fromSiteId &&
        siteTransfer.fromSiteId !== updated.siteId
      ) {
        publishEvent(app, {
          type: 'source_document_updated',
          entityId: updated.id,
          siteId: siteTransfer.fromSiteId,
          ts: new Date().toISOString(),
        });
      }
      return {
        ...sdRow(updated, names),
        items: updatedItems.map(itemDto),
        attachments: attachments.map(attachmentDto),
      };
    },
  );

  // Переключение направления документа («Приёмка» ↔ «Отгрузка») для
  // правки авто-импорта из ЭДО/почты, где direction подставляется дефолтом.
  app.patch(
    '/api/v1/source-documents/:id/direction',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: SourceDocumentDirectionUpdateSchema,
        response: { 200: SourceDocumentDetailSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const [updated] = await app.db
        .update(sourceDocuments)
        .set({ direction: req.body.direction, updatedAt: new Date() })
        .where(
          and(
            eq(sourceDocuments.id, req.params.id),
            // Служебная запись пакета — держатель вложений на время разбора и
            // промежуточный документ сборки логических УПД. Снаружи её не
            // существует, поэтому мутация по прямому id отвечает 404.
            eq(sourceDocuments.isTechnical, false),
          ),
        )
        .returning();
      if (!updated) return reply.code(404).send({ error: 'not_found' });
      const items = await app.db
        .select()
        .from(sourceDocumentItems)
        .where(eq(sourceDocumentItems.sourceDocumentId, updated.id))
        .orderBy(sourceDocumentItems.lineNo);
      const attachments = await app.db
        .select()
        .from(sourceDocumentAttachments)
        .where(eq(sourceDocumentAttachments.sourceDocumentId, updated.id));
      const names = await loadSdNames(app, updated);
      // SSE: переключение direction УПД («Приёмка»↔«Отгрузка») должно
      // мгновенно убрать документ из противоположного списка ожидаемых
      // на мобиле, иначе менеджер правит direction, а инспектор всё ещё
      // видит документ в старой вкладке до периодического sync.
      publishEvent(app, {
        type: 'source_document_updated',
        entityId: updated.id,
        ...(updated.siteId ? { siteId: updated.siteId } : {}),
        ts: new Date().toISOString(),
      });
      return {
        ...sdRow(updated, names),
        items: items.map(itemDto),
        attachments: attachments.map(attachmentDto),
      };
    },
  );

  // Удаление УПД. Если документ привязан к приёмке/отгрузке — 409
  // has_references; иначе hard delete с каскадом позиций/attachments
  // и чисткой S3.
  app.delete(
    '/api/v1/source-documents/:id',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        response: {
          200: z.object({ ok: z.literal(true) }),
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const [existing] = await app.db
        .select()
        .from(sourceDocuments)
        .where(
          and(
            eq(sourceDocuments.id, req.params.id),
            // Служебная запись пакета — держатель вложений на время разбора и
            // промежуточный документ сборки логических УПД. Снаружи её не
            // существует, поэтому мутация по прямому id отвечает 404.
            eq(sourceDocuments.isTechnical, false),
          ),
        )
        .limit(1);
      if (!existing) return reply.code(404).send({ error: 'not_found' });

      try {
        await deleteUpdWithRefsCheck(app, req.params.id, req.user?.id ?? null, req.log);
      } catch (err) {
        if (err instanceof HasReferencesError) {
          return reply.code(409).send({ error: 'has_references', message: err.message });
        }
        throw err;
      }

      publishEvent(app, {
        type: 'source_document_deleted',
        entityId: req.params.id,
        ...(existing.siteId ? { siteId: existing.siteId } : {}),
        ts: new Date().toISOString(),
      });
      return { ok: true as const };
    },
  );

  // ──────────── Массовое удаление source_documents ────────────
  // Best-effort: каждая запись — независимая транзакция. С привязками
  // к приёмке/отгрузке (delivery_sources/shipment_sources) НЕ удаляются,
  // попадают в `skipped` с reason='has_references'. Это позволяет фронту
  // показать пользователю «удалено X, пропущено Y» без отката всей пачки.
  app.post(
    '/api/v1/source-documents/bulk-delete',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        body: SourceDocumentBulkDeleteRequestSchema,
        response: { 200: SourceDocumentBulkDeleteResponseSchema },
      },
    },
    async (req) => {
      const deleted: string[] = [];
      const skipped: Array<{
        id: string;
        reason: 'has_references' | 'not_found' | 'internal_error';
      }> = [];

      for (const id of req.body.ids) {
        const [existing] = await app.db
          // siteId — для скоупа SSE-события ниже (см. shouldDeliverSseEvent).
          .select({ id: sourceDocuments.id, siteId: sourceDocuments.siteId })
          .from(sourceDocuments)
          .where(
            and(
              eq(sourceDocuments.id, id),
              // Служебная запись пакета — держатель вложений на время разбора и
              // промежуточный документ сборки логических УПД. Снаружи её не
              // существует, поэтому мутация по прямому id отвечает 404.
              eq(sourceDocuments.isTechnical, false),
            ),
          )
          .limit(1);
        if (!existing) {
          skipped.push({ id, reason: 'not_found' });
          continue;
        }
        try {
          await deleteUpdWithRefsCheck(app, id, req.user?.id ?? null, req.log);
          deleted.push(id);
          publishEvent(app, {
            type: 'source_document_deleted',
            entityId: id,
            ...(existing.siteId ? { siteId: existing.siteId } : {}),
            ts: new Date().toISOString(),
          });
        } catch (err) {
          if (err instanceof HasReferencesError) {
            skipped.push({ id, reason: 'has_references' });
          } else {
            req.log.error({ err, id }, 'bulk-delete: failed to delete source_document');
            skipped.push({ id, reason: 'internal_error' });
          }
        }
      }

      return { deleted, skipped };
    },
  );
}
