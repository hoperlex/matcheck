import type { FastifyInstance, FastifyRequest } from 'fastify';
import { handleTransferErrors, notifyTransferCascade, notifyTransferOfOperation } from './transfers.js';
import { assertNoShortages, warnShortages, watchDependents } from '../domain/transfers/dependents.js';
import { TransferError } from '../domain/transfers/errors.js';
import { notSameSiteTransfer } from '../domain/transfers/same-site.js';
import { assertTrip } from '../domain/transfers/sides.js';
import { siteInScope, siteScopeCondition, siteScopeOf } from '../lib/site-scope.js';
import {
  and,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql as drSql,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { asZod } from '../lib/fastify.js';
import {
  allowedDeliveryPurposes,
  BulkDeleteRequestSchema,
  DELIVERY_PURPOSE_LABELS,
  parseDeliveryPurposeFilter,
  BulkDeleteResponseSchema,
  ConflictResponseSchema,
  DeliveryListResponseSchema,
  deliveryRecipientKind,
  DeliveryMarkDeletionSchema,
  DeliveryPurposeSchema,
  DeliverySchema,
  DeliverySourceLinkEventsResponseSchema,
  DeliveryStatusCodeSchema,
  DeliveryUpsertSchema,
  DispatcherBulkCheckRequestSchema,
  DispatcherBulkCheckResponseSchema,
  DispatcherCheckRequestSchema,
  ErrorResponseSchema,
  GroupConflictSchema,
  type DispatcherBulkCheckResponse,
  ReviewRequestSchema,
  UnlinkSourceBodySchema,
  DELIVERY_HARD_DELETE_STATUSES,
  DELIVERY_SOFT_DELETE_STATUSES,
  type DeliveryPurpose,
  type DocumentRecipient,
  type EdoDocumentRecipient,
  type PrimarySourceDocument,
  type OperationSourceDocument,
} from '@matcheck/contracts';
import { computeItemsTotal, computeItemsVatSum } from '../lib/operation-sums.js';
import {
  computeEdoSummary,
  type EdoSummaryInput,
} from '../domain/operations/edo-effective-totals.js';
import {
  loadEdoSummaryInputs,
  loadScanDocumentInputs,
} from '../domain/operations/edo-summary-load.js';
import { planExportLines, readEdoLinesForExport } from '../domain/operations/edo-export-lines.js';
import {
  counterparties,
  deliveries,
  deliveryEdoMatches,
  deliveryGroupMembers,
  deliveryItems,
  deliveryPhotos,
  deliverySourceLinkEvents,
  deliverySources,
  edoAccounts,
  edoExportDocuments,
  responsiblePersons,
  entityDeletions,
  s3CleanupOutbox,
  shipments,
  sites,
  sourceDocumentItems,
  sourceDocuments,
  statuses,
  suppliers,
  users,
  transfers as transfersTable,
} from '../db/schema.js';
import {
  getStatusCodeById,
  resolveStatusId as resolveStatusIdShared,
} from '../domain/statuses/lookup.js';
import { FOREIGN_SITE_RESPONSE, ForeignSiteError } from '../domain/operations/foreign-site.js';
import { VersionConflictError } from '../domain/operations/version-conflict.js';
import {
  lockPurposeForRecipientWrite,
  PurposeConflictsRecipientError,
  purposeOnInsert,
  reconcileLinkedDocumentPurposes,
  type RecipientWrite,
} from '../domain/operations/delivery-purpose.js';
import { directorySiteKindFor } from '../domain/contractor-sites/purpose-hint.js';
import { deliveryPurposeFilterCondition } from '../domain/operations/delivery-purpose-filter.js';
import { touchSourceDocuments } from '../domain/sourceDocuments/touch.js';
import { isDeliveryDowngrade } from '../domain/operations/status-guard.js';
import { resolveConfirmedAt } from '../domain/operations/confirmed-at.js';
import {
  decideManualOnCreate,
  InvalidManualEntryError,
} from '../domain/operations/manual-entry.js';
import {
  findDroppedOrigins,
  hasNameMatchCandidates,
  matchItemsToDocumentsByName,
  resolveItemOriginsWithStats,
  type DocumentItemForMatch,
  type ExistingItemRow,
  type ItemOrigin,
} from '../domain/operations/item-origin.js';
import { decideUnitsFromDocument, type DocumentItemUnit } from '../domain/operations/item-units.js';
import { isMobileClient } from '../lib/client-type.js';
import {
  afterOperationHardDeleted,
  afterOperationMarked,
  afterOperationUnmarked,
  beforeOperationHardDeleted,
  beforeOperationUnmarked,
  inOperationTx,
  mergeTouched,
} from '../domain/transfers/cascade.js';
import {
  buildOperationSourceDocuments,
  SOURCE_DOCUMENT_SUMMARY_COLUMNS,
  type SourceDocumentSummaryRow,
} from '../domain/operations/source-document-summary.js';
import { loadEnv } from '../lib/env.js';
import {
  DELIVERY_TABLES,
  docAttentionColumn,
  docAttentionExists,
  operationIsClosed,
} from '../domain/operations/doc-attention.js';
import type { UpdValidation } from '@matcheck/contracts';
import {
  countCoveredDocumentItems,
  describeDocAttention,
  documentsNeedingRowIds,
  loadDocumentItemCounts,
  loadProblemRowItemIds,
} from '../domain/operations/source-document-validation.js';
import { canSeeReviewInMatrix } from '../lib/review.js';
import { roleHasCapability } from '../lib/permissions/capabilities.js';
import { assertPermission } from '../lib/permissions/assert.js';
import {
  expandCustomerCounterpartyToOpIds,
  resolveContractorOpIds,
  deliveryContractorPredicate,
  deliveryVisibleToContractor,
} from '../lib/contractor-scope.js';
import { expandSupplierFilterIds } from '../domain/directories/supplier-filter-groups.js';
import { publishEvent } from './events.js';
import { requestCapabilities } from '../domain/groups/claim-scope.js';
import { releaseGroupClaim } from '../domain/groups/claim.js';
import type { Db } from '../db/client.js';
import {
  commitMachineClaim,
  GroupConflictError,
  lockAndCheckMachineForLink,
  prepareMachineClaim,
  type MachineClaimContext,
} from '../domain/groups/machine-claim.js';
import { dateRangeConditions } from '../lib/date-range.js';
import { parseUuidCsv } from '../lib/uuid-csv.js';
import { escapeLike } from '../lib/like.js';
import { docNumberMatchSql } from '../lib/doc-number-search.js';
import { MONEY_FMT, QTY_FMT, fmtDateTimeRu } from '../lib/xlsx-format.js';
import { registerDeliveryEdoRoutes } from './delivery-edo.js';
import { registerDeliveryDispatcherRoutes } from './delivery-dispatcher.js';
import { registerDeliveryEdoExpenseRoutes } from './delivery-edo-expenses.js';
import {
  afterOperationWrite,
  linkForCreate,
  deliveryForcedRecipient,
  lockTransferRow,
  overridesForCreate,
  overridesForUpdate,
  staleUpsertDecision,
} from '../domain/transfers/upsert.js';
import { recordDispatcherEvent, verificationStaleness } from '../domain/dispatcher/stages.js';
import { registerDeliveryGroupRoutes } from './delivery-groups.js';
import {
  detachDeliveries,
  loadDeliveryGroupSummaries,
} from '../domain/operations/delivery-groups.js';
import { registerDeliveryRecipientRoutes } from './delivery-recipient.js';
import { registerDeliveryDocumentRecipientRoutes } from './delivery-document-recipients.js';
import { dropDocumentContract } from '../domain/supplier-contracts/delivery-contract.js';
import {
  innTakenMessage,
  resolveSupplierCounterparty,
} from '../domain/directories/supplier-counterparty.js';
import { edoGroupLinks, lockEdoDocGroup } from '../domain/edo/export-twins.js';

const ListQuerySchema = z.object({
  status: DeliveryStatusCodeSchema.optional(),
  inspectorId: z.string().uuid().optional(),
  changedSince: z.string().datetime().optional(),
  // По умолчанию (false/unset) скрывает помеченные на удаление; trash=true показывает корзину.
  trash: z.coerce.boolean().optional(),
  // Фильтр по наличию привязанной УПД: true — только без документа,
  // false — только с документом, undefined — без фильтра.
  noDocument: z.coerce.boolean().optional(),
  // ─── server-side фильтры из /operations?tab=accepted ─────────────────
  // CSV id из заказчиковских справочников (customer_counterparties и
  // suppliers). Сервер сам разворачивает их в operational counterparty.id
  // через ИНН-маппинг — повторяя клиентскую логику directoryFilterMap.ts.
  // Принимаем как csv (а не повторяющиеся ?contractorIds=) для одного
  // короткого query-параметра; URL и Network-логи короче.
  contractorIds: z.string().optional(),
  supplierIds: z.string().optional(),
  siteIds: z.string().optional(),
  // Поиск по номеру документа приёмки (УПД/ТН): привязанного, оставшегося только
  // в происхождении строк, и УПД из ЭДО. ILIKE плюс сравнение без разделителей
  // (lib/doc-number-search.ts).
  q: z.string().optional(),
  // Точный поиск по короткому id приёмки (колонка «id» в Принятых).
  // Отдельный параметр, а не часть q: у трети документов doc_number
  // совпадает с чьим-то display_id, и объединение через OR тащило бы в
  // выдачу посторонние записи. .safe() — display_id это bigint, без него
  // ?displayId=1e20 прошло бы int().positive() и упало переполнением в PG.
  displayId: z.coerce.number().int().positive().safe().optional(),
  // Поиск по госномеру — ILIKE.
  plate: z.string().optional(),
  // Признаки приёмки, AND между выбранными:
  //   transit, assets, upd, waybill, doc_attention, edo.
  features: z.string().optional(),
  // «Признак приёмки» (CSV, ИЛИ между выбранными): коды DeliveryPurpose и
  // none — «Не указан». Неизвестные отбрасываются, как у features. Правило —
  // domain/operations/delivery-purpose-filter.ts.
  purposes: z.string().max(200).optional(),
  // Диапазон даты прибытия (ISO). Используется для архивных запросов
  // «приёмки за прошлый месяц», когда нужное >limit/offset назад.
  arrivedFrom: z.string().datetime().optional(),
  arrivedTo: z.string().datetime().optional(),
  // ?nophoto=1 — deep-link «Без фото» из дашборда «Статистика».
  nophoto: z.coerce.boolean().optional(),
  // Порог «давно без фото» в часах — его задаёт плашка «Требует внимания»,
  // чтобы список показывал ровно то, что она посчитала.
  nophotoOlderHours: z.coerce.number().int().positive().max(720).optional(),
  // Фильтр по отметке проверки (роль «Мониторинг» / менеджмент): approved —
  // «Проверено», issues — «С замечаниями», none — «Не проверено». На фронте
  // показывается только менеджменту; на бэке — просто предикат по review_state.
  reviewState: z.enum(['approved', 'issues', 'none']).optional(),
  // Отметка «Диспетчер»: checked — отмечено, none — нет. Видимость — как у
  // reviewState: без права на отметку параметр игнорируется.
  // Этапы диспетчера: none — нет ①; upd_present — ① без ②; verified — ②;
  // checked — ① стоит (прежнее значение, для сохранённых ссылок).
  dispatcherCheck: z.enum(['checked', 'none', 'upd_present', 'verified']).optional(),
  // Вид операции: manual — «Ручной внос» (deliveries.is_manual), vehicle —
  // приёмка с машиной. Enum, а не z.coerce.boolean: тот считает 'false' истиной.
  entry: z.enum(['manual', 'vehicle']).optional(),
  // ?grouped=1 — «Принятые» с группами приёмок: участники группы встают подряд
  // на месте самой новой, в строках — deliveryGroup. Литерал, а не
  // z.coerce.boolean: тот считает строку 'false' истиной. Действует вне
  // корзины и только тем, у кого есть «Проверять»; иначе запрос прежний.
  grouped: z.literal('1').optional(),
  limit: z.coerce.number().int().positive().max(200).default(50),
  offset: z.coerce.number().int().nonnegative().default(0),
});

// Те же параметры, что у списка, минус пагинация: экспорт обязан выгружать
// ровно то, что пользователь видит на экране, поэтому фильтры у них общие.
// См. buildDeliveryFilters — один источник правды для обоих маршрутов.
type DeliveryFilterQuery = Omit<z.infer<typeof ListQuerySchema>, 'limit' | 'offset'>;

// Парсит "a,b,c" в массив строк, отбрасывая пустые. Без UUID-валидации —
// используется для feature-кодов ('transit', 'assets', ...).
function parseCsv(s: string | undefined): string[] {
  if (!s) return [];
  return s
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

const KNOWN_FEATURES = new Set([
  'transit',
  'assets',
  'upd',
  'waybill',
  'doc_attention',
  'edo',
  'legal_manual',
]);

// Маппинг directory-id (customer_counterparties / suppliers) в operational
// counterparty.id через совпадение нормализованного ИНН. Повторяет логику
// клиентского directoryFilterMap.ts: ИНН = digits-only, пустой/нулевой
// (placeholder) ИНН исключается. Возвращает массив operational id;
// пустой массив = «ни один directory-id не имеет соответствий по ИНН»
// (что корректно интерпретируется как «фильтр не нашёл ничего», аналогично
// клиентскому поведению при пустом expandDirectoryIdsToOperational).
//
// Делается отдельным SELECT'ом перед основным запросом — drizzle ORM
// (inArray + drSql) безопасно параметризует UUID, никаких SQL injection.
// regexp_replace в JOIN-условии при 1000+ counterparties × 1000 справочника
// — это полный matching, ~ms. На больших объёмах можно добавить
// функциональный индекс по нормализованному ИНН (отдельная задача).
// expandCustomerCounterpartyToOpIds вынесена в lib/contractor-scope.ts —
// её переиспользует скоупинг роли contractor (тот же ИНН-разворот).

// Наборы статусов удаления (hard без пометки / soft через mark → admin hard)
// живут в @matcheck/contracts — общий источник с фронтом, см. statuses.ts.

type StatusRow = typeof statuses.$inferSelect;

class SourceAlreadyLinkedError extends Error {
  constructor(public readonly sourceDocumentIds: string[]) {
    super('source_document_already_linked');
  }
}

// Раньше: «УПД должна быть привязана не более чем к одной приёмке». После
// миграции 0063 UNIQUE-индекс снят — одна УПД может висеть у N приёмок
// (сценарий «несколько поставок»). Функция оставлена как no-op, чтобы
// не править все колл-сайты: PRIMARY KEY (delivery_id, source_document_id)
// по-прежнему гарантирует уникальность ПАРЫ — INSERT той же пары вторично
// упадёт на PK с понятным violation. Параметры сохранены для совместимости.
async function assertSourcesAvailableForDelivery(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app: any,
  sourceDocumentIds: string[],
  excludeDeliveryId: string | null,
  /** Объект операции: документ чужого объекта в неё попасть не может. */
  operationSiteId: string | null,
) {
  if (sourceDocumentIds.length === 0) return;
  // УПД из ЭДО — один документ со своей строкой реестра и копией у другого
  // оператора (domain/edo/export-twins.ts), и те могли уже уйти в приёмку
  // другого объекта. Блокировки по ключам тождества — до строк документов,
  // по всем документам операции сразу (ключи отсортированы).
  const edoIds: string[] = (
    await app.db
      .select({ id: sourceDocuments.id })
      .from(sourceDocuments)
      .where(
        and(
          inArray(sourceDocuments.id, sourceDocumentIds),
          eq(sourceDocuments.origin, 'edo_diadoc'),
        ),
      )
  ).map((r: { id: string }) => r.id);
  const edoGroup = edoIds.length ? await lockEdoDocGroup(app.db, { sourceIds: edoIds }) : null;
  // FOR UPDATE, а не обычный select. Строки документов — тот самый ресурс, за
  // который эта проверка спорит с переносом объекта (domain/sourceDocuments/
  // site-transfer.ts): он держит их до конца своей транзакции, поэтому привязка
  // либо ждёт и видит уже новый объект, либо успевает первой и тогда перенос
  // видит её связь. Без блокировки обе стороны проходят проверки и расходятся:
  // приёмка остаётся на объекте, с которого документы уже уехали.
  const rows = await app.db
    .select({
      id: sourceDocuments.id,
      siteId: sourceDocuments.siteId,
      isTechnical: sourceDocuments.isTechnical,
      legalUploadDeliveryId: sourceDocuments.legalUploadDeliveryId,
    })
    .from(sourceDocuments)
    .where(inArray(sourceDocuments.id, sourceDocumentIds))
    .for('update');
  // Документа нет в базе — его удалили на портале, пока приёмка ждала в
  // очереди планшета. Раньше такой id проходил проверку и падал на внешнем
  // ключе при вставке связи: 500, а 5xx планшет повторяет бесконечно. Для
  // клиента удалённый документ — тот же «УПД не найдена», что и служебная
  // запись ниже: 404, ничего не записано, мутация встаёт в «Очередь».
  const foundIds = new Set(rows.map((r: { id: string }) => r.id));
  const missingIds = [...new Set(sourceDocumentIds)].filter((id) => !foundIds.has(id));
  if (missingIds.length > 0) throw new TechnicalSourceDocumentError(missingIds);
  // Служебные записи пакетов к приёмке не привязываются. Это держатели
  // вложений на время разбора и промежуточные документы сборки логических
  // УПД: снаружи их не существует, а до публикации такой документ — половина
  // поставки, позиции которой ещё меняются.
  // УПД, загруженная диспетчером вместо ЭДО (0165), — тоже не документ
  // приёмки: она связана с приёмкой как УПД ЭДО и на планшет не уходит.
  if (
    rows.some(
      (r: { isTechnical: boolean; legalUploadDeliveryId: string | null }) =>
        r.isTechnical || r.legalUploadDeliveryId !== null,
    )
  ) {
    throw new TechnicalSourceDocumentError();
  }
  if (operationSiteId) {
    const foreign = rows
      .filter((r: { siteId: string | null }) => (r.siteId ?? null) !== operationSiteId)
      .map((r: { id: string }) => r.id);
    if (foreign.length > 0) throw new ForeignSiteSourceDocumentError(foreign);
    if (
      edoGroup &&
      (await edoGroupLinks(app.db, edoGroup, { id: excludeDeliveryId, siteId: operationSiteId }))
        .foreignSite
    ) {
      throw new ForeignSiteSourceDocumentError(edoIds);
    }
  }
}

/**
 * Документа для клиента «нет» — отвечаем 404 source_document_not_found:
 * служебная запись пакета или id, которого нет в базе (документ удалён).
 * missingIds — только для второго случая, для журнала.
 */
class TechnicalSourceDocumentError extends Error {
  constructor(readonly missingIds: string[] = []) {
    super('technical_source_document');
  }
}

/**
 * Документ принадлежит другому объекту.
 *
 * Отдельный класс, а не общий ForeignSiteError: тот про объект ПОЛЬЗОВАТЕЛЯ, а
 * здесь расходятся объект операции и объект документа — например, машину
 * перенесли, пока планшет держал форму открытой.
 */
class ForeignSiteSourceDocumentError extends Error {
  constructor(readonly sourceDocumentIds: string[]) {
    super('source_document_foreign_site');
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const resolveStatusId = (app: any, code: string) => resolveStatusIdShared(app, 'delivery', code);

// Заголовочный select приёмки (шапка + плоские join-поля). Один и тот же набор
// колонок/join'ов для одиночного (buildDeliveryDto) и батч-пути
// (buildDeliveryDtosBatch) — чтобы форма DTO гарантированно совпадала. WHERE
// (по id или inArray) навешивает вызывающий.
// Два независимых join на users: МОЛ и автор soft-delete пометки. Для парных
// приёмок (transfer) плоско тянем дату отгрузки и объект-источник из shipment+sites.
// deliverySite — отдельный alias, т.к. sites уже join'ится на объект-источник.
// Имена объекта/поставщика/подрядчика — прямо в DTO (для всех ролей), чтобы
// contractor не ходил в закрытые справочники.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function selectDeliveryHeaders(app: any) {
  const pendingUser = alias(users, 'pending_user');
  const reviewUser = alias(users, 'review_user');
  const dispatcherUser = alias(users, 'dispatcher_user');
  const verifiedUser = alias(users, 'dispatcher_verified_user');
  const deliverySite = alias(sites, 'delivery_site');
  const supplierCp = alias(counterparties, 'supplier_cp');
  const contractorCp = alias(counterparties, 'contractor_cp');
  const recipientMol = alias(responsiblePersons, 'delivery_mol');
  const transferRow = alias(transfersTable, 'delivery_transfer');
  return app.db
    .select({
      d: deliveries,
      s: statuses,
      transferDisplayId: transferRow.displayId,
      molEmail: users.email,
      pendingEmail: pendingUser.email,
      reviewEmail: reviewUser.email,
      dispatcherEmail: dispatcherUser.email,
      dispatcherVerifiedEmail: verifiedUser.email,
      srcShippedAt: shipments.shippedAt,
      srcSiteId: shipments.siteId,
      srcSiteCode: sites.code,
      siteName: deliverySite.name,
      supplierName: supplierCp.name,
      contractorName: contractorCp.name,
      recipientMolName: recipientMol.fullName,
      // Признак «нужна проверка» считается ЗДЕСЬ, в общем для одиночного и
      // батч-пути селекте: так значок, колонка выгрузки и фильтр не могут
      // разойтись — раньше каждый считал своё, и приёмка с сигналом только от
      // фото попадала в фильтр, но выглядела чистой.
      docAttention: loadEnv().OPERATION_DOC_VALIDATION
        ? docAttentionColumn(
            DELIVERY_TABLES,
            drSql`${deliveries.id}`,
            drSql`${deliveries.statusId}`,
          )
        : drSql<boolean>`false`,
      // «По ЭДО строк больше, чем в документе»: УПД из ЭДО привязана к блоку
      // документа, номер совпал по цифрам, а строк в ЭДО больше, чем распознано.
      // Дешёвый признак для списка (без чтения XML); построчно — в карточке
      // (reconciliation-sources). В DTO попадает только при праве на ЭДО.
      edoRowsMore: drSql<boolean>`EXISTS (
        SELECT 1 FROM delivery_edo_matches m
          JOIN edo_export_documents e ON e.id = m.export_document_id
          JOIN source_documents sd ON sd.id = m.section_document_id
         WHERE m.delivery_id = ${deliveries.id}
           AND e.items_count IS NOT NULL
           AND regexp_replace(coalesce(e.document_number, ''), '\D', '', 'g') <> ''
           AND regexp_replace(coalesce(e.document_number, ''), '\D', '', 'g')
             = regexp_replace(coalesce(sd.doc_number, ''), '\D', '', 'g')
           AND e.items_count >
             (SELECT count(*) FROM source_document_items i WHERE i.source_document_id = sd.id))`,
    })
    .from(deliveries)
    .innerJoin(statuses, eq(deliveries.statusId, statuses.id))
    .leftJoin(users, eq(deliveries.confirmedByMolUserId, users.id))
    .leftJoin(pendingUser, eq(deliveries.pendingDeletionByUserId, pendingUser.id))
    .leftJoin(reviewUser, eq(deliveries.reviewedByUserId, reviewUser.id))
    .leftJoin(dispatcherUser, eq(deliveries.dispatcherCheckedByUserId, dispatcherUser.id))
    .leftJoin(verifiedUser, eq(deliveries.dispatcherVerifiedByUserId, verifiedUser.id))
    .leftJoin(shipments, eq(deliveries.sourceShipmentId, shipments.id))
    .leftJoin(sites, eq(shipments.siteId, sites.id))
    .leftJoin(deliverySite, eq(deliveries.siteId, deliverySite.id))
    .leftJoin(supplierCp, eq(deliveries.supplierId, supplierCp.id))
    .leftJoin(contractorCp, eq(deliveries.contractorId, contractorCp.id))
    .leftJoin(recipientMol, eq(deliveries.recipientMolId, recipientMol.id))
    .leftJoin(transferRow, eq(deliveries.transferId, transferRow.id));
}

type DeliveryHeaderRow = {
  d: typeof deliveries.$inferSelect;
  s: StatusRow;
  transferDisplayId?: number | null;
  molEmail: string | null;
  pendingEmail: string | null;
  reviewEmail: string | null;
  dispatcherEmail: string | null;
  dispatcherVerifiedEmail?: string | null;
  srcShippedAt: Date | null;
  srcSiteId: string | null;
  srcSiteCode: string | null;
  siteName: string | null;
  supplierName: string | null;
  contractorName: string | null;
  recipientMolName: string | null;
  docAttention: boolean;
  edoRowsMore: boolean;
};

/** Один загрузчик собственных значений документов для одиночного и пакетного DTO. */
async function loadDocumentRecipients(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app: any,
  ids: string[],
): Promise<Map<string, DocumentRecipient[]>> {
  const byDelivery = new Map<string, DocumentRecipient[]>();
  if (!ids.length) return byDelivery;
  const rows = await app.db
    .select({
      deliveryId: deliverySources.deliveryId,
      sourceDocumentId: deliverySources.sourceDocumentId,
      ownRecipient: deliverySources.ownRecipient,
      contractorId: deliverySources.contractorId,
      contractorName: counterparties.name,
      recipientMolId: deliverySources.recipientMolId,
      recipientMolName: responsiblePersons.fullName,
      ownPurpose: deliverySources.ownPurpose,
      purpose: deliverySources.purpose,
    })
    .from(deliverySources)
    .leftJoin(counterparties, eq(deliverySources.contractorId, counterparties.id))
    .leftJoin(responsiblePersons, eq(deliverySources.recipientMolId, responsiblePersons.id))
    .where(
      and(
        inArray(deliverySources.deliveryId, ids),
        or(eq(deliverySources.ownRecipient, true), eq(deliverySources.ownPurpose, true)),
      ),
    )
    .orderBy(deliverySources.deliveryId, deliverySources.sourceDocumentId);
  for (const row of rows) {
    const list = byDelivery.get(row.deliveryId) ?? [];
    list.push({
      sourceDocumentId: row.sourceDocumentId,
      ownRecipient: row.ownRecipient,
      contractorId: row.contractorId,
      contractorName: row.contractorName,
      recipientMolId: row.recipientMolId,
      recipientMolName: row.recipientMolName,
      ownPurpose: row.ownPurpose,
      purpose: DeliveryPurposeSchema.nullable().parse(row.purpose),
    });
    byDelivery.set(row.deliveryId, list);
  }
  return byDelivery;
}

/**
 * Свободные УПД из ЭДО (связь без блока скана) — документы режима «Разные
 * получатели» наравне с delivery_sources (0152). Все, а не только со своими
 * настройками: по ним считается порог тумблера и рисуются блоки. Подпись —
 * из реестра ЭДО, у старого пути (импортированная карточка) — из документа.
 */
async function loadFreeEdoDocuments(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app: any,
  ids: string[],
): Promise<Map<string, EdoDocumentRecipient[]>> {
  const byDelivery = new Map<string, EdoDocumentRecipient[]>();
  if (!ids.length) return byDelivery;
  const rows = await app.db
    .select({
      deliveryId: deliveryEdoMatches.deliveryId,
      matchId: deliveryEdoMatches.id,
      operator: drSql<
        string | null
      >`case when ${deliveryEdoMatches.exportDocumentId} is not null then ${edoAccounts.provider} when ${sourceDocuments.legalUploadDeliveryId} is not null then 'manual' else 'diadoc' end`,
      docNumber: drSql<
        string | null
      >`coalesce(${edoExportDocuments.documentNumber}, ${sourceDocuments.docNumber})`,
      docDate: drSql<
        string | null
      >`coalesce(to_char(${edoExportDocuments.documentDate}, 'YYYY-MM-DD'), to_char(${sourceDocuments.docDate}, 'YYYY-MM-DD'))`,
      ownRecipient: deliveryEdoMatches.ownRecipient,
      contractorId: deliveryEdoMatches.contractorId,
      contractorName: counterparties.name,
      recipientMolId: deliveryEdoMatches.recipientMolId,
      recipientMolName: responsiblePersons.fullName,
      ownPurpose: deliveryEdoMatches.ownPurpose,
      purpose: deliveryEdoMatches.purpose,
    })
    .from(deliveryEdoMatches)
    .leftJoin(edoExportDocuments, eq(edoExportDocuments.id, deliveryEdoMatches.exportDocumentId))
    .leftJoin(edoAccounts, eq(edoAccounts.id, edoExportDocuments.edoAccountId))
    .leftJoin(sourceDocuments, eq(sourceDocuments.id, deliveryEdoMatches.sourceDocumentId))
    .leftJoin(counterparties, eq(deliveryEdoMatches.contractorId, counterparties.id))
    .leftJoin(responsiblePersons, eq(deliveryEdoMatches.recipientMolId, responsiblePersons.id))
    .where(
      and(
        inArray(deliveryEdoMatches.deliveryId, ids),
        isNull(deliveryEdoMatches.sectionDocumentId),
      ),
    )
    // Порядок привязки — как блоки ЭДО в карточке.
    .orderBy(deliveryEdoMatches.deliveryId, deliveryEdoMatches.linkedAt, deliveryEdoMatches.id);
  for (const row of rows) {
    const list = byDelivery.get(row.deliveryId) ?? [];
    list.push({
      matchId: row.matchId,
      operator: row.operator,
      docNumber: row.docNumber,
      docDate: row.docDate,
      ownRecipient: row.ownRecipient,
      contractorId: row.contractorId,
      contractorName: row.contractorName,
      recipientMolId: row.recipientMolId,
      recipientMolName: row.recipientMolName,
      ownPurpose: row.ownPurpose,
      purpose: DeliveryPurposeSchema.nullable().parse(row.purpose),
    });
    byDelivery.set(row.deliveryId, list);
  }
  return byDelivery;
}

// Чистая сборка DTO из уже полученных данных — ЕДИНСТВЕННЫЙ источник формы
// ответа (общий для одиночного и батч-пути). Форму DTO менять только здесь.
function assembleDeliveryDto(
  r: DeliveryHeaderRow,
  items: (typeof deliveryItems.$inferSelect)[],
  photos: (typeof deliveryPhotos.$inferSelect)[],
  sources: { sourceDocumentId: string }[],
  showReview: boolean,
  primaryDoc: PrimarySourceDocument | null = null,
  // Все документы операции — связанные и оставшиеся в происхождении позиций.
  // Пустой массив = у операции документов нет; отсутствие сводок как таковых
  // (например, у продюсера, который их не считает) выражается пустым массивом
  // тоже — форма ответа обязана совпадать у одиночного и батч-пути.
  sourceDocumentSummaries: OperationSourceDocument[] = [],
  documentRecipients: DocumentRecipient[] = [],
  // Свободные УПД из ЭДО: считаются всегда (порог тумблера), список отдаётся
  // только при включённом режиме.
  freeEdoDocuments: EdoDocumentRecipient[] = [],
  // Все УПД из ЭДО приёмки — номер, дата и суммы по ЭДО (edo-effective-totals).
  edoInputs: EdoSummaryInput[] = [],
) {
  const d = r.d;
  const s = r.s;
  const mappedItems = items.map((i) => ({
    id: i.id,
    sourceDocumentId: i.sourceDocumentId,
    sourceDocumentItemId: i.sourceDocumentItemId,
    transferItemId: i.transferItemId,
    itemKind: i.itemKind,
    materialId: i.materialId,
    assetId: i.assetId,
    inventoryNumber: i.inventoryNumber,
    serialNumber: i.serialNumber,
    nameRaw: i.nameRaw,
    qtyPlanned: i.qtyPlanned,
    qtyActual: i.qtyActual,
    unit: i.unit,
    comment: i.comment,
    lineNo: i.lineNo,
    volumeM3: i.volumeM3,
    massKg: i.massKg,
    price: i.price,
    vatRate: i.vatRate,
    vatSum: i.vatSum,
    volumeConfidence: i.volumeConfidence as 'low' | 'medium' | 'high' | null,
    groupName: i.groupName,
  }));
  const edoSummary = computeEdoSummary({
    edo: edoInputs,
    documents: sourceDocumentSummaries,
    items: mappedItems,
  });
  const mappedPhotos = photos.map((p) => ({
    id: p.id,
    kind: p.kind,
    stage: p.stage,
    s3Key: p.s3Key,
    thumbS3Key: p.thumbS3Key,
    contentHash: p.contentHash,
    takenAt: p.takenAt.toISOString(),
    uploadedAt: p.uploadedAt?.toISOString() ?? null,
  }));
  return {
    id: d.id,
    displayId: d.displayId,
    status: {
      id: s.id,
      entityType: s.entityType,
      code: s.code,
      label: s.label,
      color: s.color,
      sortOrder: s.sortOrder,
    },
    siteId: d.siteId,
    supplierId: d.supplierId,
    contractorId: d.contractorId,
    recipientMolId: d.recipientMolId,
    siteName: r.siteName,
    supplierName: r.supplierName,
    contractorName: r.contractorName,
    recipientMolName: r.recipientMolName,
    vehiclePlate: d.vehiclePlate,
    driverName: d.driverName,
    arrivedAt: d.arrivedAt?.toISOString() ?? null,
    inspectorId: d.inspectorId,
    comment: d.comment,
    inTransit: d.inTransit,
    isAssets: d.isAssets,
    isManual: d.isManual,
    purpose: DeliveryPurposeSchema.nullable().parse(d.purpose),
    purposeFromDirectory: d.purpose !== null && d.purposeFromDirectory,
    recipientsPerDocument: d.recipientsPerDocument,
    documentRecipients,
    recipientDocumentCount: sources.length + freeEdoDocuments.length,
    ...(d.recipientsPerDocument ? { edoDocuments: freeEdoDocuments } : {}),
    confirmedByMolUserId: d.confirmedByMolUserId,
    confirmedByMolUserEmail: r.molEmail,
    confirmedByMolAt: d.confirmedByMolAt?.toISOString() ?? null,
    // review_* — только для менеджмента (см. canSeeReview); иначе null.
    reviewState: showReview ? (d.reviewState as 'approved' | 'issues' | null) : null,
    reviewNote: showReview ? d.reviewNote : null,
    reviewedByUserId: showReview ? d.reviewedByUserId : null,
    reviewedByUserEmail: showReview ? r.reviewEmail : null,
    reviewedAt: showReview ? (d.reviewedAt?.toISOString() ?? null) : null,
    // «Диспетчер» — то же условие видимости, что у отметки проверки.
    dispatcherCheckedAt: showReview ? (d.dispatcherCheckedAt?.toISOString() ?? null) : null,
    dispatcherCheckedByUserEmail: showReview ? r.dispatcherEmail : null,
    // ② «Проверено» — то же условие видимости. «Изменено после проверки»
    // (dispatcherVerifiedStale) считается только в списке, пачкой.
    dispatcherVerifiedAt: showReview ? (d.dispatcherVerifiedAt?.toISOString() ?? null) : null,
    dispatcherVerifiedByUserEmail: showReview ? (r.dispatcherVerifiedEmail ?? null) : null,
    pendingDeletionAt: d.pendingDeletionAt?.toISOString() ?? null,
    pendingDeletionByUserId: d.pendingDeletionByUserId,
    pendingDeletionByUserEmail: r.pendingEmail,
    pendingDeletionReason: d.pendingDeletionReason,
    version: d.version,
    // Признак «нужна проверка» — тот же, что у фильтра doc_attention и у
    // значка в списке. Приходит из общего селекта заголовков, поэтому
    // одиночный и батч-путь не могут разойтись.
    docAttention: r.docAttention === true,
    edoRowsMore: r.edoRowsMore === true,
    sourceDocumentIds: sources.map((x) => x.sourceDocumentId),
    sourceShipmentId: d.sourceShipmentId,
    sourceShipmentShippedAt: r.srcShippedAt?.toISOString() ?? null,
    sourceShipmentSiteId: r.srcSiteId,
    sourceShipmentSiteCode: r.srcSiteCode,
    transfer:
      d.transferId && r.transferDisplayId != null
        ? { id: d.transferId, displayId: Number(r.transferDisplayId), duplicate: d.transferDuplicate }
        : null,
    items: mappedItems,
    photos: mappedPhotos,
    // Волна 1B — предподсчёты для списка «Операции» (см. DeliverySchema).
    itemCount: mappedItems.length,
    photoCount: mappedPhotos.length,
    itemsTotal: computeItemsTotal(mappedItems),
    itemsVatSum: computeItemsVatSum(mappedItems),
    primarySourceDocument: primaryDoc,
    sourceDocuments: sourceDocumentSummaries,
    // Нет УПД из ЭДО — нет и поля: шапка и список считают как раньше.
    ...(edoSummary ? { edoSummary } : {}),
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString(),
  };
}

// Одиночный DTO приёмки (GET /:id, ответы мутаций, share). Внешнее поведение
// не изменилось — та же форма через общий assembleDeliveryDto.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function buildDeliveryDto(app: any, id: string, viewerRole?: string | null) {
  const showReview = await canSeeReviewInMatrix(app, viewerRole, 'operations.deliveries');
  const rows = await selectDeliveryHeaders(app).where(eq(deliveries.id, id)).limit(1);
  const r = rows[0] as DeliveryHeaderRow | undefined;
  if (!r) return null;
  // Признак из ЭДО — только тем, кто видит ЭДО (то же право, что у фильтра «УПД из ЭДО»).
  if (!(await roleHasCapability(
      app,
      viewerRole as Parameters<typeof roleHasCapability>[1],
      'operations.edit.link_source',
    ))) r.edoRowsMore = false;
  // Сортировки явные и совпадают с батч-путём ниже. Без них порядок задавала
  // бы физическая выкладка строк: lineNo дублируется (две строки могут иметь
  // один номер), а sources/photos не сортировались вовсе — и «форма одиночного
  // DTO равна форме батча» держалось только на комментарии.
  const items: (typeof deliveryItems.$inferSelect)[] = await app.db
    .select()
    .from(deliveryItems)
    .where(eq(deliveryItems.deliveryId, id))
    .orderBy(deliveryItems.lineNo, deliveryItems.id);
  const photos: (typeof deliveryPhotos.$inferSelect)[] = await app.db
    .select()
    .from(deliveryPhotos)
    .where(eq(deliveryPhotos.deliveryId, id))
    .orderBy(deliveryPhotos.id);
  const sources: { sourceDocumentId: string }[] = await app.db
    .select({ sourceDocumentId: deliverySources.sourceDocumentId })
    .from(deliverySources)
    .where(eq(deliverySources.deliveryId, id))
    .orderBy(deliverySources.sourceDocumentId);

  // Документы операции: связанные плюс те, что остались только в происхождении
  // позиций после отвязки. Оба набора уже в памяти — отдельного UNION в SQL не
  // нужно, доборным запросом идут только реквизиты самих документов.
  const linkedIds = sources.map((x) => x.sourceDocumentId);
  const mentionedIds = [
    ...new Set([
      ...linkedIds,
      ...items.map((i) => i.sourceDocumentId).filter((sid): sid is string => sid !== null),
    ]),
  ];
  const summaryRows: SourceDocumentSummaryRow[] = mentionedIds.length
    ? await app.db
        .select(SOURCE_DOCUMENT_SUMMARY_COLUMNS)
        .from(sourceDocuments)
        .where(inArray(sourceDocuments.id, mentionedIds))
    : [];

  // Идентичность строк нужна только там, где есть построчные проблемы: у
  // здорового документа запрос не выполняется вовсе.
  const rowItemIds = await loadProblemRowItemIds(app.db, documentsNeedingRowIds(summaryRows));
  // «Перенесено N из M»: знаменатель — из документа, числитель — уникальные
  // позиции операции с этим происхождением.
  const itemCounts = await loadDocumentItemCounts(app.db, mentionedIds);
  const coveredCounts = countCoveredDocumentItems(items);
  const documentRecipients = await loadDocumentRecipients(app, [id]);
  const freeEdoDocuments = await loadFreeEdoDocuments(app, [id]);
  const edoInputs = await loadEdoSummaryInputs(app.db, [id]);
  // Подсказка «Признака» — вид пары подрядчик × объект в справочнике «Объекты и
  // вид». Только в одиночном DTO: список её не показывает, лишних запросов нет.
  const purposeHint = await directorySiteKindFor(app.db, r.d.contractorId, r.d.siteId);

  const dto = assembleDeliveryDto(
    r,
    items,
    photos,
    sources,
    showReview,
    null,
    buildOperationSourceDocuments({
      rows: summaryRows,
      linkedIds,
      mentionedIds,
      rowItemIds,
      itemCounts,
      coveredCounts,
      operationClosed: r.s.code === 'confirmed_mol',
    }),
    documentRecipients.get(id) ?? [],
    freeEdoDocuments.get(id) ?? [],
    edoInputs.get(id) ?? [],
  );
  return { ...dto, purposeHint };
}

// Батч-построение DTO для списка: ~5 запросов на страницу вместо 4×N (устранение
// N+1). Форма каждого элемента идентична buildDeliveryDto (общий assembleDeliveryDto).
// Порядок страницы сохраняется по входному массиву ids (IN не гарантирует порядок).
// ORDER BY items/sources повторяет порядок одиночного PK-скана (lineNo и
// sourceDocumentId) — sourceDocumentIds[0] у мультидок-приёмок не меняется.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function buildDeliveryDtosBatch(app: any, ids: string[], viewerRole?: string | null) {
  if (ids.length === 0) return [];
  const showReview = await canSeeReviewInMatrix(app, viewerRole, 'operations.deliveries');
  const headerRows = (await selectDeliveryHeaders(app).where(
    inArray(deliveries.id, ids),
  )) as DeliveryHeaderRow[];
  // Признак из ЭДО — только тем, кто видит ЭДО (то же право, что у фильтра «УПД из ЭДО»).
  if (!(await roleHasCapability(
      app,
      viewerRole as Parameters<typeof roleHasCapability>[1],
      'operations.edit.link_source',
    ))) {
    for (const h of headerRows) h.edoRowsMore = false;
  }
  const itemRows: (typeof deliveryItems.$inferSelect)[] = await app.db
    .select()
    .from(deliveryItems)
    .where(inArray(deliveryItems.deliveryId, ids))
    .orderBy(deliveryItems.deliveryId, deliveryItems.lineNo, deliveryItems.id);
  const photoRows: (typeof deliveryPhotos.$inferSelect)[] = await app.db
    .select()
    .from(deliveryPhotos)
    .where(inArray(deliveryPhotos.deliveryId, ids))
    .orderBy(deliveryPhotos.deliveryId, deliveryPhotos.id);
  const sourceRows: { deliveryId: string; sourceDocumentId: string }[] = await app.db
    .select({
      deliveryId: deliverySources.deliveryId,
      sourceDocumentId: deliverySources.sourceDocumentId,
    })
    .from(deliverySources)
    .where(inArray(deliverySources.deliveryId, ids))
    .orderBy(deliverySources.deliveryId, deliverySources.sourceDocumentId);
  const documentRecipients = await loadDocumentRecipients(app, ids);
  const freeEdoDocuments = await loadFreeEdoDocuments(app, ids);
  const edoInputs = await loadEdoSummaryInputs(app.db, ids);

  const headerById = new Map<string, DeliveryHeaderRow>();
  for (const r of headerRows) headerById.set(r.d.id, r);
  const itemsById = new Map<string, (typeof deliveryItems.$inferSelect)[]>();
  for (const it of itemRows) {
    const arr = itemsById.get(it.deliveryId);
    if (arr) arr.push(it);
    else itemsById.set(it.deliveryId, [it]);
  }
  const photosById = new Map<string, (typeof deliveryPhotos.$inferSelect)[]>();
  for (const p of photoRows) {
    const arr = photosById.get(p.deliveryId);
    if (arr) arr.push(p);
    else photosById.set(p.deliveryId, [p]);
  }
  const sourcesById = new Map<string, { sourceDocumentId: string }[]>();
  for (const sc of sourceRows) {
    const arr = sourcesById.get(sc.deliveryId);
    if (arr) arr.push(sc);
    else sourcesById.set(sc.deliveryId, [sc]);
  }

  // Волна 1B — primarySourceDocument: «основной» документ = первый из
  // sourceDocumentIds (sourcesById[*] уже отсортирован по sourceDocumentId,
  // как sourceDocumentIds[0] на клиенте). Имена резолвим тем же COALESCE, что
  // GET /source-documents: supplierName = COALESCE(suppliers.name,
  // counterparties.name); contractorName = counterparties.name по contractor_id.
  // +1 запрос на страницу (набор уникальных первых документов) — константа.
  const primaryIdByDelivery = new Map<string, string>();
  for (const id of ids) {
    const first = sourcesById.get(id)?.[0]?.sourceDocumentId;
    if (first) primaryIdByDelivery.set(id, first);
  }
  // Документы всех приёмок страницы: связанные плюс те, что остались только в
  // происхождении позиций (после отвязки). Оба набора уже в памяти — UNION в
  // SQL не нужен, а реквизиты приезжают тем же запросом, что и
  // primarySourceDocument: число запросов на страницу не меняется.
  const mentionedByDelivery = new Map<string, string[]>();
  for (const id of ids) {
    const linked = (sourcesById.get(id) ?? []).map((x) => x.sourceDocumentId);
    const fromItems = (itemsById.get(id) ?? [])
      .map((i) => i.sourceDocumentId)
      .filter((sid): sid is string => sid !== null);
    mentionedByDelivery.set(id, [...new Set([...linked, ...fromItems])]);
  }
  const allDocIds = [...new Set([...mentionedByDelivery.values()].flat())];

  const primaryDocById = new Map<string, PrimarySourceDocument>();
  const summaryRowById = new Map<string, SourceDocumentSummaryRow>();
  if (allDocIds.length) {
    const sdSupplier = alias(counterparties, 'sd_supplier');
    const sdSupplierDir = alias(suppliers, 'sd_supplier_dir');
    const sdContractor = alias(counterparties, 'sd_contractor');
    const sdBuyer = alias(counterparties, 'sd_buyer');
    const sdConsignee = alias(counterparties, 'sd_consignee');
    const sdRows = (await app.db
      .select({
        id: sourceDocuments.id,
        kind: sourceDocuments.kind,
        docNumber: sourceDocuments.docNumber,
        totalSum: sourceDocuments.totalSum,
        contractorId: sourceDocuments.contractorId,
        // Реквизиты для сводки sourceDocuments — тем же запросом, что и поля
        // primarySourceDocument (см. SOURCE_DOCUMENT_SUMMARY_COLUMNS).
        status: sourceDocuments.status,
        docDate: sourceDocuments.docDate,
        expectedDate: sourceDocuments.expectedDate,
        vatSum: sourceDocuments.vatSum,
        supplierName: drSql<string | null>`COALESCE(${sdSupplierDir.name}, ${sdSupplier.name})`,
        contractorName: sdContractor.name,
        // Стороны из шапки УПД — тем же COALESCE, что в основном DTO
        // (sdRow в routes/source-documents.ts). Именно COALESCE, а не голый
        // JOIN: графу 4 печатают без ИНН, связать её не с чем, и грузополучатель
        // жил бы только в *_name_raw — в историях операций он бы исчез.
        buyerName: drSql<string | null>`COALESCE(${sourceDocuments.buyerNameRaw}, ${sdBuyer.name})`,
        consigneeName: drSql<
          string | null
        >`COALESCE(${sourceDocuments.consigneeNameRaw}, ${sdConsignee.name})`,
        // ИНН сторон — вторая строка ячейки в истории. Здесь COALESCE полный
        // (raw впереди справочника): sdRow, который расставляет этот приоритет
        // в основном DTO, до снимка операции не доходит.
        //
        // NULLIF(BTRIM(…)) на каждом источнике: и распознавание, и справочник
        // отдают ИНН строкой, а suppliers.inn объявлен NOT NULL DEFAULT '' —
        // пустая строка иначе заблокировала бы следующий источник.
        supplierInn: drSql<
          string | null
        >`COALESCE(NULLIF(BTRIM(${sourceDocuments.supplierInnRaw}), ''), NULLIF(BTRIM(${sdSupplierDir.inn}), ''), NULLIF(BTRIM(${sdSupplier.inn}), ''))`,
        buyerInn: drSql<
          string | null
        >`COALESCE(NULLIF(BTRIM(${sourceDocuments.buyerInnRaw}), ''), NULLIF(BTRIM(${sdBuyer.inn}), ''))`,
        consigneeInn: drSql<
          string | null
        >`COALESCE(NULLIF(BTRIM(${sourceDocuments.consigneeInnRaw}), ''), NULLIF(BTRIM(${sdConsignee.inn}), ''))`,
        // Снимок сверки — тот же источник, что у одиночного пути через
        // SOURCE_DOCUMENT_SUMMARY_COLUMNS. Здесь колонки перечислены руками, и
        // забыть эту строку значило бы: в карточке плашка есть, в списке её
        // молча нет. Ровно это и стерегут parity-тесты.
        validation: sourceDocuments.validation,
      })
      .from(sourceDocuments)
      .leftJoin(sdSupplier, eq(sourceDocuments.supplierId, sdSupplier.id))
      .leftJoin(sdSupplierDir, eq(sourceDocuments.supplierDirectoryId, sdSupplierDir.id))
      .leftJoin(sdContractor, eq(sourceDocuments.contractorId, sdContractor.id))
      .leftJoin(sdBuyer, eq(sourceDocuments.buyerId, sdBuyer.id))
      .leftJoin(sdConsignee, eq(sourceDocuments.consigneeId, sdConsignee.id))
      .where(inArray(sourceDocuments.id, allDocIds))) as (PrimarySourceDocument &
      SourceDocumentSummaryRow)[];
    for (const sd of sdRows) {
      // primarySourceDocument собираем явным набором полей: сводочные колонки
      // в его схеме не описаны, и попадать в это поле они не должны.
      primaryDocById.set(sd.id, {
        id: sd.id,
        kind: sd.kind,
        docNumber: sd.docNumber,
        totalSum: sd.totalSum,
        contractorId: sd.contractorId,
        supplierName: sd.supplierName,
        contractorName: sd.contractorName,
        buyerName: sd.buyerName,
        consigneeName: sd.consigneeName,
        supplierInn: sd.supplierInn,
        buyerInn: sd.buyerInn,
        consigneeInn: sd.consigneeInn,
      });
      summaryRowById.set(sd.id, {
        id: sd.id,
        kind: sd.kind,
        status: sd.status,
        docNumber: sd.docNumber,
        docDate: sd.docDate,
        expectedDate: sd.expectedDate,
        totalSum: sd.totalSum,
        vatSum: sd.vatSum,
        validation: sd.validation,
      });
    }
  }

  // Одна загрузка идентичности строк на всю страницу, а не на операцию: иначе
  // список из 50 приёмок дал бы 50 запросов. Документы без построчных проблем
  // сюда не попадают вовсе.
  const rowItemIds = await loadProblemRowItemIds(
    app.db,
    documentsNeedingRowIds([...summaryRowById.values()]),
  );
  // Один запрос на страницу, а не на операцию: у списка из 50 строк иначе было
  // бы полсотни походов в базу за одним и тем же.
  const itemCounts = await loadDocumentItemCounts(app.db, [...summaryRowById.keys()]);

  const result: ReturnType<typeof assembleDeliveryDto>[] = [];
  for (const id of ids) {
    const r = headerById.get(id);
    if (!r) continue;
    const primaryId = primaryIdByDelivery.get(id);
    result.push(
      assembleDeliveryDto(
        r,
        itemsById.get(id) ?? [],
        photosById.get(id) ?? [],
        sourcesById.get(id) ?? [],
        showReview,
        (primaryId ? primaryDocById.get(primaryId) : null) ?? null,
        buildOperationSourceDocuments({
          rows: (mentionedByDelivery.get(id) ?? [])
            .map((docId) => summaryRowById.get(docId))
            .filter((row): row is SourceDocumentSummaryRow => row !== undefined),
          linkedIds: (sourcesById.get(id) ?? []).map((x) => x.sourceDocumentId),
          mentionedIds: mentionedByDelivery.get(id) ?? [],
          rowItemIds,
          itemCounts,
          coveredCounts: countCoveredDocumentItems(itemsById.get(id) ?? []),
          operationClosed: r.s.code === 'confirmed_mol',
        }),
        documentRecipients.get(id) ?? [],
        freeEdoDocuments.get(id) ?? [],
        edoInputs.get(id) ?? [],
      ),
    );
  }
  return result;
}

export async function deliveryRoutes(rawApp: FastifyInstance): Promise<void> {
  handleTransferErrors(rawApp);
  const app = asZod(rawApp);
  /**
   * Условия выборки приёмок — ОДИН источник правды для списка и для экспорта.
   *
   * Раньше экспорт строил свой WHERE, и он разошёлся со списком: поставщик
   * фильтровался по directory-id без ИНН-маппинга (то есть не находил ничего),
   * а displayId, features, reviewState, nophoto и диапазон дат экспорт не знал
   * вовсе — выгрузка «за период» отдавала все приёмки от начала времён.
   * Держать вторую копию правил нельзя: следующая правка фильтра снова
   * разъедется, и заметит это не разработчик, а бухгалтер в Excel.
   */
  async function buildDeliveryFilters(
    user: Parameters<typeof resolveContractorOpIds>[1],
    query: DeliveryFilterQuery,
  ): Promise<Array<ReturnType<typeof eq>>> {
    const {
      status,
      inspectorId,
      changedSince,
      trash,
      noDocument,
      contractorIds: contractorIdsCsv,
      supplierIds: supplierIdsCsv,
      siteIds: siteIdsCsv,
      q,
      displayId,
      plate,
      features: featuresCsv,
      purposes: purposesCsv,
      arrivedFrom,
      arrivedTo,
      nophoto,
      nophotoOlderHours,
      reviewState,
      dispatcherCheck,
      entry,
    } = query;

    // CSV → массивы. Для UUID-полей фильтруем регексом — невалидное
    // отбрасываем, иначе Postgres падает на 'not-uuid' в `= ANY(...)`.
    const contractorDirIds = parseUuidCsv(contractorIdsCsv);
    const supplierDirIds = parseUuidCsv(supplierIdsCsv);
    const siteIdsArr = parseUuidCsv(siteIdsCsv);
    const featureCodes = parseCsv(featuresCsv).filter((f) => KNOWN_FEATURES.has(f));
    const purposeValues = parseDeliveryPurposeFilter(parseCsv(purposesCsv));

    const filters = [];
    // По умолчанию показываем только активные документы; trash=true даёт корзину.
    filters.push(
      trash ? isNotNull(deliveries.pendingDeletionAt) : isNull(deliveries.pendingDeletionAt),
    );
    // Переход на одном объекте — не приезд машины: он в «Перемещениях» и в «Складах».
    filters.push(notSameSiteTransfer(deliveries.transferId));
    if (status) {
      const statusId = await resolveStatusId(app, status);
      filters.push(eq(deliveries.statusId, statusId));
    }
    if (noDocument !== undefined) {
      filters.push(
        noDocument
          ? drSql`not exists (select 1 from delivery_sources ds where ds.delivery_id = ${deliveries.id})`
          : drSql`exists (select 1 from delivery_sources ds where ds.delivery_id = ${deliveries.id})`,
      );
    }
    // Фильтр по отметке проверки. none — не проверено (NULL).
    // Фильтр по отметке проверки — только тем, кому отметка вообще видна.
    // Селект скрыт правом матрицы, но ?review= из чужой ссылки исполнялся и без
    // права: человек получал урезанный список без единого признака фильтра.
    if (reviewState && (await canSeeReviewInMatrix(app, user?.role, 'operations.deliveries'))) {
      filters.push(
        reviewState === 'none'
          ? isNull(deliveries.reviewState)
          : eq(deliveries.reviewState, reviewState),
      );
    }
    // «Диспетчер» — то же правило видимости, что у отметки проверки.
    if (dispatcherCheck && (await canSeeReviewInMatrix(app, user?.role, 'operations.deliveries'))) {
      filters.push(
        dispatcherCheck === 'none'
          ? isNull(deliveries.dispatcherCheckedAt)
          : dispatcherCheck === 'upd_present'
            ? and(isNotNull(deliveries.dispatcherCheckedAt), isNull(deliveries.dispatcherVerifiedAt))!
            : dispatcherCheck === 'verified'
              ? isNotNull(deliveries.dispatcherVerifiedAt)
              : isNotNull(deliveries.dispatcherCheckedAt),
      );
    }
    // inspector_kpp видит приёмки своего объекта (включая созданные другими).
    // Без назначенного объекта — пустой результат.
    if (user?.role === 'inspector_kpp') {
      if (!user.siteId) {
        filters.push(drSql`false`);
      } else {
        filters.push(eq(deliveries.siteId, user.siteId));
      }
    } else if (user?.role === 'contractor') {
      // contractor видит только свои приёмки по всем объектам: contractor_id
      // приёмки ∈ его operational id ИЛИ унаследован от привязанного УПД.
      // Без назначенного подрядчика / без совпадений по ИНН — пусто.
      const opIds = await resolveContractorOpIds(app, user);
      if (!opIds || opIds.length === 0) {
        filters.push(drSql`false`);
      } else {
        filters.push(deliveryContractorPredicate(opIds));
      }
    } else if (inspectorId) {
      filters.push(eq(deliveries.inspectorId, inspectorId));
    }
    // Наблюдатель видит только свои объекты (user_sites). Отдельным условием, а
    // не веткой цепочки выше: иначе у него пропал бы фильтр «Инспектор».
    // Пользовательский siteIds ниже пересекается с ним через AND и расширить
    // видимость не может.
    const siteScope = siteScopeOf(user);
    if (siteScope) filters.push(siteScopeCondition(siteScope, deliveries.siteId));
    // Чужие черновики (draft) скрыты, если status не указан явно
    if (!status && user?.role !== 'inspector_kpp' && user) {
      const draftId = await resolveStatusId(app, 'draft');
      filters.push(or(ne(deliveries.statusId, draftId), eq(deliveries.inspectorId, user.id))!);
    }
    if (changedSince) filters.push(gte(deliveries.updatedAt, new Date(changedSince)));

    // ─── server-side фильтры из /operations?tab=accepted ─────────
    // Раньше эти фильтры применялись клиентом поверх первых 50 записей,
    // и пользователь видел «фильтр работает только в видимом окне».
    // Теперь фильтрация — на сервере, total и pagination считаются по
    // отфильтрованным данным. Логика 1-в-1 повторяет клиентскую
    // (см. apps/web/src/pages/kpp/DeliveriesHistory.tsx → filteredItems).

    // siteIds — простой multi-select.
    if (siteIdsArr.length > 0) {
      filters.push(inArray(deliveries.siteId, siteIdsArr));
    }

    // contractorIds: directory ID → operational ID через ИНН-маппинг.
    // + inheritance: если у приёмки contractor_id NULL, fallback на
    // contractor_id первого привязанного source_document. Это
    // воспроизводит resolveContractor() с клиента DeliveriesHistory.tsx.
    if (contractorDirIds.length > 0) {
      const opIds = await expandCustomerCounterpartyToOpIds(app, contractorDirIds);
      if (opIds.length === 0) {
        // Ни один directory-id не имеет соответствия в counterparties по
        // ИНН — фильтр должен вернуть пустой результат (как клиент).
        filters.push(drSql`false`);
      } else {
        // Тот же предикат, что у RBAC, но в режиме фильтра: менеджер ищет
        // ВСЕ приёмки подрядчика, включая автоподставленные. Раньше здесь
        // лежала копия SQL, и она разошлась бы с боевым правилом при первой
        // же правке (а заодно повторяла бы ошибку с ANY(${'$'}{array})).
        filters.push(deliveryContractorPredicate(opIds, { purpose: 'ui-filter' }));
      }
    }

    // supplierIds: id справочника suppliers → вся группа одного поставщика
    // (дубли с ошибочным ИНН — см. supplier-filter-groups.ts) и операционные
    // контрагенты по ИНН её участников.
    //
    // + inheritance от привязанного документа — по той же причине, что и у
    // подрядчика выше. Собственное поле deliveries.supplier_id заполняется
    // редко (18 записей из 9617 на момент правки): у приёмки с привязанной УПД
    // ручной выбор поставщика вовсе запрещён (409 upd_takes_priority), а воркер
    // пишет поставщика только в справочник документа. Колонка «Поставщик» на
    // экране показывает именно документ — фильтр обязан искать там же, иначе
    // человек видит строки, которые его же фильтр не находит.
    if (supplierDirIds.length > 0) {
      const { dirIds, opIds } = await expandSupplierFilterIds(app, supplierDirIds);
      const ownSupplier =
        opIds.length > 0 ? drSql`${deliveries.supplierId} in ${opIds} or ` : drSql``;
      const docSupplier =
        opIds.length > 0
          ? drSql`(sd_sup.supplier_directory_id in ${dirIds} or sd_sup.supplier_id in ${opIds})`
          : drSql`sd_sup.supplier_directory_id in ${dirIds}`;
      filters.push(drSql`(${ownSupplier}exists (
      SELECT 1 FROM delivery_sources ds_sup
      JOIN source_documents sd_sup ON sd_sup.id = ds_sup.source_document_id
      WHERE ds_sup.delivery_id = ${deliveries.id}
        AND ${docSupplier}
    ))`);
    }

    // q: поиск по номеру документа приёмки. Документ бывает в трёх местах:
    // в связях, только в происхождении строк (отвязан, строки остались) и в
    // подтверждении ЭДО (своя копия УПД или запись реестра выгрузки). Сначала
    // находим совпавшие документы, потом их приёмки: стоимость растёт с числом
    // документов, а не «приёмки × строки».
    if (q?.trim()) {
      const docMatch = (column: ReturnType<typeof drSql>) => docNumberMatchSql(column, q);
      filters.push(drSql`${deliveries.id} IN (
      WITH q_docs AS (
        SELECT sd_q.id FROM source_documents sd_q WHERE ${docMatch(drSql`sd_q.doc_number`)}
      )
      SELECT ds_q.delivery_id FROM delivery_sources ds_q
        WHERE ds_q.source_document_id IN (SELECT id FROM q_docs)
      UNION
      SELECT di_q.delivery_id FROM delivery_items di_q
        WHERE di_q.source_document_id IN (SELECT id FROM q_docs)
      UNION
      SELECT dem_q.delivery_id FROM delivery_edo_matches dem_q
        WHERE dem_q.source_document_id IN (SELECT id FROM q_docs)
          OR EXISTS (
            SELECT 1 FROM edo_export_documents ed_q
            WHERE ed_q.id = dem_q.export_document_id
              AND ${docMatch(drSql`ed_q.document_number`)}
          )
    )`);
    }

    // displayId: точное совпадение по короткому id (уникальный индекс
    // deliveries_display_id_uidx). Отдельный AND-фильтр, НЕ часть q —
    // см. комментарий в схеме. Проверка на undefined, а не truthy:
    // .positive() сейчас делает их равнозначными, но при смене схемы
    // truthy-проверка молча потеряла бы фильтр.
    if (displayId !== undefined) {
      filters.push(eq(deliveries.displayId, displayId));
    }

    // plate: ILIKE на госномер.
    if (plate?.trim()) {
      filters.push(ilike(deliveries.vehiclePlate, `%${escapeLike(plate.trim())}%`));
    }

    // Вид операции: «Ручной внос» / с машиной.
    if (entry) {
      filters.push(eq(deliveries.isManual, entry === 'manual'));
    }

    // «Признак приёмки»: общий признак или свой у документа в режиме «Разные
    // получатели». Признак виден в карточке всем, кому открыт список, — права
    // на фильтр отдельно не проверяем.
    if (purposeValues.length > 0) {
      filters.push(deliveryPurposeFilterCondition(purposeValues));
    }

    // features (AND между выбранными):
    //   transit → in_transit = true
    //   assets  → is_assets = true OR EXISTS item_kind='asset'
    //   upd     → EXISTS source_document.kind='upd'
    //   waybill → EXISTS source_document.kind IN ('transport_waybill','os2_transfer')
    //   edo     → EXISTS delivery_edo_matches (УПД из Диадока или СБИС)
    //   legal_manual → EXISTS delivery_edo_matches на УПД, загруженную вручную
    //             вместо ЭДО (0165). В «edo» такие не входят: там только ЭДО.
    //
    // edo и legal_manual — только тем, кому привязки ЭДО видны в карточке (та
    // же возможность, что у GET …/edo-matches). Веб без неё пункт не
    // показывает; без проверки здесь чужая ссылка с ?feature=edo сужала бы
    // список без видимого фильтра.
    const edoAllowed =
      (featureCodes.includes('edo') || featureCodes.includes('legal_manual')) &&
      (await roleHasCapability(app, user?.role, 'operations.edit.link_source'));
    for (const f of featureCodes) {
      if (f === 'transit') {
        filters.push(eq(deliveries.inTransit, true));
      } else if (f === 'assets') {
        filters.push(drSql`(
        ${deliveries.isAssets} = true
        OR EXISTS (
          SELECT 1 FROM delivery_items di_a
          WHERE di_a.delivery_id = ${deliveries.id} AND di_a.item_kind = 'asset'
        )
      )`);
      } else if (f === 'upd') {
        filters.push(drSql`EXISTS (
        SELECT 1 FROM delivery_sources ds_u
        JOIN source_documents sd_u ON sd_u.id = ds_u.source_document_id
        WHERE ds_u.delivery_id = ${deliveries.id} AND sd_u.kind = 'upd'
      )`);
      } else if (f === 'doc_attention') {
        // Очередь ручной проверки: документ, у которого разбор нашёл
        // расхождение ИЛИ подозрение.
        //
        // Именно ИЛИ, а не один `hasMismatch`: предупреждения намеренно не
        // входят в него (upd-validation.ts), а мониторинг на бою цитирует
        // ровно их — замечания по приёмкам 13318 и 13322 дословно повторяют
        // текст «в количестве стоит код единицы измерения из бланка».
        //
        // Вторая ветка (по происхождению позиций) нужна, чтобы фильтр совпадал
        // с плашкой: карточка показывает сводку и по отвязанным документам,
        // строки которых остались в операции.
        //
        // OPERATION_DOC_VALIDATION гасит фильтр вместе со сводкой: иначе
        // выключённый рубильник оставил бы пункт меню, который ничего не находит.
        if (loadEnv().OPERATION_DOC_VALIDATION) {
          // Ровно то же условие, что у колонки docAttention в селекте
          // заголовков (domain/operations/doc-attention.ts): очередь и значок
          // обязаны совпадать, а раньше каждый считал своё.
          filters.push(drSql`NOT ${operationIsClosed(drSql`${deliveries.statusId}`)}`);
          filters.push(docAttentionExists(DELIVERY_TABLES, drSql`${deliveries.id}`));
        }
      } else if (f === 'edo') {
        // Своя копия (source_document_id) и запись реестра (export_document_id)
        // равноправны: CHECK держит ровно один документ в строке привязки.
        if (edoAllowed) {
          filters.push(drSql`EXISTS (
          SELECT 1 FROM delivery_edo_matches dem_f
          LEFT JOIN source_documents sd_f ON sd_f.id = dem_f.source_document_id
          WHERE dem_f.delivery_id = ${deliveries.id} AND sd_f.legal_upload_delivery_id IS NULL
        )`);
        }
      } else if (f === 'legal_manual') {
        if (edoAllowed) {
          filters.push(drSql`EXISTS (
          SELECT 1 FROM delivery_edo_matches dem_m
          JOIN source_documents sd_m ON sd_m.id = dem_m.source_document_id
          WHERE dem_m.delivery_id = ${deliveries.id} AND sd_m.legal_upload_delivery_id IS NOT NULL
        )`);
        }
      } else if (f === 'waybill') {
        filters.push(drSql`EXISTS (
        SELECT 1 FROM delivery_sources ds_w
        JOIN source_documents sd_w ON sd_w.id = ds_w.source_document_id
        WHERE ds_w.delivery_id = ${deliveries.id}
          AND sd_w.kind IN ('transport_waybill', 'os2_transfer')
      )`);
      }
    }

    // arrivedFrom / arrivedTo — диапазон даты прибытия (archive lookup).
    // Верхняя граница строгая: клиент шлёт начало следующего дня.
    filters.push(
      ...dateRangeConditions(deliveries.arrivedAt, arrivedFrom, arrivedTo, {
        fromField: 'arrivedFrom',
        toField: 'arrivedTo',
      }),
    );

    // nophoto: ни одного ЗАГРУЖЕННОГО фото (deep-link из «Статистики»).
    //
    // uploaded_at обязателен: строка без него — это фото, которое планшет ещё
    // не отдал в хранилище, и операция по-прежнему без снимков. Счётчик на
    // плашке считает именно так, а фильтр раньше довольствовался наличием
    // строки — и числа расходились.
    if (nophoto) {
      filters.push(drSql`NOT EXISTS (
      SELECT 1 FROM delivery_photos dp
       WHERE dp.delivery_id = ${deliveries.id} AND dp.uploaded_at IS NOT NULL
    )`);
      // Порог возраста приходит из той же плашки: свежая операция без фото —
      // не проблема, снимки ещё грузятся.
      if (nophotoOlderHours) {
        filters.push(
          drSql`${deliveries.createdAt} < now() - make_interval(hours => ${nophotoOlderHours})`,
        );
      }
    }

    return filters;
  }

  app.get(
    '/api/v1/deliveries',
    {
      preHandler: [app.authenticate],
      schema: { querystring: ListQuerySchema, response: { 200: DeliveryListResponseSchema } },
    },
    async (req) => {
      const { limit, offset } = req.query;
      const filters = await buildDeliveryFilters(req.user, req.query);
      const where = filters.length ? and(...filters) : undefined;
      const grouped =
        req.query.grouped === '1' &&
        !req.query.trash &&
        (await canSeeReviewInMatrix(app, req.user?.role, 'operations.deliveries'));

      // Сортировка по displayId DESC (а не updatedAt) — чтобы при
      // редактировании уже принятой приёмки она не «прыгала» наверх
      // списка. displayId назначается БД-sequence монотонно (миграция
      // 0059), поэтому новые сверху, а save существующей запись на
      // её место. Симметрично с shipments.
      //
      // С группами ключ — номер самой новой приёмки группы: он у каждой
      // группы свой (это display_id её участника), поэтому группа стоит
      // подряд, а одиночные приёмки — на прежних местах. Соединение с
      // маленьким подзапросом (хеш), а не подзапрос на каждую строку: замер
      // на бою 16.11 — +~10 мс на первой странице против +~170 мс.
      const memberDelivery = alias(deliveries, 'group_member_delivery');
      const groupTop = app.db
        .select({
          deliveryId: deliveryGroupMembers.deliveryId,
          top: drSql<number>`max(${memberDelivery.displayId}) over (partition by ${deliveryGroupMembers.groupId})`.as(
            'group_top',
          ),
        })
        .from(deliveryGroupMembers)
        .innerJoin(memberDelivery, eq(memberDelivery.id, deliveryGroupMembers.deliveryId))
        .as('group_top_of');
      const rows: Array<{ id: string }> = grouped
        ? await app.db
            .select({ id: deliveries.id })
            .from(deliveries)
            .leftJoin(groupTop, eq(groupTop.deliveryId, deliveries.id))
            .where(where)
            .orderBy(
              desc(drSql`coalesce(${groupTop.top}, ${deliveries.displayId})`),
              desc(deliveries.displayId),
            )
            .limit(limit)
            .offset(offset)
        : await app.db
            .select({ id: deliveries.id })
            .from(deliveries)
            .where(where)
            .orderBy(desc(deliveries.displayId))
            .limit(limit)
            .offset(offset);
      const [{ count } = { count: 0 }] = await app.db
        .select({ count: drSql<number>`count(*)::int` })
        .from(deliveries)
        .where(where);

      // Батч вместо Promise.all(buildDeliveryDto×N): ~5 запросов на страницу
      // вместо ~4×N (устранение N+1). Порядок страницы — по rows (displayId DESC).
      const ids = rows.map((r: { id: string }) => r.id);
      const built = await buildDeliveryDtosBatch(app, ids, req.user?.role);
      // «Изменено после проверки» — только у строк страницы, где стоит ② (поле
      // ② видно — значит и право есть): живой отпечаток по базе, пачкой.
      const verifiedIds = built.filter((item) => item.dispatcherVerifiedAt).map((item) => item.id);
      const stale = verifiedIds.length ? await verificationStaleness(app.db, verifiedIds) : new Map();
      const items = verifiedIds.length
        ? built.map((item) =>
            item.dispatcherVerifiedAt ? { ...item, dispatcherVerifiedStale: stale.get(item.id) ?? false } : item,
          )
        : built;
      if (!grouped) return { items, total: count };
      const summaries = await loadDeliveryGroupSummaries(app.db, ids, {
        withEdo: await roleHasCapability(app, req.user?.role, 'operations.edit.link_source'),
        // grouped выше уже требует видимости отметок проверки — того же гейта,
        // что у dispatcherCheckedAt в DTO.
        withDispatcher: true,
      });
      return {
        items: items.map((item) => ({ ...item, deliveryGroup: summaries.get(item.id) ?? null })),
        total: count,
      };
    },
  );

  app.get(
    '/api/v1/deliveries/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        response: { 200: DeliverySchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const dto = await buildDeliveryDto(app, req.params.id, req.user?.role);
      if (!dto) return reply.code(404).send({ error: 'not_found' });
      // inspector_kpp видит только приёмки своего объекта.
      if (
        req.user?.role === 'inspector_kpp' &&
        (!req.user.siteId || dto.siteId !== req.user.siteId)
      ) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // Наблюдатель — только приёмки своих объектов.
      if (!siteInScope(siteScopeOf(req.user), dto.siteId)) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // contractor видит только свои приёмки (с наследованием от УПД). DTO не
      // отдаёт унаследованного подрядчика, поэтому проверяем отдельным запросом.
      if (req.user?.role === 'contractor') {
        const opIds = await resolveContractorOpIds(app, req.user);
        if (!opIds || !(await deliveryVisibleToContractor(app, req.params.id, opIds))) {
          return reply.code(404).send({ error: 'not_found' });
        }
      }
      return dto;
    },
  );

  // Отметка проверки качества (роль «Мониторинг»). Ортогональна статусу: меняет
  // ТОЛЬКО review_*, не трогая items/photos/status/version/updated_at — поэтому не
  // задевает guard переходов, OCC и мобильный sync (review-поля в sync не входят, а
  // updated_at не двигаем, чтобы не гонять лишние re-pull на планшеты). Ставить/
  // менять могут admin/manager/monitor; отметка перезаписывается последним
  // проверившим, история не хранится.
  app.patch(
    '/api/v1/deliveries/:id/review',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager', 'monitor')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: ReviewRequestSchema,
        response: {
          200: DeliverySchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          422: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const [d] = await app.db
        .select({
          id: deliveries.id,
          statusId: deliveries.statusId,
          pendingDeletionAt: deliveries.pendingDeletionAt,
          // Объект нужен SSE-событию ниже: /events отдаёт инспектору только
          // события его объекта (см. shouldDeliverSseEvent).
          siteId: deliveries.siteId,
        })
        .from(deliveries)
        .where(eq(deliveries.id, req.params.id))
        .limit(1);
      if (!d) return reply.code(404).send({ error: 'not_found' });
      if (d.pendingDeletionAt !== null) {
        return reply.code(409).send({
          error: 'pending_deletion',
          message: 'Документ помечен на удаление — проверка недоступна',
        });
      }
      // Гейт зрелости: проверять можно только оформленные приёмки
      // (filled / confirmed_mol). На черновике/не оформленной проверять нечего.
      const code = await getStatusCodeById(app, d.statusId);
      if (code !== 'filled' && code !== 'confirmed_mol') {
        return reply.code(422).send({
          error: 'not_reviewable',
          message: 'Приёмка ещё не оформлена — проверка недоступна',
        });
      }
      const note =
        req.body.note != null && req.body.note.trim().length > 0 ? req.body.note.trim() : null;
      await app.db
        .update(deliveries)
        .set({
          reviewState: req.body.state,
          reviewNote: note,
          reviewedByUserId: req.user?.id ?? null,
          reviewedAt: new Date(),
        })
        .where(eq(deliveries.id, d.id));
      publishEvent(app, {
        type: 'delivery_updated',
        entityId: d.id,
        siteId: d.siteId,
        ts: new Date().toISOString(),
      });
      const dto = await buildDeliveryDto(app, d.id, req.user?.role);
      if (!dto) return reply.code(404).send({ error: 'not_found' });
      return dto;
    },
  );

  // Отметка «Диспетчер». Права и гейт зрелости — как у /review, но отметка
  // независима от неё и снимается ({ checked: false }): кнопка одна, и
  // случайное нажатие должно быть обратимым. version/updated_at не трогаем —
  // планшетам эта отметка не нужна (в /sync её нет).
  app.patch(
    '/api/v1/deliveries/:id/dispatcher-check',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager', 'monitor')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: DispatcherCheckRequestSchema,
        response: {
          200: DeliverySchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          422: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const mature = [
        await resolveStatusId(app, 'filled'),
        await resolveStatusId(app, 'confirmed_mol'),
      ];
      const checked = req.body.checked;
      // Это ① «УПД есть» двух этапов диспетчера (domain/dispatcher/stages.ts).
      // Проверка и запись — одним условным UPDATE: между отдельными чтением и
      // записью приёмку могли бы пометить на удаление. Уже стоящую отметку не
      // перезаписываем (автор и время — первого), снять ① нельзя при ②.
      const d = await app.db.transaction(async (tx) => {
        const [row] = await tx
          .update(deliveries)
          .set({
            dispatcherCheckedAt: checked ? new Date() : null,
            dispatcherCheckedByUserId: checked ? (req.user?.id ?? null) : null,
          })
          .where(
            and(
              eq(deliveries.id, req.params.id),
              isNull(deliveries.pendingDeletionAt),
              inArray(deliveries.statusId, mature),
              checked
                ? isNull(deliveries.dispatcherCheckedAt)
                : and(isNotNull(deliveries.dispatcherCheckedAt), isNull(deliveries.dispatcherVerifiedAt)),
            ),
          )
          .returning({ id: deliveries.id, siteId: deliveries.siteId });
        if (row) {
          await recordDispatcherEvent(tx, row.id, 'upd_present', checked ? 'set' : 'unset', req.user?.id ?? null);
        }
        return row;
      });
      if (!d) {
        // Ноль строк — разбираем причину перечиткой.
        const [cur] = await app.db
          .select({
            statusId: deliveries.statusId,
            pendingDeletionAt: deliveries.pendingDeletionAt,
            dispatcherVerifiedAt: deliveries.dispatcherVerifiedAt,
          })
          .from(deliveries)
          .where(eq(deliveries.id, req.params.id))
          .limit(1);
        if (!cur) return reply.code(404).send({ error: 'not_found' });
        if (cur.pendingDeletionAt !== null) {
          return reply.code(409).send({
            error: 'pending_deletion',
            message: 'Документ помечен на удаление — отметка недоступна',
          });
        }
        if (!mature.includes(cur.statusId)) {
          return reply.code(422).send({
            error: 'not_reviewable',
            message: 'Приёмка ещё не оформлена — отметка диспетчера недоступна',
          });
        }
        if (!checked && cur.dispatcherVerifiedAt !== null) {
          return reply.code(409).send({
            error: 'verified_first',
            message: 'Сначала снимите ② «Проверено»',
          });
        }
        // Уже в нужном состоянии — повтор ничего не меняет.
        const same = await buildDeliveryDto(app, req.params.id, req.user?.role);
        if (!same) return reply.code(404).send({ error: 'not_found' });
        return same;
      }
      publishEvent(app, {
        type: 'delivery_updated',
        entityId: d.id,
        siteId: d.siteId,
        ts: new Date().toISOString(),
      });
      const dto = await buildDeliveryDto(app, d.id, req.user?.role);
      if (!dto) return reply.code(404).send({ error: 'not_found' });
      return dto;
    },
  );

  // «Диспетчер» у многих приёмок разом: строка группы и отмеченные строки
  // «Принятых». Права и гейт зрелости — как у одиночного PATCH выше. Запись —
  // одним условным UPDATE. Условие на текущее состояние не даёт массовой
  // отметке перезаписать автора и время уже стоящих отметок, а снятие трогает
  // только отмеченные. version/updated_at не трогаем — планшетам она не нужна.
  app.post(
    '/api/v1/deliveries/bulk-dispatcher-check',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager', 'monitor')],
      schema: {
        body: DispatcherBulkCheckRequestSchema,
        response: { 200: DispatcherBulkCheckResponseSchema },
      },
    },
    async (req) => {
      const mature = [
        await resolveStatusId(app, 'filled'),
        await resolveStatusId(app, 'confirmed_mol'),
      ];
      const { ids, checked } = req.body;
      // ① «УПД есть» разом. Снять ① у приёмки с ② нельзя — пропуск `verified`.
      const updated = await app.db.transaction(async (tx) => {
        const rows = await tx
          .update(deliveries)
          .set({
            dispatcherCheckedAt: checked ? new Date() : null,
            dispatcherCheckedByUserId: checked ? (req.user?.id ?? null) : null,
          })
          .where(
            and(
              inArray(deliveries.id, ids),
              isNull(deliveries.pendingDeletionAt),
              inArray(deliveries.statusId, mature),
              checked
                ? isNull(deliveries.dispatcherCheckedAt)
                : and(isNotNull(deliveries.dispatcherCheckedAt), isNull(deliveries.dispatcherVerifiedAt)),
            ),
          )
          .returning({ id: deliveries.id, siteId: deliveries.siteId });
        for (const row of rows) {
          await recordDispatcherEvent(tx, row.id, 'upd_present', checked ? 'set' : 'unset', req.user?.id ?? null);
        }
        return rows;
      });
      const changed = new Set(updated.map((d) => d.id));
      const rest = ids.filter((id) => !changed.has(id));
      const skipped: DispatcherBulkCheckResponse['skipped'] = [];
      if (rest.length) {
        // Причина — справочная, перечиткой: между UPDATE и этим чтением
        // состояние могло смениться, но запись от причины не зависит.
        const current = await app.db
          .select({
            id: deliveries.id,
            statusId: deliveries.statusId,
            pendingDeletionAt: deliveries.pendingDeletionAt,
            dispatcherVerifiedAt: deliveries.dispatcherVerifiedAt,
          })
          .from(deliveries)
          .where(inArray(deliveries.id, rest));
        const byId = new Map(current.map((row) => [row.id, row]));
        for (const id of rest) {
          const row = byId.get(id);
          skipped.push({
            id,
            reason: !row
              ? 'not_found'
              : row.pendingDeletionAt !== null
                ? 'pending_deletion'
                : !mature.includes(row.statusId)
                  ? 'not_reviewable'
                  : !checked && row.dispatcherVerifiedAt !== null
                    ? 'verified'
                    : 'already',
          });
        }
      }
      const ts = new Date().toISOString();
      for (const d of updated) {
        publishEvent(app, { type: 'delivery_updated', entityId: d.id, siteId: d.siteId, ts });
      }
      return { changed: ids.filter((id) => changed.has(id)), skipped };
    },
  );

  // Признак приёмки — отдельная правка, доступная проверяющим, включая
  // Мониторинг. Полный upsert здесь затронул бы материалы и статус.
  app.patch(
    '/api/v1/deliveries/:id/purpose',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager', 'monitor')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: z.object({ purpose: DeliveryPurposeSchema }),
        response: {
          200: DeliverySchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          422: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      // Матрица может расширять право review, но признак по требованию
      // остаётся доступен только этим трём ролям.
      if (!['admin', 'manager', 'monitor'].includes(req.user?.role ?? '')) {
        return reply.code(403).send({ error: 'forbidden' });
      }
      // Проверка получателя и запись признака — под одной блокировкой строки:
      // иначе upsert мог бы между ними сменить получателя на подрядчика, и
      // «Свои силы» легли бы ему (см. domain/operations/delivery-purpose.ts).
      const outcome = await app.db.transaction(async (tx) => {
        const [d] = await tx
          .select({
            id: deliveries.id,
            siteId: deliveries.siteId,
            pendingDeletionAt: deliveries.pendingDeletionAt,
            contractorId: deliveries.contractorId,
            recipientMolId: deliveries.recipientMolId,
            purpose: deliveries.purpose,
            recipientsPerDocument: deliveries.recipientsPerDocument,
          })
          .from(deliveries)
          .where(eq(deliveries.id, req.params.id))
          .for('update');
        if (!d) return { error: 'not_found' as const };
        if (d.pendingDeletionAt !== null) return { error: 'pending_deletion' as const };
        if (!allowedDeliveryPurposes(deliveryRecipientKind(d)).includes(req.body.purpose)) {
          return { error: 'purpose_conflicts_recipient' as const };
        }
        if (d.recipientsPerDocument) {
          await reconcileLinkedDocumentPurposes(
            tx,
            d.id,
            {
              contractorId: d.contractorId,
              recipientMolId: d.recipientMolId,
              purpose: DeliveryPurposeSchema.nullable().parse(d.purpose),
            },
            {
              contractorId: d.contractorId,
              recipientMolId: d.recipientMolId,
              purpose: req.body.purpose,
            },
          );
        }
        // Выбор человека: дальше признак ручной, справочник его не трогает.
        await tx
          .update(deliveries)
          .set({ purpose: req.body.purpose, purposeFromDirectory: false, updatedAt: new Date() })
          .where(eq(deliveries.id, d.id));
        return { error: null, d };
      });
      if (outcome.error === 'not_found') return reply.code(404).send({ error: 'not_found' });
      if (outcome.error === 'pending_deletion') {
        return reply.code(409).send({
          error: 'pending_deletion',
          message: 'Документ помечен на удаление — признак изменить нельзя',
        });
      }
      if (outcome.error === 'purpose_conflicts_recipient') {
        return reply.code(422).send({
          error: 'purpose_conflicts_recipient',
          message: 'У подрядчика не бывает признака «Свои силы»',
        });
      }
      const d = outcome.d;
      publishEvent(app, {
        type: 'delivery_updated',
        entityId: d.id,
        siteId: d.siteId,
        ts: new Date().toISOString(),
      });
      const dto = await buildDeliveryDto(app, d.id, req.user?.role);
      if (!dto) return reply.code(404).send({ error: 'not_found' });
      return dto;
    },
  );

  app.post(
    '/api/v1/deliveries',
    {
      // contractor/monitor — read-only роли: upsert им недоступен. Раньше здесь
      // был только authenticate, и запись формально проходила по любой роли.
      preHandler: [app.authenticate, app.authorize('admin', 'manager', 'inspector_kpp')],
      schema: {
        body: DeliveryUpsertSchema,
        response: {
          200: DeliverySchema,
          // 403 — foreign_site: инспектор пытается изменить приёмку чужого
          // объекта (см. domain/operations/foreign-site.ts).
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          // 409 — OCC-конфликт (Conflict), typed-отказ протокола «одна машина —
          // одна приёмка» (GroupConflict) или pending_deletion (Error).
          // GroupConflict обязан стоять ДО Error: сериализатор отдаёт результат
          // разбора схемой, а Error разобрал бы конфликт, выбросив groupId,
          // claimedAt и claimedByOperationId, — планшет показал бы «машину уже
          // оформил другой планшет» без времени.
          409: z.union([ConflictResponseSchema, GroupConflictSchema, ErrorResponseSchema]),
          400: ErrorResponseSchema,
          422: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const input = req.body;
      const inspectorId = req.user?.role === 'inspector_kpp' ? req.user.id : (req.user?.id ?? null);

      if (input.purpose !== undefined) {
        if (!['admin', 'manager', 'monitor'].includes(req.user?.role ?? '')) {
          return reply.code(403).send({ error: 'forbidden' });
        }
        await assertPermission(req, 'operations.deliveries', 'review');
        // При keepRecipient получатель запроса — лишь снимок формы, а не то,
        // что ляжет в строку: признак тогда проверяет только
        // lockPurposeForRecipientWrite под блокировкой по фактическому
        // получателю. Без флага ранний ответ остаётся прежним.
        if (
          input.keepRecipient !== true &&
          !allowedDeliveryPurposes(
            deliveryRecipientKind({
              contractorId: input.contractorId ?? null,
              recipientMolId: input.recipientMolId ?? null,
            }),
          ).includes(input.purpose)
        ) {
          return reply.code(422).send({ error: 'purpose_conflicts_recipient' });
        }
      }

      // inspector_kpp работает строго в рамках своего объекта. Раньше здесь
      // была ТИХАЯ подмена input.siteId, и приёмка, созданная офлайн на объекте
      // A и отправленная после перевода инспектора на B, молча создавалась на B
      // (клиент отправляет очередь до того, как узнает новый siteId с /me).
      // Теперь несовпадение — явная ошибка, а не переклейка объекта.
      if (req.user?.role === 'inspector_kpp') {
        if (!req.user.siteId) {
          return reply.code(400).send({
            error: 'no_site_assigned',
            message: 'Объект не назначен — обратитесь к администратору',
          });
        }
        if (input.siteId !== req.user.siteId) {
          return reply.code(403).send(FOREIGN_SITE_RESPONSE);
        }
      }

      // Статус процесса и наличие УПД — независимые измерения: инспектор
      // может оформить приёмку (filled) и без оригинала (например, мобилка
      // «Завершить 1 этап» по фото и госномеру, документ подгрузят позже).
      // Признак «нет документа» отображается отдельным тегом на основании
      // sourceDocumentIds и не занимает слот статуса.
      const statusId = await resolveStatusId(app, input.statusCode);

      try {
        // OCC update
        if (input.id) {
          const [existing] = await app.db
            .select()
            .from(deliveries)
            .where(eq(deliveries.id, input.id))
            .limit(1);
          if (!existing) {
            // Create as upsert with explicit id (для офлайн-черновиков с локально сгенерированным id)
            //
            // Матрица прав: это ветка СОЗДАНИЯ, хотя клиент прислал id.
            // Различать create и edit по наличию input.id нельзя — офлайн-
            // запись с планшета всегда приходит с уже сгенерированным UUID,
            // поэтому решает наличие строки в БД.
            await assertPermission(req, 'operations.deliveries', 'create');
            // Контекст протокола «одна машина — одна приёмка» — обязательно и
            // здесь: планшет создаёт приёмку ВСЕГДА этой веткой (офлайн-id).
            // Без него занятие машины и 426 для старых сборок действовали бы
            // только для портала. Typed-отказ ловит общий catch ниже.
            await createDelivery(
              app,
              input,
              statusId,
              inspectorId,
              req.user?.sessionId ?? null,
              unitModeFor(req, input.statusCode),
              isMobileClient(req),
              {
                capabilities: requestCapabilities(req.headers, input.capabilities),
                mobile: isMobileClient(req),
                actorUserId: req.user?.id ?? null,
              },
            );
          } else {
            await assertPermission(req, 'operations.deliveries', 'edit');
            // Инспектор редактирует только записи СВОЕГО объекта. Раньше проверки
            // не было, и upsert чужой приёмки молча переносил её на объект
            // отправителя (см. domain/operations/foreign-site.ts).
            if (req.user?.role === 'inspector_kpp') {
              if (existing.siteId !== req.user.siteId) {
                return reply.code(403).send(FOREIGN_SITE_RESPONSE);
              }
              // Объект существующей записи не меняем: для инспектора он
              // фиксирован, что бы ни прислал клиент.
              input.siteId = existing.siteId;
            }
            // Помеченные документы — read-only до восстановления или окончательного удаления.
            if (existing.pendingDeletionAt !== null) {
              return reply.code(409).send({
                error: 'pending_deletion',
                message: 'Документ помечен на удаление — сначала снимите пометку',
              });
            }
            if (input.baseVersion !== undefined && input.baseVersion !== existing.version) {
              // Приёмка по заявке на перемещение с планшета (0172, принцип 8): 409
              // заморозил бы очередь планшета. Подтверждённая — сверка (первое
              // подтверждение побеждает), неподтверждённая — сохранение применяется.
              const decision =
                existing.transferId && isMobileClient(req)
                  ? await app.db.transaction(async (tx) => {
                      await lockTransferRow(tx, existing.transferId!);
                      return staleUpsertDecision(
                        tx,
                        'delivery',
                        existing,
                        input.items.map((i) => ({
                          clientId: i.id ?? null,
                          transferItemId: i.transferItemId ?? null,
                          nameRaw: i.nameRaw,
                          unit: i.unit,
                          lineNo: i.lineNo,
                          itemKind: i.itemKind,
                          materialId: i.materialId ?? null,
                          qtyPlanned: i.qtyPlanned ?? null,
                        })),
                        (idx) => input.items[idx]?.qtyActual,
                        req.user?.id ?? null,
                      );
                    })
                  : null;
              if (decision === 'reconciled') {
                const server = await buildDeliveryDto(app, existing.id, req.user?.role);
                if (!server) return reply.code(404).send({ error: 'not_found' });
                return server;
              }
              if (decision !== 'apply') {
                const server = await buildDeliveryDto(app, existing.id, req.user?.role);
                return reply.code(409).send({
                  error: 'conflict' as const,
                  serverVersion: existing.version,
                  server: server!,
                });
              }
              // Применить: сверка версии в самом UPDATE сняла бы решение обратно в 409.
              input.baseVersion = undefined;
            }
            await updateDelivery(
              app,
              existing,
              input,
              statusId,
              req.user?.id ?? null,
              // Для инспектора апдейт идёт с условием по объекту — чтобы между
              // чтением existing и UPDATE менеджер не успел перенести запись.
              req.user?.role === 'inspector_kpp' ? existing.siteId : null,
              unitModeFor(req, input.statusCode),
              isMobileClient(req),
            );
          }
          const dto = await buildDeliveryDto(app, input.id, req.user?.role);
          if (!dto) return reply.code(404).send({ error: 'not_found' });
          await notifyTransferOfOperation(app, 'delivery', dto.id);
          publishEvent(app, {
            type: 'delivery_updated',
            entityId: dto.id,
            siteId: dto.siteId,
            ts: new Date().toISOString(),
          });
          return dto;
        }

        await assertPermission(req, 'operations.deliveries', 'create');
        let created: Awaited<ReturnType<typeof createDelivery>>;
        try {
          created = await createDelivery(
            app,
            input,
            statusId,
            inspectorId,
            req.user?.sessionId ?? null,
            unitModeFor(req, input.statusCode),
            isMobileClient(req),
            {
              capabilities: requestCapabilities(req.headers, input.capabilities),
              mobile: isMobileClient(req),
              actorUserId: req.user?.id ?? null,
            },
          );
        } catch (err) {
          // Typed-отказ протокола — телом 409 как есть (GroupConflictSchema):
          // новая сборка планшета различает group_claimed и group_changed.
          if (err instanceof GroupConflictError) return reply.code(409).send(err.conflict);
          throw err;
        }
        const dto = await buildDeliveryDto(app, created.id, req.user?.role);
        if (!dto) throw new Error('Delivery missing after create');
        await notifyTransferOfOperation(app, 'delivery', dto.id);
        publishEvent(app, {
          type: 'delivery_updated',
          entityId: dto.id,
          siteId: dto.siteId,
          ts: new Date().toISOString(),
        });
        return dto;
      } catch (err) {
        // Typed-отказ протокола из ветки создания с явным id (планшет) —
        // телом 409 как есть, как и в ветке без id. Без этого он ушёл бы в 500,
        // а 5xx планшет повторяет бесконечно вместо карантина.
        if (err instanceof GroupConflictError) return reply.code(409).send(err.conflict);
        if (err instanceof InvalidManualEntryError) {
          return reply.code(400).send({ error: 'invalid_manual_entry', message: err.message });
        }
        // Признак не подходит получателю, который в строке под блокировкой
        // (keepRecipient, либо получатель сменили между предпроверкой и записью).
        if (err instanceof PurposeConflictsRecipientError) {
          return reply.code(422).send({ error: 'purpose_conflicts_recipient' });
        }
        if (err instanceof SourceAlreadyLinkedError) {
          return reply.code(400).send({
            error: 'source_document_already_linked',
            message: 'УПД уже привязана к другой приёмке',
            details: { sourceDocumentIds: err.sourceDocumentIds },
          });
        }
        if (err instanceof TechnicalSourceDocumentError) {
          if (err.missingIds.length > 0) {
            req.log.warn(
              { deliveryId: input.id ?? null, missingSourceDocumentIds: err.missingIds },
              'delivery upsert: source documents not found (deleted)',
            );
          }
          return reply.code(404).send({
            error: 'source_document_not_found',
            message: 'УПД не найдена',
          });
        }
        if (err instanceof ForeignSiteSourceDocumentError) {
          return reply.code(409).send({
            error: 'source_document_foreign_site',
            message: 'УПД относится к другому объекту — обновите список документов',
            details: { sourceDocumentIds: err.sourceDocumentIds },
          });
        }
        // Объект записи сменился между проверкой и UPDATE — транзакция откатана.
        if (err instanceof ForeignSiteError) {
          return reply.code(403).send(FOREIGN_SITE_RESPONSE);
        }
        // Версия сменилась между ранней проверкой и UPDATE — ответ тот же, что
        // у ранней проверки, клиенты их не различают.
        if (err instanceof VersionConflictError) {
          const server = await buildDeliveryDto(app, err.entityId, req.user?.role);
          return reply.code(409).send({
            error: 'conflict' as const,
            serverVersion: err.serverVersion,
            server: server!,
          });
        }
        throw err;
      }
    },
  );

  app.delete(
    '/api/v1/deliveries/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        response: {
          200: z.object({ ok: z.literal(true) }),
          404: ErrorResponseSchema,
          403: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const [existing] = await app.db
        .select()
        .from(deliveries)
        .where(eq(deliveries.id, req.params.id))
        .limit(1);
      if (!existing) return reply.code(404).send({ error: 'not_found' });

      const role = req.user?.role;
      const isPending = existing.pendingDeletionAt !== null;

      if (isPending) {
        // Окончательное удаление помеченного документа — только админ.
        if (role !== 'admin') {
          return reply.code(403).send({ error: 'forbidden' });
        }
      } else {
        // Hard-delete без пометки разрешён только для draft/not_filled
        // (черновики и не оформленные приёмки удаляются как раньше).
        const code = (await getStatusCodeById(app, existing.statusId)) ?? '';
        if (!DELIVERY_HARD_DELETE_STATUSES.has(code)) {
          return reply.code(409).send({
            error: 'must_mark_first',
            message: 'Сначала пометьте документ на удаление',
          });
        }
        // Для draft/not_filled — по матрице. Имя роли здесь больше не решает:
        // иначе выданное «Удалять» упиралось бы в этот if и оставалось мёртвым.
        // Ограничение инспектора по объекту — бизнес-скоуп, а не авторизация,
        // поэтому остаётся рядом и проверяется первым.
        if (role === 'inspector_kpp') {
          if (!req.user?.siteId || existing.siteId !== req.user.siteId) {
            return reply.code(403).send({ error: 'forbidden' });
          }
        }
        await assertPermission(req, 'operations.deliveries', 'delete');
      }

      // Аудит для трассировки: pending_deletion_* теряются вместе с записью.
      if (isPending) {
        req.log.info(
          {
            event: 'delivery_hard_deleted',
            deliveryId: existing.id,
            deletedByUserId: req.user?.id ?? null,
            originallyMarkedBy: existing.pendingDeletionByUserId,
            markedAt: existing.pendingDeletionAt?.toISOString() ?? null,
          },
          'delivery hard delete after soft-delete mark',
        );
      }

      // Удаление одной транзакцией + гарантированная дочистка S3 через outbox.
      // Порядок критичен для сохранности фото:
      //  1) SELECT ... FOR UPDATE блокирует строку приёмки. Конкурентная загрузка
      //     фото (INSERT в delivery_photos) берёт на родителе FK-лок FOR KEY SHARE,
      //     конфликтующий с FOR UPDATE → ждёт нас и падает после DELETE. Значит
      //     между чтением ключей и cascade-delete новое фото не проскользнёт.
      //  2) S3-ключи собираем ВНУТРИ транзакции (под блокировкой) и пишем в
      //     s3_cleanup_outbox — воркер дочистит их позже. Недоступность Redis/S3
      //     в этот момент задание не теряет (в отличие от прежнего sync-удаления).
      //  3) touchSourceDocuments — в ТОЙ ЖЕ транзакции (touch.ts требует tx):
      //     /sync вернёт привязанные УПД в Inbox инспектора.
      //  4) Перемещение (1b-III): заявка блокируется первой (inOperationTx); до
      //     DELETE уходят автоотгрузки этой приёмки — иначе FK SET NULL сделал бы
      //     их «настоящими»; статус заявки пересчитывается после.
      const cascade = await inOperationTx(app.db, 'delivery', req.params.id, async (tx, transfer) => {
        const locked = await tx
          .select({ id: deliveries.id })
          .from(deliveries)
          .where(eq(deliveries.id, req.params.id))
          .for('update')
          .limit(1);
        if (locked.length === 0) return null; // удалена конкурентно — no-op
        // Группа приёмок: выводим приёмку под её же блокировкой (порядок
        // «приёмка → группа»), группа из двух распускается. Каскад FK снял бы
        // членство и сам, но оставил бы группу из одной приёмки.
        await detachDeliveries(tx, [req.params.id]);
        const touched = transfer
          ? await beforeOperationHardDeleted(
              tx,
              transfer,
              'delivery',
              req.params.id,
              req.user?.id ?? null,
              isMobileClient(req) ? 'tablet' : 'portal',
            )
          : null;

        const photos = await tx
          .select({ s3Key: deliveryPhotos.s3Key, thumbS3Key: deliveryPhotos.thumbS3Key })
          .from(deliveryPhotos)
          .where(eq(deliveryPhotos.deliveryId, req.params.id));
        const keySet = new Set<string>();
        for (const p of photos) {
          if (p.s3Key) keySet.add(p.s3Key);
          if (p.thumbS3Key) keySet.add(p.thumbS3Key);
        }

        const attachedSdIds = (
          await tx
            .select({ sourceDocumentId: deliverySources.sourceDocumentId })
            .from(deliverySources)
            .where(eq(deliverySources.deliveryId, req.params.id))
        ).map((r: { sourceDocumentId: string }) => r.sourceDocumentId);

        await tx.insert(entityDeletions).values({
          entityType: 'delivery',
          entityId: existing.id,
          siteId: existing.siteId,
          deletedByUserId: req.user?.id ?? null,
        });
        if (keySet.size > 0) {
          await tx.insert(s3CleanupOutbox).values(
            Array.from(keySet, (s3Key) => ({
              s3Key,
              entityType: 'delivery',
              entityId: existing.id,
            })),
          );
        }
        await touchSourceDocuments({ db: tx }, attachedSdIds);
        await tx.delete(deliveries).where(eq(deliveries.id, req.params.id));
        if (!transfer || !touched) return null;
        await afterOperationHardDeleted(tx, transfer);
        return { transfer, touched };
      }, operationCtx(req));
      publishEvent(app, {
        type: 'delivery_deleted',
        entityId: req.params.id,
        siteId: existing.siteId,
        ts: new Date().toISOString(),
      });
      if (cascade) notifyTransferCascade(app, cascade.transfer, cascade.touched);
      return { ok: true as const };
    },
  );

  // Soft-delete: пометить документ на удаление.
  app.post(
    '/api/v1/deliveries/:id/mark-deletion',
    {
      preHandler: [app.authenticate],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: DeliveryMarkDeletionSchema,
        response: {
          200: DeliverySchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const [existing] = await app.db
        .select()
        .from(deliveries)
        .where(eq(deliveries.id, req.params.id))
        .limit(1);
      if (!existing) return reply.code(404).send({ error: 'not_found' });

      const role = req.user?.role;
      // Видимость как при обычном чтении: inspector_kpp — только свой site.
      // Проверяется ДО прав и отвечает 404, а не 403: иначе по коду ответа
      // читалось бы существование чужой записи.
      if (role === 'inspector_kpp') {
        if (!req.user?.siteId || existing.siteId !== req.user.siteId) {
          return reply.code(404).send({ error: 'not_found' });
        }
      }
      await assertPermission(req, 'operations.deliveries', 'delete');

      if (existing.pendingDeletionAt !== null) {
        return reply.code(409).send({
          error: 'already_pending',
          message: 'Документ уже помечен на удаление',
        });
      }

      const code = (await getStatusCodeById(app, existing.statusId)) ?? '';
      if (!DELIVERY_SOFT_DELETE_STATUSES.has(code)) {
        return reply.code(400).send({
          error: 'cannot_mark_status',
          message:
            'Пометка на удаление возможна только для статусов «Оформлена» и «Подтверждено МОЛ»',
        });
      }

      // Транзакция ради группы приёмок: помеченная на удаление выходит из
      // группы (восстановление её не возвращает). UPDATE блокирует строку,
      // затем группа — порядок «приёмка → группа» общий для всех путей.
      // Перемещение (1b-III): заявка блокируется первой, автоотгрузка этой приёмки
      // помечается вместе с ней, статус заявки пересчитывается.
      const markedAt = new Date();
      const cascade = await inOperationTx(app.db, 'delivery', existing.id, async (tx, transfer) => {
        await tx
          .update(deliveries)
          .set({
            pendingDeletionAt: markedAt,
            pendingDeletionByUserId: req.user?.id ?? null,
            pendingDeletionReason: req.body.reason ?? null,
            version: drSql`${deliveries.version} + 1`,
            updatedAt: markedAt,
          })
          .where(eq(deliveries.id, existing.id));
        await detachDeliveries(tx, [existing.id]);
        // Помеченная на удаление приёмка освобождает машину (протокол «одна
        // машина — одна приёмка»): её можно оформить заново. Снятие пометки
        // машину не занимает и 409 не даёт — правило совместимости №5.
        await releaseGroupClaim(tx as unknown as Db, {
          operationKind: 'delivery',
          operationId: existing.id,
          actorUserId: req.user?.id ?? null,
          reason: 'pending_deletion',
        });
        if (!transfer) return null;
        const touched = await afterOperationMarked(
          tx,
          transfer,
          'delivery',
          existing.id,
          markedAt,
          req.user?.id ?? null,
          isMobileClient(req) ? 'tablet' : 'portal',
        );
        return { transfer, touched };
      }, operationCtx(req));
      const dto = await buildDeliveryDto(app, existing.id, req.user?.role);
      if (!dto) return reply.code(404).send({ error: 'not_found' });
      publishEvent(app, {
        type: 'delivery_updated',
        entityId: dto.id,
        siteId: existing.siteId,
        ts: new Date().toISOString(),
      });
      if (cascade) notifyTransferCascade(app, cascade.transfer, cascade.touched);
      return dto;
    },
  );

  // Soft-delete: снять пометку об удалении (восстановить).
  app.post(
    '/api/v1/deliveries/:id/unmark-deletion',
    {
      preHandler: [app.authenticate],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        response: {
          200: DeliverySchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const [existing] = await app.db
        .select()
        .from(deliveries)
        .where(eq(deliveries.id, req.params.id))
        .limit(1);
      if (!existing) return reply.code(404).send({ error: 'not_found' });

      const role = req.user?.role;
      // Восстановить может админ или тот, кто пометил (с учётом видимости для inspector_kpp).
      const isAuthor =
        existing.pendingDeletionByUserId !== null &&
        existing.pendingDeletionByUserId === req.user?.id;
      if (!isAuthor && role !== 'admin') {
        return reply.code(403).send({ error: 'forbidden' });
      }
      if (role === 'inspector_kpp') {
        if (!req.user?.siteId || existing.siteId !== req.user.siteId) {
          return reply.code(404).send({ error: 'not_found' });
        }
      }
      // Бизнес-правило «автор или админ» выше — про то, ЧЬЮ пометку можно
      // снять; матрица отвечает на другой вопрос — есть ли у роли право
      // удаления вообще. Снятая галочка обязана останавливать и автора.
      await assertPermission(req, 'operations.deliveries', 'delete');

      if (existing.pendingDeletionAt === null) {
        return reply.code(409).send({
          error: 'not_pending',
          message: 'Документ не помечен на удаление',
        });
      }

      // Перемещение (1b-III): место основной уже занято → восстановленная приёмка
      // становится повторным оформлением (без 409); основная подтверждённая —
      // автоотгрузка возвращается.
      const cascade = await inOperationTx(app.db, 'delivery', existing.id, async (tx, transfer) => {
        const pre = transfer
          ? await beforeOperationUnmarked(tx, transfer, 'delivery', existing.id, req.user?.id ?? null)
          : null;
        await tx
          .update(deliveries)
          .set({
            pendingDeletionAt: null,
            pendingDeletionByUserId: null,
            pendingDeletionReason: null,
            ...(pre?.patch ?? {}),
            version: drSql`${deliveries.version} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(deliveries.id, existing.id));
        if (!transfer) return null;
        const after = await afterOperationUnmarked(
          tx,
          transfer,
          'delivery',
          existing.id,
          existing.pendingDeletionAt,
          req.user?.id ?? null,
          isMobileClient(req) ? 'tablet' : 'portal',
        );
        return { transfer, touched: mergeTouched(pre?.touched, after) };
      }, operationCtx(req));
      if (cascade) notifyTransferCascade(app, cascade.transfer, cascade.touched);
      const dto = await buildDeliveryDto(app, existing.id, req.user?.role);
      if (!dto) return reply.code(404).send({ error: 'not_found' });
      publishEvent(app, {
        type: 'delivery_updated',
        entityId: dto.id,
        siteId: existing.siteId,
        ts: new Date().toISOString(),
      });
      return dto;
    },
  );

  // ──────────── Bulk: пометить N приёмок на удаление ────────────
  // Каждая запись обрабатывается отдельной транзакцией. Идёт по той же
  // логике, что и single /mark-deletion (видимость, статус, already_pending).
  // Безопасно: ошибка на одной записи не откатывает остальные.
  app.post(
    '/api/v1/deliveries/bulk-mark-deletion',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        body: BulkDeleteRequestSchema,
        response: { 200: BulkDeleteResponseSchema },
      },
    },
    async (req) => {
      const ids = req.body.ids;
      const deleted: string[] = [];
      const skipped: Array<{
        id: string;
        reason: 'not_found' | 'already_pending' | 'wrong_status' | 'forbidden' | 'transfer_locked' | 'internal_error';
      }> = [];

      for (const id of ids) {
        try {
          const [existing] = await app.db
            .select()
            .from(deliveries)
            .where(eq(deliveries.id, id))
            .limit(1);
          if (!existing) {
            skipped.push({ id, reason: 'not_found' });
            continue;
          }
          if (req.user?.role === 'inspector_kpp') {
            if (!req.user.siteId || existing.siteId !== req.user.siteId) {
              skipped.push({ id, reason: 'not_found' });
              continue;
            }
          }
          if (existing.pendingDeletionAt !== null) {
            skipped.push({ id, reason: 'already_pending' });
            continue;
          }
          const code = (await getStatusCodeById(app, existing.statusId)) ?? '';
          if (!DELIVERY_SOFT_DELETE_STATUSES.has(code)) {
            skipped.push({ id, reason: 'wrong_status' });
            continue;
          }
          // Как у одиночной пометки: приёмка выходит из группы в той же
          // транзакции, что и сама пометка.
          // Перемещение — как у одиночной пометки: автоотгрузка помечается вместе.
          const markedAt = new Date();
          const cascade = await inOperationTx(app.db, 'delivery', id, async (tx, transfer) => {
            await tx
              .update(deliveries)
              .set({
                pendingDeletionAt: markedAt,
                pendingDeletionByUserId: req.user?.id ?? null,
                pendingDeletionReason: null,
                version: drSql`${deliveries.version} + 1`,
                updatedAt: markedAt,
              })
              .where(eq(deliveries.id, id));
            await detachDeliveries(tx, [id]);
            await releaseGroupClaim(tx as unknown as Db, {
              operationKind: 'delivery',
              operationId: id,
              actorUserId: req.user?.id ?? null,
              reason: 'pending_deletion',
            });
            if (!transfer) return null;
            const touched = await afterOperationMarked(
              tx,
              transfer,
              'delivery',
              id,
              markedAt,
              req.user?.id ?? null,
            );
            return { transfer, touched };
          });
          publishEvent(app, {
            type: 'delivery_updated',
            entityId: id,
            siteId: existing.siteId,
            ts: new Date().toISOString(),
          });
          if (cascade) notifyTransferCascade(app, cascade.transfer, cascade.touched);
          deleted.push(id);
        } catch (err) {
          if (err instanceof TransferError) {
            skipped.push({ id, reason: 'transfer_locked' });
            continue;
          }
          req.log.error({ err, id }, 'bulk-mark-deletion: failed');
          skipped.push({ id, reason: 'internal_error' });
        }
      }
      return { deleted, skipped };
    },
  );

  // ──────────── Bulk: восстановить N приёмок (снять пометку) ────────────
  app.post(
    '/api/v1/deliveries/bulk-unmark-deletion',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        body: BulkDeleteRequestSchema,
        response: { 200: BulkDeleteResponseSchema },
      },
    },
    async (req) => {
      const ids = req.body.ids;
      const deleted: string[] = [];
      const skipped: Array<{
        id: string;
        reason: 'not_found' | 'not_pending' | 'forbidden' | 'transfer_locked' | 'internal_error';
      }> = [];

      for (const id of ids) {
        try {
          const [existing] = await app.db
            .select()
            .from(deliveries)
            .where(eq(deliveries.id, id))
            .limit(1);
          if (!existing) {
            skipped.push({ id, reason: 'not_found' });
            continue;
          }
          // Видимость + право: тот же набор что у single unmark.
          const isAuthor =
            existing.pendingDeletionByUserId !== null &&
            existing.pendingDeletionByUserId === req.user?.id;
          if (!isAuthor && req.user?.role !== 'admin') {
            skipped.push({ id, reason: 'forbidden' });
            continue;
          }
          if (req.user?.role === 'inspector_kpp') {
            if (!req.user.siteId || existing.siteId !== req.user.siteId) {
              skipped.push({ id, reason: 'not_found' });
              continue;
            }
          }
          if (existing.pendingDeletionAt === null) {
            skipped.push({ id, reason: 'not_pending' });
            continue;
          }
          // Перемещение — как у одиночного снятия пометки.
          const cascade = await inOperationTx(app.db, 'delivery', id, async (tx, transfer) => {
            const pre = transfer
              ? await beforeOperationUnmarked(tx, transfer, 'delivery', id, req.user?.id ?? null)
              : null;
            await tx
              .update(deliveries)
              .set({
                pendingDeletionAt: null,
                pendingDeletionByUserId: null,
                pendingDeletionReason: null,
                ...(pre?.patch ?? {}),
                version: drSql`${deliveries.version} + 1`,
                updatedAt: new Date(),
              })
              .where(eq(deliveries.id, id));
            if (!transfer) return null;
            const after = await afterOperationUnmarked(
              tx,
              transfer,
              'delivery',
              id,
              existing.pendingDeletionAt,
              req.user?.id ?? null,
            );
            return { transfer, touched: mergeTouched(pre?.touched, after) };
          });
          publishEvent(app, {
            type: 'delivery_updated',
            entityId: id,
            siteId: existing.siteId,
            ts: new Date().toISOString(),
          });
          if (cascade) notifyTransferCascade(app, cascade.transfer, cascade.touched);
          deleted.push(id);
        } catch (err) {
          if (err instanceof TransferError) {
            skipped.push({ id, reason: 'transfer_locked' });
            continue;
          }
          req.log.error({ err, id }, 'bulk-unmark-deletion: failed');
          skipped.push({ id, reason: 'internal_error' });
        }
      }
      return { deleted, skipped };
    },
  );

  // ──────────── Bulk: удалить навсегда (только pending, только admin) ────────────
  app.post(
    '/api/v1/deliveries/bulk-hard-delete',
    {
      preHandler: [app.authenticate, app.authorize('admin')],
      schema: {
        body: BulkDeleteRequestSchema,
        response: { 200: BulkDeleteResponseSchema },
      },
    },
    async (req) => {
      const ids = req.body.ids;
      const deleted: string[] = [];
      const skipped: Array<{
        id: string;
        reason: 'not_found' | 'must_mark_first' | 'forbidden' | 'transfer_locked' | 'internal_error';
      }> = [];

      for (const id of ids) {
        try {
          const [existing] = await app.db
            .select()
            .from(deliveries)
            .where(eq(deliveries.id, id))
            .limit(1);
          if (!existing) {
            skipped.push({ id, reason: 'not_found' });
            continue;
          }
          const isPending = existing.pendingDeletionAt !== null;
          if (!isPending) {
            // Без pending — только draft/not_filled (как в single).
            const code = (await getStatusCodeById(app, existing.statusId)) ?? '';
            if (!DELIVERY_HARD_DELETE_STATUSES.has(code)) {
              skipped.push({ id, reason: 'must_mark_first' });
              continue;
            }
          }
          // Удаление одной транзакцией + дочистка S3 через outbox (как в
          // одиночном DELETE, Волна 1D): FOR UPDATE блокирует конкурентную
          // загрузку фото, S3-ключи собираются под блокировкой и пишутся в
          // s3_cleanup_outbox, touch — в той же транзакции. Синхронного S3 нет.
          // Перемещение — как у одиночного удаления: заявка первой, автоотгрузки
          // приёмки удаляются до неё, статус заявки пересчитывается.
          const done = await inOperationTx(app.db, 'delivery', id, async (tx, transfer) => {
            const locked = await tx
              .select({ id: deliveries.id })
              .from(deliveries)
              .where(eq(deliveries.id, id))
              .for('update')
              .limit(1);
            if (locked.length === 0) return false; // удалена конкурентно
            // Как у одиночного удаления: вывести из группы под блокировкой приёмки.
            await detachDeliveries(tx, [id]);
            const touched = transfer
              ? await beforeOperationHardDeleted(tx, transfer, 'delivery', id, req.user?.id ?? null)
              : null;

            const photos = await tx
              .select({ s3Key: deliveryPhotos.s3Key, thumbS3Key: deliveryPhotos.thumbS3Key })
              .from(deliveryPhotos)
              .where(eq(deliveryPhotos.deliveryId, id));
            const keySet = new Set<string>();
            for (const p of photos) {
              if (p.s3Key) keySet.add(p.s3Key);
              if (p.thumbS3Key) keySet.add(p.thumbS3Key);
            }
            const attachedSdIds = (
              await tx
                .select({ sourceDocumentId: deliverySources.sourceDocumentId })
                .from(deliverySources)
                .where(eq(deliverySources.deliveryId, id))
            ).map((r: { sourceDocumentId: string }) => r.sourceDocumentId);

            await tx.insert(entityDeletions).values({
              entityType: 'delivery',
              entityId: id,
              siteId: existing.siteId,
              deletedByUserId: req.user?.id ?? null,
            });
            if (keySet.size > 0) {
              await tx
                .insert(s3CleanupOutbox)
                .values(
                  Array.from(keySet, (s3Key) => ({ s3Key, entityType: 'delivery', entityId: id })),
                );
            }
            await touchSourceDocuments({ db: tx }, attachedSdIds);
            await tx.delete(deliveries).where(eq(deliveries.id, id));
            if (transfer && touched) {
              await afterOperationHardDeleted(tx, transfer);
              return { transfer, touched };
            }
            return true;
          });
          if (!done) {
            skipped.push({ id, reason: 'not_found' });
            continue;
          }
          publishEvent(app, {
            type: 'delivery_deleted',
            entityId: id,
            siteId: existing.siteId,
            ts: new Date().toISOString(),
          });
          if (done !== true) notifyTransferCascade(app, done.transfer, done.touched);
          deleted.push(id);
        } catch (err) {
          if (err instanceof TransferError) {
            skipped.push({ id, reason: 'transfer_locked' });
            continue;
          }
          req.log.error({ err, id }, 'bulk-hard-delete: failed');
          skipped.push({ id, reason: 'internal_error' });
        }
      }
      return { deleted, skipped };
    },
  );

  // Экспорт принятых приёмок в xlsx с тем же набором фильтров, что и в UI.
  // Каждая приёмка — строка верхнего уровня; позиции (delivery_items) —
  // строки с outlineLevel=1 (свёрнуты по умолчанию, раскрываются в Excel
  // через «+»). Контрагент резолвится как в UI: delivery.contractorId ||
  // sourceDocument.contractorId первого привязанного УПД.
  {
    // Параметры — те же, что у списка, минус пагинация: выгрузка обязана
    // повторять экран. Раньше здесь жила своя схема из восьми полей, и период,
    // displayId, features, reviewState и nophoto в выгрузку не доезжали вовсе.
    const ExportDeliveriesQuerySchema = ListQuerySchema.omit({ limit: true, offset: true });

    app.get(
      '/api/v1/deliveries/export.xlsx',
      {
        preHandler: [app.authenticate],
        schema: { querystring: ExportDeliveriesQuerySchema },
      },
      async (req, reply) => {
        // Тот же WHERE, что у списка: и RBAC-скоуп, и пользовательские фильтры
        // приходят из buildDeliveryFilters, а не из второй копии правил.
        const conds = await buildDeliveryFilters(req.user, req.query);

        const supplier = alias(counterparties, 'supplier');
        const contractor = alias(counterparties, 'contractor');
        const docContractor = alias(counterparties, 'doc_contractor');
        const docMol = alias(responsiblePersons, 'doc_mol');
        const dispatcherUser = alias(users, 'dispatcher_user');
        const verifiedUser = alias(users, 'dispatcher_verified_user');
        // «Диспетчер» в выгрузке — тем же, кому он виден в DTO; остальным
        // колонка пустая, но на месте (формулы по выгрузке не сдвигаются).
        const showDispatcher = await canSeeReviewInMatrix(
          app,
          req.user?.role,
          'operations.deliveries',
        );
        const rows = await app.db
          .select({
            d: deliveries,
            statusCode: statuses.code,
            dispatcherEmail: dispatcherUser.email,
            dispatcherVerifiedEmail: verifiedUser.email,
            // Тот же признак, что у фильтра и значка: выгрузка обязана помечать
            // ровно те строки, которые фильтр отобрал.
            docAttentionFlag: loadEnv().OPERATION_DOC_VALIDATION
              ? docAttentionColumn(
                  DELIVERY_TABLES,
                  drSql`${deliveries.id}`,
                  drSql`${deliveries.statusId}`,
                )
              : drSql<boolean>`false`,
            statusLabel: statuses.label,
            supplierName: supplier.name,
            contractorName: contractor.name,
            recipientMolName: responsiblePersons.fullName,
            siteCode: sites.code,
            siteName: sites.name,
          })
          .from(deliveries)
          .innerJoin(statuses, eq(deliveries.statusId, statuses.id))
          .leftJoin(supplier, eq(deliveries.supplierId, supplier.id))
          .leftJoin(contractor, eq(deliveries.contractorId, contractor.id))
          .leftJoin(responsiblePersons, eq(deliveries.recipientMolId, responsiblePersons.id))
          .leftJoin(sites, eq(deliveries.siteId, sites.id))
          .leftJoin(dispatcherUser, eq(deliveries.dispatcherCheckedByUserId, dispatcherUser.id))
          .leftJoin(verifiedUser, eq(deliveries.dispatcherVerifiedByUserId, verifiedUser.id))
          .where(and(...conds))
          // Симметрия с list-роутом: displayId DESC даёт стабильный
          // порядок в Excel-выгрузке (не зависит от свежести правок).
          .orderBy(desc(deliveries.displayId));

        const deliveryIds = rows.map((r) => r.d.id);
        type SrcLink = {
          deliveryId: string;
          sourceDocumentId: string;
          ownRecipient: boolean;
          ownPurpose: boolean;
          contractorId: string | null;
          contractorName: string | null;
          recipientMolId: string | null;
          recipientMolName: string | null;
          purpose: string | null;
        };
        type SrcDoc = {
          id: string;
          docNumber: string | null;
          contractorId: string | null;
          contractorName: string | null;
          supplierName: string | null;
          validation: UpdValidation | null;
        };
        const srcLinks: SrcLink[] = deliveryIds.length
          ? await app.db
              .select({
                deliveryId: deliverySources.deliveryId,
                sourceDocumentId: deliverySources.sourceDocumentId,
                ownRecipient: deliverySources.ownRecipient,
                ownPurpose: deliverySources.ownPurpose,
                contractorId: deliverySources.contractorId,
                contractorName: docContractor.name,
                recipientMolId: deliverySources.recipientMolId,
                recipientMolName: docMol.fullName,
                purpose: deliverySources.purpose,
              })
              .from(deliverySources)
              .leftJoin(docContractor, eq(deliverySources.contractorId, docContractor.id))
              .leftJoin(docMol, eq(deliverySources.recipientMolId, docMol.id))
              .where(inArray(deliverySources.deliveryId, deliveryIds))
              // «Первый документ» — тот же, что у экрана (primarySourceDocument
              // в assembleDeliveryDtos): иначе у приёмки с несколькими
              // документами подрядчик, номер и поставщик брались бы из другого.
              .orderBy(deliverySources.deliveryId, deliverySources.sourceDocumentId)
          : [];
        const sdIds = Array.from(new Set(srcLinks.map((l) => l.sourceDocumentId)));
        const sdContractor = alias(counterparties, 'sd_contractor');
        const sdSupplier = alias(counterparties, 'sd_supplier');
        const sdSupplierDir = alias(suppliers, 'sd_supplier_dir');
        const sdRowsRaw: SrcDoc[] = sdIds.length
          ? await app.db
              .select({
                id: sourceDocuments.id,
                docNumber: sourceDocuments.docNumber,
                contractorId: sourceDocuments.contractorId,
                contractorName: sdContractor.name,
                // Тот же COALESCE, что у primarySourceDocument: распознавание
                // пишет поставщика в справочник документа, а не в counterparties.
                supplierName: drSql<
                  string | null
                >`COALESCE(${sdSupplierDir.name}, ${sdSupplier.name})`,
                validation: sourceDocuments.validation,
              })
              .from(sourceDocuments)
              .leftJoin(sdContractor, eq(sourceDocuments.contractorId, sdContractor.id))
              .leftJoin(sdSupplier, eq(sourceDocuments.supplierId, sdSupplier.id))
              .leftJoin(sdSupplierDir, eq(sourceDocuments.supplierDirectoryId, sdSupplierDir.id))
              .where(inArray(sourceDocuments.id, sdIds))
          : [];
        const sdById = new Map<string, SrcDoc>(sdRowsRaw.map((r) => [r.id, r]));
        const linksByDelivery = new Map<string, SrcLink[]>();
        for (const l of srcLinks) {
          const arr = linksByDelivery.get(l.deliveryId) ?? [];
          arr.push(l);
          linksByDelivery.set(l.deliveryId, arr);
        }

        // Резолвим контрагента, поставщика и номер документа как в UI:
        // contractor = delivery.contractorId || sd.contractorId первой привязки;
        // supplier = delivery.supplierId || поставщик первой привязки
        // (resolveSupplierName в DeliveriesHistory). Своё поле у приёмки с
        // документом почти всегда пусто — ручной выбор там закрыт (409).
        const resolved = rows.map((r) => {
          const links = linksByDelivery.get(r.d.id) ?? [];
          const firstSd = links[0] ? sdById.get(links[0].sourceDocumentId) : undefined;
          const contractorIdR = r.d.contractorId ?? firstSd?.contractorId ?? null;
          const contractorNameR = r.contractorName ?? firstSd?.contractorName ?? null;
          const supplierNameR = r.supplierName ?? firstSd?.supplierName ?? null;
          const docNumber = firstSd?.docNumber ?? null;
          // По ВСЕМ документам приёмки, а не только по первому: фильтр
          // doc_attention срабатывает на любом из них, и выгрузка обязана
          // отбирать те же строки.
          // Текст колонки собирается по связанным документам, но САМ ПРИЗНАК
          // берётся из общего выражения (docAttentionFlag ниже): у приёмки
          // сигнал может быть только в сверке фото, и тогда описывать нечего, а
          // пометить строку всё равно надо — иначе выгрузка разойдётся с
          // фильтром, по которому её отобрали.
          const docAttentionText = links
            .map((l) => describeDocAttention(sdById.get(l.sourceDocumentId)?.validation ?? null))
            .filter(Boolean)
            .join('; ');
          const docAttention = !r.docAttentionFlag
            ? ''
            : docAttentionText || 'по сверке фото документа';
          return {
            ...r,
            contractorIdResolved: contractorIdR,
            contractorNameResolved: contractorNameR,
            supplierNameResolved: supplierNameR,
            docNumber,
            docAttention,
          };
        });

        // Фильтров в памяти больше нет: подрядчик и поиск по номеру документа
        // применены в SQL тем же предикатом, что и в списке. Прежняя версия
        // сравнивала q только с номером ПЕРВОГО привязанного документа — у
        // машины из нескольких УПД выгрузка теряла строки, которые список
        // показывал.
        const filtered = resolved;
        // «Изменено после проверки» — только у приёмок с ②, отпечаток по базе.
        const verifiedStale = showDispatcher
          ? await verificationStaleness(
              app.db,
              filtered.filter((r: { d: { dispatcherVerifiedAt: Date | null } }) => r.d.dispatcherVerifiedAt).map((r: { d: { id: string } }) => r.d.id),
            )
          : new Map<string, boolean>();

        const finalIds = filtered.map((r) => r.d.id);
        const itemsByDelivery = new Map<string, (typeof deliveryItems.$inferSelect)[]>();
        if (finalIds.length > 0) {
          const items = await app.db
            .select()
            .from(deliveryItems)
            .where(inArray(deliveryItems.deliveryId, finalIds))
            .orderBy(deliveryItems.deliveryId, deliveryItems.lineNo);
          for (const it of items) {
            const arr = itemsByDelivery.get(it.deliveryId) ?? [];
            arr.push(it);
            itemsByDelivery.set(it.deliveryId, arr);
          }
        }
        const photoCounts = new Map<string, number>();
        if (finalIds.length > 0) {
          const counts: { deliveryId: string; count: number }[] = await app.db
            .select({
              deliveryId: deliveryPhotos.deliveryId,
              count: drSql<number>`count(*)::int`,
            })
            .from(deliveryPhotos)
            .where(inArray(deliveryPhotos.deliveryId, finalIds))
            .groupBy(deliveryPhotos.deliveryId);
          for (const c of counts) photoCounts.set(c.deliveryId, c.count);
        }

        // УПД из ЭДО: итог строки приёмки — как в списке (edoSummary.list), под
        // ним — строки самой УПД вместо факта её пары (edo-export-lines.ts).
        // Приёмки без ЭДО выгружаются ровно как раньше.
        const edoInputs = await loadEdoSummaryInputs(app.db, finalIds);
        const edoDeliveryIds = finalIds.filter((id) => edoInputs.has(id));
        const scanDocs = await loadScanDocumentInputs(
          app.db,
          srcLinks.filter((l) => edoInputs.has(l.deliveryId)),
          edoDeliveryIds.flatMap((id) =>
            (itemsByDelivery.get(id) ?? []).map((it) => ({
              deliveryId: id,
              sourceDocumentId: it.sourceDocumentId,
            })),
          ),
        );
        const edoSummaries = new Map<string, NonNullable<ReturnType<typeof computeEdoSummary>>>();
        for (const id of edoDeliveryIds) {
          const summary = computeEdoSummary({
            edo: edoInputs.get(id) ?? [],
            documents: scanDocs.get(id) ?? [],
            items: itemsByDelivery.get(id) ?? [],
          });
          if (summary) edoSummaries.set(id, summary);
        }
        const edoLines = await readEdoLinesForExport(
          app.db,
          req.log,
          [...edoSummaries.values()].flatMap((summary) => summary.documents),
        );
        // Получатель и признак строк УПД без блока — с её строки связи (0152).
        const freeEdoSettings = await loadFreeEdoDocuments(app, edoDeliveryIds);
        const scanNumberById = new Map(
          [...scanDocs.values()].flat().map((doc) => [doc.id, doc.docNumber]),
        );
        const SOURCE_LABELS = { edo: 'ЭДО', mixed: 'ЭДО + факт', fact: 'факт' } as const;
        // Итог только по УПД, загруженным вручную вместо ЭДО (0165), — не «ЭДО».
        const MANUAL_SOURCE_LABELS = {
          edo: 'УПД вручную',
          mixed: 'УПД вручную + факт',
          fact: 'факт',
        } as const;
        const sourceLabel = (
          summary: NonNullable<ReturnType<typeof computeEdoSummary>> | undefined,
        ) => {
          const source = summary?.list.source ?? 'fact';
          const onlyManual =
            !!summary?.documents.length && summary.documents.every((doc) => doc.operator === 'manual');
          return (onlyManual ? MANUAL_SOURCE_LABELS : SOURCE_LABELS)[source];
        };
        const OPERATOR_LABELS: Record<string, string> = { sbis: 'СБИС', diadoc: 'Диадок' };

        const ExcelJS = (await import('exceljs')).default;
        const wb = new ExcelJS.Workbook();
        const ws = wb.addWorksheet('Принятые', {
          views: [{ state: 'frozen', ySplit: 1 }],
          properties: { defaultRowHeight: 16 },
        });
        ws.columns = [
          { header: '№', key: 'idx', width: 6 },
          // Короткий id приёмки — по нему строку из Excel находят на портале
          // (фильтр «id» в Принятых). Без него в файле не было ничего, чем
          // строку можно опознать, кроме номера документа.
          { header: 'id', key: 'displayId', width: 9 },
          { header: 'Статус', key: 'status', width: 16 },
          { header: 'Авто', key: 'vehiclePlate', width: 12 },
          { header: 'Прибытие', key: 'arrivedAt', width: 18 },
          { header: '№ УПД', key: 'docNumber', width: 16 },
          { header: 'Поставщик', key: 'supplierName', width: 28 },
          { header: 'Подрядчик', key: 'contractorName', width: 28 },
          { header: 'Объект', key: 'siteName', width: 24 },
          { header: 'Фото', key: 'photos', width: 8 },
          { header: 'Наименование', key: 'nameRaw', width: 40 },
          { header: 'План', key: 'qtyPlanned', width: 9 },
          { header: 'Факт', key: 'qtyActual', width: 9 },
          { header: 'Ед.', key: 'unit', width: 7 },
          { header: 'Цена', key: 'price', width: 12 },
          { header: 'Сумма НДС', key: 'vatSum', width: 14 },
          { header: 'Сумма', key: 'sum', width: 16 },
          // В КОНЕЦ намеренно: на выгрузке строят свои формулы, и вставка
          // колонки в середину сдвинула бы все ссылки.
          { header: 'Требует проверки', key: 'docAttention', width: 22 },
          { header: 'Признак', key: 'purpose', width: 24 },
          // ① этапов диспетчера (до двух этапов — «Диспетчер»).
          { header: 'Диспетчер: УПД есть', key: 'dispatcher', width: 30 },
          { header: 'Получатель (по документу)', key: 'documentRecipient', width: 32 },
          { header: 'Ручной внос', key: 'manual', width: 12 },
          // Откуда сумма и строки: УПД из ЭДО или факт приёмки. Последней — по
          // той же причине, что колонки выше.
          { header: 'Источник', key: 'source', width: 34 },
          // ② «Проверено» диспетчером — последней, по той же причине.
          { header: 'Диспетчер: проверено', key: 'dispatcherVerified', width: 36 },
        ];
        const headerRow = ws.getRow(1);
        headerRow.font = { bold: true };
        headerRow.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
        headerRow.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FFEDEDED' },
        };

        let idx = 0;
        for (const r of filtered) {
          idx++;
          const d = r.d;
          const items = itemsByDelivery.get(d.id) ?? [];
          const linkedByDocument = new Map(
            (linksByDelivery.get(d.id) ?? []).map((link) => [link.sourceDocumentId, link]),
          );
          type RecipientSource = Pick<
            SrcLink,
            'ownRecipient' | 'contractorName' | 'recipientMolName' | 'ownPurpose' | 'purpose'
          >;
          const recipientFor = (link: RecipientSource | undefined) => {
            const own = d.recipientsPerDocument && link?.ownRecipient;
            const contractorName = own ? link?.contractorName : r.contractorName;
            const molName = own ? link?.recipientMolName : r.recipientMolName;
            return contractorName ?? (molName ? `МОЛ: ${molName}` : '');
          };
          const purposeFor = (link: RecipientSource | undefined) => {
            const value = d.recipientsPerDocument && link?.ownPurpose ? link.purpose : d.purpose;
            return value ? (DELIVERY_PURPOSE_LABELS[value as DeliveryPurpose] ?? value) : '';
          };
          // Сумма документа: Σ qty × price по позициям (то же, что в UI).
          let docSum: number | null = null;
          let docVatSum: number | null = null;
          for (const it of items) {
            const qtyRaw = it.qtyActual ?? it.qtyPlanned;
            const qty = qtyRaw != null && qtyRaw !== '' ? Number(qtyRaw) : null;
            const price = it.price != null && it.price !== '' ? Number(it.price) : null;
            if (qty != null && price != null && Number.isFinite(qty) && Number.isFinite(price)) {
              docSum = (docSum ?? 0) + qty * price;
            }
            if (it.vatSum != null && it.vatSum !== '' && Number.isFinite(Number(it.vatSum))) {
              docVatSum = (docVatSum ?? 0) + Number(it.vatSum);
            }
          }
          const edoSummary = edoSummaries.get(d.id);
          // № УПД с ЭДО — номера УПД из ЭДО и документов скана без пары, как в шапке.
          const edoDocNumber = edoSummary
            ? [
                ...edoSummary.documents.map((doc) => doc.docNumber ?? 'без номера'),
                ...edoSummary.unpairedLinkedDocumentIds.map(
                  (docId) => scanNumberById.get(docId) ?? 'без номера',
                ),
              ].join(', ')
            : null;
          const siteFull =
            r.siteCode && r.siteName ? `${r.siteCode} · ${r.siteName}` : (r.siteName ?? '');
          const docRow = ws.addRow({
            idx,
            displayId: d.displayId,
            status: r.statusLabel,
            vehiclePlate: d.vehiclePlate ?? '',
            arrivedAt: fmtDateTimeRu(d.arrivedAt),
            docNumber: edoDocNumber ?? r.docNumber ?? '',
            supplierName: r.supplierNameResolved ?? '',
            contractorName: r.contractorNameResolved ?? '',
            siteName: siteFull,
            photos: photoCounts.get(d.id) ?? 0,
            // Тот же признак, что у фильтра doc_attention: расхождение ИЛИ
            // подозрение. Одно определение на список, выгрузку и плашку —
            // иначе «отфильтровал и выгрузил» дало бы разные наборы строк.
            docAttention: r.docAttention,
            purpose: purposeFor(undefined),
            dispatcher:
              showDispatcher && d.dispatcherCheckedAt
                ? `${fmtDateTimeRu(d.dispatcherCheckedAt)}${r.dispatcherEmail ? ` · ${r.dispatcherEmail}` : ''}`
                : '',
            dispatcherVerified:
              showDispatcher && d.dispatcherVerifiedAt
                ? `${fmtDateTimeRu(d.dispatcherVerifiedAt)}${r.dispatcherVerifiedEmail ? ` · ${r.dispatcherVerifiedEmail}` : ''}${verifiedStale.get(d.id) ? ' · изменено после проверки' : ''}`
                : '',
            documentRecipient: recipientFor(undefined),
            manual: d.isManual ? 'да' : '',
            nameRaw: '',
            qtyPlanned: null,
            qtyActual: null,
            unit: '',
            price: null,
            vatSum: edoSummary ? edoSummary.list.vat : docVatSum,
            sum: edoSummary ? edoSummary.list.exVat : docSum,
            source: sourceLabel(edoSummary),
          });
          docRow.font = { bold: true };
          docRow.getCell('vatSum').numFmt = MONEY_FMT;
          docRow.getCell('sum').numFmt = MONEY_FMT;
          docRow.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: 'FFF7F7F7' },
          };

          const writeItemRow = (row: {
            idx: number | null;
            nameRaw: string;
            qtyPlanned: number | null;
            qtyActual: number | null;
            unit: string | null;
            price: number | null;
            vatSum: number | null;
            sum: number | null;
            link: RecipientSource | undefined;
            source: string;
          }) => {
            const itemRow = ws.addRow({
              idx: row.idx,
              displayId: null,
              status: '',
              vehiclePlate: '',
              arrivedAt: '',
              docNumber: '',
              supplierName: '',
              contractorName: '',
              siteName: '',
              photos: null,
              nameRaw: row.nameRaw,
              qtyPlanned: row.qtyPlanned,
              qtyActual: row.qtyActual,
              unit: row.unit,
              price: row.price,
              vatSum: row.vatSum,
              sum: row.sum,
              purpose: purposeFor(row.link),
              documentRecipient: recipientFor(row.link),
              source: row.source,
            });
            itemRow.outlineLevel = 1;
            itemRow.getCell('qtyPlanned').numFmt = QTY_FMT;
            itemRow.getCell('qtyActual').numFmt = QTY_FMT;
            itemRow.getCell('price').numFmt = MONEY_FMT;
            itemRow.getCell('vatSum').numFmt = MONEY_FMT;
            itemRow.getCell('sum').numFmt = MONEY_FMT;
          };
          const writeFactRow = (it: (typeof items)[number], source: string) => {
            const qtyP =
              it.qtyPlanned != null && it.qtyPlanned !== '' ? Number(it.qtyPlanned) : null;
            const qtyA = it.qtyActual != null && it.qtyActual !== '' ? Number(it.qtyActual) : null;
            const price = it.price != null && it.price !== '' ? Number(it.price) : null;
            const qtyForRowTotal = qtyA ?? qtyP;
            const rowSum =
              qtyForRowTotal != null &&
              price != null &&
              Number.isFinite(qtyForRowTotal) &&
              Number.isFinite(price)
                ? qtyForRowTotal * price
                : null;
            writeItemRow({
              idx: it.lineNo,
              nameRaw: it.nameRaw,
              qtyPlanned: qtyP,
              qtyActual: qtyA,
              unit: it.unit,
              price,
              vatSum: it.vatSum != null && it.vatSum !== '' ? Number(it.vatSum) : null,
              sum: rowSum,
              link: it.sourceDocumentId ? linkedByDocument.get(it.sourceDocumentId) : undefined,
              source,
            });
          };

          if (!edoSummary) {
            for (const it of items) writeFactRow(it, 'факт');
          } else {
            const freeByMatch = new Map(
              (freeEdoSettings.get(d.id) ?? []).map((edo) => [edo.matchId, edo]),
            );
            const edoLabel = (doc: (typeof edoSummary.documents)[number]) =>
              doc.operator === 'manual'
                ? `УПД вручную № ${doc.docNumber ?? 'без номера'}`
                : `ЭДО (${OPERATOR_LABELS[doc.operator] ?? doc.operator}) № ${doc.docNumber ?? 'без номера'}`;
            for (const line of planExportLines(edoSummary, items, edoLines)) {
              if (line.kind === 'fact') {
                writeFactRow(line.item, line.note ? `факт: ${line.note}` : 'факт');
                continue;
              }
              // Получатель строк УПД — от блока, к которому она привязана, или
              // со строки самой связи (у связи в блоке своих настроек нет).
              const link: RecipientSource | undefined = line.doc.sectionDocumentId
                ? linkedByDocument.get(line.doc.sectionDocumentId)
                : freeByMatch.get(line.doc.matchId);
              if (line.kind === 'edo_missing') {
                writeItemRow({
                  idx: null,
                  nameRaw: `(строки УПД № ${line.doc.docNumber ?? 'без номера'} не прочитаны)`,
                  qtyPlanned: null,
                  qtyActual: null,
                  unit: '',
                  price: null,
                  vatSum: null,
                  sum: null,
                  link,
                  source: `${edoLabel(line.doc)}: ${line.reason}`,
                });
                continue;
              }
              const { item } = line;
              // 0 — в файле нет КолТов: «0» читалось бы как «ничего не поставили».
              const qty = item.qty === 0 ? null : item.qty;
              writeItemRow({
                idx: item.lineNo ?? item.position + 1,
                nameRaw: item.nameRaw,
                qtyPlanned: qty,
                qtyActual: null,
                unit: item.unit ?? '',
                price: item.price,
                vatSum: item.vatSum,
                sum:
                  item.sumExVat ??
                  (qty !== null && item.price !== null
                    ? Math.round(qty * item.price * 100) / 100
                    : null),
                link,
                source: edoLabel(line.doc),
              });
            }
          }
        }
        ws.properties.outlineLevelRow = 1;

        const buf = await wb.xlsx.writeBuffer();
        const today = new Date().toISOString().slice(0, 10);
        const filename = `deliveries-${today}.xlsx`;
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

  // Ручной выбор поставщика из Справочника → Поставщики (suppliers).
  // Сценарий: приёмка оформлена в мобиле без УПД («Создать приёмку»),
  // менеджер на портале хочет указать поставщика напрямую из своего
  // эталонного списка. При привязанной УПД эта ручка отказывает —
  // имя поставщика приходит из УПД (приоритет УПД, обсуждено с
  // пользователем). Бэк по справочнику находит или создаёт служебную
  // запись в counterparties (с тем же ИНН/именем) и пишет её id в
  // deliveries.supplier_id; мобила и старая логика DTO не ломаются.
  //
  // body.supplierDirectoryId = null → снять поставщика (delivery.supplier_id := null).
  app.patch(
    '/api/v1/deliveries/:id/supplier-from-directory',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: z.object({
          supplierDirectoryId: z.string().uuid().nullable(),
        }),
        response: {
          200: DeliverySchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const [d] = await app.db
        .select({
          id: deliveries.id,
          pendingDeletionAt: deliveries.pendingDeletionAt,
          // Объект — для скоупа SSE (см. shouldDeliverSseEvent).
          siteId: deliveries.siteId,
        })
        .from(deliveries)
        .where(eq(deliveries.id, req.params.id))
        .limit(1);
      if (!d) return reply.code(404).send({ error: 'not_found' });
      if (d.pendingDeletionAt !== null) {
        return reply.code(409).send({
          error: 'pending_deletion',
          message: 'Документ помечен на удаление — мутации запрещены',
        });
      }

      // УПД-приоритет: если у приёмки есть привязанная УПД, имя
      // поставщика «официальное» (из counterparty.supplier_id УПД).
      // Ручной выбор тут не имеет смысла — отказываем 409, чтобы UI
      // показал tooltip «Поставщик из УПД».
      const linked = await app.db
        .select({ sd: deliverySources.sourceDocumentId })
        .from(deliverySources)
        .where(eq(deliverySources.deliveryId, d.id))
        .limit(1);
      if (linked.length > 0) {
        return reply.code(409).send({
          error: 'upd_takes_priority',
          message: 'К приёмке привязан документ — поставщик берётся из него',
        });
      }

      // null → снять поставщика (выбор «— очистить —» в UI).
      if (req.body.supplierDirectoryId === null) {
        await app.db
          .update(deliveries)
          .set({ supplierId: null, updatedAt: new Date() })
          .where(eq(deliveries.id, d.id));
        publishEvent(app, {
          type: 'delivery_updated',
          entityId: d.id,
          siteId: d.siteId,
          ts: new Date().toISOString(),
        });
        const dto = await buildDeliveryDto(app, d.id, req.user?.role);
        if (!dto) return reply.code(404).send({ error: 'not_found' });
        return dto;
      }

      // Берём поставщика из справочника, нормализуем ИНН (в suppliers
      // он может быть «грязным» — пробелы, префиксы; см. миграцию 0055).
      const [src] = await app.db
        .select({
          id: suppliers.id,
          inn: suppliers.inn,
          name: suppliers.name,
          aliases: suppliers.aliases,
        })
        .from(suppliers)
        .where(eq(suppliers.id, req.body.supplierDirectoryId))
        .limit(1);
      if (!src) {
        return reply.code(404).send({
          error: 'supplier_not_found',
          message: 'Поставщик из справочника не найден',
        });
      }

      // Строка counterparties с тем же ИНН и, по возможности, с тем же
      // именем — см. supplier-counterparty.ts (приёмка 22204).
      const counterparty = await resolveSupplierCounterparty(app.db, src, req.log);
      if (!counterparty) {
        return reply.code(404).send({
          error: 'counterparty_create_failed',
          message: 'Не удалось создать запись о поставщике',
        });
      }
      // Запись удалили склейкой или откатом импорта справочников, пока её
      // выбирали (поставщик без ИНН, supplier-counterparty.ts).
      if (counterparty.kind === 'directory_gone') {
        return reply.code(404).send({
          error: 'supplier_not_found',
          message: 'Поставщик из справочника не найден',
        });
      }
      // Под ИНН записана другая организация — не подменяем выбор чужим именем
      // (приёмка 25616), а отказываем с тем, что там записано.
      if (counterparty.kind === 'inn_taken') {
        return reply.code(409).send({
          error: 'supplier_inn_taken',
          message: innTakenMessage(counterparty),
        });
      }

      await app.db
        .update(deliveries)
        .set({ supplierId: counterparty.id, updatedAt: new Date() })
        .where(eq(deliveries.id, d.id));

      publishEvent(app, {
        type: 'delivery_updated',
        entityId: d.id,
        siteId: d.siteId,
        ts: new Date().toISOString(),
      });

      const dto = await buildDeliveryDto(app, d.id, req.user?.role);
      if (!dto) return reply.code(404).send({ error: 'not_found' });
      return dto;
    },
  );

  // PATCH флагов приёмки (inTransit/isAssets). Менеджер на портале
  // правит, если инспектор на мобиле ошибочно поставил/не поставил
  // соответствующий чекбокс на 1 этапе.
  //
  // Минимально-инвазивный endpoint: меняет ТОЛЬКО эти два поля и
  // updated_at, ничего больше. Не трогает items/photos/status/supplier
  // и не запускает items wipe-and-reinsert (как делал бы POST /deliveries
  // upsert). Безопасно для приёмок в любом статусе — мобила следующим
  // /sync получит обновлённые флаги через sourceDocuments/deliveries
  // секции, никаких контрактных breaking-изменений.
  app.patch(
    '/api/v1/deliveries/:id/flags',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: z
          .object({
            inTransit: z.boolean().optional(),
            isAssets: z.boolean().optional(),
          })
          .refine((b) => b.inTransit !== undefined || b.isAssets !== undefined, {
            message: 'Минимум одно из полей (inTransit, isAssets) должно быть задано',
          }),
        response: {
          200: DeliverySchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const [d] = await app.db
        .select({
          id: deliveries.id,
          pendingDeletionAt: deliveries.pendingDeletionAt,
          // Объект — для скоупа SSE (см. shouldDeliverSseEvent).
          siteId: deliveries.siteId,
        })
        .from(deliveries)
        .where(eq(deliveries.id, req.params.id))
        .limit(1);
      if (!d) return reply.code(404).send({ error: 'not_found' });
      if (d.pendingDeletionAt !== null) {
        return reply.code(409).send({
          error: 'pending_deletion',
          message: 'Документ помечен на удаление — мутации запрещены',
        });
      }

      const patch: { inTransit?: boolean; isAssets?: boolean; updatedAt: Date } = {
        updatedAt: new Date(),
      };
      if (req.body.inTransit !== undefined) patch.inTransit = req.body.inTransit;
      if (req.body.isAssets !== undefined) patch.isAssets = req.body.isAssets;

      await app.db.update(deliveries).set(patch).where(eq(deliveries.id, d.id));

      publishEvent(app, {
        type: 'delivery_updated',
        entityId: d.id,
        siteId: d.siteId,
        ts: new Date().toISOString(),
      });

      const dto = await buildDeliveryDto(app, d.id, req.user?.role);
      if (!dto) return reply.code(404).send({ error: 'not_found' });
      return dto;
    },
  );

  registerDeliveryEdoRoutes(rawApp);
  registerDeliveryEdoExpenseRoutes(rawApp);
  // Два этапа диспетчера: состояние и ② «Проверено» (① — dispatcher-check выше).
  registerDeliveryDispatcherRoutes(rawApp);
  registerDeliveryRecipientRoutes(rawApp);
  registerDeliveryDocumentRecipientRoutes(rawApp, buildDeliveryDto);
  registerDeliveryGroupRoutes(rawApp, buildDeliveryDtosBatch);

  // Привязка УПД к существующей приёмке (приёмка остаётся в своём статусе,
  // ручные материалы из мобилы НЕ удаляются). Заменяет старый клиентский
  // путь «POST /api/v1/deliveries с items:[]» в KppPage.tsx → linkUpd,
  // который через общую логику updateDelivery делал wipe-and-reinsert
  // delivery_items + downgrade статуса до not_filled — это уничтожало
  // строки, добавленные инспектором на 1/2 этапах в мобиле.
  //
  // Поведение нового endpoint'а:
  //  1) INSERT в delivery_sources (PK защищает от дубля; если УПД уже
  //     привязана — 409 «already_linked»).
  //  2) Подгрузка items УПД (sourceDocumentItems) и существующих items
  //     приёмки. Дедуп строк УПД по нормализованному (nameRaw,unit,qty)
  //     — повторный нажим не задвоит строку, и если инспектор уже руками
  //     внёс ту же позицию, она не задублируется.
  //  3) INSERT только новых строк (с lineNo = max(existing)+1, ...).
  //  4) Bump version + updated_at. Статус, supplier_id, contractor_id,
  //     site_id, comment, photo и пр. — НЕ трогаем (минимальная инвазия).
  //  5) touchSourceDocuments(УПД) + publishEvent('delivery_updated').
  //
  // Всё в одной транзакции — при ошибке откат полный (привязка + items).
  app.get(
    '/api/v1/deliveries/:id/source-link-events',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        response: { 200: DeliverySourceLinkEventsResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const [delivery] = await app.db
        .select({ id: deliveries.id })
        .from(deliveries)
        .where(eq(deliveries.id, req.params.id));
      if (!delivery) return reply.code(404).send({ error: 'not_found' });

      const events = await app.db
        .select({
          id: deliverySourceLinkEvents.id,
          sourceDocumentId: deliverySourceLinkEvents.sourceDocumentId,
          docNumber: sourceDocuments.docNumber,
          action: deliverySourceLinkEvents.action,
          actorUserId: deliverySourceLinkEvents.actorUserId,
          fullName: users.fullName,
          email: users.email,
          createdAt: deliverySourceLinkEvents.createdAt,
        })
        .from(deliverySourceLinkEvents)
        .leftJoin(sourceDocuments, eq(deliverySourceLinkEvents.sourceDocumentId, sourceDocuments.id))
        .leftJoin(users, eq(deliverySourceLinkEvents.actorUserId, users.id))
        .where(eq(deliverySourceLinkEvents.deliveryId, req.params.id))
        .orderBy(desc(deliverySourceLinkEvents.id))
        .limit(100);

      return {
        items: events.map(({ fullName, email, createdAt, ...event }) => ({
          ...event,
          actorName: fullName?.trim() || email,
          createdAt: createdAt.toISOString(),
        })),
      };
    },
  );

  app.post(
    '/api/v1/deliveries/:id/link-source',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: z.object({
          sourceDocumentId: z.string().uuid(),
          // Осознанная вторая приёмка по уже занятой машине (окно
          // подтверждения на портале). Без флага — 409 group_claimed.
          allowSecondOperation: z.boolean().optional(),
        }),
        response: {
          200: DeliverySchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const [d] = await app.db
        .select({
          id: deliveries.id,
          siteId: deliveries.siteId,
          pendingDeletionAt: deliveries.pendingDeletionAt,
        })
        .from(deliveries)
        .where(eq(deliveries.id, req.params.id))
        .limit(1);
      if (!d) return reply.code(404).send({ error: 'not_found' });
      if (d.pendingDeletionAt !== null) {
        return reply.code(409).send({
          error: 'pending_deletion',
          message: 'Документ помечен на удаление — мутации запрещены',
        });
      }
      const [src] = await app.db
        .select({
          id: sourceDocuments.id,
          origin: sourceDocuments.origin,
          legalUploadDisplayId: drSql<
            number | null
          >`(select ld.display_id from deliveries ld where ld.id = ${sourceDocuments.legalUploadDeliveryId})`,
          legalUpload: drSql<boolean>`${sourceDocuments.legalUploadDeliveryId} is not null`,
        })
        .from(sourceDocuments)
        .where(
          and(
            eq(sourceDocuments.id, req.body.sourceDocumentId),
            // Служебная запись пакета (держатель вложений, промежуточный
            // документ сборки логических УПД) снаружи не существует и к
            // приёмке не привязывается.
            eq(sourceDocuments.isTechnical, false),
          ),
        )
        .limit(1);
      if (!src) {
        return reply.code(404).send({
          error: 'source_document_not_found',
          message: 'УПД не найдена',
        });
      }
      // УПД, загруженная диспетчером вместо ЭДО (0165), — юридическая УПД
      // приёмки, а не её документ: позиции не копируются, связь — через «+ ЭДО».
      if (src.legalUpload) {
        return reply.code(409).send({
          error: 'legal_upd',
          message: src.legalUploadDisplayId
            ? `Это УПД, загруженная вместо ЭДО в приёмку № ${src.legalUploadDisplayId}. Привяжите её через «+ ЭДО» → «К другим приёмкам»`
            : 'Это УПД, загруженная вместо ЭДО. Привяжите её через «+ ЭДО»',
        });
      }

      // Маркер «УПД уже привязана» — бросаем внутри транзакции, ловим
      // снаружи и отвечаем 409 без падения сервиса (PK нарушение даёт
      // невнятный 500 без этого хука).
      class AlreadyLinkedError extends Error {}
      class MachineOccupiedError extends Error {
        constructor(readonly occupiedBy: { id: string; displayId: number }) {
          super('machine_occupied');
        }
      }

      try {
        await app.db.transaction(
          async (
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            tx: any,
          ) => {
            // УПД из ЭДО: тот же порядок, что у привязки из окна ЭДО
            // (delivery-edo.ts) — приёмка → ключи тождества → строки, иначе
            // встречные привязки одной УПД ждали бы друг друга. NO KEY UPDATE:
            // с KEY SHARE на приёмку от вставки позиций конкурентами не спорит.
            // Документ машины с портала: замок машины первым действием и
            // проверка «машина уже в другой приёмке» (защищённая область).
            if (src.origin !== 'edo_diadoc') {
              const occupied = await lockAndCheckMachineForLink(tx as Db, {
                documentId: src.id,
                deliveryId: d.id,
                siteId: d.siteId ?? null,
                allowSecondOperation: req.body.allowSecondOperation === true,
                actorUserId: req.user?.id ?? null,
              });
              if (occupied) throw new MachineOccupiedError(occupied.occupiedBy);
            }
            let edoGroup: Awaited<ReturnType<typeof lockEdoDocGroup>> | null = null;
            if (src.origin === 'edo_diadoc') {
              await tx
                .select({ id: deliveries.id })
                .from(deliveries)
                .where(eq(deliveries.id, d.id))
                .for('no key update');
              edoGroup = await lockEdoDocGroup(tx, { sourceIds: [src.id] });
            }
            const [already] = await tx
              .select({ deliveryId: deliverySources.deliveryId })
              .from(deliverySources)
              .where(
                and(
                  eq(deliverySources.deliveryId, d.id),
                  eq(deliverySources.sourceDocumentId, src.id),
                ),
              )
              .limit(1);
            if (already) throw new AlreadyLinkedError();
            const [alreadyEdoMatch] = await tx
              .select({ deliveryId: deliveryEdoMatches.deliveryId })
              .from(deliveryEdoMatches)
              .where(
                and(
                  eq(deliveryEdoMatches.deliveryId, d.id),
                  eq(deliveryEdoMatches.sourceDocumentId, src.id),
                ),
              )
              .limit(1);
            if (alreadyEdoMatch) throw new AlreadyLinkedError();
            // Та же УПД строкой реестра или копией у другого оператора.
            if (edoGroup && (await edoGroupLinks(tx, edoGroup, d)).linkedHere) {
              throw new AlreadyLinkedError();
            }
            // Та же проверка, что и при создании приёмки: блокировка строки
            // документа плюс сверка объекта. Раньше этот маршрут вставлял связь
            // мимо неё — и мог привязать документ соседнего объекта, например
            // уехавший вместе с перенесённой машиной.
            await assertSourcesAvailableForDelivery({ db: tx }, [src.id], d.id, d.siteId);
            const source = { deliveryId: d.id, sourceDocumentId: src.id };
            await tx.insert(deliverySources).values(source);
            await tx.insert(deliverySourceLinkEvents).values({
              ...source,
              action: 'linked',
              actorUserId: req.user?.id ?? null,
            });

            // Существующие items приёмки (ручные + предыдущие из УПД).
            // lineNo нужен, чтобы поставить новые позиции В КОНЕЦ списка.
            const existingItems: {
              nameRaw: string;
              unit: string;
              qtyPlanned: string | null;
              lineNo: number;
              sourceDocumentId: string | null;
              sourceDocumentItemId: string | null;
            }[] = await tx
              .select({
                nameRaw: deliveryItems.nameRaw,
                unit: deliveryItems.unit,
                qtyPlanned: deliveryItems.qtyPlanned,
                lineNo: deliveryItems.lineNo,
                sourceDocumentId: deliveryItems.sourceDocumentId,
                sourceDocumentItemId: deliveryItems.sourceDocumentItemId,
              })
              .from(deliveryItems)
              .where(eq(deliveryItems.deliveryId, d.id));

            // Дедупликация идёт ВНУТРИ документа, а не по всей приёмке.
            //
            // Раньше ключ (nameRaw, unit, qty) сравнивался со всеми позициями
            // сразу, и одинаковая строка из второй УПД молча пропадала —
            // приёмка занижалась ровно на неё. Машина же привозит два разных
            // документа, и в каждом эта позиция своя.
            //
            // Что защита сохраняет: повторный нажим «Привязать» и повторную
            // привязку после отвязки. Основной признак — сохранённое
            // происхождение строки: по нему позиция находится точно, без
            // угадывания. Ключ (name, unit, qty) остаётся запасным — для
            // строк, чей sourceDocumentItemId обнулился переразбором документа.
            const buildKey = (name: string, unit: string, qty: string | null): string =>
              `${name.trim().toLowerCase()}|${unit.trim().toLowerCase()}|${
                qty == null ? '' : Number(qty).toString()
              }`;
            const itemsFromThisDoc = existingItems.filter((i) => i.sourceDocumentId === src.id);
            const existingSourceItemIds = new Set(
              itemsFromThisDoc
                .map((i) => i.sourceDocumentItemId)
                .filter((v): v is string => v !== null),
            );
            const existingKeys = new Set(
              itemsFromThisDoc.map((i) => buildKey(i.nameRaw, i.unit, i.qtyPlanned)),
            );
            const startLineNo =
              existingItems.length === 0 ? 1 : Math.max(...existingItems.map((i) => i.lineNo)) + 1;

            const updRows: (typeof sourceDocumentItems.$inferSelect)[] = await tx
              .select()
              .from(sourceDocumentItems)
              .where(eq(sourceDocumentItems.sourceDocumentId, src.id))
              .orderBy(sourceDocumentItems.lineNo);

            const newRows: (typeof deliveryItems.$inferInsert)[] = [];
            let lineNo = startLineNo;
            for (const r of updRows) {
              if (existingSourceItemIds.has(r.id)) continue;
              if (existingKeys.has(buildKey(r.nameRaw, r.unit, r.qty))) {
                continue;
              }
              newRows.push({
                deliveryId: d.id,
                sourceDocumentId: src.id,
                sourceDocumentItemId: r.id,
                itemKind: 'material' as const,
                materialId: r.materialId,
                assetId: null,
                inventoryNumber: null,
                serialNumber: null,
                nameRaw: r.nameRaw,
                qtyPlanned: r.qty,
                qtyActual: null,
                unit: r.unit,
                comment: null,
                lineNo: lineNo++,
                volumeM3: r.volumeM3,
                massKg: r.massKg,
                price: r.price,
                vatRate: r.vatRate,
                vatSum: r.vatSum,
                volumeConfidence: r.volumeConfidence,
                groupName: r.groupName,
              });
            }
            if (newRows.length > 0) {
              await tx.insert(deliveryItems).values(newRows);
            }

            // Bump version+updated_at. Статус и прочие поля приёмки
            // НЕ ТРОГАЕМ — это критично для confirmed_mol-приёмок:
            // привязка УПД не должна откатить статус обратно к not_filled.
            await tx
              .update(deliveries)
              .set({
                version: drSql`${deliveries.version} + 1`,
                updatedAt: new Date(),
              })
              .where(eq(deliveries.id, d.id));
          },
        );
      } catch (err) {
        if (err instanceof AlreadyLinkedError) {
          return reply.code(409).send({
            error: 'already_linked',
            message: 'УПД уже привязана к этой приёмке',
          });
        }
        if (err instanceof MachineOccupiedError) {
          return reply.code(409).send({
            error: 'group_claimed',
            message: `Эта машина уже в приёмке ${err.occupiedBy.displayId}`,
            details: {
              claimedByOperationId: err.occupiedBy.id,
              claimedByDisplayId: err.occupiedBy.displayId,
            },
          });
        }
        if (err instanceof ForeignSiteSourceDocumentError) {
          return reply.code(409).send({
            error: 'source_document_foreign_site',
            message: 'УПД относится к другому объекту — обновите список документов',
            details: { sourceDocumentIds: err.sourceDocumentIds },
          });
        }
        if (err instanceof TechnicalSourceDocumentError) {
          if (err.missingIds.length > 0) {
            req.log.warn(
              { deliveryId: d.id, missingSourceDocumentIds: err.missingIds },
              'delivery link-source: source document not found (deleted)',
            );
          }
          return reply.code(404).send({
            error: 'source_document_not_found',
            message: 'УПД не найдена',
          });
        }
        throw err;
      }

      // touchSourceDocuments — чтобы Inbox мобилы обновился, и привязанная
      // УПД исчезла из ожидаемых у инспектора. Делаем после транзакции,
      // потому что touch не атомарен с insert (это уже отдельный bump).
      await touchSourceDocuments(app, [src.id]);
      publishEvent(app, {
        type: 'delivery_updated',
        entityId: d.id,
        siteId: d.siteId,
        ts: new Date().toISOString(),
      });

      const dto = await buildDeliveryDto(app, d.id, req.user?.role);
      if (!dto) return reply.code(404).send({ error: 'not_found' });
      return dto;
    },
  );

  // Отвязка документа от приёмки — парное действие к link-source.
  //
  // Понадобилась вместе с правилом «upsert не меняет привязки»: без явной
  // отвязки ошибочную привязку стало бы нечем откатить. Раньше её роль играл
  // upsert с урезанным sourceDocumentIds, и он же был дырой — планшет стирал
  // привязки менеджера.
  //
  // По умолчанию позиции НЕ удаляются и происхождение НЕ обнуляется: строка
  // могла быть уже проверена и исправлена инспектором, а знание «откуда она
  // взялась» — данные, а не следствие связи. В интерфейсе такая группа
  // показывается как «отвязан УПД № …», а повторная привязка находит свои
  // строки по сохранённому sourceDocumentItemId и не задваивает их.
  //
  // С deleteItems удаляются ВСЕ строки блока документа — и добавленные в него
  // вручную: у них тот же source_document_id, а отличить их по пустому
  // source_document_item_id нельзя (он обнуляется и переразбором). Без флага
  // поведение прежнее: старый бандл портала держит строки в форме и вернул бы
  // удалённые сервером следующим «Сохранить».
  //
  // Удаление требует baseVersion — версию, с которой форма взяла строки.
  // Счётчик в окне подтверждения посчитан по ней, и без сверки удалились бы и
  // строки, появившиеся позже (сохранение планшета, другая вкладка).
  app.post(
    '/api/v1/deliveries/:id/unlink-source',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: UnlinkSourceBodySchema,
        response: {
          200: DeliverySchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const [d] = await app.db
        // siteId — для скоупа SSE (см. shouldDeliverSseEvent).
        .select({
          id: deliveries.id,
          pendingDeletionAt: deliveries.pendingDeletionAt,
          siteId: deliveries.siteId,
        })
        .from(deliveries)
        .where(eq(deliveries.id, req.params.id))
        .limit(1);
      if (!d) return reply.code(404).send({ error: 'not_found' });
      if (d.pendingDeletionAt !== null) {
        return reply.code(409).send({
          error: 'pending_deletion',
          message: 'Документ помечен на удаление — мутации запрещены',
        });
      }

      const { sourceDocumentId, deleteItems, baseVersion } = req.body;
      const removed = await app.db.transaction(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        async (tx: any): Promise<'ok' | 'not_linked' | 'pending_deletion' | 'conflict'> => {
          // Сначала строка приёмки, потом связь и позиции — тот же порядок, что
          // у upsert (UPDATE deliveries → DELETE delivery_items) и у привязки
          // УПД из ЭДО к блоку (delivery-edo.ts). Встречный порядок дал бы
          // взаимную блокировку.
          const [locked] = await tx
            .select({
              pendingDeletionAt: deliveries.pendingDeletionAt,
              version: deliveries.version,
            })
            .from(deliveries)
            .where(eq(deliveries.id, d.id))
            .for('update');
          if (!locked) return 'not_linked';
          if (locked.pendingDeletionAt !== null) return 'pending_deletion';
          if (deleteItems && locked.version !== baseVersion) return 'conflict';

          // Договор 1С этого документа (режим «разные получатели») снимаем
          // явно, с записью в журнал, до удаления связи: составной FK удалил
          // бы его каскадом молча. Если связи нет, удалять нечего.
          await dropDocumentContract(tx, d.id, sourceDocumentId, req.user?.id ?? null);

          const deleted = await tx
            .delete(deliverySources)
            .where(
              and(
                eq(deliverySources.deliveryId, d.id),
                eq(deliverySources.sourceDocumentId, sourceDocumentId),
              ),
            )
            .returning({ sourceDocumentId: deliverySources.sourceDocumentId });
          if (deleted.length === 0) return 'not_linked';
          await tx.insert(deliverySourceLinkEvents).values({
            deliveryId: d.id,
            sourceDocumentId,
            action: 'unlinked',
            actorUserId: req.user?.id ?? null,
          });

          // Только после того, как связь действительно снята: строки документа,
          // отвязанного раньше без удаления, этот вызов не трогает.
          if (deleteItems) {
            await tx
              .delete(deliveryItems)
              .where(
                and(
                  eq(deliveryItems.deliveryId, d.id),
                  eq(deliveryItems.sourceDocumentId, sourceDocumentId),
                ),
              );
          }

          // УПД из ЭДО, привязанная к блоку этого документа, остаётся при
          // приёмке: без блока её чип переезжает в шапку, а не пропадает.
          await tx
            .update(deliveryEdoMatches)
            .set({ sectionDocumentId: null })
            .where(
              and(
                eq(deliveryEdoMatches.deliveryId, d.id),
                eq(deliveryEdoMatches.sectionDocumentId, sourceDocumentId),
              ),
            );

          await tx
            .update(deliveries)
            .set({ version: drSql`${deliveries.version} + 1`, updatedAt: new Date() })
            .where(eq(deliveries.id, d.id));
          return 'ok';
        },
      );

      if (removed === 'conflict') {
        return reply.code(409).send({
          error: 'conflict',
          message: 'Приёмку изменили на другом устройстве. Откройте карточку заново',
        });
      }
      if (removed === 'pending_deletion') {
        return reply.code(409).send({
          error: 'pending_deletion',
          message: 'Документ помечен на удаление — мутации запрещены',
        });
      }
      if (removed === 'not_linked') {
        return reply.code(404).send({
          error: 'not_linked',
          message: 'Этот документ не привязан к приёмке',
        });
      }

      // Документ снова свободен — мобильный Inbox должен его увидеть.
      await touchSourceDocuments(app, [sourceDocumentId]);
      publishEvent(app, {
        type: 'delivery_updated',
        entityId: d.id,
        siteId: d.siteId,
        ts: new Date().toISOString(),
      });

      const dto = await buildDeliveryDto(app, d.id, req.user?.role);
      if (!dto) return reply.code(404).send({ error: 'not_found' });
      return dto;
    },
  );
}

/**
 * Режим восстановления единицы измерения ДЛЯ ЭТОГО ЗАПРОСА.
 *
 * Правило включается там и только там, где единица заведомо потеряна клиентом:
 * планшет на финализации 2 Этапа собирает позиции без неё, и в запрос уезжает
 * «шт». Портал единицу показывает и даёт выбрать руками (UnitSelect в
 * KppPage), поэтому его «шт» — осознанный ввод менеджера, и подменять его
 * нельзя. Статус `confirmed_mol` отсекает всё, кроме самой финализации.
 */
function unitModeFor(
  req: { headers: Record<string, unknown> },
  statusCode: string,
): 'off' | 'shadow' | 'on' {
  if (!isMobileClient(req as Parameters<typeof isMobileClient>[0])) return 'off';
  if (statusCode !== 'confirmed_mol') return 'off';
  return loadEnv().UNIT_FROM_DOCUMENT;
}

/**
 * Проверяет ссылку строки приёмки на строку исходного документа.
 *
 * В схеме `source_document_id` и `source_document_item_id` — два независимых
 * внешних ключа. Поэтому существование обоих UUID ещё не означает, что строка
 * действительно принадлежит указанному документу. Старый/офлайн-клиент также
 * может прислать id строки, которую переразбор документа уже заменил.
 *
 * Валидные строки берём под KEY SHARE до конца текущей транзакции: конкурентный
 * переразбор либо завершится раньше и мы увидим новые данные, либо подождёт
 * вставку приёмки. Так между SELECT и INSERT не появляется окно для 23503.
 * Недействительный item-id отбрасываем, но сохраняем document-id — происхождение
 * документа по-прежнему известно и не должно теряться из-за устаревшей ссылки.
 */
async function validateSourceDocumentItemOrigins(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: any,
  origins: readonly ItemOrigin[],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  log: any,
  deliveryId: string,
): Promise<ItemOrigin[]> {
  const itemIds = [
    ...new Set(
      origins
        .map((origin) => origin.sourceDocumentItemId)
        .filter((id): id is string => id !== null),
    ),
  ];
  if (itemIds.length === 0) return [...origins];

  const rows = await tx
    .select({
      id: sourceDocumentItems.id,
      sourceDocumentId: sourceDocumentItems.sourceDocumentId,
    })
    .from(sourceDocumentItems)
    .where(inArray(sourceDocumentItems.id, itemIds))
    .for('key share');
  const ownerByItemId = new Map(
    rows.map((row: { id: string; sourceDocumentId: string }) => [row.id, row.sourceDocumentId]),
  );

  const rejected: { sourceDocumentId: string | null; sourceDocumentItemId: string }[] = [];
  const validated = origins.map((origin) => {
    const itemId = origin.sourceDocumentItemId;
    if (itemId === null) return origin;
    const ownerId = ownerByItemId.get(itemId);
    if (origin.sourceDocumentId !== null && ownerId === origin.sourceDocumentId) return origin;
    rejected.push({
      sourceDocumentId: origin.sourceDocumentId,
      sourceDocumentItemId: itemId,
    });
    return { ...origin, sourceDocumentItemId: null };
  });

  if (rejected.length > 0) {
    log.warn(
      { deliveryId, rejected },
      'invalid source document item references dropped from delivery upsert',
    );
  }
  return validated;
}

/** Кто меняет приёмку: факт с планшета перемещение не отклоняет (dependents.ts). */
const operationCtx = (req: FastifyRequest) => ({
  source: isMobileClient(req) ? ('tablet' as const) : ('portal' as const),
  actorUserId: req.user?.id ?? null,
});

async function createDelivery(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app: any,
  input: z.infer<typeof DeliveryUpsertSchema>,
  statusId: string,
  inspectorId: string | null,
  /**
   * Сессия, из которой пришёл запрос = устройство, заведшее запись.
   * Проставляется ТОЛЬКО здесь: updateDelivery поле не трогает, иначе
   * потерялось бы, каким планшетом запись создана. null — для путей, где
   * сессии нет (парная transfer-приёмка, серверные сценарии).
   */
  createdBySessionId: string | null = null,
  /**
   * Режим восстановления единицы измерения из документа — см. одноимённый
   * параметр updateDelivery и domain/operations/item-units.ts.
   */
  unitMode: 'off' | 'shadow' | 'on' = 'off',
  /**
   * Сопоставлять строки без происхождения с позициями привязанных документов по
   * названию (domain/operations/item-origin.ts, matchItemsToDocumentsByName).
   * Только для запросов планшета — см. одноимённый параметр updateDelivery.
   */
  nameOnlyFallback = false,
  /**
   * Протокол «одна машина — одна приёмка» (domain/groups/machine-claim.ts):
   * возможности клиента и кто он. Не передан — прежний путь без проверок
   * (парная transfer-приёмка, серверные сценарии).
   */
  claimCtx: MachineClaimContext | null = null,
) {
  // «Ручной внос» на мобиле: инспектор создаёт приёмку сразу со статусом
  // confirmed_mol (без выбора УПД, минуя 1-2 этап). В этом случае
  // инспектор = подтверждающий МОЛ, заполняем confirmedByMol* при INSERT,
  // чтобы веб-портал показал «Подтверждено МОЛ (<инспектор>)» сразу.
  // Без этого fix'а status='confirmed_mol' создавался без автора, и в
  // карточке отображался прочерк. Существующий flow (create 'filled' →
  // update 'confirmed_mol') не затронут — там isFirstConfirm в updateDelivery
  // уже выставляет эти поля.
  const isDirectConfirm = input.statusCode === 'confirmed_mol';
  // «Ручной внос» — только при создании, потом не меняется (domain/operations/manual-entry.ts).
  // Явный isManual портала у недопустимой записи — отказ до транзакции.
  const manual = decideManualOnCreate('delivery', input);
  if (!manual.ok) throw new InvalidManualEntryError(manual.message);
  const now = new Date();
  // Время подтверждения — с планшета (момент нажатия «Завершить»), а не время
  // приёма мутации: при офлайне они расходятся на часы. Старые сборки поля не
  // шлют — для них resolveConfirmedAt вернёт `now`, как было раньше.
  const confirmedAtCandidate = isDirectConfirm
    ? resolveConfirmedAt({
        raw: input.confirmedByMolAt,
        lowerBound: input.arrivedAt,
        now,
        log: app.log,
        entity: 'delivery',
        id: input.id,
      })
    : null;
  // Атомарность: шапка + позиции + источники + touch УПД пишутся в ОДНОЙ
  // транзакции. Раньше это были отдельные insert'ы — сбой на середине
  // (constraint/обрыв) оставлял «приёмку без позиций» или 500, что на
  // мобильном выливалось в исчерпание retry и потерю мутации. Теперь —
  // либо всё, либо ничего. Контракт ответа не меняется.
  return await app.db.transaction(async (tx: typeof app.db) => {
    // Замок машины и проверки занятости — ПЕРВЫМ действием транзакции, до
    // шапки и до блокировок позиций (assertSourcesAvailableForDelivery ниже):
    // порядок «машина → документы → позиции» общий для всех путей.
    const machineClaim =
      claimCtx && input.sourceDocumentIds.length
        ? await prepareMachineClaim(tx, {
            // Без id (портал создаёт новую) — своей операции ещё нет: чужой
            // считается любая живая приёмка машины.
            operationId: input.id ?? '00000000-0000-0000-0000-000000000000',
            documentIds: input.sourceDocumentIds,
            siteId: input.siteId ?? null,
            clientGroupId: input.groupId ?? null,
            clientGroupRevision: input.groupRevision ?? null,
            ctx: claimCtx,
          })
        : null;
    // Приёмка по заявке на перемещение (0172): заявка блокируется до шапки; по
    // заявке уже есть основная приёмка — это повторное оформление для сверки.
    const transferLink = await linkForCreate(
      tx,
      'delivery',
      input.transferId,
      input.siteId,
      claimCtx?.actorUserId ?? inspectorId,
      nameOnlyFallback ? 'tablet' : 'portal',
    );
    const recipient = (transferLink && (await deliveryForcedRecipient(tx, transferLink.transfer))) ?? {
      contractorId: input.contractorId ?? null,
      recipientMolId: input.recipientMolId ?? null,
    };
    // Получатель — МОЛ → «Свои силы»; подрядчик — вид пары подрядчик × объект
    // из справочника «Объекты и вид» (domain/operations/delivery-purpose.ts).
    const initialPurpose = await purposeOnInsert(
      tx,
      recipient,
      input.siteId ?? null,
      input.purpose,
    );
    const [created] = await tx
      .insert(deliveries)
      .values({
        id: input.id,
        statusId,
        siteId: input.siteId,
        supplierId: input.supplierId ?? null,
        ...recipient,
        purpose: initialPurpose.purpose,
        purposeFromDirectory: initialPurpose.fromDirectory,
        vehiclePlate: input.vehiclePlate ?? null,
        driverName: input.driverName ?? null,
        arrivedAt: input.arrivedAt ? new Date(input.arrivedAt) : null,
        inspectorId,
        comment: input.comment ?? null,
        inTransit: input.inTransit ?? false,
        isAssets: input.isAssets ?? false,
        isManual: manual.isManual,
        ...(isDirectConfirm && {
          confirmedByMolUserId: inspectorId,
          confirmedByMolAt: confirmedAtCandidate,
        }),
        createdBySessionId,
        ...(transferLink && {
          transferId: transferLink.transferId,
          transferDuplicate: transferLink.duplicate,
        }),
        version: 1,
      })
      .returning();
    if (!created) throw new Error('Failed to insert delivery');
    // Занятие машины — сразу после шапки: claim ссылается на приёмку внешним
    // ключом. Конфликт откатывает всю транзакцию — второй приёмки не будет.
    if (machineClaim) {
      await commitMachineClaim(tx, {
        headId: machineClaim.headId,
        deliveryId: created.id,
        actorUserId: claimCtx?.actorUserId ?? null,
        groupRevision: machineClaim.groupRevision,
      });
    }

    // Порядок блокировок «документ → позиции» — общий для всех путей, которые
    // трогают и документ, и его позиции: переразбор воркера (UPDATE документа,
    // затем DELETE позиций), пакет накладных, правка позиций на портале,
    // удаление документа, link-source. Поэтому документы берём ПЕРВЫМИ, до
    // KEY SHARE на позициях (validateSourceDocumentItemOrigins, сопоставление по
    // названию, внешний ключ при вставке строк). Раньше было наоборот, и
    // создание, державшее позиции, ждало документ, который держал переразбор,
    // ждавший позиции, — взаимная блокировка (40P01).
    if (input.sourceDocumentIds.length) {
      await assertSourcesAvailableForDelivery(
        { db: tx },
        input.sourceDocumentIds,
        created.id,
        input.siteId,
      );
    }
    if (input.items.length) {
      // При СОЗДАНИИ приёмки происхождение берётся из запроса: строк в БД ещё
      // нет, переносить нечего. Ограничение то же, что и дальше по жизни
      // приёмки, — документ должен быть в её наборе связей.
      const linkedOnCreate = new Set(input.sourceDocumentIds);
      // Происхождение считаем ОДИН раз и переиспользуем: по нему же решается,
      // восстанавливать ли единицу измерения. Приёмка, оба этапа которой прошли
      // офлайн, впервые приезжает сюда уже как confirmed_mol — очередь мутаций
      // на планшете схлопывает upsert'ы в последний, — поэтому ветка создания
      // обязана уметь то же, что и updateDelivery.
      const requestedOrigins = input.items.map((i) =>
        i.sourceDocumentId && linkedOnCreate.has(i.sourceDocumentId)
          ? {
              sourceDocumentId: i.sourceDocumentId,
              sourceDocumentItemId: i.sourceDocumentItemId ?? null,
            }
          : { sourceDocumentId: null, sourceDocumentItemId: null },
      );
      const validatedOrigins = await validateSourceDocumentItemOrigins(
        tx,
        requestedOrigins,
        app.log,
        created.id,
      );
      // Планшет, у которого оба этапа ушли одним запросом из черновика 2 Этапа,
      // присылает строки документа без ссылки на него — наследовать при
      // создании не от чего. Сопоставляем с позициями привязанных документов по
      // названию, строго однозначно (см. matchItemsToDocumentsByName).
      let originsOnCreate: ItemOrigin[] = validatedOrigins;
      if (
        nameOnlyFallback &&
        linkedOnCreate.size > 0 &&
        hasNameMatchCandidates({ incoming: input.items, origins: validatedOrigins })
      ) {
        // KEY SHARE после блокировки документов — тот же порядок, что выше.
        const documentItems = (await tx
          .select({
            id: sourceDocumentItems.id,
            sourceDocumentId: sourceDocumentItems.sourceDocumentId,
            nameRaw: sourceDocumentItems.nameRaw,
          })
          .from(sourceDocumentItems)
          .where(inArray(sourceDocumentItems.sourceDocumentId, [...linkedOnCreate]))
          .for('key share')) as DocumentItemForMatch[];
        const byName = matchItemsToDocumentsByName({
          incoming: input.items,
          origins: validatedOrigins,
          documentItems,
        });
        originsOnCreate = byName.origins;
        if (byName.matched) {
          app.log.info(
            { deliveryId: created.id, path: 'create', matched: byName.matched },
            'item origin matched by name',
          );
        }
        if (byName.ambiguous) {
          app.log.info(
            { deliveryId: created.id, path: 'create', ambiguous: byName.ambiguous },
            'item origin name ambiguous',
          );
        }
      }
      const unitDecisions = await decideUnitsFromDocument({
        mode: unitMode,
        incoming: input.items.map((i) => ({ unit: i.unit })),
        origins: originsOnCreate,
        linkedDocumentIds: [...linkedOnCreate],
        loadDocumentItems: async (ids) =>
          (await tx
            .select({
              id: sourceDocumentItems.id,
              sourceDocumentId: sourceDocumentItems.sourceDocumentId,
              unit: sourceDocumentItems.unit,
            })
            .from(sourceDocumentItems)
            .where(inArray(sourceDocumentItems.id, [...ids]))) as DocumentItemUnit[],
      });
      if (unitDecisions.length) {
        app.log.info(
          { deliveryId: created.id, mode: unitMode, restored: unitDecisions.length },
          'unit restored from document',
        );
      }
      const unitByIndex =
        unitMode === 'on' ? new Map(unitDecisions.map((d) => [d.index, d.unit])) : new Map();
      const transferOverrides = transferLink
        ? overridesForCreate(
            transferLink,
            input.items.map((i) => ({
              transferItemId: i.transferItemId ?? null,
              nameRaw: i.nameRaw,
              unit: i.unit,
              lineNo: i.lineNo,
              itemKind: i.itemKind,
              materialId: i.materialId ?? null,
              qtyPlanned: i.qtyPlanned ?? null,
            })),
          )
        : null;
      await tx.insert(deliveryItems).values(
        input.items.map((i, idx) => ({
          deliveryId: created.id,
          sourceDocumentId: originsOnCreate[idx]?.sourceDocumentId ?? null,
          sourceDocumentItemId: originsOnCreate[idx]?.sourceDocumentItemId ?? null,
          itemKind: i.itemKind,
          materialId: i.itemKind === 'asset' ? null : (i.materialId ?? null),
          assetId: i.itemKind === 'asset' ? (i.assetId ?? null) : null,
          inventoryNumber: i.inventoryNumber ?? null,
          serialNumber: i.serialNumber ?? null,
          nameRaw: i.nameRaw,
          qtyPlanned: i.qtyPlanned ?? null,
          qtyActual: i.qtyActual ?? null,
          unit: unitByIndex.get(idx) ?? i.unit,
          comment: i.comment ?? null,
          lineNo: i.lineNo,
          volumeM3: i.volumeM3 ?? null,
          massKg: i.massKg ?? null,
          price: i.price ?? null,
          vatRate: i.vatRate ?? null,
          vatSum: i.vatSum ?? null,
          volumeConfidence: i.volumeConfidence ?? null,
          groupName: i.groupName ?? null,
          // Поля, которыми владеет строка заявки (вид, ОС, связь).
          ...(transferOverrides?.[idx] ?? {}),
        })),
      );
    }
    if (input.sourceDocumentIds.length) {
      try {
        const sources = input.sourceDocumentIds.map((sourceDocumentId) => ({
          deliveryId: created.id,
          sourceDocumentId,
        }));
        await tx.insert(deliverySources).values(sources);
        await tx.insert(deliverySourceLinkEvents).values(
          sources.map((source) => ({ ...source, action: 'linked', actorUserId: inspectorId })),
        );
      } catch (err) {
        if (isSourceDocumentUniqueViolation(err)) {
          throw new SourceAlreadyLinkedError(input.sourceDocumentIds);
        }
        throw err;
      }
      // Бамп updated_at для привязанных УПД, чтобы они попали в дельту
      // /sync и инспектор увидел изменение видимости без logout/login.
      // См. domain/sourceDocuments/touch.ts.
      await touchSourceDocuments({ db: tx }, input.sourceDocumentIds);
    }
    if (transferLink) {
      await afterOperationWrite(
        tx,
        transferLink.transferId,
        { kind: 'delivery', id: created.id },
        { actorUserId: inspectorId, source: claimCtx?.mobile ? 'tablet' : 'portal' },
      );
    }
    return created;
  });
}

async function updateDelivery(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app: any,
  existing: typeof deliveries.$inferSelect,
  input: z.infer<typeof DeliveryUpsertSchema>,
  statusId: string,
  userId: string | null,
  /**
   * Объект, которому запись обязана принадлежать в момент UPDATE. Не null
   * только для inspector_kpp: `existing` читается вне транзакции, и без этого
   * условия менеджер мог успеть перенести приёмку между проверкой и апдейтом.
   * Ноль задетых строк → [ForeignSiteError] и откат транзакции.
   */
  expectedSiteId: string | null = null,
  /**
   * Режим восстановления единицы измерения из документа. Вычисляется в
   * маршруте: правило применимо только к запросам планшета на confirmed_mol
   * (см. domain/operations/item-units.ts и UNIT_FROM_DOCUMENT в env).
   */
  unitMode: 'off' | 'shadow' | 'on' = 'off',
  /**
   * Шаг 2б сопоставления происхождения — по одному названию
   * (domain/operations/item-origin.ts). Только для запросов планшета: он
   * присылает строки, которые не узнаются по id, без происхождения и с «шт»
   * вместо единицы документа, и прежние ключи на них промахиваются. Портал шлёт
   * серверные id и происхождение — для него поведение прежнее.
   */
  nameOnlyFallback = false,
) {
  const id = existing.id;
  // Защита от downgrade жизненного статуса. См. status-guard.ts:
  //   confirmed_mol — защищён от ВСЕГО ниже (исторический guard).
  //   filled        — защищён от not_filled (новый guard: мобильный
  //                   Stage 2 фильтрует только filled, downgrade
  //                   из веб-портала уносил приёмку с мобильного
  //                   2 этапа, инспектор её больше не видел).
  // Апгрейды (not_filled → filled → confirmed_mol) разрешены.
  const existingCode = await getStatusCodeById(app, existing.statusId);
  const effectiveStatusId = isDeliveryDowngrade(existingCode ?? '', input.statusCode)
    ? existing.statusId
    : statusId;
  // Наблюдаемость: status-guard молча оставляет прежний статус. Контракт
  // ответа НЕ меняем (старый клиент не ждёт новой ошибки), но логируем факт —
  // чтобы рассинхрон «клиент думает confirmed_mol, на сервере filled» был
  // виден в логах. См. status-guard.ts.
  if (effectiveStatusId !== statusId) {
    app.log?.warn?.(
      {
        entity: 'delivery',
        id,
        existingStatus: existingCode,
        requestedStatus: input.statusCode,
        effectiveStatus: existingCode,
      },
      'status-guard: prevented delivery status downgrade',
    );
  }
  // Первичная фиксация аудита подтверждения. Идемпотентность обеспечивает
  // COALESCE в самом UPDATE (см. ниже), а не проверка по `existing`: тот
  // прочитан ДО транзакции, и два параллельных запроса оба сочли бы себя
  // первыми. Время берём с планшета — это момент, когда инспектор нажал
  // «Завершить», а не когда мутация доехала до сервера (см. confirmed-at.ts).
  const wantsConfirm = input.statusCode === 'confirmed_mol';
  const confirmedAtCandidate = wantsConfirm
    ? resolveConfirmedAt({
        raw: input.confirmedByMolAt,
        lowerBound: input.arrivedAt ?? existing.arrivedAt,
        log: app.log,
        entity: 'delivery',
        id,
      })
    : null;
  // В raw-SQL шаблон уходит ISO-строка с явным приведением: postgres.js не
  // умеет биндить объект Date внутри sql`` и падает на Bind.
  const confirmedAtIso = confirmedAtCandidate?.toISOString() ?? null;

  // Позиции берутся из запроса как есть. Ветки «клиент прислал только
  // sourceDocumentIds — сервер сам подтянет позиции из УПД» здесь больше нет:
  // привязка документа к существующей приёмке стала явным действием
  // (POST /:id/link-source), и позиции подтягивает оно же, в одной транзакции
  // со связью. Оставить её тут значило бы создать позиции без связи.
  //
  // clientId держим отдельно от полей строки: он нужен только для переноса
  // происхождения и в БД не пишется (id генерирует Postgres).
  const itemsForInsert = input.items.map((i) => ({
    clientId: i.id ?? null,
    sourceDocumentId: i.sourceDocumentId ?? null,
    sourceDocumentItemId: i.sourceDocumentItemId ?? null,
    itemKind: i.itemKind,
    materialId: i.itemKind === 'asset' ? null : (i.materialId ?? null),
    assetId: i.itemKind === 'asset' ? (i.assetId ?? null) : null,
    inventoryNumber: i.inventoryNumber ?? null,
    serialNumber: i.serialNumber ?? null,
    nameRaw: i.nameRaw,
    qtyPlanned: i.qtyPlanned ?? null,
    qtyActual: i.qtyActual ?? null,
    unit: i.unit,
    comment: i.comment ?? null,
    lineNo: i.lineNo,
    volumeM3: i.volumeM3 ?? null,
    massKg: i.massKg ?? null,
    price: i.price ?? null,
    vatRate: i.vatRate ?? null,
    vatSum: i.vatSum ?? null,
    volumeConfidence: i.volumeConfidence ?? null,
    groupName: i.groupName ?? null,
  }));

  // Атомарность update: статус/шапка + позиции + источники + touch УПД —
  // одна транзакция (см. createDelivery). Раньше delete items проходил, а
  // insert падал → приёмка теряла все позиции.
  return await app.db.transaction(async (tx: typeof app.db) => {
    // Приёмка по заявке на перемещение (0172): заявка — первой блокировкой, порядок
    // «заявка → операция» общий с командами портала.
    const transferRow = existing.transferId ? await lockTransferRow(tx, existing.transferId) : null;
    if (transferRow) assertTrip(transferRow);
    const transferRecipient = transferRow ? await deliveryForcedRecipient(tx, transferRow) : null;
    const dependents = transferRow ? await watchDependents(tx, transferRow) : null;
    // keepRecipient — получателя в форме портала не правили (он сохраняется
    // отдельным PATCH): колонки получателя не пишем вовсе, иначе устаревшая
    // форма вернула бы прежнее значение. Планшет флаг не шлёт.
    // У приёмки по заявке получатель — из заявки: планшет шлёт того, кто в УПД, или
    // никого. По заявке не определён — пустое поле клиента прежнего не стирает.
    const nextRecipient: RecipientWrite = transferRecipient
      ? transferRecipient
      : input.keepRecipient === true ||
          (transferRow && !input.contractorId && !input.recipientMolId)
        ? 'keep'
        : {
            contractorId: input.contractorId ?? null,
            recipientMolId: input.recipientMolId ?? null,
          };
    // Первым оператором — блокировка строки и признак по её получателю: правка
    // признака (PATCH /:id/purpose) берёт ту же блокировку и не впишет «Свои
    // силы» подрядчику между чтением и записью. Нет строки — UPDATE ниже
    // вернёт ноль строк и разберёт причину сам.
    // Объект и подтверждение — для событий справочника «Объекты и вид»: признак
    // подставляется только при фактической смене пары или первом подтверждении.
    const reconciled = await lockPurposeForRecipientWrite(tx, id, nextRecipient, input.purpose, {
      nextSiteId: input.siteId,
      wantsConfirm,
    });
    const updatedRows = await tx
      .update(deliveries)
      .set({
        statusId: effectiveStatusId,
        siteId: input.siteId,
        supplierId: input.supplierId ?? null,
        ...(nextRecipient !== 'keep' && nextRecipient),
        ...(reconciled && {
          purpose: reconciled.purpose,
          purposeFromDirectory: reconciled.fromDirectory,
        }),
        vehiclePlate: input.vehiclePlate ?? null,
        driverName: input.driverName ?? null,
        arrivedAt: input.arrivedAt ? new Date(input.arrivedAt) : null,
        comment: input.comment ?? null,
        inTransit: input.inTransit ?? false,
        isAssets: input.isAssets ?? false,
        // COALESCE, а не условная запись: первое подтверждение побеждает даже при
        // повторной или параллельной мутации — SQL смотрит на актуальную строку,
        // а не на прочитанный до транзакции снимок.
        ...(wantsConfirm && {
          confirmedByMolUserId: drSql`COALESCE(${deliveries.confirmedByMolUserId}, ${userId}::uuid)`,
          confirmedByMolAt: drSql`COALESCE(${deliveries.confirmedByMolAt}, ${confirmedAtIso}::timestamptz)`,
        }),
        version: drSql`${deliveries.version} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(deliveries.id, id),
          expectedSiteId ? eq(deliveries.siteId, expectedSiteId) : undefined,
          // Версия сверяется и здесь, а не только в маршруте: там `existing`
          // прочитан вне транзакции, и конкурент мог зафиксироваться между
          // проверкой и этим UPDATE (см. domain/operations/version-conflict.ts).
          input.baseVersion !== undefined ? eq(deliveries.version, input.baseVersion) : undefined,
        ),
      )
      .returning({ id: deliveries.id });
    if (updatedRows.length === 0) {
      // Ноль строк — либо сменилась версия, либо объект записи. Различаем
      // перечиткой в той же транзакции: в READ COMMITTED она видит то, что
      // зафиксировал конкурент.
      const [current] = await tx
        .select({ version: deliveries.version })
        .from(deliveries)
        .where(eq(deliveries.id, id))
        .limit(1);
      if (current && input.baseVersion !== undefined && current.version !== input.baseVersion) {
        throw new VersionConflictError(current.version, id);
      }
      // Объект записи изменился после чтения existing — маршрут отдаст 403
      // foreign_site (см. domain/operations/foreign-site.ts).
      throw new ForeignSiteError();
    }
    // След смены получателя через upsert: аудита получателя в базе нет, а
    // жалобы «получатель исчез» без него не разобрать (18.11.2026). При
    // keepRecipient получатель не меняется — писать нечего.
    if (
      reconciled &&
      nextRecipient !== 'keep' &&
      (reconciled.previous.contractorId !== reconciled.recipient.contractorId ||
        reconciled.previous.recipientMolId !== reconciled.recipient.recipientMolId)
    ) {
      app.log.info(
        {
          deliveryId: id,
          userId,
          // Флаг сопоставления по названию включается ровно для запросов
          // планшета (isMobileClient у единственного вызова).
          client: nameOnlyFallback ? 'tablet' : 'web',
          from: reconciled.previous,
          to: reconciled.recipient,
        },
        'delivery_recipient_upsert_change',
      );
    }
    // Группа приёмок держит один объект: перенос на другой объект выводит
    // приёмку из группы (группа из двух распускается). Тихо — ответ и коды
    // upsert прежние, планшет ничего не замечает. Строка приёмки уже
    // заблокирована выше, порядок «приёмка → группа» общий для всех путей.
    await detachDeliveries(tx, [id], { onlyIfSiteNot: input.siteId });

    // Происхождение позиций переносится ЯВНО: строки удаляются и вставляются
    // заново, а `source_document_id` — данные, которых в запросе может не быть
    // (старый планшет о поле не знает) и которым в запросе нельзя доверять
    // (клиент не должен переписывать происхождение существующей строки).
    // Поэтому снимок делается ДО delete, а решение принимает resolveItemOrigins.
    const previousItems = await tx
      .select({
        id: deliveryItems.id,
        nameRaw: deliveryItems.nameRaw,
        unit: deliveryItems.unit,
        lineNo: deliveryItems.lineNo,
        sourceDocumentId: deliveryItems.sourceDocumentId,
        sourceDocumentItemId: deliveryItems.sourceDocumentItemId,
      })
      .from(deliveryItems)
      .where(eq(deliveryItems.deliveryId, id));

    // Связи существующей приёмки — авторитетны, и они же ограничивают, из каких
    // документов позиция вообще может приехать.
    const linkedSources: { sourceDocumentId: string }[] = await tx
      .select({ sourceDocumentId: deliverySources.sourceDocumentId })
      .from(deliverySources)
      .where(eq(deliverySources.deliveryId, id));
    const linkedDocumentIds = linkedSources.map((s) => s.sourceDocumentId);

    // Порядок блокировок «документ → позиции», как в createDelivery: связанные
    // документы берём ДО того, как KEY SHARE ляжет на их позиции (проверка
    // ссылок и внешний ключ при вставке строк). Раньше документ блокировался
    // только в конце, в touchSourceDocuments, — после позиций, то есть в
    // порядке, обратном переразбору воркера. Режим тот же, что у UPDATE в
    // touchSourceDocuments, поэтому новых конфликтов нет — блокировка просто
    // берётся раньше. Сортировка — единый порядок между самими документами.
    if (linkedDocumentIds.length) {
      await tx
        .select({ id: sourceDocuments.id })
        .from(sourceDocuments)
        .where(inArray(sourceDocuments.id, linkedDocumentIds))
        .orderBy(sourceDocuments.id)
        .for('no key update');
    }

    const incomingForOrigins = itemsForInsert.map((i) => ({
      id: i.clientId ?? null,
      nameRaw: i.nameRaw,
      unit: i.unit,
      lineNo: i.lineNo,
      sourceDocumentId: i.sourceDocumentId ?? null,
      sourceDocumentItemId: i.sourceDocumentItemId ?? null,
    }));
    const { origins: resolvedOrigins, nameMatch } = resolveItemOriginsWithStats({
      existing: previousItems,
      incoming: incomingForOrigins,
      linkedDocumentIds,
      nameOnlyFallback,
    });
    const origins = await validateSourceDocumentItemOrigins(tx, resolvedOrigins, app.log, id);
    if (nameMatch.matched) {
      app.log.info(
        { deliveryId: id, path: 'update', matched: nameMatch.matched },
        'item origin matched by name',
      );
    }
    if (nameMatch.ambiguous) {
      app.log.info(
        { deliveryId: id, path: 'update', ambiguous: nameMatch.ambiguous },
        'item origin name ambiguous',
      );
    }

    // Наблюдение за промахами сопоставления: строка, у которой привязка к
    // позиции документа БЫЛА и после upsert исчезла. Валовое число позиций без
    // `source_document_item_id` этого не показывает — туда попадают и строки,
    // заведённые руками, и последствия переразбора УПД (FK обнуляется штатно).
    // Это сигнал, а не точная мера потерь: намеренно удалённая строка тоже
    // попадает сюда. Счётчики рядом показывают, узнавал ли сервер строки
    // клиента по id и присылал ли клиент происхождение.
    const droppedOrigins = findDroppedOrigins({ existing: previousItems, origins });
    if (droppedOrigins.length) {
      const existingIds = new Set(previousItems.map((r: ExistingItemRow) => r.id));
      app.log.warn(
        {
          deliveryId: id,
          dropped: droppedOrigins,
          incomingWithId: incomingForOrigins.filter((i) => i.id).length,
          idMatched: incomingForOrigins.filter((i) => i.id && existingIds.has(i.id)).length,
          incomingWithOrigin: incomingForOrigins.filter((i) => i.sourceDocumentId).length,
        },
        'item origin dropped on upsert',
      );
    }

    // Обратный случай: строка лежала БЕЗ привязки, и клиент её вернул. Раньше
    // это было невозможно (пустое наследство перекрывало присланное значение),
    // поэтому за первым выкатом стоит понаблюдать именно по этой строке лога.
    const previouslyUnlinked = new Set<string>(
      previousItems
        .filter((r: ExistingItemRow) => r.sourceDocumentId === null)
        .map((r: ExistingItemRow) => r.id),
    );
    const restoredOrigins = itemsForInsert.filter(
      (item, idx) =>
        item.clientId && previouslyUnlinked.has(item.clientId) && origins[idx]?.sourceDocumentId,
    ).length;
    if (restoredOrigins) {
      app.log.info({ deliveryId: id, restored: restoredOrigins }, 'item origin restored on upsert');
    }

    // Единица измерения: планшет теряет её на финализации 2 Этапа, подставляя
    // «шт» вместо документной (см. domain/operations/item-units.ts). Решение
    // считается по подтверждённой привязке, а не по присланным полям.
    const unitDecisions = await decideUnitsFromDocument({
      mode: unitMode,
      incoming: itemsForInsert.map((i) => ({ unit: i.unit })),
      origins,
      linkedDocumentIds,
      loadDocumentItems: async (ids) =>
        (await tx
          .select({
            id: sourceDocumentItems.id,
            sourceDocumentId: sourceDocumentItems.sourceDocumentId,
            unit: sourceDocumentItems.unit,
          })
          .from(sourceDocumentItems)
          .where(inArray(sourceDocumentItems.id, [...ids]))) as DocumentItemUnit[],
    });
    if (unitDecisions.length) {
      app.log.info(
        { deliveryId: id, mode: unitMode, restored: unitDecisions.length },
        'unit restored from document',
      );
    }
    // В shadow решение только посчитано и записано в лог — данные прежние.
    const unitByIndex =
      unitMode === 'on' ? new Map(unitDecisions.map((d) => [d.index, d.unit])) : new Map();

    // Связь строк со строками заявки — из БД, до удаления строк (0172).
    const transferOverrides = existing.transferId
      ? await overridesForUpdate(
          tx,
          'delivery',
          id,
          existing.transferId,
          itemsForInsert.map((i, idx) => ({
            clientId: i.clientId,
            transferItemId: input.items[idx]?.transferItemId ?? null,
            nameRaw: i.nameRaw,
            unit: i.unit,
            lineNo: i.lineNo,
            itemKind: i.itemKind,
            materialId: i.materialId,
            qtyPlanned: i.qtyPlanned,
          })),
        )
      : null;
    await tx.delete(deliveryItems).where(eq(deliveryItems.deliveryId, id));
    if (itemsForInsert.length) {
      await tx.insert(deliveryItems).values(
        itemsForInsert.map(({ clientId: _clientId, ...i }, idx) => ({
          ...i,
          deliveryId: id,
          unit: unitByIndex.get(idx) ?? i.unit,
          sourceDocumentId: origins[idx]?.sourceDocumentId ?? null,
          sourceDocumentItemId: origins[idx]?.sourceDocumentItemId ?? null,
          ...(transferOverrides?.[idx] ?? {}),
        })),
      );
    }

    // Привязки существующей приёмки upsert НЕ меняет.
    //
    // Раньше здесь стоял DELETE всех связей + INSERT присланного списка. Пока
    // документ у приёмки был один, это работало; с несколькими — планшет,
    // знающий про одну УПД, стирал остальные, привязанные менеджером, а
    // устаревший клиент мог воскресить явно отвязанный документ. Опереться на
    // baseVersion нельзя: в контракте он необязателен.
    //
    // Теперь набор связей меняют только явные действия: POST /:id/link-source и
    // POST /:id/unlink-source. При СОЗДАНИИ приёмки связи по-прежнему берутся из
    // запроса — см. createDelivery.
    //
    // Бамп updated_at всё равно нужен: реквизиты приёмки могли поменяться, а
    // мобильный Inbox фильтрует документы по привязкам и ждёт дельту.
    await touchSourceDocuments({ db: tx }, linkedDocumentIds);
    if (existing.transferId) {
      await afterOperationWrite(
        tx,
        existing.transferId,
        { kind: 'delivery', id },
        { actorUserId: userId, source: nameOnlyFallback ? 'tablet' : 'portal' },
      );
      if (transferRow && dependents) {
        // Портал — отказ, если принятое уже передано дальше; факт с планшета сохраняется.
        if (nameOnlyFallback) await warnShortages(tx, transferRow, dependents, { deliveryId: id, actorUserId: userId });
        else await assertNoShortages(tx, dependents);
      }
    }
  });
}

function isSourceDocumentUniqueViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: string; constraint?: string; constraint_name?: string };
  if (e.code !== '23505') return false;
  const name = e.constraint ?? e.constraint_name ?? '';
  return name.endsWith('_source_document_id_unique');
}
