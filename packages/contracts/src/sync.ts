import { z } from 'zod';
import { DeliverySchema } from './deliveries.js';
import { ShipmentSchema } from './shipments.js';
import { SourceDocumentDetailSchema } from './source-documents.js';
import { CounterpartySchema } from './counterparties.js';
import { MaterialSchema } from './materials.js';
import { ResponsiblePersonSchema } from './responsible-persons.js';
import { AssetSchema } from './assets.js';
import { SiteSchema } from './sites.js';
import { StatusSchema } from './statuses.js';
import { UnitSchema } from './units.js';
import { SyncTransferSchema } from './transfers.js';

// Журнал hard-delete операций. Возвращается /sync с фильтром `deleted_at >= since`
// (для initial-sync без since — пустые массивы; полная история не нужна).
// Клиент при обработке /sync должен удалить локальные записи с этими id.
export const SyncDeletedIdsSchema = z.object({
  deliveries: z.array(z.string().uuid()),
  shipments: z.array(z.string().uuid()),
  sourceDocuments: z.array(z.string().uuid()),
  responsiblePersons: z.array(z.string().uuid()),
  assets: z.array(z.string().uuid()),
});
export type SyncDeletedIds = z.infer<typeof SyncDeletedIdsSchema>;

export const SyncDeltaResponseSchema = z.object({
  cursor: z.string(),
  // Есть продолжение — передать это значение в следующий запрос параметром
  // `pageToken`. null или отсутствие поля означает «страница последняя».
  //
  // ВАЖНО для клиента: основной курсор (`cursor`) записывается ТОЛЬКО после
  // последней страницы. Сдвинув его раньше, клиент потеряет хвост — ровно та
  // ошибка, из-за которой пагинация и переделывалась.
  //
  // Поле необязательное: старый клиент его не видит и продолжает работать по
  // прежнему контракту, одной страницей.
  nextPageToken: z.string().nullable().optional(),
  deliveries: z.array(DeliverySchema),
  shipments: z.array(ShipmentSchema),
  sourceDocuments: z.array(SourceDocumentDetailSchema),
  counterparties: z.array(CounterpartySchema),
  materials: z.array(MaterialSchema),
  responsiblePersons: z.array(ResponsiblePersonSchema),
  assets: z.array(AssetSchema),
  sites: z.array(SiteSchema),
  // Лейблы и цвета статусов (entity_type='delivery'|'shipment'|…) — клиент
  // использует их вместо хардкода. Меняются редко, отдаются всегда без фильтра.
  statuses: z.array(StatusSchema),
  // Единицы измерения — справочник для дропдауна «Ед.» в модалке материалов
  // на мобиле. Меняются редко. На клиенте сохраняются в Room, далее
  // используются как whitelist при добавлении строк материалов.
  units: z.array(UnitSchema),
  // Заявки на перемещение (0172, этап 2a) объекта планшета — откуда или куда.
  // Аддитивно: 1.0.42 поле игнорирует. Стоят после объектов и единиц, на
  // которые ссылаются, и до приёмок/отгрузок, которые ссылаются на них
  // (правило совместимости №6). Отдаются на первой странице обхода.
  transfers: z.array(SyncTransferSchema).optional(),
  deletedIds: SyncDeletedIdsSchema,
  // Почему документ из deletedIds.sourceDocuments ушёл из выдачи: 'deleted' —
  // удалён (entity_deletions), 'hidden' — скрыт меткой видимости и может
  // вернуться (переразбор, неполная машина, перенос объекта). Аддитивно:
  // старые сборки поле игнорируют, deletedIds прежний.
  deletedReasons: z.object({ sourceDocuments: z.record(z.enum(['deleted', 'hidden'])) }).optional(),
  serverNow: z.string(),
});
export type SyncDeltaResponse = z.infer<typeof SyncDeltaResponseSchema>;

// ─── Reconcile (read-only сверка планшет ↔ сервер) ──────────────────────────
// Клиент шлёт лёгкий список того, что у него локально (id + version), сервер
// отвечает расхождениями по своему объекту. Сервер НИЧЕГО не меняет — только
// сообщает, что докачать / переотправить. Применяет решения клиент.
// Все три типа сравниваются по version (есть у deliveries/shipments/
// source_documents). Это подготовка под мобильный фоновый reconcile (M4).
const ReconcileItemSchema = z.object({
  id: z.string().uuid(),
  version: z.number().int(),
});

