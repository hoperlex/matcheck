import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { and, asc, eq, isNotNull, sql as drSql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { asZod } from '../lib/fastify.js';
import { dropEdoMatchContract } from '../domain/supplier-contracts/delivery-contract.js';
import {
  DocumentCompositionSchema,
  EdoBatchDeliveryGroupSchema,
  ErrorResponseSchema,
  LineExpenseSchema,
  ReconciliationSourcesSchema,
} from '@matcheck/contracts';
import type { Db } from '../db/client.js';
import {
  counterparties,
  deliveries,
  deliveryEdoMatches,
  edoAccounts,
  edoExportDocuments,
  sourceDocumentItems,
  sourceDocuments,
  statuses,
  suppliers,
} from '../db/schema.js';
import { roleHasCapability } from '../lib/permissions/capabilities.js';
import {
  deliveryVisibleToContractor,
  resolveContractorOpIds,
  sourceDocumentVisible,
} from '../lib/contractor-scope.js';
import { siteInScope, siteScopeOf } from '../lib/site-scope.js';
import { loadReconciliationSources } from '../domain/operations/reconciliation-sources.js';
import { findEdoCandidates } from '../domain/operations/edo-candidates.js';
import { linkableExportCategorySql } from '../domain/operations/edo-linkable.js';
import { edoDocumentUsage, edoUsageKey } from '../domain/operations/edo-usage.js';
import {
  findShareCandidates,
  linkEdoDocumentToDeliveries,
  lockLinkableEdoDocument,
  sectionLinked,
  sharedEdoFacts,
  SHARE_MAX_TARGETS,
  type BatchLinkError,
} from '../domain/operations/edo-share.js';
import { toIsoDate } from '../domain/edo/export-upd.js';
import { edoGroupHasImported, edoGroupLinks, lockEdoDocGroup } from '../domain/edo/export-twins.js';
import { readImportedItems } from '../domain/edo/linked-edo-items.js';
import { readExportItemsCached } from '../domain/edo/linked-edo-items-cache.js';
import { indexExportLinesQuietly, isIndexable } from '../domain/edo/export-line-index.js';
import {
  documentExpenseView,
  type DocumentExpenseView,
  type LineExpenseView,
} from '../domain/expenses/marks.js';
import { notifyDocumentDeliveries } from '../domain/upd-categorization/notify.js';
import {
  attachPortalCategories,
  NOT_CATEGORIZED,
  portalCategorization,
  readDocumentCategorization,
  type CategorizableItem,
  type CategorizedDocumentRef,
} from '../domain/upd-categorization/portal.js';
import { categorizationHiddenByPurpose } from '../domain/upd-categorization/purpose-scope.js';
import { retryFailed } from '../domain/upd-categorization/store.js';
import { decodeXmlBuffer } from '../domain/edo/upd-xml-decode.js';
import { parseUpdXml, type UpdParsed } from '../domain/edo/upd.parser.js';
import {
  renderUpdPdf,
  UPD_PDF_MAX_ITEMS,
  UPD_PDF_MAX_XML_BYTES,
} from '../domain/edo/upd-review-pdf.js';
import { getObject, presign } from '../domain/storage/s3.signer.js';
import { createBoundedLimiter, LimiterBusyError } from '../lib/bounded-limiter.js';
import { publishEvent } from './events.js';
import { resolveEdoMatchFile } from '../domain/edo/edo-match-file.js';
import { registerDeliveryLegalUpdRoutes } from './delivery-legal-upd.js';

const FoundBySchema = z.enum(['number', 'inn', 'name', 'date', 'search']);

/** Другая приёмка, где уже стоит та же УПД — номер для показа менеджеру. */
const UsedInSchema = z.object({ deliveryId: z.string().uuid(), displayId: z.number().int() });

const EdoCandidateSchema = z.object({
  id: z.string().uuid(),
  source: z.enum(['import', 'export']),
  contentCategory: z.string().nullable(),
  docNumber: z.string().nullable(),
  docDate: z.string().nullable(),
  supplierName: z.string().nullable(),
  supplierInn: z.string().nullable(),
  totalSum: z.string().nullable(),
  siteId: z.string().uuid().nullable(),
  usedElsewhere: z.number().int(),
  usedIn: z.array(UsedInSchema),
  foundBy: z.array(FoundBySchema),
  reference: z.object({
    origin: z.enum(['paper', 'photo', 'delivery']),
    label: z.string().nullable(),
  }),
  /** Оператор ЭДО строки; у копии, которая есть и у другого оператора, — список других. */
  operator: z.string(),
  alsoInOperators: z.array(z.string()),
  score: z.number().int(),
  level: z.enum(['high', 'possible', 'weak']),
  matches: z.array(z.string()),
  conflicts: z.array(z.string()),
  missing: z.array(z.string()),
  otherSupplier: z.boolean(),
  supplierCheck: z.object({
    documentInns: z.array(z.string()),
    referenceInns: z.array(z.string()),
    matchedInn: z.string().nullable(),
  }),
});

const EdoPreviewSchema = z.object({
  docNumber: z.string().nullable(),
  docDate: z.string().nullable(),
  supplierName: z.string().nullable(),
  supplierInn: z.string().nullable(),
  buyerName: z.string().nullable(),
  buyerInn: z.string().nullable(),
  totalSum: z.number().nullable(),
  vatSum: z.number().nullable(),
  shippedAt: z.string().nullable(),
  items: z.array(
    z.object({
      lineNo: z.number().int(),
      nameRaw: z.string(),
      qty: z.number(),
      unit: z.string().nullable(),
      price: z.number().nullable(),
      sum: z.number().nullable(),
    }),
  ),
});
type EdoPreview = z.infer<typeof EdoPreviewSchema>;

/**
 * Документ реестра, который можно открыть из окна подбора — файлом или PDF.
 *
 * Условия — статус и состав, те же, что у списка кандидатов (queryExport):
 * состав — `linkableExportCategorySql` (в том числе УПД «только услуги»).
 * Правила ВЫБОРА кандидата (уже привязан к этой приёмке, привязан на другом
 * объекте, есть импортированная копия) сюда намеренно не входят: это не права
 * на чтение, тот же XML менеджер и так получает.
 */
function openableExportDocument(documentId: string) {
  return and(
    eq(edoExportDocuments.id, documentId),
    eq(edoExportDocuments.status, 'stored'),
    isNotNull(edoExportDocuments.s3Key),
    linkableExportCategorySql(),
  );
}

/** Чем закончилась сборка PDF внутри слота: файл или причина отказа. */
type ExportPdfOutcome =
  | { kind: 'ok'; pdf: Buffer; docNumber: string }
  | { kind: 'storage_failed' | 'too_large' | 'parse_failed' | 'render_failed' };

/**
 * Ответы об отказе. Код ошибки `apiDownload` на фронте не доносит — он
 * показывает `message`, поэтому текст здесь и есть то, что увидит менеджер.
 */
const PDF_TOO_LARGE = {
  error: 'too_large',
  message: 'Документ слишком большой для просмотра — откройте XML',
} as const;

/** Имя файла из номера УПД: номер приходит из XML, в имя — только безопасное. */
function pdfFilename(docNumber: string): string {
  const safe = docNumber.trim().replace(/[^\p{L}\p{N}._-]+/gu, '_');
  return `УПД_${safe || 'без_номера'}.pdf`;
}

function toNumber(value: string | null): number | null {
  if (value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Импортированная УПД уже разобрана — позиции берём из базы, без S3. */
async function previewImported(db: Db, documentId: string): Promise<EdoPreview | 'not_found'> {
  const directory = alias(suppliers, 'preview_directory');
  const supplier = alias(counterparties, 'preview_supplier');
  const [document] = await db
    .select({
      docNumber: sourceDocuments.docNumber,
      docDate: sourceDocuments.docDate,
      supplierName: drSql<string | null>`coalesce(${directory.name}, ${supplier.name})`,
      supplierInn: sourceDocuments.supplierInnRaw,
      buyerName: sourceDocuments.buyerNameRaw,
      buyerInn: sourceDocuments.buyerInnRaw,
      totalSum: sourceDocuments.totalSum,
      vatSum: sourceDocuments.vatSum,
    })
    .from(sourceDocuments)
    .leftJoin(directory, eq(sourceDocuments.supplierDirectoryId, directory.id))
    .leftJoin(supplier, eq(sourceDocuments.supplierId, supplier.id))
    .where(
      and(
        eq(sourceDocuments.id, documentId),
        eq(sourceDocuments.origin, 'edo_diadoc'),
        eq(sourceDocuments.kind, 'upd'),
      ),
    )
    .limit(1);
  if (!document) return 'not_found';
  const items = await db
    .select({
      lineNo: sourceDocumentItems.lineNo,
      nameRaw: sourceDocumentItems.nameRaw,
      qty: sourceDocumentItems.qty,
      unit: sourceDocumentItems.unit,
      price: sourceDocumentItems.price,
      sum: sourceDocumentItems.sum,
    })
    .from(sourceDocumentItems)
    .where(eq(sourceDocumentItems.sourceDocumentId, documentId))
    .orderBy(asc(sourceDocumentItems.lineNo));
  return {
    docNumber: document.docNumber,
    docDate: document.docDate?.toISOString().slice(0, 10) ?? null,
    supplierName: document.supplierName,
    supplierInn: document.supplierInn,
    buyerName: document.buyerName,
    buyerInn: document.buyerInn,
    totalSum: toNumber(document.totalSum),
    vatSum: toNumber(document.vatSum),
    shippedAt: null,
    items: items.map((item) => ({
      lineNo: item.lineNo,
      nameRaw: item.nameRaw,
      qty: toNumber(item.qty) ?? 0,
      unit: item.unit,
      price: toNumber(item.price),
      sum: toNumber(item.sum),
    })),
  };
}

const LinkedEdoDocumentSchema = z.object({
  id: z.string().uuid(),
  documentId: z.string().uuid(),
  source: z.enum(['import', 'export']),
  /** Оператор ЭДО: 'diadoc' | 'sbis'; 'manual' — УПД загружена вручную (0165). */
  operator: z.string(),
  docNumber: z.string().nullable(),
  docDate: z.string().nullable(),
  supplierName: z.string().nullable(),
  supplierInn: z.string().nullable(),
  totalSum: z.string().nullable(),
  linkedAt: z.string(),
  /** Документ приёмки, к блоку материалов которого привязана УПД; null — к приёмке целиком. */
  sectionDocumentId: z.string().uuid().nullable(),
  /** Другие приёмки с той же УПД: первые по номеру и общее число. */
  alsoIn: z.array(UsedInSchema),
  alsoInCount: z.number().int(),
});

const nullableNumber = z.number().nullable();

/**
 * Категории строк УПД (автокатегоризация, domain/upd-categorization/portal.ts). Поля ЯВНО в
 * схеме ответа: zod-схема ответа молча обрезает ключи, которых в ней нет.
 */
const CategoryRefSchema = z.object({
  code: z.string(),
  name: z.string(),
  confidence: z.number().nullable(),
});

const CategorizationStateSchema = z.object({
  state: z.enum(['pending', 'done', 'failed', 'skipped']),
  // Окончание последнего прогона — только у закрытого документа; при `pending` всегда null.
  finishedAt: z.string().nullable(),
  directoryVersion: z.string().nullable(),
});

/**
 * Строки привязанной УПД для блока материалов (domain/edo/linked-edo-items.ts).
 * Подпись — из реестра или карточки и есть всегда; итоги и строки — из разбора
 * файла и при сбое пусты. null у числа — «неизвестно», не ноль.
 *
 * `categorization` и поля `category*` строк есть ВСЕГДА (в том числе у старых документов и
 * при сбоях разбора): значения — в domain/upd-categorization/portal.ts.
 */
const LinkedEdoItemsSchema = z.object({
  matchId: z.string().uuid(),
  source: z.enum(['import', 'export']),
  label: z.object({
    operator: z.string(),
    docNumber: z.string().nullable(),
    docDate: z.string().nullable(),
    correctionNumber: z.string().nullable(),
  }),
  // processing — УПД, загруженная вручную, ещё распознаётся (строк пока нет).
  state: z.enum(['ready', 'incomplete', 'storage_failed', 'parse_failed', 'too_large', 'processing']),
  totals: z
    .object({ totalSum: nullableNumber, totalExVat: nullableNumber, vatSum: nullableNumber })
    .nullable(),
  reasons: z.array(z.string()),
  // null — документ не в работе у автокатегоризации (старый): столбца «Категория» нет.
  categorization: CategorizationStateSchema.nullable(),
  // Почему `categorization` скрыт на сервере: `excluded_purpose` — у УПД в этой приёмке признак
  // «Материалы подрядчика» (② и 1С категорий не несут). Карточка принимает `categorization: null`
  // при уже известном состоянии категорий ТОЛЬКО с этим полем: без него это разовый сбой чтения.
  categorizationHidden: z.enum(['excluded_purpose']).nullable(),
  items: z.array(
    z.object({
      position: z.number().int(),
      lineNo: nullableNumber,
      nameRaw: z.string(),
      qty: z.number(),
      unit: z.string().nullable(),
      unitCode: z.string().nullable(),
      price: nullableNumber,
      sumExVat: nullableNumber,
      vatRate: nullableNumber,
      vatSum: nullableNumber,
      sum: nullableNumber,
      itemKind: z.number().int().nullable(),
      productCode: z.string().nullable(),
      // Доп. услуга: правило, правка диспетчера, итог (domain/expenses).
      expense: LineExpenseSchema,
      categoryStatus: z.enum([
        'classified',
        'low_confidence',
        'unclassified',
        'service',
        'failed',
        'pending',
        'not_categorized',
      ]),
      categoryReason: z.string().nullable(),
      category: CategoryRefSchema.nullable(),
      subcategory: CategoryRefSchema.nullable(),
      subcategorySkipped: z.enum(['no_subcategories', 'category_not_assigned']).nullable(),
    }),
  ),
  // Версия документа для записи правки; null — строки не разобраны.
  documentVersion: z.string().nullable(),
  // Тип УПД по итоговому виду строк; unknown — строки не разобраны.
  composition: DocumentCompositionSchema,
  // Версия правок «доп. услуга / материал» документа (sha256 троек ключ–правка–название): то же
  // значение у `legalUpds[].marksVersion` состояния ②; сменилась — правку сделали в другой приёмке.
  marksVersion: z.string(),
});

/** Строки и их вид доп. услуги — в один ответ (порядок строк совпадает). */
function withExpense<T extends { items: object[] }>(
  result: T,
  expense: DocumentExpenseView,
): Omit<T, 'items'> & {
  items: (T['items'][number] & { expense: LineExpenseView })[];
  documentVersion: string | null;
  composition: DocumentExpenseView['composition'];
  marksVersion: string;
} {
  const { items, ...rest } = result;
  return {
    ...rest,
    items: items.map((item, i) => ({
      ...item,
      expense: expense.views[i] ?? { key: '', auto: null, mark: null, effective: null },
    })),
    documentVersion: expense.documentVersion,
    composition: expense.composition,
    marksVersion: expense.marksVersion,
  };
}

/** Ответ «Повторить»: состояние документа после возврата в очередь (всегда `pending`). */
const CategorizationRetryResponseSchema = z.object({ categorization: CategorizationStateSchema });

const ShareCandidatesSchema = z.object({
  document: z.object({
    docNumber: z.string().nullable(),
    docDate: z.string().nullable(),
    supplierName: z.string().nullable(),
    supplierInn: z.string().nullable(),
    totalSum: z.string().nullable(),
  }),
  siteId: z.string().uuid(),
  items: z.array(
    UsedInSchema.extend({
      arrivedAt: z.string().nullable(),
      vehiclePlate: z.string().nullable(),
      supplierName: z.string().nullable(),
      documents: z.array(
        z.object({
          id: z.string().uuid(),
          kind: z.string(),
          docNumber: z.string().nullable(),
          docDate: z.string().nullable(),
        }),
      ),
      photoNumbers: z.array(z.string()),
      otherEdo: z.array(z.object({ docNumber: z.string().nullable() })),
      state: z.enum(['linked', 'available']),
      reasons: z.array(z.enum(['match', 'no_document', 'selected', 'search'])),
      level: z.enum(['high', 'possible', 'weak']),
      score: z.number().int(),
      matches: z.array(z.string()),
      conflicts: z.array(z.string()),
      otherSupplier: z.boolean(),
      defaultSectionId: z.string().uuid().nullable(),
    }),
  ),
  truncated: z.boolean(),
});

/** Отказ групповой привязки: какие приёмки ему помешали. */
const BatchErrorSchema = ErrorResponseSchema.extend({
  deliveries: z.array(UsedInSchema).optional(),
});

const SharedEdoFactsSchema = z.object({
  matchId: z.string().uuid(),
  count: z.number().int(),
  deliveries: z.array(
    UsedInSchema.extend({
      arrivedAt: z.string().nullable(),
      scope: z.enum(['section', 'delivery']),
      otherEdoInScope: z.boolean(),
      rows: z.array(
        z.object({
          qtyActual: z.string().nullable(),
          qtyPlanned: z.string().nullable(),
          price: z.string().nullable(),
          vatRate: z.string().nullable(),
          vatSum: z.string().nullable(),
        }),
      ),
    }),
  ),
});

/** «Приёмка 23420 …» / «Приёмки 23420, 23422 …». */
function deliveriesPhrase(
  list: readonly { displayId: number }[],
  one: string,
  many: string,
): string {
  const numbers = list.map((d) => d.displayId).join(', ');
  return list.length > 1 ? `Приёмки ${numbers} ${many}` : `Приёмка ${numbers} ${one}`;
}

/** Текст отказа групповой привязки — его и покажет окно. */
function batchErrorMessage(error: BatchLinkError, list: readonly { displayId: number }[]): string {
  const text = (() => {
    switch (error) {
      case 'not_found':
        return 'Приёмка не найдена — обновите список';
      case 'other_site':
        return `${deliveriesPhrase(list, 'с другого объекта', 'с другого объекта')}: одна УПД привязывается к приёмкам одного объекта`;
      case 'pending_deletion':
        return deliveriesPhrase(list, 'помечена на удаление', 'помечены на удаление');
      case 'from_shipment':
        return deliveriesPhrase(list, 'создана из отгрузки', 'созданы из отгрузки');
      case 'invalid_document':
        return 'УПД из ЭДО не найдена или файл недоступен';
      case 'foreign_site':
        return list.length
          ? `УПД относится к другому объекту (${list.length > 1 ? 'приёмки' : 'приёмка'} ${list.map((d) => d.displayId).join(', ')})`
          : 'УПД относится к другому объекту';
      case 'imported_available':
        return 'УПД уже импортирована в портал — обновите окно';
      case 'section_not_linked':
        return `Документ блока отвязан: ${list.length > 1 ? 'приёмки' : 'приёмка'} ${list.map((d) => d.displayId).join(', ')} — обновите окно`;
      case 'invalid_section':
        return 'УПД нельзя привязать к её собственному блоку';
      case 'group_changed':
        return 'Состав группы изменился — откройте привязку заново';
      case 'group_incomplete':
        return `В привязке не хватает приёмок группы (${list.map((d) => d.displayId).join(', ')}) — откройте привязку заново`;
    }
  })();
  return `${text}. Ничего не привязано.`;
}

const SECTION_NOT_LINKED = {
  error: 'section_not_linked',
  message: 'Документ блока отвязан от приёмки — обновите карточку',
} as const;

export function registerDeliveryEdoRoutes(rawApp: FastifyInstance): void {
  const app = asZod(rawApp);
  app.get(
    '/api/v1/deliveries/:id/edo-matches',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        response: {
          200: z.object({ items: z.array(LinkedEdoDocumentSchema) }),
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const [delivery] = await app.db
        .select({ id: deliveries.id })
        .from(deliveries)
        .where(eq(deliveries.id, req.params.id))
        .limit(1);
      if (!delivery) return reply.code(404).send({ error: 'not_found' });
      const supplier = alias(counterparties, 'linked_edo_supplier');
      const directory = alias(suppliers, 'linked_edo_directory');
      const rows = await app.db
        .select({
          id: deliveryEdoMatches.id,
          documentId: sourceDocuments.id,
          docNumber: sourceDocuments.docNumber,
          docDate: sourceDocuments.docDate,
          supplierName: drSql<string | null>`coalesce(${directory.name}, ${supplier.name})`,
          supplierInn: drSql<
            string | null
          >`coalesce(nullif(${sourceDocuments.supplierInnRaw}, ''), nullif(${directory.inn}, ''), nullif(${supplier.inn}, ''))`,
          totalSum: sourceDocuments.totalSum,
          linkedAt: deliveryEdoMatches.linkedAt,
          sectionDocumentId: deliveryEdoMatches.sectionDocumentId,
          legalUpload: drSql<boolean>`${sourceDocuments.legalUploadDeliveryId} is not null`,
        })
        .from(deliveryEdoMatches)
        .innerJoin(sourceDocuments, eq(deliveryEdoMatches.sourceDocumentId, sourceDocuments.id))
        .leftJoin(directory, eq(sourceDocuments.supplierDirectoryId, directory.id))
        .leftJoin(supplier, eq(sourceDocuments.supplierId, supplier.id))
        .where(eq(deliveryEdoMatches.deliveryId, delivery.id))
        .orderBy(deliveryEdoMatches.linkedAt);
      const exportedRows = await app.db
        .select({
          id: deliveryEdoMatches.id,
          documentId: edoExportDocuments.id,
          docNumber: edoExportDocuments.documentNumber,
          docDate: edoExportDocuments.documentDate,
          supplierName: edoExportDocuments.supplierName,
          supplierInn: edoExportDocuments.supplierInn,
          totalSum: edoExportDocuments.totalSum,
          linkedAt: deliveryEdoMatches.linkedAt,
          sectionDocumentId: deliveryEdoMatches.sectionDocumentId,
          operator: edoAccounts.provider,
        })
        .from(deliveryEdoMatches)
        .innerJoin(
          edoExportDocuments,
          eq(deliveryEdoMatches.exportDocumentId, edoExportDocuments.id),
        )
        .innerJoin(edoAccounts, eq(edoAccounts.id, edoExportDocuments.edoAccountId))
        .where(eq(deliveryEdoMatches.deliveryId, delivery.id));
      const linked = [
        ...rows.map(({ legalUpload, ...row }: (typeof rows)[number]) => ({
          ...row,
          source: 'import' as const,
          operator: legalUpload ? 'manual' : 'diadoc',
        })),
        ...exportedRows.map((row: (typeof exportedRows)[number]) => ({
          ...row,
          source: 'export' as const,
        })),
      ];
      const usage = await edoDocumentUsage(
        app.db,
        linked.map((row) => ({ source: row.source, id: row.documentId })),
        delivery.id,
      );
      return {
        items: linked
          .map((row) => {
            const used = usage.get(edoUsageKey({ source: row.source, id: row.documentId }));
            return {
              ...row,
              docDate: row.docDate?.toISOString().slice(0, 10) ?? null,
              linkedAt: row.linkedAt.toISOString(),
              alsoIn: used?.deliveries ?? [],
              alsoInCount: used?.count ?? 0,
            };
          })
          .sort((a, b) => a.linkedAt.localeCompare(b.linkedAt)),
      };
    },
  );

  app.get(
    '/api/v1/deliveries/:id/edo-matches/:matchId/file',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid(), matchId: z.string().uuid() }),
        response: {
          200: z.object({ url: z.string(), filename: z.string(), mimeType: z.string() }),
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      // Резолв общий с машинным каналом 1С (domain/edo/edo-match-file.ts).
      const resolved = await resolveEdoMatchFile(app.db, req.params.id, req.params.matchId);
      if (resolved.kind === 'not_found') return reply.code(404).send({ error: 'not_found' });
      const file = resolved.kind === 'ok' ? resolved.file : null;
      if (!file) return reply.code(404).send({ error: 'file_not_found' });
      try {
        return {
          url: await presign({ method: 'GET', key: file.s3Key, expiresIn: 3600 }),
          filename: file.filename,
          mimeType: file.mimeType,
        };
      } catch (err) {
        req.log.warn({ err, matchId: req.params.matchId }, 'edo match file presign failed');
        return reply.code(404).send({ error: 'file_not_found' });
      }
    },
  );

  /**
   * Категории строк для портала с оглядкой на признак приёмки. УПД, чей эффективный признак в ЭТОЙ
   * приёмке «Материалы подрядчика» (`isOnecExcludedPurpose`), портал показывает как не
   * категоризируемую — `categorization: null`, все строки `not_categorized`: ② и 1С категорий этой
   * УПД не несут (`buildOne`), и карточка не должна обещать «определяются» и звать «Повторить».
   * Постановка в очередь от признака не зависит (признак приёмки может смениться позже — тогда
   * результаты уже готовы), скрывается только показ. Сбой чтения признака не ломает список строк:
   * как и при сбое чтения категорий, документ показывается как не категоризируемый.
   */
  async function portalCategoriesFor<I extends CategorizableItem>(
    deliveryId: string,
    matchId: string,
    doc: CategorizedDocumentRef,
    items: readonly I[],
    log: FastifyBaseLogger,
  ) {
    let hidden: boolean;
    try {
      hidden = await categorizationHiddenByPurpose(app.db, deliveryId, matchId);
    } catch (err) {
      // Разовый сбой, не решение сервера: `categorizationHidden` остаётся null, и открытая карточка
      // (она уже знала состояние категорий) считает такой ответ ошибкой чтения, а не «скрыто».
      log.error(
        { err, deliveryId, matchId },
        'upd-categorization: не удалось определить признак УПД в приёмке, категории скрыты',
      );
      return {
        categorization: null,
        categorizationHidden: null,
        items: items.map((item) => ({ ...item, ...NOT_CATEGORIZED })),
      };
    }
    if (hidden) {
      return {
        categorization: null,
        categorizationHidden: 'excluded_purpose' as const,
        items: items.map((item) => ({ ...item, ...NOT_CATEGORIZED })),
      };
    }
    return {
      ...(await attachPortalCategories(app.db, doc, items, log)),
      categorizationHidden: null,
    };
  }

  // Строки привязанной УПД — основной список блока материалов в карточке.
  // По одной УПД на запрос: медленная или сбойная не задерживает соседние.
  // Только чтение; позиции приёмки (факт инспектора) не трогаются.
  app.get(
    '/api/v1/deliveries/:id/edo-matches/:matchId/items',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid(), matchId: z.string().uuid() }),
        response: {
          200: LinkedEdoItemsSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const [match] = await app.db
        .select({
          id: deliveryEdoMatches.id,
          sourceDocumentId: deliveryEdoMatches.sourceDocumentId,
          exportDocumentId: deliveryEdoMatches.exportDocumentId,
        })
        .from(deliveryEdoMatches)
        .where(
          and(
            eq(deliveryEdoMatches.id, req.params.matchId),
            eq(deliveryEdoMatches.deliveryId, req.params.id),
          ),
        )
        .limit(1);
      if (!match) return reply.code(404).send({ error: 'not_found' });

      if (match.exportDocumentId) {
        const [document] = await app.db
          .select({
            id: edoExportDocuments.id,
            status: edoExportDocuments.status,
            s3Key: edoExportDocuments.s3Key,
            sizeBytes: edoExportDocuments.sizeBytes,
            docNumber: edoExportDocuments.documentNumber,
            docDate: edoExportDocuments.documentDate,
            correctionNumber: edoExportDocuments.correctionNumber,
            linesIndexedAt: edoExportDocuments.linesIndexedAt,
            contentSha256: edoExportDocuments.contentSha256,
            operator: edoAccounts.provider,
          })
          .from(edoExportDocuments)
          .innerJoin(edoAccounts, eq(edoAccounts.id, edoExportDocuments.edoAccountId))
          .where(eq(edoExportDocuments.id, match.exportDocumentId))
          .limit(1);
        if (!document) return reply.code(404).send({ error: 'not_found' });
        // Портал переспрашивает строки раз в 4 с, пока категории `pending`: разобранный файл
        // реестра (он неизменен) кэшируется на несколько минут, чтобы не читать S3 каждый раз.
        const result = await readExportItemsCached(document, { log: req.log });
        // Индекс строк для лёгкого режима ② — лениво, раз на документ; сбой только в лог.
        await indexExportLinesQuietly(app.db, document, result, req.log);
        const expense = await documentExpenseView(
          app.db,
          { kind: 'export', id: document.id },
          isIndexable(result) ? result.items : null,
          document.contentSha256,
        );
        const lines = withExpense(result, expense);
        // Категории — и при сбое чтения файла (строк нет, состояние документа всё равно есть).
        const categories = await portalCategoriesFor(
          req.params.id,
          match.id,
          { exportDocumentId: match.exportDocumentId, sourceDocumentId: null },
          lines.items,
          req.log,
        );
        return {
          matchId: match.id,
          source: 'export' as const,
          label: {
            operator: document.operator,
            docNumber: document.docNumber,
            docDate: document.docDate?.toISOString().slice(0, 10) ?? null,
            correctionNumber: document.correctionNumber,
          },
          ...lines,
          categorization: categories.categorization,
          categorizationHidden: categories.categorizationHidden,
          items: categories.items,
        };
      }

      if (!match.sourceDocumentId) return reply.code(404).send({ error: 'not_found' });
      const [card] = await app.db
        .select({
          docNumber: sourceDocuments.docNumber,
          docDate: sourceDocuments.docDate,
          totalSum: sourceDocuments.totalSum,
          vatSum: sourceDocuments.vatSum,
          status: sourceDocuments.status,
          legalUploadDeliveryId: sourceDocuments.legalUploadDeliveryId,
        })
        .from(sourceDocuments)
        .where(eq(sourceDocuments.id, match.sourceDocumentId))
        .limit(1);
      if (!card) return reply.code(404).send({ error: 'not_found' });
      const legal = card.legalUploadDeliveryId !== null;
      // УПД, загруженная вручную (0165): пока распознаётся — строк нет; не
      // распозналась — так и говорим, а не показываем пустую УПД.
      const result =
        legal && (card.status === 'queued' || card.status === 'processing')
          ? { state: 'processing' as const, totals: null, reasons: [], items: [] }
          : legal && card.status === 'parse_failed'
            ? {
                state: 'parse_failed' as const,
                totals: null,
                reasons: ['УПД не распознана — загрузите файл получше'],
                items: [],
              }
            : await readImportedItems(app.db, match.sourceDocumentId, card);
      const expense = await documentExpenseView(
        app.db,
        { kind: 'source', id: match.sourceDocumentId },
        result.state === 'ready' || result.state === 'incomplete' ? result.items : null,
        null,
      );
      const lines = withExpense(result, expense);
      // Категории — и пока УПД распознаётся / не распозналась (строк нет, документ в работе).
      const categories = await portalCategoriesFor(
        req.params.id,
        match.id,
        { exportDocumentId: null, sourceDocumentId: match.sourceDocumentId },
        lines.items,
        req.log,
      );
      return {
        matchId: match.id,
        source: 'import' as const,
        label: {
          operator: legal ? 'manual' : 'diadoc',
          docNumber: card.docNumber,
          docDate: card.docDate?.toISOString().slice(0, 10) ?? null,
          correctionNumber: null,
        },
        ...lines,
        categorization: categories.categorization,
        categorizationHidden: categories.categorizationHidden,
        items: categories.items,
      };
    },
  );

  // «Повторить» категоризацию УПД после сбоя (admin). Документ `failed` возвращается в очередь:
  // исполнитель сам досылает в модель только строки `failed` и строки без итога, готовые
  // категории остаются. Привязка ищется так же, как у маршрута строк выше (приёмка + привязка).
  //  - 404 — такой привязки у приёмки нет;
  //  - 409 — документ не в работе (старый), в очереди его ещё нет или он не `failed`, в том числе
  //    когда другое нажатие успело раньше (одно из двух одновременных получает 200);
  //  - 200 `{ categorization }` — состояние `pending`; приёмки документа оповещаются `delivery_updated`.
  app.post(
    '/api/v1/deliveries/:id/edo-matches/:matchId/categorization/retry',
    {
      preHandler: [app.authenticate, app.authorize('admin')],
      schema: {
        params: z.object({ id: z.string().uuid(), matchId: z.string().uuid() }),
        response: {
          200: CategorizationRetryResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const [match] = await app.db
        .select({
          sourceDocumentId: deliveryEdoMatches.sourceDocumentId,
          exportDocumentId: deliveryEdoMatches.exportDocumentId,
        })
        .from(deliveryEdoMatches)
        .where(
          and(
            eq(deliveryEdoMatches.id, req.params.matchId),
            eq(deliveryEdoMatches.deliveryId, req.params.id),
          ),
        )
        .limit(1);
      if (!match) return reply.code(404).send({ error: 'not_found' });

      const state = await readDocumentCategorization(app.db, match);
      if (!state.inScope) {
        return reply.code(409).send({
          error: 'categorization_not_in_scope',
          message:
            'Категории для этой УПД не определяются: функция не включалась или УПД привязана к приёмке до её включения',
        });
      }
      // УПД «Материалы подрядчика» в этой приёмке: ② и 1С категорий не несут, портал их не показывает —
      // и повторять нечего (в очереди документ остаётся: признак приёмки может смениться).
      if (await categorizationHiddenByPurpose(app.db, req.params.id, req.params.matchId)) {
        return reply.code(409).send({
          error: 'categorization_not_in_scope',
          message:
            'Категории для этой УПД не определяются: в приёмке указан признак «Материалы подрядчика», такие УПД в 1С не передаются',
        });
      }
      if (!state.row) {
        return reply.code(409).send({
          error: 'categorization_not_started',
          message: 'Категории этой УПД ещё не начали определяться',
        });
      }
      if (state.row.status !== 'failed') {
        return reply.code(409).send({
          error: 'categorization_not_failed',
          message: 'Повторить можно только после сбоя определения категорий',
        });
      }

      // Условный UPDATE: из двух одновременных нажатий документ вернёт одно, второе увидит
      // уже не `failed`.
      const retried = await retryFailed(app.db, state.docKey);
      if (!retried) {
        return reply.code(409).send({
          error: 'categorization_not_failed',
          message: 'Повторить можно только после сбоя определения категорий',
        });
      }
      // После коммита: приёмки документа (их может быть несколько) перечитают состояние.
      await notifyDocumentDeliveries(app.db, match, req.log);
      // Документ снова `pending`: прошлое `finishedAt` (оно остаётся в базе) не отдаётся.
      return {
        categorization: portalCategorization({
          id: state.row.id,
          status: 'pending',
          finishedAt: retried.finishedAt,
          directoryVersion: retried.directoryVersion,
        }),
      };
    },
  );

  // Источники сверки строк каждого УПД приёмки: распознанный документ, фото
  // того же УПД, более полная загрузка и УПД из ЭДО
  // (domain/operations/reconciliation-sources.ts). Выводы считает браузер
  // (`reconcileDocument`) по текущей форме.
  //
  // Читают все, кто видит карточку, — проверки те же, что у GET
  // /deliveries/:id. Блок ЭДО — только с правом чтения ЭДО (возможность
  // link_source, как у GET …/edo-matches и фильтра «УПД из ЭДО»); без него поля
  // `edo` в ответе нет.
  app.get(
    '/api/v1/deliveries/:id/reconciliation-sources',
    {
      preHandler: [app.authenticate],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        response: { 200: ReconciliationSourcesSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const user = req.user;
      const [delivery] = await app.db
        .select({ id: deliveries.id, siteId: deliveries.siteId, statusCode: statuses.code })
        .from(deliveries)
        .innerJoin(statuses, eq(statuses.id, deliveries.statusId))
        .where(eq(deliveries.id, req.params.id))
        .limit(1);
      if (!delivery) return reply.code(404).send({ error: 'not_found' });
      // inspector_kpp — только приёмки своего объекта.
      if (user?.role === 'inspector_kpp' && (!user.siteId || delivery.siteId !== user.siteId)) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // Наблюдатель — только приёмки своих объектов.
      if (!siteInScope(siteScopeOf(user), delivery.siteId)) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // contractor — только свои приёмки (с наследованием от УПД).
      if (user?.role === 'contractor') {
        const opIds = await resolveContractorOpIds(rawApp, user);
        if (!opIds || !(await deliveryVisibleToContractor(rawApp, delivery.id, opIds))) {
          return reply.code(404).send({ error: 'not_found' });
        }
      }
      return loadReconciliationSources(app.db, {
        deliveryId: delivery.id,
        confirmed: delivery.statusCode === 'confirmed_mol',
        edoAllowed: await roleHasCapability(rawApp, user?.role, 'operations.edit.link_source'),
        fullerVisible: (doc) => sourceDocumentVisible(rawApp, user, doc),
        log: req.log,
      });
    },
  );

  app.get(
    '/api/v1/deliveries/:id/edo-candidates/export/:documentId/file',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid(), documentId: z.string().uuid() }),
        response: {
          200: z.object({ url: z.string(), filename: z.string(), mimeType: z.string() }),
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const [delivery] = await app.db
        .select({ id: deliveries.id })
        .from(deliveries)
        .where(eq(deliveries.id, req.params.id))
        .limit(1);
      if (!delivery) return reply.code(404).send({ error: 'not_found' });
      const [document] = await app.db
        .select({ s3Key: edoExportDocuments.s3Key })
        .from(edoExportDocuments)
        .where(openableExportDocument(req.params.documentId))
        .limit(1);
      if (!document?.s3Key) return reply.code(404).send({ error: 'file_not_found' });
      try {
        return {
          url: await presign({ method: 'GET', key: document.s3Key, expiresIn: 3600 }),
          filename: document.s3Key.split('/').pop() ?? 'УПД.xml',
          mimeType: 'application/xml',
        };
      } catch (err) {
        req.log.warn(
          { err, documentId: req.params.documentId },
          'edo candidate file presign failed',
        );
        return reply.code(404).send({ error: 'file_not_found' });
      }
    },
  );

  // PDF-представление УПД из реестра — сверка с бумагой глазами. Только
  // чтение: XML из S3 → разбор → PDF в ответе, ничего не сохраняется.
  //
  // Весь путь (чтение S3, разбор, рендер) идёт в одном слоте ограничителя:
  // ограничивать один рендер мало — память держат и прочитанный XML, и
  // разобранное дерево. Сверх очереди — сразу 503, а не копить запросы.
  const pdfSlot = createBoundedLimiter({ concurrency: 2, maxQueue: 8 });

  async function buildExportPdf(
    s3Key: string,
    documentId: string,
    log: FastifyBaseLogger,
  ): Promise<ExportPdfOutcome> {
    let buffer: Buffer;
    try {
      buffer = await getObject(s3Key);
    } catch (err) {
      log.warn({ err, documentId }, 'edo pdf: s3 read failed');
      return { kind: 'storage_failed' };
    }
    // Размер уже сверен по реестру, но строка реестра могла разойтись с объектом.
    if (buffer.length > UPD_PDF_MAX_XML_BYTES) return { kind: 'too_large' };
    let parsed: UpdParsed;
    try {
      parsed = parseUpdXml(decodeXmlBuffer(buffer));
    } catch (err) {
      log.warn({ err, documentId }, 'edo pdf: xml parse failed');
      return { kind: 'parse_failed' };
    }
    if (parsed.items.length > UPD_PDF_MAX_ITEMS) return { kind: 'too_large' };
    try {
      const { pdf, warnings } = await renderUpdPdf(parsed);
      if (warnings.length) {
        log.info({ documentId, warnings }, 'edo pdf: parse incomplete, flagged in document');
      }
      return { kind: 'ok', pdf, docNumber: parsed.docNumber };
    } catch (err) {
      log.error({ err, documentId }, 'edo pdf: render failed');
      return { kind: 'render_failed' };
    }
  }

  app.get(
    '/api/v1/deliveries/:id/edo-candidates/export/:documentId/pdf',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid(), documentId: z.string().uuid() }),
        response: {
          // Только для типов: Buffer Fastify отдаёт как есть, мимо сериализатора.
          200: z.custom<Buffer>((value) => Buffer.isBuffer(value)),
          404: ErrorResponseSchema,
          413: ErrorResponseSchema,
          422: ErrorResponseSchema,
          502: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const [delivery] = await app.db
        .select({ id: deliveries.id })
        .from(deliveries)
        .where(eq(deliveries.id, req.params.id))
        .limit(1);
      if (!delivery) {
        return reply.code(404).send({ error: 'not_found', message: 'Приёмка не найдена' });
      }
      const [document] = await app.db
        .select({ s3Key: edoExportDocuments.s3Key, sizeBytes: edoExportDocuments.sizeBytes })
        .from(edoExportDocuments)
        .where(openableExportDocument(req.params.documentId))
        .limit(1);
      if (!document?.s3Key) {
        return reply
          .code(404)
          .send({ error: 'file_not_found', message: 'Документ не найден в реестре ЭДО' });
      }
      // Размер — из реестра и ДО чтения: getObject держит объект в памяти целиком.
      // У сохранённых строк он есть всегда (export-upd.ts пишет его вместе с
      // ключом); пустой — аномалия, читать вслепую не будем.
      if (document.sizeBytes === null) {
        return reply.code(413).send({
          error: 'size_unknown',
          message: 'Размер файла в реестре не указан — откройте XML',
        });
      }
      if (document.sizeBytes > UPD_PDF_MAX_XML_BYTES) {
        return reply.code(413).send(PDF_TOO_LARGE);
      }

      const s3Key = document.s3Key;
      let outcome: ExportPdfOutcome;
      try {
        outcome = await pdfSlot(() => buildExportPdf(s3Key, req.params.documentId, req.log));
      } catch (err) {
        if (!(err instanceof LimiterBusyError)) throw err;
        req.log.warn(
          { documentId: req.params.documentId, ...pdfSlot.stats() },
          'edo pdf: queue full',
        );
        reply.header('retry-after', '5');
        return reply.code(503).send({
          error: 'busy',
          message: 'Сервер занят построением других PDF — повторите через несколько секунд',
        });
      }

      switch (outcome.kind) {
        case 'storage_failed':
          return reply.code(502).send({
            error: 'storage_failed',
            message: 'Не удалось прочитать УПД из хранилища — попробуйте ещё раз',
          });
        case 'too_large':
          return reply.code(413).send(PDF_TOO_LARGE);
        case 'parse_failed':
          return reply
            .code(422)
            .send({ error: 'parse_failed', message: 'Файл УПД не разобрался — откройте XML' });
        case 'render_failed':
          return reply
            .code(502)
            .send({ error: 'render_failed', message: 'Не удалось построить PDF — откройте XML' });
        case 'ok':
          reply
            .code(200)
            .header('content-type', 'application/pdf')
            .header(
              'content-disposition',
              `inline; filename*=UTF-8''${encodeURIComponent(pdfFilename(outcome.docNumber))}`,
            )
            .header('cache-control', 'private, max-age=600')
            .header('x-content-type-options', 'nosniff');
          return reply.send(outcome.pdf);
      }
    },
  );

  app.post(
    '/api/v1/deliveries/:id/edo-matches',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: z.object({
          documentId: z.string().uuid(),
          source: z.enum(['import', 'export']),
          /** Блок материалов: документ приёмки. Нет или null — связь с приёмкой целиком. */
          sectionDocumentId: z.string().uuid().nullish(),
        }),
        response: {
          200: z.object({ success: z.literal(true) }),
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      type Result =
        | 'ok'
        | 'not_found'
        | 'pending_deletion'
        | 'invalid_document'
        | 'foreign_site'
        | 'already_linked'
        | 'imported_available'
        | 'section_not_linked'
        | 'invalid_section';
      const result: Result = await app.db.transaction(async (tx) => {
        const [delivery] = await tx
          .select({
            id: deliveries.id,
            siteId: deliveries.siteId,
            pendingDeletionAt: deliveries.pendingDeletionAt,
          })
          .from(deliveries)
          .where(eq(deliveries.id, req.params.id))
          .for('update')
          .limit(1);
        if (!delivery) return 'not_found';
        if (delivery.pendingDeletionAt) return 'pending_deletion';
        const documentId = req.body.documentId;
        const isImport = req.body.source === 'import';
        const sectionDocumentId = req.body.sectionDocumentId ?? null;
        if (sectionDocumentId) {
          // Без своей блокировки: связь удаляет только unlink-source, а он
          // сначала берёт ту же строку приёмки. Порядок «приёмка → связь» один.
          if (!(await sectionLinked(tx, delivery.id, sectionDocumentId)))
            return 'section_not_linked';
          if (isImport && sectionDocumentId === documentId) return 'invalid_section';
        }
        // Одна УПД — один документ во всех представлениях (export-twins.ts):
        // блокировки по её ключам тождества — после приёмки и до строк
        // документов, тот же порядок на всех путях привязки.
        const group = await lockEdoDocGroup(
          tx,
          isImport ? { sourceIds: [documentId] } : { exportIds: [documentId] },
        );
        if (!(await lockLinkableEdoDocument(tx, { source: req.body.source, id: documentId })))
          return 'invalid_document';
        // Проверки — по всей группе: копия у другого оператора и карточка
        // импорта — тот же документ, что и выбранная строка.
        const links = await edoGroupLinks(tx, group, delivery);
        if (links.foreignSite) return 'foreign_site';
        if (!isImport && (await edoGroupHasImported(tx, group))) return 'imported_available';
        if (links.linkedHere) return 'already_linked';
        const [inserted] = await tx
          .insert(deliveryEdoMatches)
          .values({
            deliveryId: delivery.id,
            sourceDocumentId: isImport ? documentId : null,
            exportDocumentId: isImport ? null : documentId,
            sectionDocumentId,
            linkedByUserId: req.user?.id ?? null,
          })
          .onConflictDoNothing()
          .returning({ id: deliveryEdoMatches.id });
        if (!inserted) return 'already_linked';
        return 'ok';
      });
      if (result !== 'ok') {
        const message = {
          not_found: 'Приёмка не найдена',
          pending_deletion: 'Приёмка помечена на удаление',
          invalid_document: 'УПД из ЭДО не найдена или файл недоступен',
          imported_available: 'УПД уже импортирована в портал — обновите список кандидатов',
          foreign_site: 'УПД относится к другому объекту',
          already_linked: 'УПД уже привязана к этой приёмке',
          section_not_linked: SECTION_NOT_LINKED.message,
          invalid_section: 'УПД нельзя привязать к её собственному блоку',
        }[result];
        return reply
          .code(result === 'not_found' || result === 'invalid_document' ? 404 : 409)
          .send({ error: result, message });
      }
      publishEvent(app, {
        type: 'delivery_updated',
        entityId: req.params.id,
        siteId:
          (
            await app.db
              .select({ siteId: deliveries.siteId })
              .from(deliveries)
              .where(eq(deliveries.id, req.params.id))
              .limit(1)
          )[0]?.siteId ?? undefined,
        ts: new Date().toISOString(),
      });
      return { success: true as const };
    },
  );

  app.delete(
    '/api/v1/deliveries/:id/edo-matches/:matchId',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid(), matchId: z.string().uuid() }),
        response: {
          200: z.object({ success: z.literal(true) }),
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const result = await app.db.transaction(async (tx) => {
        const [delivery] = await tx
          .select({
            siteId: deliveries.siteId,
            pendingDeletionAt: deliveries.pendingDeletionAt,
          })
          .from(deliveries)
          .where(eq(deliveries.id, req.params.id))
          .for('update')
          .limit(1);
        if (!delivery) return { status: 'not_found' as const };
        if (delivery.pendingDeletionAt) return { status: 'pending_deletion' as const };
        // УПД, загруженная вручную (0165), может уйти в архив ниже — её строку
        // берём под блокировку до проверки «других привязок нет». Привязка к
        // другой приёмке («К другим приёмкам») блокирует ту же строку
        // (lockLinkableEdoDocument): либо дождётся и увидит архив, либо успеет
        // первой — и тогда документ не архивируется. Порядок «приёмка → документ»
        // тот же, что у привязки.
        await tx.execute(drSql`
          select sd.id from source_documents sd
            join delivery_edo_matches m on m.source_document_id = sd.id
           where m.id = ${req.params.matchId} and m.delivery_id = ${req.params.id}
             and sd.legal_upload_delivery_id is not null
           for update of sd`);
        // Свой договор УПД (режим «Разные получатели», 0152) уходит вместе со
        // связью — журнал пишется до удаления строки.
        await dropEdoMatchContract(tx, req.params.id, req.params.matchId, req.user?.id ?? null);
        const [removed] = await tx
          .delete(deliveryEdoMatches)
          .where(
            and(
              eq(deliveryEdoMatches.deliveryId, req.params.id),
              eq(deliveryEdoMatches.id, req.params.matchId),
            ),
          )
          .returning({ id: deliveryEdoMatches.sourceDocumentId });
        if (!removed) return { status: 'not_found' as const };
        // УПД, загруженная вручную (0165), без других привязок никому не нужна:
        // в архив, чтобы не висела в «Документах» живой. Общая (через «К другим
        // приёмкам») остаётся, пока привязана хоть к одной приёмке.
        if (removed.id) {
          await tx
            .update(sourceDocuments)
            .set({ status: 'archived', updatedAt: new Date() })
            .where(
              and(
                eq(sourceDocuments.id, removed.id),
                isNotNull(sourceDocuments.legalUploadDeliveryId),
                drSql`not exists (select 1 from delivery_edo_matches m where m.source_document_id = ${removed.id})`,
              ),
            );
        }
        return { status: 'ok' as const, siteId: delivery.siteId };
      });
      if (result.status === 'not_found') return reply.code(404).send({ error: 'not_found' });
      if (result.status === 'pending_deletion')
        return reply.code(409).send({
          error: 'pending_deletion',
          message: 'Приёмка помечена на удаление',
        });
      publishEvent(app, {
        type: 'delivery_updated',
        entityId: req.params.id,
        siteId: result.siteId,
        ts: new Date().toISOString(),
      });
      return { success: true as const };
    },
  );

  // К каким ещё приёмкам объекта относится УПД — подсказка для групповой
  // привязки (domain/operations/edo-share.ts). Связь не создаётся.
  app.get(
    '/api/v1/deliveries/:id/edo-share-candidates',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        querystring: z.object({
          source: z.enum(['import', 'export']),
          documentId: z.string().uuid(),
          q: z.string().trim().max(100).optional(),
          /** Приёмки, отмеченные в списке, — id через запятую. */
          include: z
            .string()
            .max(SHARE_MAX_TARGETS * 37)
            .optional(),
        }),
        response: {
          200: ShareCandidatesSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const include = (req.query.include ?? '').split(',').filter(Boolean);
      if (
        include.length > SHARE_MAX_TARGETS ||
        include.some((id) => !z.string().uuid().safeParse(id).success)
      ) {
        return reply
          .code(400)
          .send({ error: 'invalid_include', message: 'Неверный список приёмок' });
      }
      const result = await findShareCandidates(
        app.db,
        req.params.id,
        { source: req.query.source, id: req.query.documentId },
        { q: req.query.q, include },
      );
      if (result === 'delivery_not_found') return reply.code(404).send({ error: 'not_found' });
      if (result === 'document_not_found')
        return reply
          .code(404)
          .send({ error: 'document_not_found', message: 'УПД из ЭДО не найдена' });
      return result;
    },
  );

  // Одна УПД — к нескольким приёмкам объекта якоря `:id`, всё или ничего.
  // Права и объект — по якорю: все цели должны быть на его объекте.
  app.post(
    '/api/v1/deliveries/:id/edo-matches/batch',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: z.object({
          documentId: z.string().uuid(),
          source: z.enum(['import', 'export']),
          targets: z
            .array(
              z.object({
                deliveryId: z.string().uuid(),
                /** Блок материалов цели; null — к приёмке целиком. */
                sectionDocumentId: z.string().uuid().nullable(),
              }),
            )
            .min(1)
            .max(SHARE_MAX_TARGETS)
            .refine(
              (targets) => new Set(targets.map((t) => t.deliveryId)).size === targets.length,
              'Приёмка указана дважды',
            ),
          /** Привязка ко всей группе приёмок — сервер сверит состав. */
          deliveryGroup: EdoBatchDeliveryGroupSchema.optional(),
        }),
        response: {
          200: z.object({ linked: z.array(UsedInSchema), alreadyLinked: z.array(UsedInSchema) }),
          404: BatchErrorSchema,
          409: BatchErrorSchema,
        },
      },
    },
    async (req, reply) => {
      const result = await app.db.transaction((tx) =>
        linkEdoDocumentToDeliveries(tx, {
          anchorId: req.params.id,
          ref: { source: req.body.source, id: req.body.documentId },
          targets: req.body.targets,
          userId: req.user?.id ?? null,
          deliveryGroup: req.body.deliveryGroup,
        }),
      );
      if (result.status !== 'ok') {
        const code =
          result.status === 'not_found' || result.status === 'invalid_document' ? 404 : 409;
        return reply.code(code).send({
          error: result.status,
          message: batchErrorMessage(result.status, result.deliveries),
          deliveries: result.deliveries,
        });
      }
      const ts = new Date().toISOString();
      for (const delivery of result.linked) {
        publishEvent(app, {
          type: 'delivery_updated',
          entityId: delivery.deliveryId,
          siteId: result.siteId,
          ts,
        });
      }
      return { linked: result.linked, alreadyLinked: result.alreadyLinked };
    },
  );

  // Та же УПД в других приёмках и их факт — для строки «Факт по всем» в блоке.
  app.get(
    '/api/v1/deliveries/:id/edo-matches/shared',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        response: {
          200: z.object({ items: z.array(SharedEdoFactsSchema) }),
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const [delivery] = await app.db
        .select({ id: deliveries.id })
        .from(deliveries)
        .where(eq(deliveries.id, req.params.id))
        .limit(1);
      if (!delivery) return reply.code(404).send({ error: 'not_found' });
      return { items: await sharedEdoFacts(app.db, delivery.id) };
    },
  );

  // Подбор УПД из ЭДО к приёмке. Связь не создаётся: несколько документов
  // бывают с одинаковыми датой и суммой, выбор всегда за менеджером. Правила
  // поиска и сверки — в domain/operations/edo-candidates.ts.
  app.get(
    '/api/v1/deliveries/:id/edo-candidates',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        querystring: z.object({
          q: z.string().trim().max(100).optional(),
          /** Подбор к блоку материалов: эталон — только этот документ приёмки. */
          sectionDocumentId: z.string().uuid().optional(),
        }),
        response: {
          200: z.object({
            items: z.array(EdoCandidateSchema),
            referenceMissing: z.array(z.string()),
            truncated: z.array(FoundBySchema),
            diagnostics: z.object({
              registryReceivedUntil: z.string().nullable(),
              registryAsOf: z
                .object({ at: z.string(), basis: z.enum(['checked', 'received']) })
                .nullable(),
              referencesAfterRegistry: z.array(
                z.object({ label: z.string().nullable(), date: z.string() }),
              ),
              registry: z.array(
                z.object({
                  accountId: z.string().uuid(),
                  name: z.string(),
                  provider: z.string(),
                  state: z.enum(['never', 'catching_up', 'stale', 'ok']),
                  checkedAt: z.string().nullable(),
                  failedPending: z.number().int(),
                  nextRetryAt: z.string().nullable(),
                  failedFinal: z.number().int(),
                }),
              ),
              census: z
                .object({
                  count: z.number().int(),
                  withoutUtd: z.number().int(),
                  lastReceivedAt: z.string().nullable(),
                  categories: z.array(z.string()),
                  fromTitle: z.string().nullable(),
                })
                .nullable(),
              innsAbsentInRegistry: z.array(z.string()),
              innUnreadable: z.boolean(),
              contractorDelivery: z.boolean(),
              dateOnly: z.boolean(),
              dateFallback: z.boolean(),
            }),
          }),
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { q, sectionDocumentId } = req.query;
      if (sectionDocumentId && !(await sectionLinked(app.db, req.params.id, sectionDocumentId))) {
        return reply.code(409).send(SECTION_NOT_LINKED);
      }
      const result = await findEdoCandidates(app.db, req.params.id, { q, sectionDocumentId });
      if (!result) return reply.code(404).send({ error: 'not_found' });
      return result;
    },
  );

  // Просмотр УПД перед привязкой: шапка и позиции вместо сырого XML.
  app.get(
    '/api/v1/deliveries/:id/edo-candidates/:source/:documentId/preview',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({
          id: z.string().uuid(),
          source: z.enum(['import', 'export']),
          documentId: z.string().uuid(),
        }),
        response: {
          200: EdoPreviewSchema,
          404: ErrorResponseSchema,
          502: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const [delivery] = await app.db
        .select({ id: deliveries.id })
        .from(deliveries)
        .where(eq(deliveries.id, req.params.id))
        .limit(1);
      if (!delivery) return reply.code(404).send({ error: 'not_found' });
      const result =
        req.params.source === 'export'
          ? await previewExported(req.params.documentId, req.log)
          : await previewImported(app.db, req.params.documentId);
      if (result === 'not_found') return reply.code(404).send({ error: 'not_found' });
      if (result === 'storage_failed') {
        return reply.code(502).send({
          error: 'storage_failed',
          message: 'Не удалось прочитать УПД из хранилища — попробуйте ещё раз',
        });
      }
      if (result === 'parse_failed') {
        return reply.code(502).send({
          error: 'parse_failed',
          message: 'Файл УПД не разобрался — откройте его кнопкой «Открыть файл»',
        });
      }
      return result;
    },
  );

  async function previewExported(
    documentId: string,
    log: FastifyBaseLogger,
  ): Promise<EdoPreview | 'not_found' | 'storage_failed' | 'parse_failed'> {
    const [document] = await app.db
      .select({ s3Key: edoExportDocuments.s3Key })
      .from(edoExportDocuments)
      .where(
        and(
          eq(edoExportDocuments.id, documentId),
          eq(edoExportDocuments.status, 'stored'),
          isNotNull(edoExportDocuments.s3Key),
        ),
      )
      .limit(1);
    if (!document?.s3Key) return 'not_found';
    let buffer: Buffer;
    try {
      buffer = await getObject(document.s3Key);
    } catch (err) {
      log.warn({ err, documentId }, 'edo preview: s3 read failed');
      return 'storage_failed';
    }
    let parsed: UpdParsed;
    try {
      parsed = parseUpdXml(decodeXmlBuffer(buffer));
    } catch (err) {
      log.warn({ err, documentId }, 'edo preview: xml parse failed');
      return 'parse_failed';
    }
    return {
      docNumber: parsed.docNumber || null,
      docDate: toIsoDate(parsed.docDate),
      supplierName: parsed.supplier.name || null,
      supplierInn: parsed.supplier.inn || null,
      buyerName: parsed.recipient?.name || null,
      buyerInn: parsed.recipient?.inn || null,
      totalSum: parsed.totalSum,
      vatSum: parsed.vatSum,
      shippedAt: toIsoDate(parsed.transfer?.date ?? null),
      items: parsed.items.map((item) => ({
        lineNo: item.lineNo,
        nameRaw: item.nameRaw,
        qty: item.qty,
        unit: item.unit || null,
        price: item.price,
        sum: item.sum,
      })),
    };
  }

  // «Загрузить УПД» в окне «+ ЭДО» — УПД вручную, когда её нет в ЭДО.
  registerDeliveryLegalUpdRoutes(rawApp);
}