export const ReconcileRequestSchema = z.object({
  // max — защита от раздувания тела запроса.
  deliveries: z.array(ReconcileItemSchema).max(5000).default([]),
  shipments: z.array(ReconcileItemSchema).max(5000).default([]),
  sourceDocuments: z.array(ReconcileItemSchema).max(5000).default([]),
  // Что умеет клиент, список через запятую — то же, что query-параметр
  // `capabilities` у GET /sync. Здесь оно в теле, потому что reconcile POST.
  //
  // Обязательно именно здесь, а не только в дельте: сверка отбирает документы
  // тем же предикатом видимости. Разъедься эти два места — дельта прислала бы
  // tombstone, а reconcile через минуту вернул бы документ обратно, и скрытие
  // не пережило бы одну синхронизацию.
  //
  // Необязательное: старый клиент его не шлёт и продолжает получать прежний
  // контракт.
  capabilities: z.string().optional(),
});
export type ReconcileRequest = z.infer<typeof ReconcileRequestSchema>;

const ReconcilePerTypeSchema = z.object({
  // Есть на сервере (в зоне видимости/окне), нет у клиента → клиент докачивает.
  missingOnClient: z.array(
    z.object({ id: z.string().uuid(), version: z.number().int(), updatedAt: z.string() }),
  ),
  // Есть у обоих, но серверная версия новее → клиент устарел, обновляет.
  staleOnClient: z.array(z.object({ id: z.string().uuid(), serverVersion: z.number().int() })),
  // Прислал клиент, но на сервере нет → push-потеря, клиент переотправляет.
  missingOnServer: z.array(z.string().uuid()),
});

export const ReconcileResponseSchema = z.object({
  serverNow: z.string(),
  deliveries: ReconcilePerTypeSchema,
  shipments: ReconcilePerTypeSchema,
  sourceDocuments: ReconcilePerTypeSchema,
});
export type ReconcileResponse = z.infer<typeof ReconcileResponseSchema>;

export const SseEventSchema = z.object({
  type: z.enum([
    'delivery_updated',
    'delivery_deleted',
    'shipment_updated',
    'shipment_deleted',
    'source_document_updated',
    'source_document_deleted',
    'counterparty_updated',
    'material_updated',
    'site_updated',
    // Заявка на перемещение изменилась (0172). Публикуется дважды — объекту-отправителю
    // и объекту-получателю. Планшет до выпуска с перемещениями тип не знает и молча
    // пропускает.
    'transfer_updated',
    // user_updated публикуется при PATCH /users/:id. На мобиле обычно
    // влияет только смена user.siteId (см. SyncRepository.syncOnce →
    // refreshSiteIdFromServer); клиент тригерит requestImmediateSync,
    // получает свежий siteId через /me и переписывает tokenStorage.
    'user_updated',
    'ping',
  ]),
  // ID сущности для событий *_updated / *_deleted. Для ping — отсутствует.
  // Клиент при `*_deleted` удаляет локальную запись без вызова /sync.
  entityId: z.string().uuid().optional(),
  /**
   * Объект, к которому относится событие. Маршрут /events отдаёт инспектору
   * только события его объекта — без этого изменение на любом объекте будило
   * планшеты всех объектов сразу (712 запросов /sync за полчаса при медиане
   * обработчика 3,3 с, замер 25.08).
   *
   * Опционально по трём причинам сразу. У справочников (материалы,
   * контрагенты) объекта нет вовсе. Мобильный парсер игнорирует незнакомые
   * ключи, поэтому клиент менять не нужно. И главное: событие БЕЗ siteId
   * доставляется всем, поэтому разметка источников может ехать частями —
   * неразмеченный источник даёт лишний трафик, а не потерянное событие.
   */
  siteId: z.string().uuid().optional(),
  ts: z.string(),
});
export type SseEvent = z.infer<typeof SseEventSchema>;
