import { sql, desc } from 'drizzle-orm';
import {
  pgTable,
  pgEnum,
  uuid,
  text,
  varchar,
  timestamp,
  boolean,
  integer,
  smallint,
  numeric,
  jsonb,
  index,
  uniqueIndex,
  primaryKey,
  check,
  unique,
  foreignKey,
  bigint,
  bigserial,
  date,
  customType,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import type { EdoInventoryReport, MaterialType, RdCheck, UpdValidation } from '@matcheck/contracts';
import type { QtyRepairTrace } from '../domain/edo/qty-repair.js';
import type { Torg12QtyTrace } from '../domain/edo/torg12-qty.js';
import type { QtyScaleTrace } from '../domain/edo/qty-scale.js';
import type { SupplierInnCheckTrace } from '../domain/sourceDocuments/supplier-inn-check.js';
import type { DuplicateResolutionTrace } from '../domain/sourceDocuments/duplicate-keep.js';
import type { InvoiceMeta } from '../domain/edo/invoice-meta.js';
import type { PartyCanonical } from '../domain/directories/party-canonical.js';

// ─── Enums ─────────────────────────────────────────────────────────────────

/** След сопоставления сторон документа со справочником (миграция 0158). */
export type PartyCanonicalTrace = {
  buyer?: PartyCanonical;
  consignee?: PartyCanonical;
};

export const userRoleEnum = pgEnum('user_role', [
  'admin',
  'manager',
  'inspector_kpp',
  'contractor',
  'monitor',
  'observer',
  // «Пользователь» (склады, 0174): МОЛ или сотрудник подрядчика, видит свои материалы.
  'member',
]);
export const shipmentKindEnum = pgEnum('shipment_kind', [
  'contractor',
  'return',
  'transfer',
  'writeoff',
]);
// Тип позиции документа: обычный материал или ОС (основное средство).
// См. миграцию 0029. Constraint на согласованность asset_id/material_id —
// на уровне таблиц delivery_items / shipment_items.
export const itemKindEnum = pgEnum('item_kind', ['material', 'asset']);
export const sourceKindEnum = pgEnum('source_kind', [
  'upd',
  'request',
  'transport_waybill',
  'os2_transfer',
]);
export const sourceOriginEnum = pgEnum('source_origin', [
  'edo_diadoc',
  'manual_xml',
  'manual_pdf',
  'mail',
]);
export const sourceStatusEnum = pgEnum('source_status', [
  'parsed',
  'parse_failed',
  'archived',
  'queued',
  'processing',
  'needs_resolution',
]);
export const sourceDirectionEnum = pgEnum('source_direction', ['inbound', 'outbound']);
export const photoKindEnum = pgEnum('photo_kind', ['document', 'cargo', 'vehicle', 'other']);
// Этап приёмки: 'before' — фото 1-го этапа (на КПП), 'after' — фото 2-го
// этапа (после выгрузки/подтверждения МОЛ). Только для delivery_photos.
export const deliveryPhotoStageEnum = pgEnum('delivery_photo_stage', ['before', 'after']);
// Этап у фото отгрузки — зеркало deliveryPhotoStageEnum. Введён миграцией
// 0048, чтобы Принятые на портале показывали «1 Этап (N) / 2 Этап (M)»
// как у приёмок.
export const shipmentPhotoStageEnum = pgEnum('shipment_photo_stage', ['before', 'after']);
export const llmKindEnum = pgEnum('llm_kind', [
  'openrouter',
  'google_ai_studio',
  'qwen_self_hosted',
  'vertex',
]);
export const attachmentRoleEnum = pgEnum('attachment_role', ['original', 'extracted_text']);

// ─── Кэш распознавания позиций фото-документа ─────────────────────────────
// См. миграцию 0058. Фото живёт либо в delivery_photos, либо в shipment_photos
// (polymorphic), CHECK гарантирует ровно один FK. UI в split-view модалке
// читает items для правой панели; LLM-вызов из routes/photos.ts.
// Объявление будет ниже после deliveryPhotos/shipmentPhotos.

// ─── Statuses (универсальный справочник статусов для разных сущностей) ────

export const statuses = pgTable(
  'statuses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    entityType: varchar('entity_type', { length: 64 }).notNull(),
    code: varchar('code', { length: 64 }).notNull(),
    label: varchar('label', { length: 128 }).notNull(),
    color: varchar('color', { length: 32 }),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('statuses_entity_code_unique').on(t.entityType, t.code)],
);

// ─── Auth ──────────────────────────────────────────────────────────────────

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull(),
    passwordHash: text('password_hash').notNull(),
    role: userRoleEnum('role').notNull().default('manager'),
    isActive: boolean('is_active').notNull().default(false),
    // ФИО для отображения в шапке/футере и в админке. Опциональное:
    // существующие users без значения, новые могут указать на регистрации
    // или позже через «Личный кабинет».
    fullName: text('full_name'),
    // Контактный телефон (для роли manager — нужен мобильному клиенту
    // КПП, чтобы инспектор мог позвонить менеджеру, который загрузил УПД).
    // Опциональный для всех ролей; нормализация формата на стороне клиента.
    phone: varchar('phone', { length: 32 }),
    // Объект, к которому привязан пользователь. Обязателен для inspector_kpp
    // (определяет область видимости приёмок/отгрузок/документов).
    // Для admin/manager всегда null.
    siteId: uuid('site_id').references(() => sites.id, { onDelete: 'set null' }),
    // Подрядчик, к которому привязан пользователь. Обязателен для роли
    // contractor (определяет область видимости: только свои приёмки/отгрузки/
    // документы по всем объектам). Для остальных ролей всегда null. Ссылается на
    // справочник заказчика customer_counterparties; в рантайме разворачивается в
    // операционные counterparties по ИНН (см. lib/contractor-scope.ts).
    contractorCustomerId: uuid('contractor_customer_id').references(
      () => customerCounterparties.id,
      { onDelete: 'set null' },
    ),
    // Запись справочника МОЛ, чьи материалы видит учётка (0175): роль member — МОЛ,
    // менеджеру — «Мои материалы». Одна запись — одна учётка (частичный UNIQUE).
    // RESTRICT: запись МОЛ с учёткой API удалять не даёт (409), а не теряет привязку.
    responsiblePersonId: uuid('responsible_person_id').references(() => responsiblePersons.id, {
      onDelete: 'restrict',
    }),
    passwordChangedAt: timestamp('password_changed_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    sessionsInvalidatedAt: timestamp('sessions_invalidated_at', { withTimezone: true }),
    // Длина текущей серии неверных паролей. Единственное её назначение —
    // нарастающая пауза перед ответом (см. backoffSleep в routes/auth.ts).
    // Вход аккаунт НЕ блокирует: верный пароль пускает всегда.
    failedLoginCount: integer('failed_login_count').notNull().default(0),
    // Время последней неудачи. Серия «протухает» после часа без единой
    // ошибки — тогда счётчик начинается заново. Без этой отметки счётчик
    // копился месяцами и складывал ошибки, разделённые неделями.
    lastFailedLoginAt: timestamp('last_failed_login_at', { withTimezone: true }),
    // Историческая блокировка аккаунта на 30 минут после 10 неудач. Больше не
    // выставляется никогда (требование: верные логин и пароль пускают всегда).
    // Колонка оставлена, чтобы не гонять миграцию ради удаления; её продолжает
    // обнулять админский сброс пароля.
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('users_email_unique').on(sql`lower(${t.email})`),
    index('users_site_idx')
      .on(t.siteId)
      .where(sql`${t.siteId} is not null`),
    index('users_contractor_customer_idx')
      .on(t.contractorCustomerId)
      .where(sql`${t.contractorCustomerId} is not null`),
    uniqueIndex('users_responsible_person_unique')
      .on(t.responsiblePersonId)
      .where(sql`${t.responsiblePersonId} is not null`),
    check(
      'users_binding_single_chk',
      sql`${t.responsiblePersonId} IS NULL OR ${t.contractorCustomerId} IS NULL`,
    ),
    check(
      'users_member_binding_chk',
      sql`${t.role} <> 'member' OR NOT ${t.isActive} OR ${t.responsiblePersonId} IS NOT NULL OR ${t.contractorCustomerId} IS NOT NULL`,
    ),
  ],
);

/**
 * Объекты наблюдателя (роль observer): он видит данные только этих объектов.
 *
 * Отдельная таблица, а не users.site_id: тот — объект инспектора КПП, на нём
 * держится планшет (смена siteId в /auth/me стирает его локальный архив), и
 * объект там один, а наблюдателю нужны несколько.
 *
 * Пустой список означает «не видит ничего», а не «видит всё». Поэтому CASCADE
 * при удалении объекта безопасен: доступ только сужается.
 */
export const userSites = pgTable(
  'user_sites',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    siteId: uuid('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.siteId] }),
    index('user_sites_site_idx').on(t.siteId),
  ],
);

export const sessions = pgTable('sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  lastSeenIp: varchar('last_seen_ip', { length: 64 }),
  lastSeenUa: text('last_seen_ua'),
  // Заголовок X-Matcheck-Capabilities при последнем входе или обновлении
  // токена (миграция 0155). NULL — клиент его не присылал.
  lastSeenCapabilities: text('last_seen_capabilities'),
  invalidatedAt: timestamp('invalidated_at', { withTimezone: true }),
  // Как открыта сессия: 'password' (форма matcheck, планшет) или 'oidc' (единый
  // вход su10, миграция 0162). Политика продления различает их (domain/sso).
  authMethod: text('auth_method').$type<'password' | 'oidc'>().notNull().default('password'),
  // Веб-запрос от сборки без метки sso_v1 (старая вкладка). Ставится и не
  // стирается — в отличие от lastSeenCapabilities, которую перезаписывает
  // каждый запрос. По ней гейт переключения видит старые вкладки.
  legacyWebSeenAt: timestamp('legacy_web_seen_at', { withTimezone: true }),
});

export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    tokenHash: varchar('token_hash', { length: 64 }).notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    absoluteExpiresAt: timestamp('absolute_expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    replacedById: uuid('replaced_by_id'),
    ip: varchar('ip', { length: 64 }),
    userAgent: text('user_agent'),
  },
  (t) => [
    uniqueIndex('refresh_token_hash_unique').on(t.tokenHash),
    // revokeBySessionId гасит все живые токены сессии по session_id, а таблица
    // растёт на каждую ротацию (на проде — сотни тысяч строк / десятки МБ), и
    // без индекса каждый logout и каждая инвалидация сканировали её целиком.
    // Частичный: отозванные строки в этот запрос не попадают никогда.
    index('refresh_tokens_session_active_idx')
      .on(t.sessionId)
      .where(sql`${t.revokedAt} is null`),
  ],
);

// ─── Сброс пароля: заявка и ссылка — РАЗНЫЕ сущности ──────────────────────
//
// Заявка создаётся публичной формой «Забыли пароль?» и ничего секретного не
// содержит: она лишь поднимает в админке флаг «человек просит сброс».
// Ссылку выпускает администратор отдельным действием.
//
// Почему не одна таблица. Если бы публичная форма выпускала токен сама, любой
// знающий чужой email бесконечно обнулял бы уже отправленную человеку ссылку —
// достаточно дёргать форму. Разделение делает это невозможным физически.
export const passwordResetRequests = pgTable(
  'password_reset_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    // Заявка закрывается либо администратором (кнопкой или выдачей ссылки),
    // либо сама при следующем обычном входе — иначе тег «Запросил сброс»
    // висел бы вечно у того, кто просто вспомнил пароль.
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolvedByUserId: uuid('resolved_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
  },
  (t) => [
    // Одна открытая заявка на пользователя: повторное нажатие обновляет дату.
    uniqueIndex('password_reset_requests_open_unique')
      .on(t.userId)
      .where(sql`${t.resolvedAt} is null`),
  ],
);

// Ссылка на смену пароля. Токен равносилен паролю — им захватывают аккаунт,
// поэтому, в отличие от share_tokens, открытым он НЕ хранится: для поиска
// лежит sha256, для повторного показа администратору — AES-256-GCM-конверт
// (buildAad('password_reset_tokens', id), id генерируется до шифрования).
export const passwordResetTokens = pgTable(
  'password_reset_tokens',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: varchar('token_hash', { length: 64 }).notNull(),
    tokenEncrypted: text('token_encrypted').notNull(),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('password_reset_tokens_hash_unique').on(t.tokenHash),
    // Не более одной НЕПОГАШЕННОЙ ссылки на пользователя. Предикат намеренно
    // без `expires_at > now()`: индексное выражение обязано быть immutable, с
    // now() миграция не применится вовсе. Плата — выдавая новую ссылку, надо
    // отзывать все неиспользованные, включая протухшие.
    uniqueIndex('password_reset_tokens_one_open')
      .on(t.userId)
      .where(sql`${t.usedAt} is null and ${t.revokedAt} is null`),
  ],
);

export const authEvents = pgTable(
  'auth_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    emailHash: varchar('email_hash', { length: 64 }),
    ip: varchar('ip', { length: 64 }),
    userAgent: text('user_agent'),
    event: varchar('event', { length: 64 }).notNull(),
    ts: timestamp('ts', { withTimezone: true }).notNull().defaultNow(),
    meta: jsonb('meta').$type<Record<string, unknown>>().default({}),
  },
  (t) => [
    index('auth_events_user_ts_idx').on(t.userId, t.ts),
    index('auth_events_event_ts_idx').on(t.event, t.ts),
  ],
);

/**
 * Единый вход su10 (миграция 0162, docs/SSO.md).
 *
 * Связь учётки su10 (issuer + sub) с пользователем matcheck. Первичный ключ
 * пользователя не меняется: связь — отдельная строка, одна на учётку и одна на
 * пользователя.
 */
export const identityLinks = pgTable(
  'identity_links',
  {
    issuer: text('issuer').notNull(),
    subject: uuid('subject').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    source: text('source').$type<'email' | 'request' | 'admin'>().notNull(),
    // 'auto:email' или id администратора.
    linkedBy: text('linked_by'),
    linkedAt: timestamp('linked_at', { withTimezone: true }).notNull().defaultNow(),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.issuer, t.subject] }),
    unique('identity_links_issuer_user_unique').on(t.issuer, t.userId),
    check('identity_links_source_check', sql`${t.source} IN ('email', 'request', 'admin')`),
  ],
);

/**
 * Заявки на доступ: учётка su10 есть, пары в matcheck нет. Появляется при входе
 * (`login`) или сверкой группы ещё до входа (`kc_sync`).
 */
export const identityRequests = pgTable(
  'identity_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    issuer: text('issuer').notNull(),
    subject: uuid('subject').notNull(),
    email: text('email'),
    fullName: text('full_name'),
    status: text('status').$type<'pending' | 'linked' | 'rejected'>().notNull().default('pending'),
    origin: text('origin').$type<'login' | 'kc_sync'>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    // NULL, пока человек ни разу не входил.
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    // 'auto:email' или id администратора.
    decidedBy: text('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    linkedUserId: uuid('linked_user_id').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [
    unique('identity_requests_issuer_subject_unique').on(t.issuer, t.subject),
    index('identity_requests_status_idx').on(t.status, desc(t.createdAt)),
    check('identity_requests_status_check', sql`${t.status} IN ('pending', 'linked', 'rejected')`),
    check('identity_requests_origin_check', sql`${t.origin} IN ('login', 'kc_sync')`),
    check(
      'identity_requests_linked_has_user',
      sql`${t.status} <> 'linked' OR ${t.linkedUserId} IS NOT NULL`,
    ),
  ],
);

/** Решения «не привязывать автоматически» — переживают чистку очереди заявок. */
export const identityAutolinkBlocks = pgTable(
  'identity_autolink_blocks',
  {
    issuer: text('issuer').notNull(),
    subject: uuid('subject').notNull(),
    reason: text('reason').$type<'unlink' | 'reject'>().notNull(),
    decidedBy: text('decided_by').notNull(),
    decidedAt: timestamp('decided_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.issuer, t.subject] }),
    check('identity_autolink_blocks_reason_check', sql`${t.reason} IN ('unlink', 'reject')`),
  ],
);

/**
 * Токены Keycloak SSO-сессии — только на сервере, зашифрованы AES-GCM (AAD —
 * id сессии). Строку удаляет триггер при любом гашении сессии.
 */
export const oidcSessions = pgTable(
  'oidc_sessions',
  {
    sessionId: uuid('session_id')
      .primaryKey()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    issuer: text('issuer').notNull(),
    subject: uuid('subject').notNull(),
    kcSid: text('kc_sid'),
    refreshTokenEnc: text('refresh_token_enc').notNull(),
    idTokenEnc: text('id_token_enc').notNull(),
    // Последняя УСПЕШНАЯ перепроверка: от неё свежесть и офлайн-бюджет.
    kcCheckedAt: timestamp('kc_checked_at', { withTimezone: true }).notNull(),
    kcOutageSince: timestamp('kc_outage_since', { withTimezone: true }),
    kcDenied: text('kc_denied'),
    recheckRequestedAt: timestamp('recheck_requested_at', { withTimezone: true }),
    recheckLeaseUntil: timestamp('recheck_lease_until', { withTimezone: true }),
    recheckLeaseToken: uuid('recheck_lease_token'),
    lastActivityAt: timestamp('last_activity_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('oidc_sessions_user_idx').on(t.userId)],
);

/** id_token для выхода из su10 после локального выхода (живёт 10 минут). */
export const oidcLogoutHints = pgTable('oidc_logout_hints', {
  sessionId: uuid('session_id')
    .primaryKey()
    .references(() => sessions.id, { onDelete: 'cascade' }),
  idTokenEnc: text('id_token_enc').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

export const unauthorizedAccessLog = pgTable('unauthorized_access_log', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
  statusCode: integer('status_code').notNull(),
  method: varchar('method', { length: 8 }).notNull(),
  path: text('path').notNull(),
  ip: varchar('ip', { length: 64 }),
  userAgent: text('user_agent'),
  errorMessage: text('error_message'),
  ts: timestamp('ts', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Матрица прав ролей: «роль × страница × действие».
 *
 * Строка здесь — OVERRIDE, то есть отклонение от дефолта. Её отсутствие
 * означает «как в коде» (DEFAULT_MATRIX из @matcheck/contracts), а не
 * «запрещено» — поэтому таблица создаётся пустой и «Сбросить к дефолту»
 * означает DELETE строк, а не запись сегодняшних значений.
 *
 * Роли admin в таблице нет и быть не может (CHECK): она обходит матрицу
 * целиком, иначе админ способен запереть себя вне вкладки «Роли».
 *
 * page_id — без FK и без таблицы-каталога: каталог страниц живёт в коде и
 * меняется вместе с релизом (см. 0092_role_permissions.sql).
 *
 * ИНВАРИАНТ СОПРОВОЖДЕНИЯ. Строка хранит снимок всех четырёх действий, а не
 * только изменённое. Матрица умеет расширять права, и «расширение» вычисляется
 * как «в DEFAULT_MATRIX false, а в строке true». Поэтому СУЖЕНИЕ base в коде
 * (действие было у роли по умолчанию, стало не быть) превращает уже
 * сохранённые true в расширения, которых администратор не выдавал: он этой
 * ячейки мог вообще не касаться.
 *
 * Любое такое изменение base обязано сопровождаться нормализующей миграцией —
 * обнулить в строках значения, совпадавшие со старым дефолтом, — либо
 * переходом на поячеечное хранение overrides.
 */
export const rolePagePermissions = pgTable(
  'role_page_permissions',
  {
    role: userRoleEnum('role').notNull(),
    pageId: varchar('page_id', { length: 64 }).notNull(),
    canView: boolean('can_view').notNull().default(false),
    canCreate: boolean('can_create').notNull().default(false),
    canEdit: boolean('can_edit').notNull().default(false),
    canDelete: boolean('can_delete').notNull().default(false),
    // Отметка проверки качества на Операциях. Отдельное действие, а не часть
    // canEdit: ячейкой edit помечены маршруты с разными allow-list, и пока
    // отметка сидела внутри неё, у monitor'а право было базовым — то есть
    // никогда не считалось расширением и не открывало настоящую правку.
    canReview: boolean('can_review').notNull().default(false),
    // Повторное распознавание документа. Тоже отдельное действие: правка полей
    // и повторный прогон через модель различаются и по цене, и по последствиям.
    canReparse: boolean('can_reparse').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    updatedByUserId: uuid('updated_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
  },
  (t) => [
    primaryKey({ name: 'role_page_permissions_pkey', columns: [t.role, t.pageId] }),
    check('role_page_permissions_no_admin', sql`${t.role} <> 'admin'`),
  ],
);

// ─── Counterparties / Materials ─────────────────────────────────────────────

export const counterparties = pgTable(
  'counterparties',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    inn: varchar('inn', { length: 12 }).notNull(),
    kpp: varchar('kpp', { length: 9 }),
    name: text('name').notNull(),
    // Альтернативные написания для дедупа при «+ Создать» из combobox.
    // Поиск в API counterparties идёт по lower(name) или lower(any(aliases)).
    // Редактируется админом в Справочниках.
    aliases: text('aliases')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    address: text('address'),
    isSelf: boolean('is_self').notNull().default(false),
    isSupplier: boolean('is_supplier').notNull().default(false),
    isCustomer: boolean('is_customer').notNull().default(false),
    isContractor: boolean('is_contractor').notNull().default(false),
    // Запись «Поставщиков», для которой заведена служебная строка поставщика
    // без ИНН (ИНН-заглушка «0000…»), — миграция 0156, supplier-counterparty.ts.
    // По ней повторный выбор находит ту же строку, а фильтр «Поставщик» —
    // операцию. У строк с настоящим ИНН — NULL: их ищут по ИНН. Не уникальна:
    // склейка справочника переносит ссылки дублей на основную запись. В DTO и
    // /sync не отдаётся.
    supplierDirectoryId: uuid('supplier_directory_id').references(() => suppliers.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('counterparty_inn_kpp_unique')
      .on(t.inn, t.kpp)
      .where(sql`${t.kpp} is not null`),
    uniqueIndex('counterparty_inn_unique')
      .on(t.inn)
      .where(sql`${t.kpp} is null`),
    index('counterparty_supplier_idx')
      .on(t.name)
      .where(sql`${t.isSupplier}`),
    index('counterparty_supplier_directory_idx')
      .on(t.supplierDirectoryId)
      .where(sql`${t.supplierDirectoryId} is not null`),
    index('counterparty_contractor_idx')
      .on(t.name)
      .where(sql`${t.isContractor}`),
  ],
);

export const materials = pgTable(
  'materials',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    code: varchar('code', { length: 64 }),
    name: text('name').notNull(),
    unit: varchar('unit', { length: 16 }).notNull().default('шт'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('material_code_unique')
      .on(t.code)
      .where(sql`${t.code} is not null`),
    index('material_name_idx').on(t.name),
  ],
);

// ─── Справочники заказчика (импорт из JSON, миграция 0055) ──────────────────
// ВАЖНО: это ОТДЕЛЬНЫЕ таблицы, НЕ операционная `counterparties`. Боевая
// `counterparties` завязана на FK приёмок/отгрузок и sync мобильного клиента,
// поэтому её НЕ трогаем. Сюда импортируется справочник заказчика (СУ-10):
// данные могут быть «грязными» (ИНН с запятыми, пробелами, кириллицей,
// 11-значные) — поэтому `inn` здесь text без строгих констрейнтов и без
// unique. Редактируется в Справочниках (CRUD). На приёмки/отгрузки/мобилу
// эти таблицы не влияют. id сохраняются из источника (идемпотентный re-seed).

export const suppliers = pgTable(
  'suppliers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    inn: text('inn').notNull().default(''),
    name: text('name').notNull(),
    aliases: text('aliases')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    // Статус проверки службой безопасности заказчика: approved | rejected | null.
    lastSecurityStatus: varchar('last_security_status', { length: 32 }),
    foundingDocumentsComment: text('founding_documents_comment'),
    // ID строки в BillHub (миграция 0137). Заполняет импорт справочников
    // (scripts/import-directories.ts); NULL — строка создана распознаванием
    // или вручную. Строки с billhub_id склейка дублей не удаляет.
    billhubId: uuid('billhub_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('supplier_name_idx').on(t.name),
    uniqueIndex('suppliers_billhub_id_uq')
      .on(t.billhubId)
      .where(sql`${t.billhubId} is not null`),
  ],
);

export const customerCounterparties = pgTable(
  'customer_counterparties',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    inn: text('inn').notNull().default(''),
    name: text('name').notNull(),
    aliases: text('aliases')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    address: text('address'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('customer_counterparty_name_idx').on(t.name)],
);

/** Вид работы подрядчика на объекте по 1С; коды — как у признака приёмки (deliveries.purpose). */
export type ContractorSiteKindDb = 'realization' | 'tolling_act' | 'realization_tolling';
/**
 * Ручной вид: виды 1С и «Материалы подрядчика» (0160, у 1С такого нет);
 * 'none' — строка 1С скрыта вручную.
 */
export type ContractorSiteManualKind = ContractorSiteKindDb | 'contractor_materials' | 'none';

/**
 * Подрядчик (справочник «Контрагенты») × объект → вид (миграция 0159).
 * onec_* пишет только импорт scripts/import-contractor-sites.ts, manual_* —
 * только карточка контрагента. Действующий вид = coalesce(manual_kind, onec_kind),
 * 'none' — скрыто. Логика — domain/contractor-sites/.
 */
export const customerCounterpartySites = pgTable(
  'customer_counterparty_sites',
  {
    customerCounterpartyId: uuid('customer_counterparty_id')
      .notNull()
      .references(() => customerCounterparties.id, { onDelete: 'cascade' }),
    siteId: uuid('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    onecKind: varchar('onec_kind', { length: 24 }).$type<ContractorSiteKindDb>(),
    onecRealizationDocs: integer('onec_realization_docs'),
    onecRealizationSum: numeric('onec_realization_sum', { precision: 16, scale: 2 }),
    onecTollingDocs: integer('onec_tolling_docs'),
    onecTollingSum: numeric('onec_tolling_sum', { precision: 16, scale: 2 }),
    onecObjects: text('onec_objects')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    onecLoadedAt: timestamp('onec_loaded_at', { withTimezone: true }),
    manualKind: varchar('manual_kind', { length: 24 }).$type<ContractorSiteManualKind>(),
    manualByUserId: uuid('manual_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    manualAt: timestamp('manual_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.customerCounterpartyId, t.siteId] }),
    index('customer_counterparty_sites_site_idx').on(t.siteId),
    check(
      'customer_counterparty_sites_onec_kind_check',
      sql`${t.onecKind} IS NULL OR ${t.onecKind} IN ('realization', 'tolling_act', 'realization_tolling')`,
    ),
    check(
      'customer_counterparty_sites_manual_kind_check',
      sql`${t.manualKind} IS NULL OR ${t.manualKind} IN ('realization', 'tolling_act', 'realization_tolling', 'contractor_materials', 'none')`,
    ),
    check(
      'customer_counterparty_sites_has_kind',
      sql`${t.onecKind} IS NOT NULL OR ${t.manualKind} IS NOT NULL`,
    ),
    check(
      'customer_counterparty_sites_hidden_needs_onec',
      sql`${t.manualKind} IS DISTINCT FROM 'none' OR ${t.onecKind} IS NOT NULL`,
    ),
    check(
      'customer_counterparty_sites_onec_complete',
      sql`(${t.onecKind} IS NULL) = (${t.onecRealizationDocs} IS NULL)
        AND (${t.onecKind} IS NULL) = (${t.onecRealizationSum} IS NULL)
        AND (${t.onecKind} IS NULL) = (${t.onecTollingDocs} IS NULL)
        AND (${t.onecKind} IS NULL) = (${t.onecTollingSum} IS NULL)
        AND (${t.onecKind} IS NULL) = (${t.onecLoadedAt} IS NULL)`,
    ),
    check(
      'customer_counterparty_sites_onec_non_negative',
      sql`${t.onecRealizationDocs} >= 0 AND ${t.onecTollingDocs} >= 0
        AND ${t.onecRealizationSum} >= 0 AND ${t.onecTollingSum} >= 0`,
    ),
    check(
      'customer_counterparty_sites_manual_at',
      sql`(${t.manualKind} IS NULL) = (${t.manualAt} IS NULL)`,
    ),
  ],
);

// ─── Справочник МОЛ (материально-ответственные лица собственных бригад) ────
// См. миграцию 0027. Параллелен counterparties с ролью contractor:
// получатели материалов и ОС, на которых оформляется документ. Не путать
// с deliveries.confirmed_by_mol_user_id (там — пользователь системы).

export const responsiblePersons = pgTable(
  'responsible_persons',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    fullName: text('full_name').notNull(),
    phone: text('phone'),
    position: text('position'),
    isActive: boolean('is_active').notNull().default(true),
    // Если NOT NULL — запись пришла из внешней БД ФОТ (см. routes/mol.ts
    // и domain/mol/syncFotMol.ts). Локально созданные МОЛ имеют NULL —
    // они редактируются через UI; ФОТ-записи read-only и обновляются
    // через UPSERT по этому полю. Уникальность гарантирует partial unique
    // index (миграция 0053).
    fotEmployeeId: bigint('fot_employee_id', { mode: 'number' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('responsible_persons_active_name_idx')
      .on(t.fullName)
      .where(sql`${t.isActive}`),
  ],
);

// ─── Справочник ОС (основных средств) ─────────────────────────────────────
// См. миграцию 0028. Используется в позициях документов через item_kind='asset'
// (миграция 0029). Один экземпляр ОС в строке документа дополнительно
// характеризуется inventory_number / serial_number.

export const assets = pgTable(
  'assets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    code: varchar('code', { length: 64 }),
    name: text('name').notNull(),
    unit: varchar('unit', { length: 16 }).notNull().default('шт'),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('asset_code_unique')
      .on(t.code)
      .where(sql`${t.code} is not null`),
    index('asset_active_name_idx')
      .on(t.name)
      .where(sql`${t.isActive}`),
  ],
);

// ─── Sites (объекты строительства) ─────────────────────────────────────────

export const sites = pgTable(
  'sites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Было varchar(5); расширено до 16 миграцией 0054, чтобы вместить
    // ФОТ-коды длиннее 5 символов (ПРИМ22 и т.п.).
    code: varchar('code', { length: 16 }).notNull(),
    name: text('name').notNull(),
    fullName: text('full_name'),
    address: text('address'),
    isActive: boolean('is_active').notNull().default(true),
    // Если NOT NULL — запись пришла из внешнего источника (JSON-сид от
    // заказчика). По нему мы UPSERT-аем при будущих обновлениях файла;
    // через UI у таких объектов доступны только смена активности и просмотр
    // (справочные поля и DELETE защищены fot_readonly — см. routes/sites.ts).
    // Локально созданные объекты имеют NULL и редактируются как раньше.
    // Уникальность — partial unique index из миграции 0054.
    fotSiteId: bigint('fot_site_id', { mode: 'number' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('site_code_unique').on(t.code),
    index('site_active_idx')
      .on(t.name)
      .where(sql`${t.isActive}`),
  ],
);

/**
 * Системный объект «Без объекта» — используется как заглушка при миграции
 * существующих приёмок и должен оставаться is_active=false.
 */
export const SYSTEM_SITE_ID = '00000000-0000-0000-0000-000000000001';

/**
 * Справочник единиц измерения для UI-выпадайки. См. миграцию 0062.
 * Сами позиции (delivery_items/shipment_items/source_document_items) хранят
 * unit как text БЕЗ FK на этот справочник — нельзя ломать legacy-данные
 * и мобильный клиент.
 */
export const units = pgTable(
  'units',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    code: varchar('code', { length: 32 }).notNull(),
    name: varchar('name', { length: 128 }).notNull(),
    // Код по ОКЕИ — для справки / будущей сверки с УПД (LLM иногда
    // возвращает ОКЕИ-код вместо текста). Nullable: для нестандартных
    // единиц («бухта», «мешок») кода в ОКЕИ может не быть.
    okeiCode: varchar('okei_code', { length: 8 }),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('units_code_unique').on(sql`lower(${t.code})`),
    index('units_active_idx').on(t.isActive),
  ],
);

// ─── ЭДО / Mail / LLM accounts ─────────────────────────────────────────────

export const edoAccounts = pgTable('edo_accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  provider: varchar('provider', { length: 32 }).notNull().default('diadoc'),
  name: text('name').notNull(),
  // Введённые человеком секреты подключения (client_id/client_secret и т.п.).
  credentialsEncrypted: text('credentials_encrypted').notNull(),
  isActive: boolean('is_active').notNull().default(true),
  // Опрос включается ОТДЕЛЬНО от is_active: учётную запись заводят и проверяют
  // до того, как её начнёт опрашивать воркер. Вторая защита — EDO_POLL_ENABLED.
  pollEnabled: boolean('poll_enabled').notNull().default(false),
  // Лиз владения: продлить или снять может только владелец токена.
  pollLeaseOwner: uuid('poll_lease_owner'),
  pollLeaseToken: uuid('poll_lease_token'),
  pollLeaseUntil: timestamp('poll_lease_until', { withTimezone: true }),
  // sbis_service_key — учётка СБИС (три ключа приложения); пара provider/auth_mode
  // проверяется CHECK (миграция 0139).
  authMode: text('auth_mode')
    .$type<'oidc_refresh' | 'developer_key' | 'sbis_service_key'>()
    .notNull()
    .default('oidc_refresh'),
  // Ротируемое состояние авторизации. ОТДЕЛЬНО от credentialsEncrypted: иначе
  // правка названия учётной записи затирала бы живой refresh_token, а вернуть
  // его можно только руками через браузер.
  authStateEncrypted: text('auth_state_encrypted'),
  // Счётчик для compare-and-swap при обмене токена.
  authStateVersion: integer('auth_state_version').notNull().default(0),
  refreshTokenUsedAt: timestamp('refresh_token_used_at', { withTimezone: true }),
  // Площадка именем, а не адресом: URL и scope живут в коде (diadoc.http.ts).
  environment: text('environment')
    .$type<'production' | 'staging'>()
    .notNull()
    .default('production'),
  boxId: text('box_id'),
  orgInn: varchar('org_inn', { length: 12 }),
  // Курсор ленты GetNewEvents. Именно IndexKey: afterEventId в V8 устарел.
  lastIndexKey: text('last_index_key'),
  lastEventAt: timestamp('last_event_at', { withTimezone: true }),
  // Отсечка первичной загрузки: уходит в сам запрос к Диадоку, поэтому история
  // ящика не перебирается. Фиксируется при заведении и не пересчитывается.
  backfillSince: timestamp('backfill_since', { withTimezone: true }),
  defaultSiteId: uuid('default_site_id').references(() => sites.id, { onDelete: 'set null' }),
  lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
  lastOkAt: timestamp('last_ok_at', { withTimezone: true }),
  lastError: text('last_error'),
  // Отчёт разведки ящика: какие типы документов там встречаются и сколько их.
  lastInventory: jsonb('last_inventory').$type<EdoInventoryReport>(),
  lastInventoryAt: timestamp('last_inventory_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Журнал событий ленты Диадока: по нему двигается курсор.
 *
 * Отдельно от журнала вложений намеренно. Событие может нести сообщение либо
 * патч к уже доставленному, патч может не содержать нового документа, а одна
 * сущность встречается в нескольких событиях. Ключ «сообщение + сущность»
 * состояния события не выражает — считая курсор по нему, мы бы либо застряли,
 * либо перескочили событие, то есть потеряли документ молча.
 */
export const edoEvents = pgTable(
  'edo_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    edoAccountId: uuid('edo_account_id')
      .notNull()
      .references(() => edoAccounts.id, { onDelete: 'cascade' }),
    eventId: text('event_id').notNull(),
    indexKey: text('index_key').notNull(),
    kind: text('kind').$type<'message' | 'patch'>().notNull().default('message'),
    eventAt: timestamp('event_at', { withTimezone: true }),
    // Терминальные статусы пропускают курсор дальше; 'pending' останавливает
    // продвижение на себе.
    status: text('status')
      .$type<'pending' | 'processed' | 'no_entities' | 'skipped_by_age' | 'failed'>()
      .notNull()
      .default('pending'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('edo_events_account_event_unique').on(t.edoAccountId, t.eventId),
    index('edo_events_account_status_idx').on(t.edoAccountId, t.status, t.createdAt),
  ],
);

/**
 * Журнал вложений: судьба каждого документа из ленты.
 *
 * Транспорт и маршрутизация разведены на два поля сознательно. Терминальность
 * для КУРСОРА определяет только транспорт: файл забран и сохранён — событие
 * можно пройти. Иначе первое же вложение, ждущее включения разбора, застопорило
 * бы весь ящик, и следующие за ним обычные УПД не импортировались бы никогда.
 */
export const edoReceipts = pgTable(
  'edo_receipts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    edoAccountId: uuid('edo_account_id')
      .notNull()
      .references(() => edoAccounts.id, { onDelete: 'cascade' }),
    eventId: text('event_id'),
    messageId: text('message_id').notNull(),
    entityId: text('entity_id').notNull(),
    documentType: text('document_type'),
    documentFunction: text('document_function'),
    documentVersion: text('document_version'),
    documentNumber: text('document_number'),
    documentDate: timestamp('document_date', { withTimezone: false, mode: 'date' }),
    counteragentBoxId: text('counteragent_box_id'),
    receivedAt: timestamp('received_at', { withTimezone: true }),
    transportStatus: text('transport_status')
      .$type<
        'fetching' | 'stored' | 'skipped' | 'too_large' | 'encrypted' | 'vanished' | 'failed'
      >()
      .notNull()
      .default('fetching'),
    routeStatus: text('route_status')
      .$type<'none' | 'imported' | 'awaiting' | 'routed' | 'duplicate' | 'not_applicable'>()
      .notNull()
      .default('none'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    rawS3Key: text('raw_s3_key'),
    contentSha256: varchar('content_sha256', { length: 64 }),
    // Что именно сохранено (миграция 0128). Прежде любое вложение ложилось в
    // хранилище как `.xml` с типом application/xml, а имя и тип нигде не
    // оставались — PDF нельзя было ни распознать, ни переразобрать позже.
    originalFilename: text('original_filename'),
    mimeType: varchar('mime_type', { length: 100 }),
    sizeBytes: integer('size_bytes'),
    // Чем разобрали: локальным парсером или силами Диадока. Нужно, чтобы чинить
    // парсер по фактам, а не по догадкам.
    parseSource: text('parse_source').$type<'local_xml' | 'diadoc_title'>(),
    sourceDocumentId: uuid('source_document_id').references(() => sourceDocuments.id, {
      onDelete: 'set null',
    }),
    replayRequestedAt: timestamp('replay_requested_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('edo_receipts_entity_unique').on(t.edoAccountId, t.messageId, t.entityId),
    index('edo_receipts_account_transport_idx').on(t.edoAccountId, t.transportStatus, t.createdAt),
  ],
);

export type EdoExportStatus = 'stored' | 'not_in_list' | 'failed';

/**
 * Реестр выгрузки УПД из Диадока в хранилище (миграция 0130).
 *
 * Отдельно от edo_receipts сознательно: журнал приёма принадлежит импорту и
 * двигает курсор ленты. Строки выгрузки в нём отрезали бы эти УПД от будущего
 * импорта. Здесь карточек нет — только файл в хранилище и строка о нём.
 *
 * `not_in_list` хранится, а не отбрасывается: это ответ на «что пришло, но не
 * взято», и по `seller_inns` повторный запуск понимает, что документ качать
 * незачем, пока ни один его продавец не попал в список.
 */
export const edoExportDocuments = pgTable(
  'edo_export_documents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    edoAccountId: uuid('edo_account_id')
      .notNull()
      .references(() => edoAccounts.id, { onDelete: 'cascade' }),
    messageId: text('message_id').notNull(),
    entityId: text('entity_id').notNull(),
    counteragentBoxId: text('counteragent_box_id'),
    documentType: text('document_type').notNull(),
    documentFunction: text('document_function'),
    documentNumber: text('document_number'),
    documentDate: timestamp('document_date', { withTimezone: false, mode: 'date' }),
    correctionNumber: text('correction_number'),
    sellerInns: text('seller_inns')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    supplierInn: varchar('supplier_inn', { length: 12 }),
    supplierName: text('supplier_name'),
    totalSum: numeric('total_sum', { precision: 18, scale: 2 }),
    vatSum: numeric('vat_sum', { precision: 18, scale: 2 }),
    itemsCount: integer('items_count'),
    contentCategory: text('content_category'),
    receivedAt: timestamp('received_at', { withTimezone: true }),
    status: text('status').$type<EdoExportStatus>().notNull(),
    lastError: text('last_error'),
    s3Key: text('s3_key'),
    contentSha256: varchar('content_sha256', { length: 64 }),
    sizeBytes: integer('size_bytes'),
    /** Редакция документа СБИС, по которой повторяется скачивание (миграция 0139). */
    providerRevisionId: text('provider_revision_id'),
    /**
     * ИдФайл из XML и отпечаток состава (миграция 0139) — вместе с content_sha256
     * признаки «та же УПД» между операторами (Диадок и СБИС), см.
     * domain/edo/export-identity.ts.
     */
    fileId: text('file_id'),
    contentKey: varchar('content_key', { length: 64 }),
    /** Сколько раз выгрузка документа не удалась (миграция 0132). */
    attempts: integer('attempts').notNull().default(0),
    /** Когда повторить; null у `failed` — окончательно, повтор только сбросом. */
    nextRetryAt: timestamp('next_retry_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    /**
     * Строки XML записаны в `edo_export_document_lines` (миграция 0170). NULL — не
     * индексирован: состав документа неизвестен (не путать с «0 строк»).
     */
    linesIndexedAt: timestamp('lines_indexed_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('edo_export_documents_entity_unique').on(t.edoAccountId, t.messageId, t.entityId),
    index('edo_export_documents_inn_idx').on(t.edoAccountId, t.supplierInn),
    index('edo_export_documents_retry_idx')
      .on(t.edoAccountId, t.nextRetryAt)
      .where(sql`${t.status} = 'failed'`),
    index('edo_export_documents_seller_inns_idx').using('gin', t.sellerInns),
    // Проверка ИНН поставщика ищет ту же УПД по дате (миграция 0138).
    index('edo_export_documents_document_date_idx')
      .on(sql`(${t.documentDate}::date)`)
      .where(sql`${t.documentDate} is not null`),
    index('edo_export_documents_box_idx')
      .on(t.counteragentBoxId)
      .where(sql`${t.counteragentBoxId} is not null`),
    // Поиск копий той же УПД у другого оператора (миграция 0139).
    index('edo_export_documents_sha_idx')
      .on(t.contentSha256)
      .where(sql`${t.status} = 'stored'`),
    index('edo_export_documents_file_id_idx')
      .on(t.fileId)
      .where(sql`${t.status} = 'stored' and ${t.fileId} is not null`),
    index('edo_export_documents_content_key_idx')
      .on(t.contentKey)
      .where(sql`${t.status} = 'stored' and ${t.contentKey} is not null`),
    check(
      'edo_export_documents_status_check',
      sql`${t.status} in ('stored', 'not_in_list', 'failed')`,
    ),
    check(
      'edo_export_documents_stored_has_file',
      sql`${t.status} <> 'stored' or (${t.s3Key} is not null and ${t.contentSha256} is not null)`,
    ),
  ],
);

/**
 * Индекс строк УПД реестра (миграция 0170): название, ПрТовРаб и суммы — чтобы
 * лёгкий режим ② и сверка видели состав документа (материалы / доп. расходы) без
 * чтения S3. XML неизменяем: строки пишутся один раз (приём в реестр, чтение
 * строк, скрипт edo-lines-backfill) и не меняются. `position` — порядок в XML,
 * ключ строки реестра; суммы — как в XML, без округления.
 */
export const edoExportDocumentLines = pgTable(
  'edo_export_document_lines',
  {
    exportDocumentId: uuid('export_document_id')
      .notNull()
      .references(() => edoExportDocuments.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    lineNo: integer('line_no'),
    nameRaw: text('name_raw').notNull(),
    unit: text('unit'),
    /** ПрТовРаб: 1 имущество, 2 работа, 3 услуга, 4 права, 5 иное. */
    itemKind: smallint('item_kind'),
    sumExVat: numeric('sum_ex_vat'),
    vatSum: numeric('vat_sum'),
    sum: numeric('sum'),
  },
  (t) => [
    primaryKey({ columns: [t.exportDocumentId, t.position] }),
    check('edo_export_document_lines_position_chk', sql`${t.position} >= 0`),
    check('edo_export_document_lines_item_kind_chk', sql`${t.itemKind} between 1 and 5`),
  ],
);

/**
 * Ручная правка диспетчера у строки юридической УПД: вид доп. расхода или «это
 * материал» (миграция 0170; запись — выпуск B). Свойство документа, не приёмки.
 * `lineKey` — position строки реестра или отпечаток содержимого позиции
 * `source_document_items` (позиции пересоздаются); `nameRaw` — сверка строки.
 */
export const updLineExpenseMarks = pgTable(
  'upd_line_expense_marks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    exportDocumentId: uuid('export_document_id').references(() => edoExportDocuments.id, {
      onDelete: 'cascade',
    }),
    sourceDocumentId: uuid('source_document_id').references(() => sourceDocuments.id, {
      onDelete: 'cascade',
    }),
    lineKey: text('line_key').notNull(),
    nameRaw: text('name_raw').notNull(),
    mark: text('mark').notNull(),
    setByUserId: uuid('set_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    setAt: timestamp('set_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('upd_line_expense_marks_export_unique')
      .on(t.exportDocumentId, t.lineKey)
      .where(sql`${t.exportDocumentId} is not null`),
    uniqueIndex('upd_line_expense_marks_source_unique')
      .on(t.sourceDocumentId, t.lineKey)
      .where(sql`${t.sourceDocumentId} is not null`),
    check(
      'upd_line_expense_marks_one_document_chk',
      sql`(${t.exportDocumentId} is null) <> (${t.sourceDocumentId} is null)`,
    ),
    check(
      'upd_line_expense_marks_mark_chk',
      sql`${t.mark} in ('delivery', 'loading', 'painting', 'processing', 'packaging', 'other', 'material')`,
    ),
  ],
);

/**
 * Постоянный курсор автопрохода выгрузки (миграция 0132).
 *
 * IndexKey Диадока действителен только для того же запроса ленты, поэтому
 * рядом хранится вся его идентичность: ящик, фильтры и отсечка по времени. При
 * расхождении проход ленту не читает — курсор сбрасывают удалением строки.
 */
export const edoExportCursors = pgTable('edo_export_cursors', {
  edoAccountId: uuid('edo_account_id')
    .primaryKey()
    .references(() => edoAccounts.id, { onDelete: 'cascade' }),
  boxId: text('box_id').notNull(),
  feedQuery: text('feed_query').notNull(),
  since: timestamp('since', { withTimezone: true }).notNull(),
  indexKey: text('index_key'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export type EdoExportRunScope = 'all' | 'list' | 'census';
export type EdoExportRunOutcome = 'running' | 'completed' | 'truncated' | 'stopped' | 'error';

/**
 * Журнал проходов выгрузки (миграция 0132). «Реестр проверен» — только
 * `scope = 'all'` с `feed_completed_at`: выгрузка по списку и перепись читают
 * ленту не ради полноты реестра.
 */
export const edoExportRuns = pgTable(
  'edo_export_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    edoAccountId: uuid('edo_account_id')
      .notNull()
      .references(() => edoAccounts.id, { onDelete: 'cascade' }),
    scope: text('scope').$type<EdoExportRunScope>().notNull(),
    trigger: text('trigger').$type<'auto' | 'script'>().notNull(),
    outcome: text('outcome').$type<EdoExportRunOutcome>().notNull().default('running'),
    truncateReason: text('truncate_reason').$type<'limit' | 'no_index_key'>(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    /** Лента дошла до пустой страницы — всё полученное к этому моменту прочитано. */
    feedCompletedAt: timestamp('feed_completed_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    indexKeyBefore: text('index_key_before'),
    indexKeyAfter: text('index_key_after'),
    eventsSeen: integer('events_seen').notNull().default(0),
    stored: integer('stored').notNull().default(0),
    failed: integer('failed').notNull().default(0),
    retried: integer('retried').notNull().default(0),
    census: integer('census').notNull().default(0),
    error: text('error'),
  },
  (t) => [
    index('edo_export_runs_account_idx').on(t.edoAccountId, t.startedAt),
    check('edo_export_runs_scope_check', sql`${t.scope} in ('all', 'list', 'census')`),
    check('edo_export_runs_trigger_check', sql`${t.trigger} in ('auto', 'script')`),
    check(
      'edo_export_runs_outcome_check',
      sql`${t.outcome} in ('running', 'completed', 'truncated', 'stopped', 'error')`,
    ),
    check(
      'edo_export_runs_truncate_reason_check',
      sql`${t.truncateReason} is null or ${t.truncateReason} in ('limit', 'no_index_key')`,
    ),
  ],
);

export type EdoCensusCategory = 'scan' | 'invoice' | 'waybill';

/**
 * Перепись документов, которые выгрузка не берёт (миграция 0132): сканы,
 * счета-фактуры, накладные. Только метаданные, без скачивания — ответ на
 * «шлёт ли поставщик что-то вместо УПД». Все поля, кроме ключей, — как
 * прислал отправитель, поэтому текстом: перепись не должна падать на данных.
 */
export const edoExportCensus = pgTable(
  'edo_export_census',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    edoAccountId: uuid('edo_account_id')
      .notNull()
      .references(() => edoAccounts.id, { onDelete: 'cascade' }),
    messageId: text('message_id').notNull(),
    entityId: text('entity_id').notNull(),
    documentType: text('document_type'),
    category: text('category').$type<EdoCensusCategory>().notNull(),
    documentNumber: text('document_number'),
    documentDate: date('document_date', { mode: 'string' }),
    numberSource: text('number_source'),
    fileName: text('file_name'),
    contentSize: bigint('content_size', { mode: 'number' }),
    counteragentBoxId: text('counteragent_box_id'),
    fromTitle: text('from_title'),
    totalSum: text('total_sum'),
    /** В том же сообщении есть выгружаемая УПД — тогда скан скорее приложение к ней. */
    messageHasUtd: boolean('message_has_utd').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('edo_export_census_entity_unique').on(t.edoAccountId, t.messageId, t.entityId),
    index('edo_export_census_received_idx').on(t.receivedAt),
    check('edo_export_census_category_check', sql`${t.category} in ('scan', 'invoice', 'waybill')`),
  ],
);

export const mailAccounts = pgTable('mail_accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  host: text('host').notNull(),
  port: integer('port').notNull().default(993),
  useTls: boolean('use_tls').notNull().default(true),
  username: text('username').notNull(),
  passwordEncrypted: text('password_encrypted').notNull(),
  folder: text('folder').notNull().default('INBOX'),
  // IMAP UID доходит до 2^32-1 — int4 переполняется.
  lastUid: bigint('last_uid', { mode: 'number' }),
  // Смена UIDVALIDITY означает, что прежние UID больше не действительны и
  // watermark надо сбрасывать, иначе письма пропускаются или дублируются.
  uidValidity: bigint('uid_validity', { mode: 'number' }),
  isActive: boolean('is_active').notNull().default(true),
  // 'request' — исторический ящик заявок (письмо сразу разбирается LLM);
  // 'document' — ящик подрядчиков, письма попадают в карантин и ждут оператора.
  purpose: text('purpose').notNull().default('request'),
  // Поллинг включается ОТДЕЛЬНО от is_active: ящик можно завести и проверить
  // до того, как его начнёт опрашивать воркер.
  pollEnabled: boolean('poll_enabled').notNull().default(false),
  // Лиз с владельцем и токеном: снять или продлить может только тот экземпляр
  // воркера, который его взял, поэтому перезапущенный процесс не отбирает лиз
  // у живого.
  pollLeaseOwner: uuid('poll_lease_owner'),
  pollLeaseToken: uuid('poll_lease_token'),
  pollLeaseUntil: timestamp('poll_lease_until', { withTimezone: true }),
  // Предзаполнение карточки разбора, если для письма не нашлось правила.
  defaultSiteId: uuid('default_site_id').references(() => sites.id, { onDelete: 'set null' }),
  defaultDirection: sourceDirectionEnum('default_direction'),
  defaultContractorId: uuid('default_contractor_id').references(() => counterparties.id, {
    onDelete: 'set null',
  }),
  // Антишумовой фильтр отправителей, НЕ подтверждение личности: From
  // подделывается, поэтому автообработка по нему одному невозможна.
  senderAllowlist: text('sender_allowlist').array(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const llmProviders = pgTable('llm_providers', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  kind: llmKindEnum('kind').notNull(),
  // Legacy: до 0020 ключ и base URL хранились здесь, теперь — в llm_provider_credentials по kind.
  // Колонки оставлены NULLABLE как страховка; следующей миграцией DROP.
  apiBaseUrl: text('api_base_url'),
  model: text('model').notNull(),
  apiKeyEncrypted: text('api_key_encrypted'),
  temperature: numeric('temperature', { precision: 4, scale: 2 }).notNull().default('0.2'),
  maxTokens: integer('max_tokens').notNull().default(16384),
  isDefault: boolean('is_default').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const llmProviderCredentials = pgTable('llm_provider_credentials', {
  kind: llmKindEnum('kind').primaryKey(),
  apiBaseUrl: text('api_base_url').notNull(),
  apiKeyEncrypted: text('api_key_encrypted').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const prompts = pgTable(
  'prompts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    docKind: text('doc_kind').notNull(),
    name: text('name').notNull(),
    content: text('content').notNull(),
    isActive: boolean('is_active').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('prompts_active_per_kind')
      .on(t.docKind)
      .where(sql`${t.isActive} = true`),
    index('prompts_doc_kind_idx').on(t.docKind),
  ],
);

// ─── Source documents (UPD + Requests) ─────────────────────────────────────

export const sourceDocuments = pgTable(
  'source_documents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: sourceKindEnum('kind').notNull(),
    direction: sourceDirectionEnum('direction').notNull().default('inbound'),
    status: sourceStatusEnum('status').notNull().default('parsed'),
    supplierId: uuid('supplier_id').references(() => counterparties.id, { onDelete: 'set null' }),
    // Связь со справочником поставщиков (suppliers, 982+ записей, импорт из
    // JSON заказчика). Для новых распознанных УПД пишем СЮДА, а supplier_id
    // (на counterparties) оставляем NULL — поставщики ≠ контрагенты. Для
    // исторических УПД эта колонка NULL, supplier_id заполнен по-старому.
    // DTO supplierName собирает имя через COALESCE(suppliers.name, counterparties.name).
    // См. миграцию 0064_supplier_directory_link.
    supplierDirectoryId: uuid('supplier_directory_id').references(() => suppliers.id, {
      onDelete: 'set null',
    }),
    recipientId: uuid('recipient_id').references(() => counterparties.id, { onDelete: 'set null' }),
    contractorId: uuid('contractor_id').references(() => counterparties.id, {
      onDelete: 'set null',
    }),
    recipientMolId: uuid('recipient_mol_id').references(() => responsiblePersons.id, {
      onDelete: 'set null',
    }),
    // Кто проставил получателя (contractor_id либо МОЛ) у inbound-документа:
    //   null         — не задавали ни человек, ни автоматика;
    //   'manual'     — человек: подрядчик, МОЛ или явная очистка поля;
    //   'auto_buyer' — резолвер по ИНН покупателя из графы 6.
    //
    // Нужно, чтобы второй проход распознавания не возвращал подрядчика, которого
    // менеджер сознательно очистил: одного «contractor_id is null» для этого не
    // хватает. RBAC роли contractor значение 'auto_buyer' НЕ признаёт —
    // содержимое публично загруженного файла недоверенное, см. lib/contractor-scope.ts.
    // Только для direction='inbound'; см. миграцию 0088.
    recipientSource: text('recipient_source').$type<'manual' | 'auto_buyer'>(),
    // ─── Стороны САМОГО документа (распознаются), а не операционные получатели ───
    //
    // recipient_id и contractor_id выбирает человек: первый — получатель
    // отгрузки, второй — подрядчик на объекте, и на нём висят права роли
    // contractor, ключ идемпотентности пакета и путь в S3. Покупатель и
    // грузополучатель из шапки УПД — совсем другая сущность, поэтому у них
    // свои колонки.
    //
    // *_name_raw — источник истины, а FK лишь нормализация: графу 4 печатают
    // без ИНН («Грузополучатель и его адрес ООО "СУ-10", Россия, …»), а
    // counterparties.inn NOT NULL — связать такую сторону не с чем.
    buyerId: uuid('buyer_id').references(() => counterparties.id, { onDelete: 'set null' }),
    buyerNameRaw: text('buyer_name_raw'),
    consigneeId: uuid('consignee_id').references(() => counterparties.id, {
      onDelete: 'set null',
    }),
    consigneeNameRaw: text('consignee_name_raw'),
    // ИНН сторон — как напечатан в документе. Показываем его в списке под
    // названием стороны; справочник (suppliers.inn / counterparties.inn по FK)
    // остаётся запасным путём для документов, распознанных до миграции 0095.
    //
    // Поставщик здесь тоже нужен, хотя FK на suppliers почти всегда заполнен:
    // справочную запись правят люди, а это поле отвечает на другой вопрос —
    // что стояло в документе. По той же причине ручная правка поставщика в
    // карточке обнуляет supplier_inn_raw, а не пишет туда введённое значение.
    //
    // text без CHECK: в документах попадаются ИНН с пробелами, 11 знаков и
    // подписью «ИНН …». Нормализует код (normalizeInn), БД не отбраковывает —
    // иначе распознанный документ терялся бы целиком.
    supplierInnRaw: text('supplier_inn_raw'),
    buyerInnRaw: text('buyer_inn_raw'),
    consigneeInnRaw: text('consignee_inn_raw'),
    // Состояние второго прохода распознавания (текст → картинка).
    //
    // Отдельная колонка, а НЕ parse_error_details: те перезаписываются целиком
    // в конце каждого разбора и при успехе становятся null — маркер «повтор уже
    // заказан» там бы не пережил собственный успешный проход, и документ гонял
    // бы задания по кругу.
    //
    // { state: 'queued'|'done', requestedAt, mode: 'vision',
    //   outcome?: 'replaced'|'kept_baseline'|'vision_failed', error?: string }
    secondPass: jsonb('second_pass'),
    // Состояние РУЧНОГО повторного распознавания (кнопка «Распознать повторно»)
    // вместе со снимком того, что было до попытки.
    //
    // Снимок здесь не для истории, а для отката: неудачный повтор обязан вернуть
    // документ в прежний вид целиком, а маршрут к этому моменту уже сменил
    // статус и обнулил second_pass. Хранить снимок в parse_error_details нельзя
    // по той же причине, по которой там не живёт second_pass, — они
    // перезаписываются каждым разбором.
    //
    // { state: 'queued'|'processing'|'succeeded'|'failed', generation, at, by,
    //   reason?, snapshot: { status, parseErrorCode, parseErrorDetails,
    //   validation, processedAt, secondPass } }
    reparse: jsonb('reparse').$type<Record<string, unknown> | null>(),
    // Чем документ был разобран в последний раз (ParseMode из worker.ts).
    // Нужен повтору: он обязан пойти ТЕМ ЖЕ путём, иначе М-15 уедет на
    // УПД-промпт, а логический УПД из комплекта фото — на разбор всего файла.
    parseMode: text('parse_mode'),
    // Каким промптом разобрана накладная: 'transport_waybill_1t' либо NULL —
    // активным промптом ТН-2116/ОС-2. Повторный разбор обязан идти тем же
    // промптом, иначе выберет «свой» документ по batch_index из чужого набора.
    waybillPromptKind: text('waybill_prompt_kind'),
    // Позиция документа в пакете накладных (индекс в parsed.documents у
    // parseWaybillBatch). Постоянная привязка результата повтора к строке:
    // сопоставление по номеру не годится там, где номер и распознан неверно —
    // ровно в том случае, ради которого повтор и запускают.
    batchIndex: integer('batch_index'),
    siteId: uuid('site_id').references(() => sites.id, { onDelete: 'set null' }),
    docNumber: text('doc_number'),
    docDate: timestamp('doc_date', { withTimezone: false, mode: 'date' }),
    totalSum: numeric('total_sum', { precision: 18, scale: 2 }),
    vatSum: numeric('vat_sum', { precision: 18, scale: 2 }),
    expectedDate: timestamp('expected_date', { withTimezone: false, mode: 'date' }),
    origin: sourceOriginEnum('origin').notNull(),
    edoAccountId: uuid('edo_account_id').references(() => edoAccounts.id, { onDelete: 'set null' }),
    providerMessageId: text('provider_message_id'),
    // Сущность (вложение) внутри сообщения ЭДО. Одно сообщение Диадока может
    // нести несколько документов, и без этой части ключа второй из них молча не
    // вставлялся бы. У записей до 0124 и у всех не-ЭДО документов — пустая строка.
    providerEntityId: text('provider_entity_id').notNull().default(''),
    mailAccountId: uuid('mail_account_id').references(() => mailAccounts.id, {
      onDelete: 'set null',
    }),
    messageId: text('message_id'),
    messageReceivedAt: timestamp('message_received_at', { withTimezone: true }),
    llmProviderId: uuid('llm_provider_id').references(() => llmProviders.id, {
      onDelete: 'set null',
    }),
    llmConfidence: numeric('llm_confidence', { precision: 4, scale: 3 }),
    parsedAt: timestamp('parsed_at', { withTimezone: true }).notNull().defaultNow(),
    parseError: text('parse_error'),
    parseErrorCode: text('parse_error_code'),
    parseErrorDetails: jsonb('parse_error_details').$type<Record<string, unknown> | null>(),
    jobId: text('job_id'),
    jobAttempts: integer('job_attempts').notNull().default(0),
    // Новые поколения recovery; BullMQ retries внутри поколения учитываются
    // отдельно в job_attempts.
    recoveryAttempts: integer('recovery_attempts').notNull().default(0),
    contentHash: varchar('content_hash', { length: 64 }),
    originalFilename: text('original_filename'),
    queuedAt: timestamp('queued_at', { withTimezone: true }),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    validation: jsonb('validation').$type<UpdValidation | null>(),
    // След правила восстановления количества (миграция 0123). Отдельной
    // колонкой, а не внутри parse_error_details: тот обнуляется после удачной
    // сверки и целиком заменяется веткой подтверждённого дубля, а след нужен
    // для отката — в нём исходное количество, версия разбора и состояние
    // записи. Служебное поле: веб его не читает, в контракты не входит.
    qtyRepair: jsonb('qty_repair').$type<QtyRepairTrace | null>(),
    // Строгое правило потери десятичной запятой ×1000 (миграция 0129).
    qtyScale: jsonb('qty_scale').$type<QtyScaleTrace | null>(),
    // След правила количества по графам товарной накладной ТОРГ-12 (миграция
    // 0125). Отдельно от qty_repair: у правил разные поводы срабатывания и
    // разные режимы, и смешанный след нельзя было бы ни прочитать, ни
    // откатить. Служебное поле: веб его не читает, в контракты не входит.
    torg12Qty: jsonb('torg12_qty').$type<Torg12QtyTrace | null>(),
    // След проверки ИНН поставщика (миграция 0138, SUPPLIER_INN_CHECK): что
    // прочитала модель, что стало итогом и откуда исправлено. В режиме on
    // исправленный ИНН ложится и в supplier_inn_raw — исходный живёт здесь.
    supplierInnCheck: jsonb('supplier_inn_check').$type<SupplierInnCheckTrace | null>(),
    // След решения «копия оставлена как новая поставку» (миграция 0148):
    // кто, когда, с каким комментарием и какие операции были у такого же
    // документа в момент решения. Пишет только resolve-duplicate action='keep'.
    // Отдельной колонкой: parse_error_details перезаписывает пересчёт исхода
    // при правке позиций. В /sync не уходит.
    duplicateResolution: jsonb('duplicate_resolution').$type<DuplicateResolutionTrace | null>(),
    // Единое название сторон (миграция 0158, domain/directories/party-canonical.ts):
    // ссылка на запись «Контрагентов заказчика», которую портал показывает вместо
    // прочитанного *_name_raw, и след сопоставления по каждой стороне. Прочитанное
    // и buyer_id/consignee_id не меняются. В /sync не уходит.
    buyerCustomerCounterpartyId: uuid('buyer_customer_counterparty_id').references(
      () => customerCounterparties.id,
      { onDelete: 'set null' },
    ),
    consigneeCustomerCounterpartyId: uuid('consignee_customer_counterparty_id').references(
      () => customerCounterparties.id,
      { onDelete: 'set null' },
    ),
    partyCanonical: jsonb('party_canonical').$type<PartyCanonicalTrace | null>(),
    // Пользователь, загрузивший УПД через /upload-upd или /upload-upd-pdf.
    // Для EDO/mail-полученных документов — NULL (poller, не юзер).
    // Используется мобильным клиентом для отображения контакта менеджера
    // в шапке списка материалов на 1 Этапе приёмки.
    createdByUserId: uuid('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    version: integer('version').notNull().default(1),
    // Техническая запись пакета: создаётся при загрузке, живёт до разбора и
    // удаляется воркером. Флаг, а не эвристика «kind + наличие bundle»: у
    // реальных ТН тот же kind. Такие записи исключаются из /sync, списка и
    // экспорта — иначе они уезжают на планшет и висят там фантомом.
    isTechnical: boolean('is_technical').notNull().default(false),
    dispatchGeneration: integer('dispatch_generation').notNull().default(0),
    // Ссылка на пакет загрузки (см. sourceBundles). Один пакет может породить
    // N source_documents — например ТН-2116 + ОС-2 из одной пачки фото.
    bundleId: uuid('bundle_id').references((): AnyPgColumn => sourceBundles.id, {
      onDelete: 'set null',
    }),
    // УПД, загруженная диспетчером в карточке приёмки вместо УПД из ЭДО (0165):
    // приёмка, куда её загрузили. Такой документ — юридическая УПД приёмки,
    // а не обычный скан: связан с приёмкой через delivery_edo_matches, не уходит
    // на планшет, не привязывается через «Привязать УПД» и не проверяется на
    // дубликаты. NULL — обычный документ.
    legalUploadDeliveryId: uuid('legal_upload_delivery_id').references(
      (): AnyPgColumn => deliveries.id,
      { onDelete: 'set null' },
    ),
    // Реквизиты счёта-фактуры из XML УПД (0171): функция (СЧФДОП/ДОП/СЧФ),
    // исправление, ИНН/КПП продавца. Ручная XML-УПД и карточка Диадока; у сканов NULL.
    invoiceMeta: jsonb('invoice_meta').$type<InvoiceMeta>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('source_edo_message_unique')
      .on(t.edoAccountId, t.providerMessageId, t.providerEntityId)
      .where(sql`${t.edoAccountId} is not null`),
    uniqueIndex('source_mail_message_unique')
      .on(t.mailAccountId, t.messageId)
      .where(sql`${t.mailAccountId} is not null`),
    index('source_kind_doc_date_idx')
      .on(t.docDate)
      .where(sql`${t.kind} = 'upd'`),
    index('source_kind_expected_date_idx')
      .on(t.expectedDate)
      .where(sql`${t.kind} = 'request'`),
    index('source_direction_idx').on(t.direction),
    index('source_upd_dedup_idx')
      .on(t.supplierId, t.docNumber, t.docDate)
      .where(
        sql`${t.kind} = 'upd' and ${t.supplierId} is not null and ${t.docNumber} is not null and ${t.docDate} is not null`,
      ),
    // Параллельный дедуп-индекс для УПД, ссылающихся на справочник suppliers
    // (новый путь распознавания после 0064). Существующий source_upd_dedup_idx
    // остаётся работать для исторических УПД, привязанных к counterparties.
    index('source_upd_dedup_directory_idx')
      .on(t.supplierDirectoryId, t.docNumber, t.docDate)
      .where(
        sql`${t.kind} = 'upd' and ${t.supplierDirectoryId} is not null and ${t.docNumber} is not null and ${t.docDate} is not null`,
      ),
    index('source_contractor_idx')
      .on(t.contractorId)
      .where(sql`${t.contractorId} is not null`),
    index('source_site_idx')
      .on(t.siteId)
      .where(sql`${t.siteId} is not null`),
    index('source_documents_created_by_idx')
      .on(t.createdByUserId)
      .where(sql`${t.createdByUserId} is not null`),
    index('source_documents_content_hash_idx')
      .on(t.contractorId, t.contentHash)
      .where(sql`${t.contentHash} is not null`),
    index('source_documents_unfinished_idx')
      .on(t.status, t.parsedAt)
      .where(sql`${t.status} in ('queued', 'processing')`),
    index('source_documents_bundle_idx')
      .on(t.bundleId)
      .where(sql`${t.bundleId} is not null`),
    index('source_documents_legal_upload_idx')
      .on(t.legalUploadDeliveryId)
      .where(sql`${t.legalUploadDeliveryId} is not null`),
    // Готовность УПД к приёмке стережёт код (domain/edo/upd-outcome.ts), а не
    // база: там же проверяется полнота списка позиций, которую CHECK выразить
    // не может. Базе остаётся единственный реквизит, без которого документ не
    // опознать, — номер. Дата и сумма необязательны с миграции 0107: на
    // фотографии шапочная сумма часто не пропечатана, а подставлять вместо
    // даты документа дату поставки нельзя.
    check(
      'source_upd_required',
      sql`(${t.kind} <> 'upd') or (${t.status} <> 'parsed') or (${t.docNumber} is not null)`,
    ),
  ],
);

// Пакет файлов одной загрузки накладных. Один пакет может породить N
// source_documents разных форм (ТН-2116 + ОС-2 в одной пачке фото).
// Уникальность по bundle_hash обеспечивает идемпотентность при
// повторной загрузке того же набора файлов.
export const sourceBundles = pgTable(
  'source_bundles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    bundleHash: varchar('bundle_hash', { length: 64 }).notNull(),
    // Хеш только от байтов файлов (то же, что bundle_hash) — вынесен отдельно,
    // потому что bundle_hash уходит вместе со старым unique.
    contentHash: varchar('content_hash', { length: 64 }),
    // Ключ идемпотентности СО SCOPE: объект, направление, получатель, дата
    // плюс content_hash. Уникальность по одному лишь bundle_hash склеивает тот
    // же УПД, загруженный на разные объекты, и молча возвращает чужой пакет.
    // NOT NULL + UNIQUE навешивает contract-миграция, после перевода writers.
    idempotencyKey: text('idempotency_key'),
    origin: sourceOriginEnum('origin'),
    // Sub-пакет накладной ссылается на родительский.
    parentBundleId: uuid('parent_bundle_id').references((): AnyPgColumn => sourceBundles.id, {
      onDelete: 'set null',
    }),
    // Счётчик НАМЕРЕННЫХ запусков разбора: входит в dispatch ID, поэтому
    // повторный разбор получает новый jobId и реально выполняется.
    dispatchGeneration: integer('dispatch_generation').notNull().default(0),
    // Текущая пакетная попытка. NULL допустим у legacy-строк: сторож умеет
    // восстановить канонический ключ из типа пакета и поколения.
    jobId: text('job_id'),
    recoveryAttempts: integer('recovery_attempts').notNull().default(0),
    // Счётчик попыток ЗАГРУЗКИ (не разбора). Инкрементируется при приёме и при
    // takeover брошенной попытки; блокировка строки пакета сериализует
    // конкурентов, поэтому отдельный счётчик не нужен. Текущее значение — то,
    // которое считается «живым»: строки реестра и попытки с меньшим поколением
    // относятся к брошенным загрузкам и в разбор не идут.
    activeUploadGeneration: integer('active_upload_generation').notNull().default(0),
    direction: sourceDirectionEnum('direction').notNull(),
    siteId: uuid('site_id').references(() => sites.id, { onDelete: 'set null' }),
    contractorId: uuid('contractor_id').references(() => counterparties.id, {
      onDelete: 'set null',
    }),
    recipientMolId: uuid('recipient_mol_id').references(() => responsiblePersons.id, {
      onDelete: 'set null',
    }),
    expectedDate: timestamp('expected_date', { mode: 'date' }),
    // queued | processing | parsed | parse_failed
    status: text('status').notNull().default('queued'),
    parseErrorCode: text('parse_error_code'),
    parseErrorMessage: text('parse_error_message'),
    docCount: integer('doc_count').notNull().default(0),
    // Тип пакета: 'upd' | 'waybill' | 'mixed'. Для нового единого входа
    // (/upload-documents) ставится 'mixed'; старые waybill-bundle создавались
    // до router'а и имеют NULL. Основной дискриминатор маршрута в worker — это
    // job.data.mode, kind здесь резервный признак для отчётности/диагностики.
    kind: text('kind'),
    // Как собран пакет (см. миграцию 0096):
    //   legacy     — «файл = документ», группировать нельзя;
    //   logical_v1 — «логический УПД = документ», группа = корневой пакет.
    // Уже загруженные пакеты остаются legacy навсегда: внутри них страницы
    // одной УПД лежат отдельными документами, и показ их одной поставкой
    // задвоил бы материалы.
    assemblyVersion: text('assembly_version').notNull().default('legacy'),
    // Поколение, которое РАЗРЕШЕНО показывать. Выставляется той же транзакцией,
    // что публикует собранный набор. NULL — публиковать нечего: legacy-пакет
    // либо сборка не завершилась, и промежуточные документы наружу не идут.
    publishedGeneration: integer('published_generation'),
    // Версия состава группы: растёт и при изменении набора документов, и при
    // изменении реквизитов/позиций любого из них. Планшет сверяет её при
    // создании приёмки — «состав тот же, но суммы другие» тоже расхождение.
    groupRevision: integer('group_revision').notNull().default(1),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('source_bundles_bundle_hash_unique').on(t.bundleHash),
    // Канонический ключ пакета. Частичный: пакеты накладных и строки,
    // созданные до перевода writers, живут с NULL и под уникальность не идут.
    uniqueIndex('source_bundles_idempotency_key_unique')
      .on(t.idempotencyKey)
      .where(sql`${t.idempotencyKey} is not null`),
    // Поиск пакета-двойника: та же пачка файлов в другом scope. Нужен ради
    // пометки менеджеру, переиспользование идёт по ключу выше.
    index('source_bundles_content_hash_idx')
      .on(t.contentHash)
      .where(sql`${t.contentHash} is not null`),
    index('source_bundles_parent_idx')
      .on(t.parentBundleId)
      .where(sql`${t.parentBundleId} is not null`),
    // «Машина» — корневой пакет (миграция 0154). Предикат видимости планшета,
    // счётчик документов машины и бампы ревизии соединяют пакеты условием
    // coalesce(parent_bundle_id, id) = root.id; parent_idx выше его не
    // обслуживает (только parent_bundle_id и только не-NULL). Выражение обязано
    // буквально совпадать с запросами, иначе планировщик индекс не возьмёт.
    index('source_bundles_root_idx').on(sql`coalesce(${t.parentBundleId}, ${t.id})`),
  ],
);

// Попытка ЗАГРУЗКИ пакета: uploading → accepted | abandoned.
//
// Между резервированием пакета и финальной транзакцией лежит заливка в S3.
// Без явного состояния попытки это окно неразличимо снаружи: пакет в queued
// может означать и «файлы ещё летят», и «процесс умер на середине». Первое
// нельзя трогать, второе нужно вычистить — отсюда lease владельца.
//
// lease_until нужен и для fencing: медленная попытка, потерявшая владение,
// не имеет права завершиться успехом, поэтому финальная транзакция проверяет
// generation = source_bundles.active_upload_generation.
export const bundleUploadAttempts = pgTable(
  'bundle_upload_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    bundleId: uuid('bundle_id')
      .notNull()
      .references(() => sourceBundles.id, { onDelete: 'cascade' }),
    generation: integer('generation').notNull(),
    // uploading | accepted | abandoned
    state: text('state').notNull().default('uploading'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('bundle_upload_attempts_generation_unique').on(t.bundleId, t.generation),
    // Sweeper ищет только просроченные незавершённые попытки.
    index('bundle_upload_attempts_stale_idx')
      .on(t.leaseUntil)
      .where(sql`${t.state} = 'uploading'`),
  ],
);

// Реестр входных файлов пачки: одна ПОСТОЯННАЯ строка на КАЖДЫЙ принятый файл —
// что классификатор определил, каким парсером обработали, что создали и чем всё
// закончилось. Аудит, источник страницы результата импорта и единственное
// место, по которому можно сверить «всё принятое дошло до результата».
//
// Раньше это был журнал одного прогона: router очищал его перед каждым разбором,
// а перечень файлов жил в attachments служебной записи, которая удаляется в
// конце. Файл, упавший при разборе, не оставлял следов вообще. Теперь строка
// заводится при приёме и переживает и разбор, и удаление служебной записи.
//
// Принцип «не пишем наугад» сохраняется: неуверенные файлы остаются со
// status='needs_review' и НЕ создают source_documents.
export const bundleImportItems = pgTable(
  'bundle_import_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    bundleId: uuid('bundle_id')
      .notNull()
      .references(() => sourceBundles.id, { onDelete: 'cascade' }),
    sourceFilename: text('source_filename').notNull(),
    // Ключ объекта в S3 — идентификатор входного файла, по которому идёт upsert
    // и повторный прогон отличает уже обработанное. NOT NULL навесит
    // contract-миграция: у legacy-строк ключа нет и восстановить его неоткуда.
    inputS3Key: text('input_s3_key'),
    mimeType: varchar('mime_type', { length: 255 }),
    sizeBytes: integer('size_bytes'),
    // SHA-256 содержимого (hex). Отвечает на вопрос, на который хеш пачки
    // ответить не может: какой из присланных СЕЙЧАС файлов соответствует вон
    // той строке реестра. Нужно при дозагрузке пакета, часть файлов которого не
    // дошла до S3: имена у поставщиков повторяются, порядок человек меняет, а
    // содержимое различает однозначно. NULL у строк до миграции 0106.
    contentSha256: text('content_sha256'),
    // Поколение попытки загрузки: строки прошлых поколений относятся к
    // брошенным загрузкам и в разбор не идут.
    uploadGeneration: integer('upload_generation'),
    // Порядок файла внутри пачки (0-based). Без него набор фотографий нельзя
    // разложить в страницы: «вторая страница» определяется соседством с
    // первой, а выборка из реестра порядка не гарантирует. NULL у строк,
    // созданных до миграции 0096.
    inputOrder: integer('input_order'),
    // Что собирались делать с файлом, известно уже при приёме:
    //   auto       — классифицировать и распознать, если тип подтверждён;
    //   store_only — файл из зоны «Дополнительные документы»: только сохранить.
    // Отвечает на другой вопрос, чем status («чем кончилось»), поэтому колонка
    // отдельная: у skipped иначе неразличимы «человек сказал не распознавать» и
    // «тип определить не удалось».
    processingMode: text('processing_mode').notNull().default('auto'),
    // upd | transport_waybill | os2_transfer | m15 | supplementary | unknown
    detectedKind: text('detected_kind'),
    confidence: numeric('confidence', { precision: 4, scale: 3 }),
    // parseUpdXlsx | parseUpdPdf | tryParseTextUpdBundle | parseWaybillBatch | none
    parserUsed: text('parser_used'),
    // uploading | accepted | created | needs_review | skipped | failed
    status: text('status').notNull().default('needs_review'),
    reason: text('reason'),
    // ID созданных source_documents (обычно 0 или 1; multi-UPD → один агрегат)
    createdDocumentIds: jsonb('created_document_ids').$type<string[]>().notNull().default([]),
    // Накладная разворачивается в ДОЧЕРНИЙ пакет, поэтому у итогового документа
    // bundle_id уже не родительский — связь на sub-пакет нужна явная.
    subBundleId: uuid('sub_bundle_id').references((): AnyPgColumn => sourceBundles.id, {
      onDelete: 'set null',
    }),
    // КОНЕЧНОЕ состояние файла, а не решение router'а: status='created' значит
    // лишь «дочернее задание поставлено», документ после этого ещё может уйти в
    // parse_failed. Счётчики и «Требует внимания» смотрят сюда.
    effectiveStatus: text('effective_status'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolvedByUserId: uuid('resolved_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    // Документ, заведённый менеджером вручную по этому файлу.
    manualDocumentId: uuid('manual_document_id').references((): AnyPgColumn => sourceDocuments.id, {
      onDelete: 'set null',
    }),
    // Документ, заведённый по этому файлу автоматически, — в том числе
    // заглушка для файла, из которого распознавания не вышло.
    //
    // Дублирует created_document_ids намеренно: тот jsonb без FK, и после
    // удаления документа продолжает указывать в пустоту. Проверять по нему
    // «документ уже есть» нельзя, а здесь БД сама обнулит ссылку. Пара
    // (stub_document_id, resolved_at) и отвечает на вопрос «нужно ли заводить
    // документ по этому файлу»: NULL + NULL — нужно, см. stub-documents.ts.
    stubDocumentId: uuid('stub_document_id').references((): AnyPgColumn => sourceDocuments.id, {
      onDelete: 'set null',
    }),
    metadata: jsonb('metadata'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Ключ upsert'а. Частичный: legacy-строки с NULL под него не попадают.
    uniqueIndex('bundle_import_items_input_file_unique')
      .on(t.bundleId, t.inputS3Key, t.uploadGeneration)
      .where(sql`${t.inputS3Key} is not null`),
    index('bundle_import_items_unresolved_idx')
      .on(t.effectiveStatus)
      .where(sql`${t.effectiveStatus} is not null and ${t.resolvedAt} is null`),
    // Нужен самой БД: без него ON DELETE SET NULL сканирует реестр целиком на
    // каждое удаление документа.
    index('bundle_import_items_stub_document_idx')
      .on(t.stubDocumentId)
      .where(sql`${t.stubDocumentId} is not null`),
  ],
);

// Манифест сегментов пакета: сегмент = один ЛОГИЧЕСКИЙ УПД, собранный из
// страниц (страницы могут лежать в разных файлах — россыпь фотографий).
//
// Манифест сохраняется, а не живёт в памяти задания, ради идемпотентности:
// повтор упавшего задания находит сегмент по (пакет, поколение, индекс) и не
// создаёт второй комплект документов. Публикация проставляет
// sourceDocumentId и publishedAt всем сегментам поколения одной транзакцией —
// до этого документов сегмента наружу не видно.
export const bundleSegments = pgTable(
  'bundle_segments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    bundleId: uuid('bundle_id')
      .notNull()
      .references(() => sourceBundles.id, { onDelete: 'cascade' }),
    generation: integer('generation').notNull(),
    segmentIndex: integer('segment_index').notNull(),
    sourceDocumentId: uuid('source_document_id').references(() => sourceDocuments.id, {
      onDelete: 'set null',
    }),
    // PageRef[]: { registryItemId, inputOrder, pageInFile } — адрес каждой
    // страницы, переживающий пересборку и разделение документов.
    // registryItemId допускает null: у пакетов, принятых до появления реестра,
    // строки нет вовсе, и адресом остаётся порядковый номер файла.
    pageRefs: jsonb('page_refs')
      .$type<Array<{ registryItemId: string | null; inputOrder: number; pageInFile: number }>>()
      .notNull()
      .default([]),
    // normal | fallback | uncertain (см. segmentUpdPages). Поколение с
    // fallback/uncertain не публикуется автоматически — разбирает менеджер.
    confidence: text('confidence'),
    docNumber: text('doc_number'),
    docDate: timestamp('doc_date', { mode: 'date' }),
    // Не смешивать с generation: тот адресует манифест сборки, этот —
    // поколение попытки распознавания сегмента.
    dispatchGeneration: integer('dispatch_generation').notNull().default(0),
    recoveryAttempts: integer('recovery_attempts').notNull().default(0),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('bundle_segments_slot_unique').on(t.bundleId, t.generation, t.segmentIndex),
    index('bundle_segments_document_idx')
      .on(t.sourceDocumentId)
      .where(sql`${t.sourceDocumentId} is not null`),
  ],
);

export const sourceDocumentItems = pgTable('source_document_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  sourceDocumentId: uuid('source_document_id')
    .notNull()
    .references(() => sourceDocuments.id, { onDelete: 'cascade' }),
  materialId: uuid('material_id').references(() => materials.id, { onDelete: 'set null' }),
  nameRaw: text('name_raw').notNull(),
  qty: numeric('qty', { precision: 18, scale: 4 }).notNull(),
  // Количество, прочитанное моделью до qty-scale. Заполняется только когда
  // автоматическая правка реально применена; обычные строки остаются NULL.
  qtyRead: numeric('qty_read', { precision: 18, scale: 4 }),
  unit: varchar('unit', { length: 16 }).notNull().default('шт'),
  price: numeric('price', { precision: 18, scale: 4 }),
  sum: numeric('sum', { precision: 18, scale: 2 }),
  vatRate: numeric('vat_rate', { precision: 5, scale: 2 }),
  vatSum: numeric('vat_sum', { precision: 18, scale: 2 }),
  expectedDate: timestamp('expected_date', { mode: 'date' }),
  lineNo: integer('line_no').notNull(),
  // Номер позиции, НАПЕЧАТАННЫЙ в бланке (графа 1), в отличие от line_no —
  // порядка строки у нас. По нему склейка отличает два экземпляра одной УПД
  // (номера повторяются) от двух её частей (номера продолжаются), а валидатор
  // видит задвоенную или потерянную строку. NULL — у строк до миграции 0115 и
  // у подпозиций «1а», которые числом не выражаются.
  rowNo: integer('row_no'),
  volumeM3: numeric('volume_m3', { precision: 10, scale: 4 }),
  massKg: numeric('mass_kg', { precision: 10, scale: 3 }),
  volumeConfidence: text('volume_confidence'),
  groupName: text('group_name'),
  // Инвентарный номер ОС из ОС-2 (например «119866»). Заполняется только
  // для kind='os2_transfer'; у ТН и УПД остаётся NULL.
  inventoryNumber: text('inventory_number'),
  // ПрТовРаб позиции (1–5) — у ручной XML-УПД (0165) и карточки Диадока; у
  // распознанных сканов NULL (миграция 0170).
  itemKind: smallint('item_kind'),
});

export const sourceDocumentAttachments = pgTable(
  'source_document_attachments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sourceDocumentId: uuid('source_document_id')
      .notNull()
      .references(() => sourceDocuments.id, { onDelete: 'cascade' }),
    s3Key: text('s3_key').notNull(),
    filename: text('filename').notNull(),
    mimeType: varchar('mime_type', { length: 128 }),
    sizeBytes: integer('size_bytes'),
    role: attachmentRoleEnum('role').notNull().default('original'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Вложения документа (миграция 0071).
    index('source_document_attachments_source_document_idx').on(
      t.sourceDocumentId,
      t.role,
      t.createdAt,
    ),
    // «Есть ли документ у принятого файла» — поиск по ключу S3 (миграция 0154):
    // предикат видимости планшета, заглушки, список документов портала.
    index('source_document_attachments_s3_key_idx').on(t.s3Key),
  ],
);

// ─── Служебное окно RD (0163) ──────────────────────────────────────────────
// Только admin; боевой конвейер распознавания эти таблицы не трогает.

/** bytea как Buffer: postgres-js отдаёт и принимает его без своих преобразований. */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'bytea',
});

/**
 * Прогон документа через RD. Один незавершённый прогон на документ — частичный
 * уникальный индекс. id без default: его выдаёт код, он входит в
 * external_request_id (matcheck:sd:<документ>:<прогон>). Ответ RD с адресом
 * загрузки не хранится.
 */
export const rdExtractionRequests = pgTable(
  'rd_extraction_requests',
  {
    id: uuid('id').primaryKey(),
    sourceDocumentId: uuid('source_document_id')
      .notNull()
      .references(() => sourceDocuments.id, { onDelete: 'cascade' }),
    /** draft — превью собрано; submitted — заявка в RD; finished — итог получен или прогон закрыт. */
    phase: text('phase').$type<'draft' | 'submitted' | 'finished'>().notNull(),
    externalRequestId: text('external_request_id').notNull(),
    rdRequestId: text('rd_request_id'),
    /** Замороженное тело POST /requests — уходит в RD байт в байт, без секретов. */
    requestBody: text('request_body').notNull(),
    promptHint: text('prompt_hint'),
    /**
     * Состав файлов: {file_index, name, mime, size, sha256, pages[], attachment_id, s3_key, …}.
     * Точную форму задаёт domain/rd (состав файла); S3-ключ в браузер не отдаётся.
     */
    files: jsonb('files').$type<Record<string, unknown>[]>().notNull(),
    checks: jsonb('checks')
      .$type<RdCheck[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Аренда отправки: пока в будущем, «Отправить» занят. */
    sendLeaseUntil: timestamp('send_lease_until', { withTimezone: true }),
    cancelRequestedAt: timestamp('cancel_requested_at', { withTimezone: true }),
    /** Состояние RD строкой как пришло — без своего enum: незнакомое значение не прячем. */
    rdState: text('rd_state'),
    /** Сырое тело последнего статуса RD. */
    lastStatus: jsonb('last_status').$type<unknown>(),
    nextPollAt: timestamp('next_poll_at', { withTimezone: true }),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    lastXRequestId: text('last_x_request_id'),
    /** Тело результата текстом как пришло (с ПДн, как llm_calls.response_raw). */
    resultRaw: text('result_raw'),
    resultEtag: text('result_etag'),
    /** Подряд неудачных попыток забрать готовый результат (потолок — в коде). */
    resultFetchAttempts: integer('result_fetch_attempts').notNull().default(0),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    unique('rd_extraction_requests_external_request_id_uq').on(t.externalRequestId),
    check(
      'rd_extraction_requests_phase_check',
      sql`${t.phase} IN ('draft', 'submitted', 'finished')`,
    ),
    uniqueIndex('rd_extraction_requests_open_doc_uq')
      .on(t.sourceDocumentId)
      .where(sql`${t.phase} <> 'finished'`),
    index('rd_extraction_requests_doc_created_idx').on(t.sourceDocumentId, desc(t.createdAt)),
  ],
);

/**
 * Байты вырезанных листов PDF — только у черновиков, удаляются при переходе в
 * submitted. В опросе и списке прогонов таблицу не джойнить и не выбирать без
 * списка колонок.
 */
export const rdExtractionFiles = pgTable(
  'rd_extraction_files',
  {
    requestId: uuid('request_id')
      .notNull()
      .references(() => rdExtractionRequests.id, { onDelete: 'cascade' }),
    fileIndex: integer('file_index').notNull(),
    bytes: bytea('bytes').notNull(),
  },
  (t) => [primaryKey({ columns: [t.requestId, t.fileIndex] })],
);

// ─── Окно RD по контракту OCR v1 (0168) ────────────────────────────────────

/**
 * Заявка OCR на каждый файл прогона (RD v1 принимает ровно один файл на заявку).
 * Строки создаёт отправка прогона; уникальны по (run_id, file_index) и по
 * external_request_id (matcheck:sd:<документ>:<прогон>:f<i>). Ответ RD с адресом
 * загрузки не хранится.
 */
export const rdOcrRequests = pgTable(
  'rd_ocr_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => rdExtractionRequests.id, { onDelete: 'cascade' }),
    fileIndex: integer('file_index').notNull(),
    externalRequestId: text('external_request_id').notNull(),
    /** Замороженное тело POST файла — уходит в RD байт в байт, без секретов. */
    requestBody: text('request_body').notNull(),
    /** pending — не отправлен; submitted — заявка в RD; finished — результат получен или файл закрыт. */
    phase: text('phase').$type<'pending' | 'submitted' | 'finished'>().notNull().default('pending'),
    /** Аренда отправки файла: пока в будущем, файл занят. */
    sendLeaseUntil: timestamp('send_lease_until', { withTimezone: true }),
    /** Пауза после 429 client_backlog_full / rate_limited (Retry-After): раньше не досылаем. */
    nextSendAt: timestamp('next_send_at', { withTimezone: true }),
    rdRequestId: text('rd_request_id'),
    /** Состояние RD строкой как пришло — без своего enum: незнакомое значение не прячем. */
    rdState: text('rd_state'),
    /** Сырое тело последнего статуса RD. */
    lastStatus: jsonb('last_status').$type<unknown>(),
    nextPollAt: timestamp('next_poll_at', { withTimezone: true }),
    lastXRequestId: text('last_x_request_id'),
    /** Тело результата OCR файла текстом как пришло (с ПДн, как llm_calls.response_raw). */
    resultRaw: text('result_raw'),
    resultEtag: text('result_etag'),
    /** Подряд неудачных попыток забрать готовый результат (потолок — в коде). */
    resultFetchAttempts: integer('result_fetch_attempts').notNull().default(0),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    cancelRequestedAt: timestamp('cancel_requested_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('rd_ocr_requests_external_request_id_uq').on(t.externalRequestId),
    unique('rd_ocr_requests_run_file_uq').on(t.runId, t.fileIndex),
    check('rd_ocr_requests_phase_check', sql`${t.phase} IN ('pending', 'submitted', 'finished')`),
  ],
);

/**
 * Попытка извлечения полей документа вызовом OpenRouter (строка на попытку).
 * Не более одной незавершённой попытки на прогон — частичный уникальный индекс;
 * захват — условной вставкой с арендой lease_until. result_json — ответ модели
 * как есть (форма UpdPdfParsed), без правок. Картинки листов в БД не пишутся:
 * pages — только метка (какие листы ушли, размеры, ступень сжатия).
 */
export const rdOrExtractions = pgTable(
  'rd_or_extractions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => rdExtractionRequests.id, { onDelete: 'cascade' }),
    attemptNo: integer('attempt_no').notNull(),
    /** running — вызов идёт (аренда lease_until); finished — итог записан (result_json или error_code). */
    phase: text('phase').$type<'running' | 'finished'>().notNull(),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    model: text('model'),
    promptId: uuid('prompt_id').references(() => prompts.id, { onDelete: 'set null' }),
    /** upd | m15 — какой промт из `prompts` взят. */
    promptDocKind: text('prompt_doc_kind'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    latencyMs: integer('latency_ms'),
    promptTokens: integer('prompt_tokens'),
    completionTokens: integer('completion_tokens'),
    reasoningTokens: integer('reasoning_tokens'),
    /** usage.cost OpenRouter, USD; numeric приходит строкой (в DTO — числом). */
    costUsd: numeric('cost_usd'),
    finishReason: text('finish_reason'),
    llmCallId: uuid('llm_call_id').references(() => llmCalls.id, { onDelete: 'set null' }),
    resultJson: jsonb('result_json').$type<unknown>(),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    /** Какие листы ушли в модель: размеры, DPI, ступень сжатия — без картинок. */
    pages: jsonb('pages').$type<unknown>(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('rd_or_extractions_run_attempt_uq').on(t.runId, t.attemptNo),
    check('rd_or_extractions_phase_check', sql`${t.phase} IN ('running', 'finished')`),
    uniqueIndex('rd_or_extractions_open_run_uq')
      .on(t.runId)
      .where(sql`${t.phase} <> 'finished'`),
  ],
);

/**
 * Справочник категорий сортировки — два уровня (parent_id NULL — категория,
 * иначе подкатегория). Глубину и родителя проверяет код под advisory-замком
 * справочника. code после создания не меняется.
 */
export const sortCategories = pgTable(
  'sort_categories',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    parentId: uuid('parent_id').references((): AnyPgColumn => sortCategories.id, {
      onDelete: 'restrict',
    }),
    code: text('code').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    sortOrder: integer('sort_order').notNull().default(0),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
    // Только миграция 0167. В коде приложения не читать и не писать.
    externalUid: uuid('external_uid'),
  },
  (t) => [
    unique('sort_categories_code_uq').on(t.code),
    check('sort_categories_no_self_parent', sql`${t.parentId} IS NULL OR ${t.parentId} <> ${t.id}`),
    check('sort_categories_code_format', sql`${t.code} ~ '^[a-z0-9_]{1,32}$'`),
    index('sort_categories_parent_idx').on(t.parentId),
  ],
);

// ─── LLM calls log ─────────────────────────────────────────────────────────
// Журнал общения с LLM при распознавании документов: хранит сырой запрос и
// ответ, чтобы диагностировать ошибки распознавания. Доступен только админам.

export const llmCalls = pgTable(
  'llm_calls',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // SET NULL, а не CASCADE (миграция 0127). Разбор пакета накладных
    // логируется на ТЕХНИЧЕСКУЮ запись документа, которую воркер после разбора
    // удаляет, — с каскадом вместе с ней исчезала и запись журнала. На бою это
    // означало, что по накладным журнала нет вовсе: у документа № 20 144
    // заполнены llm_provider_id и llm_confidence, а вызова в журнале нет.
    sourceDocumentId: uuid('source_document_id').references(() => sourceDocuments.id, {
      onDelete: 'set null',
    }),
    // Пакет, в рамках которого сделан вызов. Нужен как раз потому, что
    // source_document_id у пакетного разбора указывает на временную запись:
    // по пакету вызов находится и после её удаления.
    bundleId: uuid('bundle_id').references(() => sourceBundles.id, { onDelete: 'set null' }),
    providerId: uuid('provider_id').references(() => llmProviders.id, { onDelete: 'set null' }),
    promptId: uuid('prompt_id').references(() => prompts.id, { onDelete: 'set null' }),
    docKind: text('doc_kind').notNull(),
    model: text('model'),
    requestMessages: jsonb('request_messages').notNull(),
    requestSchema: jsonb('request_schema'),
    responseRaw: text('response_raw'),
    responseParsed: jsonb('response_parsed'),
    promptTokens: integer('prompt_tokens'),
    completionTokens: integer('completion_tokens'),
    latencyMs: integer('latency_ms').notNull(),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('llm_calls_source_doc_idx').on(t.sourceDocumentId, t.createdAt),
    index('llm_calls_created_at_idx').on(t.createdAt),
    index('llm_calls_bundle_idx').on(t.bundleId, t.createdAt),
  ],
);

// ─── Deliveries ────────────────────────────────────────────────────────────

export const deliveries = pgTable(
  'deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Короткий человекочитаемый id для столбца «id» в Принятых и
    // заголовка модалки «Приёмка #N». Авто-возрастающий через
    // sequence deliveries_display_id_seq (см. миграцию 0059).
    // DEFAULT в схеме не указываем — назначается БД, drizzle .values()
    // его не пишет, и БД использует nextval(seq).
    displayId: bigint('display_id', { mode: 'number' }).notNull(),
    statusId: uuid('status_id')
      .notNull()
      .references(() => statuses.id),
    siteId: uuid('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'restrict' }),
    supplierId: uuid('supplier_id').references(() => counterparties.id, { onDelete: 'set null' }),
    contractorId: uuid('contractor_id').references(() => counterparties.id, {
      onDelete: 'set null',
    }),
    vehiclePlate: varchar('vehicle_plate', { length: 16 }),
    driverName: text('driver_name'),
    arrivedAt: timestamp('arrived_at', { withTimezone: true }),
    inspectorId: uuid('inspector_id').references(() => users.id, { onDelete: 'set null' }),
    comment: text('comment'),
    // Транзит — приёмка является частью транзитного рейса (машина
    // разгрузилась и поехала с другим грузом). Чекбокс на 1 этапе мобилы.
    // См. миграцию 0051. Default false — legacy-записи в порядке.
    inTransit: boolean('in_transit').notNull().default(false),
    // ОС — флаг «основные средства»: накладная относится к движению
    // объектов основных средств (а не материалов). Чекбокс на 1 этапе
    // мобилы. См. миграцию 0065. Default false — legacy-записи в порядке.
    // Ортогонален статусу и kind; используется веб-порталом для бейджа и
    // будущей отчётности.
    isAssets: boolean('is_assets').notNull().default(false),
    // «Ручной внос» — приёмка без машины одним этапом (планшет: форма «Ручной
    // внос»; портал: «Новая приёмка → Ручной внос»). Ставится ТОЛЬКО при
    // создании (createDelivery) и потом не меняется. Миграция 0153.
    isManual: boolean('is_manual').notNull().default(false),
    purpose: varchar('purpose', { length: 24 }),
    // Признак поставлен справочником «Контрагенты → Объекты и вид» (0161), а не
    // человеком. Только такой признак пересчитывается при смене подрядчика или
    // объекта; ручной выбор не трогается. Без признака флаг ничего не значит.
    purposeFromDirectory: boolean('purpose_from_directory').notNull().default(false),
    recipientsPerDocument: boolean('recipients_per_document').notNull().default(false),
    confirmedByMolUserId: uuid('confirmed_by_mol_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    confirmedByMolAt: timestamp('confirmed_by_mol_at', { withTimezone: true }),
    // Отметка проверки качества (роль «Мониторинг», миграция 0070). Ортогональна
    // статусу: запись остаётся «Подтверждено МОЛ», а поверх лежит независимая
    // отметка QC. review_state: NULL = не проверено, 'approved' = проверено,
    // 'issues' = есть замечания (тогда review_note обязателен). Видна только
    // admin/manager/monitor (сервер обнуляет в buildDeliveryDto для прочих ролей).
    reviewState: varchar('review_state', { length: 16 }),
    reviewNote: text('review_note'),
    reviewedByUserId: uuid('reviewed_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    // Отметка «Диспетчер» (миграция 0142): те же роли, что у отметки проверки,
    // но независима от неё и снимается обратно в NULL. Как и review_*, не
    // двигает version/updated_at и не уходит в /sync.
    dispatcherCheckedAt: timestamp('dispatcher_checked_at', { withTimezone: true }),
    dispatcherCheckedByUserId: uuid('dispatcher_checked_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    // ② «Проверено» диспетчером (0166). ① «УПД есть» — колонки dispatcher_checked_*
    // выше (до двух этапов — отметка «Диспетчер»). Текущая проверка со снимком —
    // строка delivery_dispatcher_verifications; NULL — ② не стоит. Как и ①, не
    // двигает version/updated_at и не уходит в /sync.
    dispatcherVerifiedAt: timestamp('dispatcher_verified_at', { withTimezone: true }),
    dispatcherVerifiedByUserId: uuid('dispatcher_verified_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    dispatcherVerificationId: uuid('dispatcher_verification_id').references(
      (): AnyPgColumn => deliveryDispatcherVerifications.id,
      { onDelete: 'set null' },
    ),
    // МОЛ-получатель приёмки (физлицо собственной бригады). Альтернатива
    // contractor_id. CHECK не позволяет заполнить оба одновременно (миграция 0030).
    recipientMolId: uuid('recipient_mol_id').references(() => responsiblePersons.id, {
      onDelete: 'set null',
    }),
    // Источник для парных delivery, создаваемых из shipment.kind='transfer'.
    // Уникален по миграции 0031: один shipment → не более одного парного delivery.
    sourceShipmentId: uuid('source_shipment_id'),
    // Заявка на перемещение (0172), по которой оформлена приёмка. Основная
    // действующая приёмка на заявку одна (частичный UNIQUE ниже).
    transferId: uuid('transfer_id').references((): AnyPgColumn => transfers.id, {
      onDelete: 'restrict',
    }),
    // Повторное оформление той же заявки с планшета (портал или другой планшет уже
    // приняли): запись живая — 2 этап и фото проходят, — но в учёт не идёт.
    transferDuplicate: boolean('transfer_duplicate').notNull().default(false),
    // Soft-delete: пометка на удаление. Окончательно стирает только админ.
    // Применимо к статусам filled/confirmed_mol; CHECK гарантирует, что три
    // поля заполнены/пусты согласованно.
    pendingDeletionAt: timestamp('pending_deletion_at', { withTimezone: true }),
    pendingDeletionByUserId: uuid('pending_deletion_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    pendingDeletionReason: text('pending_deletion_reason'),
    // Каким устройством заведена запись. Служебное поле: в DTO и /sync не
    // выводится, контракт не меняет. Сессия — это одно устройство между
    // логинами, поэтому пара «сессия + её last_seen_ua» отвечает на вопрос,
    // какой планшет объекта перестал присылать записи: без этого на объекте с
    // четырьмя планшетами молчащий полностью маскируется соседями.
    //
    // Заполняется ТОЛЬКО при создании — upsert его не трогает, иначе потерялось
    // бы, кто запись завёл. NULL допустим: исторические записи и парные
    // transfer-приёмки, которые создаёт сервер, а не планшет.
    createdBySessionId: uuid('created_by_session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('deliveries_site_idx').on(t.siteId, t.updatedAt),
    // Составной: запросы здоровья парка всегда идут парой «устройство + окно
    // времени», отдельные индексы по каждому полю тут дали бы хуже.
    index('deliveries_created_by_session_idx')
      .on(t.createdBySessionId, t.createdAt)
      .where(sql`${t.createdBySessionId} is not null`),
    index('deliveries_contractor_idx')
      .on(t.contractorId)
      .where(sql`${t.contractorId} is not null`),
    index('deliveries_recipient_mol_idx')
      .on(t.recipientMolId)
      .where(sql`${t.recipientMolId} is not null`),
    uniqueIndex('deliveries_source_shipment_unique')
      .on(t.sourceShipmentId)
      .where(sql`${t.sourceShipmentId} is not null`),
    uniqueIndex('deliveries_transfer_primary_unique')
      .on(t.transferId)
      .where(
        sql`${t.transferId} is not null and ${t.pendingDeletionAt} is null and not ${t.transferDuplicate}`,
      ),
    index('deliveries_transfer_idx')
      .on(t.transferId)
      .where(sql`${t.transferId} is not null`),
    check(
      'deliveries_transfer_duplicate_chk',
      sql`NOT ${t.transferDuplicate} OR ${t.transferId} IS NOT NULL`,
    ),
    index('deliveries_arrived_at_idx')
      .on(t.siteId, t.arrivedAt)
      .where(sql`${t.arrivedAt} is not null`),
    index('deliveries_pending_deletion_idx')
      .on(t.siteId, t.pendingDeletionAt)
      .where(sql`${t.pendingDeletionAt} is not null`),
    check(
      'deliveries_pending_deletion_chk',
      sql`(${t.pendingDeletionAt} is null and ${t.pendingDeletionByUserId} is null) or (${t.pendingDeletionAt} is not null and ${t.pendingDeletionByUserId} is not null)`,
    ),
    check(
      'deliveries_recipient_chk',
      sql`NOT (${t.contractorId} is not null AND ${t.recipientMolId} is not null)`,
    ),
    check(
      'deliveries_dispatcher_check_chk',
      sql`${t.dispatcherCheckedByUserId} is null OR ${t.dispatcherCheckedAt} is not null`,
    ),
    check(
      'deliveries_dispatcher_verified_chk',
      sql`(${t.dispatcherVerifiedAt} is null) = (${t.dispatcherVerificationId} is null)`,
    ),
    index('deliveries_dispatcher_verified_idx')
      .on(t.dispatcherVerifiedAt)
      .where(sql`${t.dispatcherVerifiedAt} is not null`),
  ],
);

// ② «Проверено» диспетчером (0166): снимок того, что уйдёт в 1С (тело версии 3),
// его хеш и отпечаток. Отозванная или заменённая повторной ② — revoked_at.
export const deliveryDispatcherVerifications = pgTable(
  'delivery_dispatcher_verifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    deliveryId: uuid('delivery_id')
      .notNull()
      .references((): AnyPgColumn => deliveries.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    fingerprint: text('fingerprint').notNull(),
    snapshot: jsonb('snapshot').$type<Record<string, unknown>>().notNull(),
    snapshotHash: text('snapshot_hash').notNull(),
    bodyVersion: integer('body_version').notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedByUserId: uuid('revoked_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [index('delivery_dispatcher_verifications_delivery_idx').on(t.deliveryId, t.createdAt)],
);

// Журнал этапов диспетчера (0166): кто и когда ставил и снимал ① и ②. Без FK на
// приёмку — история переживает её удаление (как delivery_source_link_events).
export const deliveryDispatcherEvents = pgTable(
  'delivery_dispatcher_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    deliveryId: uuid('delivery_id').notNull(),
    stage: text('stage').$type<'upd_present' | 'verified'>().notNull(),
    action: text('action').$type<'set' | 'unset'>().notNull(),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    index('delivery_dispatcher_events_delivery_idx').on(t.deliveryId, t.id),
    check('delivery_dispatcher_events_stage_check', sql`${t.stage} in ('upd_present', 'verified')`),
    check('delivery_dispatcher_events_action_check', sql`${t.action} in ('set', 'unset')`),
  ],
);

export const deliverySources = pgTable(
  'delivery_sources',
  {
    deliveryId: uuid('delivery_id')
      .notNull()
      .references(() => deliveries.id, { onDelete: 'cascade' }),
    sourceDocumentId: uuid('source_document_id')
      .notNull()
      .references(() => sourceDocuments.id, { onDelete: 'restrict' }),
    ownRecipient: boolean('own_recipient').notNull().default(false),
    contractorId: uuid('contractor_id').references(() => counterparties.id, {
      onDelete: 'set null',
    }),
    recipientMolId: uuid('recipient_mol_id').references(() => responsiblePersons.id, {
      onDelete: 'set null',
    }),
    ownPurpose: boolean('own_purpose').notNull().default(false),
    purpose: varchar('purpose', { length: 24 }),
  },
  (t) => [
    // PK не даёт дубль одной и той же пары (delivery, source_document).
    // UNIQUE по source_document_id СНЯТ миграцией 0063 — одна УПД может
    // быть привязана к нескольким приёмкам (сценарий «несколько поставок»:
    // одна УПД на 50 т арматуры приезжает 4-5 рейсами, каждый рейс =
    // своя приёмка). В UI это режим «Несколько поставок» в
    // LinkSourceDocumentModal — явный тумблер у менеджера.
    primaryKey({ columns: [t.deliveryId, t.sourceDocumentId] }),
    check(
      'delivery_sources_own_recipient_chk',
      sql`${t.ownRecipient} OR (${t.contractorId} IS NULL AND ${t.recipientMolId} IS NULL)`,
    ),
    check('delivery_sources_own_purpose_chk', sql`${t.ownPurpose} OR ${t.purpose} IS NULL`),
    check(
      'delivery_sources_recipient_chk',
      sql`NOT (${t.contractorId} IS NOT NULL AND ${t.recipientMolId} IS NOT NULL)`,
    ),
    check(
      'delivery_sources_purpose_chk',
      sql`${t.purpose} IN ('own_forces', 'realization', 'tolling_act', 'contractor_materials', 'realization_tolling')`,
    ),
    check(
      'delivery_sources_contractor_purpose_chk',
      sql`NOT (${t.ownRecipient} AND ${t.contractorId} IS NOT NULL AND ${t.ownPurpose} AND ${t.purpose} = 'own_forces')`,
    ),
  ],
);

/** Журнал связей сохраняет идентификаторы приёмки и УПД после их удаления. */
export const deliverySourceLinkEvents = pgTable(
  'delivery_source_link_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    deliveryId: uuid('delivery_id').notNull(),
    sourceDocumentId: uuid('source_document_id').notNull(),
    action: text('action').$type<'linked' | 'unlinked'>().notNull(),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    index('delivery_source_link_events_delivery_idx').on(t.deliveryId, t.id),
    check('delivery_source_link_events_action_check', sql`${t.action} in ('linked', 'unlinked')`),
  ],
);

// Подтверждение бумажной приёмки электронным УПД. Отдельно от delivery_sources:
// электронная копия тех же товаров не должна удваивать строки и сумму поставки.
export const deliveryEdoMatches = pgTable(
  'delivery_edo_matches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    deliveryId: uuid('delivery_id')
      .notNull()
      .references(() => deliveries.id, { onDelete: 'cascade' }),
    sourceDocumentId: uuid('source_document_id').references(() => sourceDocuments.id, {
      onDelete: 'restrict',
    }),
    exportDocumentId: uuid('export_document_id').references(() => edoExportDocuments.id, {
      onDelete: 'restrict',
    }),
    // Блок материалов, к которому привязана УПД: документ приёмки (бумажная
    // УПД или накладная). NULL — связь с приёмкой целиком. unlink-source
    // обнуляет поле, иначе чип исчез бы вместе с блоком (миграция 0136).
    sectionDocumentId: uuid('section_document_id').references(() => sourceDocuments.id, {
      onDelete: 'set null',
    }),
    linkedByUserId: uuid('linked_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    linkedAt: timestamp('linked_at', { withTimezone: true }).notNull().defaultNow(),
    // Режим «Разные получатели по документам» (0152): свои получатель, признак
    // и договор свободной УПД (без блока) — как у delivery_sources и
    // delivery_contracts для загруженных документов. У связи в блоке пусто:
    // она живёт настройками блока (CHECK section_own_chk).
    ownRecipient: boolean('own_recipient').notNull().default(false),
    contractorId: uuid('contractor_id').references(() => counterparties.id, {
      onDelete: 'set null',
    }),
    recipientMolId: uuid('recipient_mol_id').references(() => responsiblePersons.id, {
      onDelete: 'set null',
    }),
    ownPurpose: boolean('own_purpose').notNull().default(false),
    purpose: varchar('purpose', { length: 24 }),
    contractId: uuid('contract_id').references(() => supplierContracts.id, {
      onDelete: 'restrict',
    }),
    contractLinkedByUserId: uuid('contract_linked_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    contractLinkedAt: timestamp('contract_linked_at', { withTimezone: true }),
  },
  (t) => [
    index('delivery_edo_matches_section_idx')
      .on(t.sectionDocumentId)
      .where(sql`${t.sectionDocumentId} is not null`),
    index('delivery_edo_matches_contract_idx')
      .on(t.contractId)
      .where(sql`${t.contractId} is not null`),
    check(
      'delivery_edo_matches_own_recipient_chk',
      sql`${t.ownRecipient} OR (${t.contractorId} IS NULL AND ${t.recipientMolId} IS NULL)`,
    ),
    check('delivery_edo_matches_own_purpose_chk', sql`${t.ownPurpose} OR ${t.purpose} IS NULL`),
    check(
      'delivery_edo_matches_recipient_chk',
      sql`NOT (${t.contractorId} IS NOT NULL AND ${t.recipientMolId} IS NOT NULL)`,
    ),
    check(
      'delivery_edo_matches_purpose_chk',
      sql`${t.purpose} IN ('own_forces', 'realization', 'tolling_act', 'contractor_materials', 'realization_tolling')`,
    ),
    check(
      'delivery_edo_matches_contractor_purpose_chk',
      sql`NOT (${t.ownRecipient} AND ${t.contractorId} IS NOT NULL AND ${t.ownPurpose} AND ${t.purpose} = 'own_forces')`,
    ),
    check(
      'delivery_edo_matches_contract_linked_chk',
      sql`(${t.contractId} IS NULL) = (${t.contractLinkedAt} IS NULL)`,
    ),
    check(
      'delivery_edo_matches_section_own_chk',
      sql`${t.sectionDocumentId} IS NULL OR NOT (${t.ownRecipient} OR ${t.ownPurpose} OR ${t.contractId} IS NOT NULL)`,
    ),
    uniqueIndex('delivery_edo_matches_source_unique')
      .on(t.deliveryId, t.sourceDocumentId)
      .where(sql`${t.sourceDocumentId} is not null`),
    uniqueIndex('delivery_edo_matches_export_unique')
      .on(t.deliveryId, t.exportDocumentId)
      .where(sql`${t.exportDocumentId} is not null`),
    index('delivery_edo_matches_source_idx')
      .on(t.sourceDocumentId)
      .where(sql`${t.sourceDocumentId} is not null`),
    index('delivery_edo_matches_export_idx')
      .on(t.exportDocumentId)
      .where(sql`${t.exportDocumentId} is not null`),
    check(
      'delivery_edo_matches_one_document_chk',
      sql`(${t.sourceDocumentId} is null) <> (${t.exportDocumentId} is null)`,
    ),
  ],
);

// Группа приёмок: рейсы одной поставки (миграция 0149). Только портал — /sync
// и upsert планшета её не видят, строки deliveries при смене членства не
// меняются. Инварианты (один объект, ≥ 2 живых члена, ≤ 50) держит
// domain/operations/delivery-groups.ts.
export const deliveryGroups = pgTable('delivery_groups', {
  id: uuid('id').primaryKey().defaultRandom(),
  siteId: uuid('site_id')
    .notNull()
    .references(() => sites.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
});

export const deliveryGroupMembers = pgTable(
  'delivery_group_members',
  {
    // PK по приёмке: приёмка не больше чем в одной группе.
    deliveryId: uuid('delivery_id')
      .primaryKey()
      .references(() => deliveries.id, { onDelete: 'cascade' }),
    groupId: uuid('group_id')
      .notNull()
      .references(() => deliveryGroups.id, { onDelete: 'cascade' }),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
    addedByUserId: uuid('added_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [index('delivery_group_members_group_idx').on(t.groupId)],
);

export const deliveryItems = pgTable(
  'delivery_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    deliveryId: uuid('delivery_id')
      .notNull()
      .references(() => deliveries.id, { onDelete: 'cascade' }),
    materialId: uuid('material_id').references(() => materials.id, { onDelete: 'set null' }),
    // ПРОИСХОЖДЕНИЕ позиции, а не текущая связь: связь приёмки с документом
    // живёт в delivery_sources и снимается отвязкой, а это поле остаётся
    // (если отвязка не удалила строки блока вместе со связью) — иначе после
    // «Отвязать» неоткуда узнать, откуда взялась строка, и повторная привязка
    // вынуждена угадывать по названию и количеству.
    // NULL — действительно неизвестное происхождение (ручной ввод; для истории
    // до миграции 0096 — то, что не удалось сопоставить однозначно).
    // RESTRICT: документ, чьи позиции попали в приёмку, удалять нельзя, только
    // архивировать.
    sourceDocumentId: uuid('source_document_id').references(() => sourceDocuments.id, {
      onDelete: 'restrict',
    }),
    // Точная исходная строка документа. SET NULL, а не RESTRICT: повторный
    // разбор УПД удаляет и пересоздаёт source_document_items, и RESTRICT
    // заблокировал бы переразбор. Документ при этом остаётся известен.
    sourceDocumentItemId: uuid('source_document_item_id').references(() => sourceDocumentItems.id, {
      onDelete: 'set null',
    }),
    // Тип позиции: 'material' (по умолчанию) или 'asset' (ОС). См. миграцию 0029.
    itemKind: itemKindEnum('item_kind').notNull().default('material'),
    assetId: uuid('asset_id').references(() => assets.id, { onDelete: 'set null' }),
    inventoryNumber: text('inventory_number'),
    serialNumber: text('serial_number'),
    nameRaw: text('name_raw').notNull(),
    qtyPlanned: numeric('qty_planned', { precision: 18, scale: 4 }),
    qtyActual: numeric('qty_actual', { precision: 18, scale: 4 }),
    unit: varchar('unit', { length: 16 }).notNull().default('шт'),
    comment: text('comment'),
    lineNo: integer('line_no').notNull(),
    volumeM3: numeric('volume_m3', { precision: 10, scale: 4 }),
    massKg: numeric('mass_kg', { precision: 10, scale: 3 }),
    price: numeric('price', { precision: 18, scale: 4 }),
    vatRate: numeric('vat_rate', { precision: 5, scale: 2 }),
    vatSum: numeric('vat_sum', { precision: 18, scale: 2 }),
    volumeConfidence: text('volume_confidence'),
    groupName: text('group_name'),
    // Строка заявки на перемещение (0172): сверка «заявлено / принято» идёт по этой
    // ссылке, а не по номеру строки. Переносится при деструктивном upsert строк из БД.
    transferItemId: uuid('transfer_item_id').references((): AnyPgColumn => transferItems.id, {
      onDelete: 'set null',
    }),
  },
  (t) => [
    index('delivery_items_transfer_item_idx')
      .on(t.transferItemId)
      .where(sql`${t.transferItemId} is not null`),
    index('delivery_items_asset_idx')
      .on(t.assetId)
      .where(sql`${t.assetId} is not null`),
    // Позиции одного документа: секции «УПД № … · Материалы (N)» в приёмке и
    // проверка «эта строка действительно из этого УПД».
    index('delivery_items_source_document_idx')
      .on(t.sourceDocumentId)
      .where(sql`${t.sourceDocumentId} is not null`),
    check(
      'delivery_items_kind_target_chk',
      sql`(${t.itemKind} = 'material' AND ${t.assetId} IS NULL)
          OR (${t.itemKind} = 'asset' AND ${t.assetId} IS NOT NULL AND ${t.materialId} IS NULL)`,
    ),
  ],
);

export const deliveryPhotos = pgTable(
  'delivery_photos',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    deliveryId: uuid('delivery_id')
      .notNull()
      .references(() => deliveries.id, { onDelete: 'cascade' }),
    kind: photoKindEnum('kind').notNull().default('cargo'),
    // Этап приёмки. Мобильный клиент проставляет при presign в зависимости от
    // того, на каком шаге пользователь нажал «Сделать фото». Default 'before'
    // покрывает старые версии клиентов и backfill (см. миграцию 0037).
    stage: deliveryPhotoStageEnum('stage').notNull().default('before'),
    s3Key: text('s3_key').notNull(),
    thumbS3Key: text('thumb_s3_key'),
    contentHash: varchar('content_hash', { length: 64 }),
    idempotencyKey: uuid('idempotency_key'),
    takenAt: timestamp('taken_at', { withTimezone: true }).notNull().defaultNow(),
    // Подтверждение успешного PUT в S3 (POST /photos/{id}/confirm). NULL =
    // orphan-запись, фото в S3 ещё не загружено; через час фоновая job
    // photoOrphanCleanup проверит S3.HEAD и либо проставит uploaded_at, либо
    // удалит запись.
    uploadedAt: timestamp('uploaded_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('delivery_photo_content_unique')
      .on(t.deliveryId, t.stage, t.contentHash)
      .where(sql`${t.contentHash} is not null`),
    uniqueIndex('delivery_photo_idempotency_unique')
      .on(t.deliveryId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} is not null`),
    // По created_at, а не takenAt: с 1.0.33 время съёмки присылает планшет и
    // у офлайн-фото оно может быть суточной давности (см. photo-orphan-cleanup).
    index('delivery_photos_orphan_idx')
      .on(t.createdAt)
      .where(sql`${t.uploadedAt} is null`),
  ],
);

// ─── Shipments (отгрузка) ──────────────────────────────────────────────────

export const shipments = pgTable(
  'shipments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Короткий человекочитаемый id — симметрично с deliveries.displayId.
    // Авто-возрастающий через sequence shipments_display_id_seq
    // (см. миграцию 0059).
    displayId: bigint('display_id', { mode: 'number' }).notNull(),
    statusId: uuid('status_id')
      .notNull()
      .references(() => statuses.id),
    kind: shipmentKindEnum('kind').notNull(),
    // Тип отгрузки (purpose) — семантическая категория, отдельная от kind.
    // Заполняется инспектором на мобиле (dropdown на форме «Новая отгрузка»):
    // «Вывоз материала», «Перемещение на объект», «Вывоз мусора», «Другое».
    // На веб-портале — чип «Тип отгрузки: …» в шапке карточки.
    // Тип text (не enum) — список расширяется без миграции БД.
    // См. миграцию 0050. NULL для legacy и для отгрузок с УПД.
    purpose: text('purpose'),
    // Транзит — зеркало deliveries.in_transit. Чекбокс на 1 этапе мобилы.
    // См. миграцию 0051. Default false — legacy-записи в порядке.
    inTransit: boolean('in_transit').notNull().default(false),
    // ОС — зеркало deliveries.is_assets. Чекбокс на 1 этапе мобилы.
    // См. миграцию 0065. Default false — legacy-записи в порядке.
    isAssets: boolean('is_assets').notNull().default(false),
    // «Ручной вынос» — зеркало deliveries.is_manual: только при создании
    // (createShipment), перемещением не бывает. Миграция 0153.
    isManual: boolean('is_manual').notNull().default(false),
    siteId: uuid('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'restrict' }),
    receiverCounterpartyId: uuid('receiver_counterparty_id').references(() => counterparties.id, {
      onDelete: 'set null',
    }),
    // МОЛ-получатель отгрузки (физлицо собственной бригады). Альтернатива
    // receiver_counterparty_id для kind in ('contractor','transfer').
    // См. миграцию 0030 и shipments_kind_links_chk.
    receiverMolId: uuid('receiver_mol_id').references(() => responsiblePersons.id, {
      onDelete: 'set null',
    }),
    destSiteId: uuid('dest_site_id').references(() => sites.id, { onDelete: 'restrict' }),
    // Поставщик материала, который отгружаем. Зеркало deliveries.supplier_id
    // — для симметрии шапок «Приёмка / Отгрузка» в портале. Менеджер
    // выбирает из Справочника → Поставщики; бэк апсертит counterparty
    // по ИНН (см. PATCH /api/v1/shipments/:id/supplier-from-directory).
    // Миграция 0056. NULL для transfer/writeoff/return и legacy.
    supplierId: uuid('supplier_id').references(() => counterparties.id, { onDelete: 'set null' }),
    vehiclePlate: varchar('vehicle_plate', { length: 16 }),
    driverName: text('driver_name'),
    shippedAt: timestamp('shipped_at', { withTimezone: true }),
    inspectorId: uuid('inspector_id').references(() => users.id, { onDelete: 'set null' }),
    comment: text('comment'),
    confirmedByMolUserId: uuid('confirmed_by_mol_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    confirmedByMolAt: timestamp('confirmed_by_mol_at', { withTimezone: true }),
    // Отметка проверки качества (роль «Мониторинг», миграция 0070) — зеркало
    // одноимённых полей deliveries. Ортогональна статусу; видна только
    // admin/manager/monitor (сервер обнуляет в buildShipmentDto для прочих ролей).
    reviewState: varchar('review_state', { length: 16 }),
    reviewNote: text('review_note'),
    reviewedByUserId: uuid('reviewed_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    // Soft-delete: см. одноимённые поля в deliveries.
    pendingDeletionAt: timestamp('pending_deletion_at', { withTimezone: true }),
    pendingDeletionByUserId: uuid('pending_deletion_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    pendingDeletionReason: text('pending_deletion_reason'),
    // Каким устройством заведена запись — зеркало одноимённого поля deliveries.
    // Служебное: в DTO и /sync не выводится, заполняется только при создании.
    createdBySessionId: uuid('created_by_session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    // Заявка на перемещение (0172) — см. deliveries.transfer_id.
    transferId: uuid('transfer_id').references((): AnyPgColumn => transfers.id, {
      onDelete: 'restrict',
    }),
    transferDuplicate: boolean('transfer_duplicate').notNull().default(false),
    // Отгрузку оформила система по факту этой приёмки (отправитель не отметил
    // отгрузку). Пока поле заполнено, строки следуют за принятым количеством.
    autoFromDeliveryId: uuid('auto_from_delivery_id').references(
      (): AnyPgColumn => deliveries.id,
      { onDelete: 'set null' },
    ),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('shipments_transfer_primary_unique')
      .on(t.transferId)
      .where(
        sql`${t.transferId} is not null and ${t.pendingDeletionAt} is null and not ${t.transferDuplicate}`,
      ),
    index('shipments_transfer_idx')
      .on(t.transferId)
      .where(sql`${t.transferId} is not null`),
    check(
      'shipments_transfer_duplicate_chk',
      sql`NOT ${t.transferDuplicate} OR ${t.transferId} IS NOT NULL`,
    ),
    check(
      'shipments_auto_transfer_chk',
      sql`${t.autoFromDeliveryId} IS NULL OR ${t.transferId} IS NOT NULL`,
    ),
    index('shipment_site_updated_idx').on(t.siteId, t.updatedAt),
    index('shipments_created_by_session_idx')
      .on(t.createdBySessionId, t.createdAt)
      .where(sql`${t.createdBySessionId} is not null`),
    index('shipment_kind_idx').on(t.kind),
    index('shipment_inspector_idx').on(t.inspectorId),
    index('shipment_dest_site_idx')
      .on(t.destSiteId)
      .where(sql`${t.kind} = 'transfer'`),
    index('shipment_receiver_idx')
      .on(t.receiverCounterpartyId)
      .where(sql`${t.receiverCounterpartyId} is not null`),
    index('shipments_receiver_mol_idx')
      .on(t.receiverMolId)
      .where(sql`${t.receiverMolId} is not null`),
    index('shipments_shipped_at_idx')
      .on(t.siteId, t.shippedAt)
      .where(sql`${t.shippedAt} is not null`),
    index('shipments_pending_deletion_idx')
      .on(t.siteId, t.pendingDeletionAt)
      .where(sql`${t.pendingDeletionAt} is not null`),
    check(
      'shipments_pending_deletion_chk',
      sql`(${t.pendingDeletionAt} is null and ${t.pendingDeletionByUserId} is null) or (${t.pendingDeletionAt} is not null and ${t.pendingDeletionByUserId} is not null)`,
    ),
    // Соответствие kind и набора получателей/направления. См. миграции
    // 0030 и 0052 (для kind='contractor' допустимы оба NULL = empty-draft).
    check(
      'shipments_kind_links_chk',
      sql`(
        (${t.kind} = 'contractor'
          AND NOT (${t.receiverCounterpartyId} IS NOT NULL AND ${t.receiverMolId} IS NOT NULL)
          AND ${t.destSiteId} IS NULL)
        OR (${t.kind} = 'return'
          AND ${t.receiverCounterpartyId} IS NOT NULL
          AND ${t.receiverMolId} IS NULL
          AND ${t.destSiteId} IS NULL)
        OR (${t.kind} = 'transfer'
          AND ${t.destSiteId} IS NOT NULL
          AND (${t.destSiteId} <> ${t.siteId} OR ${t.transferId} IS NOT NULL)
          AND ((${t.receiverCounterpartyId} IS NOT NULL) <> (${t.receiverMolId} IS NOT NULL)))
        OR (${t.kind} = 'writeoff'
          AND ${t.receiverCounterpartyId} IS NULL
          AND ${t.receiverMolId} IS NULL
          AND ${t.destSiteId} IS NULL)
      )`,
    ),
  ],
);

export const shipmentSources = pgTable(
  'shipment_sources',
  {
    shipmentId: uuid('shipment_id')
      .notNull()
      .references(() => shipments.id, { onDelete: 'cascade' }),
    sourceDocumentId: uuid('source_document_id')
      .notNull()
      .references(() => sourceDocuments.id, { onDelete: 'restrict' }),
  },
  (t) => [
    // См. комментарий в deliverySources: UNIQUE по source_document_id
    // снят миграцией 0063 (одна УПД → N отгрузок). PK по паре остаётся.
    primaryKey({ columns: [t.shipmentId, t.sourceDocumentId] }),
  ],
);

export const shipmentItems = pgTable(
  'shipment_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shipmentId: uuid('shipment_id')
      .notNull()
      .references(() => shipments.id, { onDelete: 'cascade' }),
    materialId: uuid('material_id').references(() => materials.id, { onDelete: 'set null' }),
    // ПРОИСХОЖДЕНИЕ позиции — зеркало delivery_items, см. миграцию 0103.
    // Связь отгрузки с документом живёт в shipment_sources и снимается
    // отвязкой, а это поле остаётся (если отвязка не удалила строки блока
    // вместе со связью). NULL — действительно неизвестное
    // происхождение: ручной ввод либо отгрузка, оформленная до 0103.
    sourceDocumentId: uuid('source_document_id').references(() => sourceDocuments.id, {
      onDelete: 'restrict',
    }),
    // SET NULL, а не RESTRICT: повторный разбор документа пересоздаёт
    // source_document_items, и RESTRICT заблокировал бы переразбор.
    sourceDocumentItemId: uuid('source_document_item_id').references(() => sourceDocumentItems.id, {
      onDelete: 'set null',
    }),
    // Тип позиции: 'material' (по умолчанию) или 'asset' (ОС). См. миграцию 0029.
    itemKind: itemKindEnum('item_kind').notNull().default('material'),
    assetId: uuid('asset_id').references(() => assets.id, { onDelete: 'set null' }),
    inventoryNumber: text('inventory_number'),
    serialNumber: text('serial_number'),
    nameRaw: text('name_raw').notNull(),
    qtyPlanned: numeric('qty_planned', { precision: 18, scale: 4 }),
    qtyActual: numeric('qty_actual', { precision: 18, scale: 4 }),
    unit: varchar('unit', { length: 16 }).notNull().default('шт'),
    comment: text('comment'),
    lineNo: integer('line_no').notNull(),
    volumeM3: numeric('volume_m3', { precision: 10, scale: 4 }),
    massKg: numeric('mass_kg', { precision: 10, scale: 3 }),
    price: numeric('price', { precision: 18, scale: 4 }),
    vatRate: numeric('vat_rate', { precision: 5, scale: 2 }),
    vatSum: numeric('vat_sum', { precision: 18, scale: 2 }),
    volumeConfidence: text('volume_confidence'),
    groupName: text('group_name'),
    // Строка заявки на перемещение (0172) — см. delivery_items.transfer_item_id.
    transferItemId: uuid('transfer_item_id').references((): AnyPgColumn => transferItems.id, {
      onDelete: 'set null',
    }),
  },
  (t) => [
    index('shipment_items_transfer_item_idx')
      .on(t.transferItemId)
      .where(sql`${t.transferItemId} is not null`),
    index('shipment_items_material_idx').on(t.materialId),
    index('shipment_items_source_document_idx')
      .on(t.sourceDocumentId)
      .where(sql`${t.sourceDocumentId} is not null`),
    index('shipment_items_asset_idx')
      .on(t.assetId)
      .where(sql`${t.assetId} is not null`),
    check(
      'shipment_items_kind_target_chk',
      sql`(${t.itemKind} = 'material' AND ${t.assetId} IS NULL)
          OR (${t.itemKind} = 'asset' AND ${t.assetId} IS NOT NULL AND ${t.materialId} IS NULL)`,
    ),
  ],
);

// ─── Перемещения между объектами (0172) ────────────────────────────────────
// Заявка-документ: откуда → куда, позиции, решения (согласовано / отклонено /
// отменено). Факты — отгрузка и приёмка — живут в shipments/deliveries и ссылаются
// на заявку (transfer_id). state — кэш функции фактов (domain/transfers/state.ts).

export type TransferSideKindDb = 'central' | 'mol' | 'contractor';
export type TransferCustodyDb = 'owner' | 'su10';
export type TransferOwnerKindDb = 'mol' | 'contractor';
export type TransferStateDb =
  | 'requested'
  | 'approved'
  | 'shipped'
  | 'arrived'
  | 'received'
  | 'rejected'
  | 'cancelled';

export const transfers = pgTable(
  'transfers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // «П-N» на экране; своя последовательность, назначает БД.
    displayId: bigint('display_id', { mode: 'number' })
      .notNull()
      .default(sql`nextval('transfers_display_id_seq')`),
    // mol — материалы на МОЛ компании (оба МОЛ обязательны); contractor — материалы
    // подрядчика (contractor_customer_id обязателен, МОЛ не нужны).
    ownerKind: varchar('owner_kind', { length: 16 })
      .$type<TransferOwnerKindDb>()
      .notNull()
      .default('mol'),
    fromSiteId: uuid('from_site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'restrict' }),
    toSiteId: uuid('to_site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'restrict' }),
    fromMolId: uuid('from_mol_id').references(() => responsiblePersons.id, {
      onDelete: 'restrict',
    }),
    toMolId: uuid('to_mol_id').references(() => responsiblePersons.id, { onDelete: 'restrict' }),
    contractorCustomerId: uuid('contractor_customer_id').references(
      () => customerCounterparties.id,
      { onDelete: 'restrict' },
    ),
    // Стороны (0177): central — Центральный склад объекта, mol, contractor. NULL — запись
    // прежнего вида, стороны выводятся из ownerKind (domain/transfers/movements.ts).
    fromKind: varchar('from_kind', { length: 16 }).$type<TransferSideKindDb>(),
    toKind: varchar('to_kind', { length: 16 }).$type<TransferSideKindDb>(),
    fromContractorId: uuid('from_contractor_id').references(() => customerCounterparties.id, {
      onDelete: 'restrict',
    }),
    toContractorId: uuid('to_contractor_id').references(() => customerCounterparties.id, {
      onDelete: 'restrict',
    }),
    // «Через Центральный склад»: чей склад (объект отправителя или получателя) и его МОЛ.
    viaCentral: boolean('via_central').notNull().default(false),
    viaSiteId: uuid('via_site_id').references(() => sites.id, { onDelete: 'restrict' }),
    viaMolId: uuid('via_mol_id').references(() => responsiblePersons.id, { onDelete: 'restrict' }),
    // Материал подрядчика на складе: owner — остаётся за ним, su10 — передаётся СУ-10.
    centralCustody: varchar('central_custody', { length: 8 }).$type<TransferCustodyDb>(),
    comment: text('comment'),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    // Хеш исходного запроса создания: повтор создания с тем же id после правки
    // сравнивается с ним, а не с текущим содержимым.
    createRequestHash: varchar('create_request_hash', { length: 64 }).notNull(),
    approvedByUserId: uuid('approved_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    rejectedByUserId: uuid('rejected_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    rejectedAt: timestamp('rejected_at', { withTimezone: true }),
    rejectedReason: text('rejected_reason'),
    cancelledByUserId: uuid('cancelled_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancelledReason: text('cancelled_reason'),
    // Первый факт (отгрузка или прибытие) случился без согласования. Не снимается
    // поздним согласованием.
    withoutPriorApproval: boolean('without_prior_approval').notNull().default(false),
    state: varchar('state', { length: 16 }).$type<TransferStateDb>().notNull().default('requested'),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('transfers_display_id_unique').on(t.displayId),
    index('transfers_from_site_idx').on(t.fromSiteId, t.updatedAt),
    index('transfers_to_site_idx').on(t.toSiteId, t.updatedAt),
    index('transfers_state_idx').on(t.state, t.updatedAt),
    index('transfers_contractor_idx')
      .on(t.contractorCustomerId)
      .where(sql`${t.contractorCustomerId} is not null`),
    index('transfers_from_contractor_idx')
      .on(t.fromContractorId)
      .where(sql`${t.fromContractorId} is not null`),
    index('transfers_to_contractor_idx')
      .on(t.toContractorId)
      .where(sql`${t.toContractorId} is not null`),
    index('transfers_via_mol_idx').on(t.viaMolId).where(sql`${t.viaMolId} is not null`),
    check(
      'transfers_sites_differ_chk',
      sql`${t.fromSiteId} <> ${t.toSiteId}
          OR (${t.fromKind} IS NOT NULL AND ${t.toKind} IS NOT NULL
            AND NOT (${t.fromKind} = 'central' AND ${t.toKind} = 'central')
            AND NOT (${t.fromKind} = 'mol' AND ${t.toKind} = 'mol' AND ${t.fromMolId} = ${t.toMolId})
            AND NOT (${t.fromKind} = 'contractor' AND ${t.toKind} = 'contractor'
              AND ${t.fromContractorId} = ${t.toContractorId}))`,
    ),
    check(
      'transfers_sides_chk',
      sql`(${t.fromKind} IS NULL AND ${t.toKind} IS NULL AND ${t.fromContractorId} IS NULL
            AND ${t.toContractorId} IS NULL AND NOT ${t.viaCentral} AND ${t.centralCustody} IS NULL)
          OR (${t.fromKind} IS NOT NULL AND ${t.toKind} IS NOT NULL
            AND ${t.fromKind} IN ('central', 'mol', 'contractor')
            AND ${t.toKind} IN ('central', 'mol', 'contractor')
            AND (${t.fromKind} <> 'central' OR (${t.fromMolId} IS NULL AND ${t.fromContractorId} IS NULL))
            AND (${t.fromKind} <> 'mol' OR (${t.fromMolId} IS NOT NULL AND ${t.fromContractorId} IS NULL))
            AND (${t.fromKind} <> 'contractor' OR ${t.fromContractorId} IS NOT NULL)
            AND (${t.toKind} <> 'central' OR ${t.toContractorId} IS NULL)
            AND (${t.toKind} <> 'mol' OR (${t.toMolId} IS NOT NULL AND ${t.toContractorId} IS NULL))
            AND (${t.toKind} <> 'contractor' OR ${t.toContractorId} IS NOT NULL))`,
    ),
    check(
      'transfers_via_chk',
      sql`(NOT ${t.viaCentral} AND ${t.viaSiteId} IS NULL AND ${t.viaMolId} IS NULL)
          OR (${t.viaCentral} AND ${t.fromKind} <> 'central' AND ${t.toKind} <> 'central'
            AND ${t.viaSiteId} IS NOT NULL AND ${t.viaSiteId} IN (${t.fromSiteId}, ${t.toSiteId}))`,
    ),
    check(
      'transfers_custody_chk',
      sql`${t.centralCustody} IS NULL
          OR (${t.centralCustody} IN ('owner', 'su10') AND (${t.toKind} = 'central' OR ${t.viaCentral})
            AND (${t.centralCustody} <> 'su10' OR ${t.approvedAt} IS NULL
              OR (${t.toKind} = 'central' AND ${t.toMolId} IS NOT NULL)
              OR (${t.viaCentral} AND ${t.viaMolId} IS NOT NULL)))`,
    ),
    check('transfers_owner_kind_chk', sql`${t.ownerKind} IN ('mol', 'contractor')`),
    check(
      'transfers_owner_chk',
      sql`${t.fromKind} IS NOT NULL
          OR (${t.ownerKind} = 'mol' AND ${t.fromMolId} IS NOT NULL AND ${t.toMolId} IS NOT NULL
            AND ${t.contractorCustomerId} IS NULL)
          OR (${t.ownerKind} = 'contractor' AND ${t.contractorCustomerId} IS NOT NULL)`,
    ),
    check(
      'transfers_state_chk',
      sql`${t.state} IN ('requested', 'approved', 'shipped', 'arrived', 'received', 'rejected', 'cancelled')`,
    ),
    check(
      'transfers_rejected_chk',
      sql`${t.rejectedAt} IS NULL OR (${t.approvedAt} IS NULL AND ${t.cancelledAt} IS NULL
            AND ${t.rejectedReason} IS NOT NULL)`,
    ),
  ],
);

export const transferItems = pgTable(
  'transfer_items',
  {
    // Устойчивый id: строки отгрузки и приёмки ссылаются на него.
    id: uuid('id').primaryKey().defaultRandom(),
    transferId: uuid('transfer_id')
      .notNull()
      .references(() => transfers.id, { onDelete: 'cascade' }),
    // Только порядок отображения — сверка идёт по id.
    lineNo: integer('line_no').notNull(),
    itemKind: itemKindEnum('item_kind').notNull().default('material'),
    materialId: uuid('material_id').references(() => materials.id, { onDelete: 'set null' }),
    // Справочник ОС может быть пуст: номер экземпляра хранится текстом, запись
    // справочника заводится при оформлении факта.
    assetId: uuid('asset_id').references(() => assets.id, { onDelete: 'set null' }),
    inventoryNumber: text('inventory_number'),
    serialNumber: text('serial_number'),
    nameRaw: text('name_raw').notNull(),
    unit: varchar('unit', { length: 16 }).notNull().default('шт'),
    qty: numeric('qty', { precision: 18, scale: 4 }).notNull(),
    comment: text('comment'),
    // Склады (0173): ключ складской позиции, из которой строка выбрана («Переместить
    // выбранное»). Обе стороны перемещения считаются по нему; NULL — строка введена
    // вручную или из Excel, тогда ключ строится по самой строке (domain/warehouse/key.ts).
    sourceKey: text('source_key'),
    // Признак позиции (давальческий, реализация…) — переносится на сторону получателя.
    purpose: varchar('purpose', { length: 24 }),
    // Отправитель «склад» (0177): чья это позиция — МОЛ или подрядчика; иначе NULL.
    holderMolId: uuid('holder_mol_id').references(() => responsiblePersons.id, {
      onDelete: 'restrict',
    }),
    holderContractorId: uuid('holder_contractor_id').references(() => customerCounterparties.id, {
      onDelete: 'restrict',
    }),
    // Строка берётся из части «на хранении» (только позиция подрядчика).
    fromStorage: boolean('from_storage').notNull().default(false),
    // Типы материала у отправителя — пишет сервер, получатель наследует их.
    typeCodes: text('type_codes').array().$type<MaterialType[]>(),
  },
  (t) => [
    uniqueIndex('transfer_items_line_unique').on(t.transferId, t.lineNo),
    index('transfer_items_holder_mol_idx').on(t.holderMolId).where(sql`${t.holderMolId} is not null`),
    index('transfer_items_holder_contractor_idx')
      .on(t.holderContractorId)
      .where(sql`${t.holderContractorId} is not null`),
    check(
      'transfer_items_holder_chk',
      sql`NOT (${t.holderMolId} IS NOT NULL AND ${t.holderContractorId} IS NOT NULL)
          AND (NOT ${t.fromStorage} OR ${t.holderContractorId} IS NOT NULL)`,
    ),
    check('transfer_items_qty_chk', sql`${t.qty} > 0`),
    check('transfer_items_asset_qty_chk', sql`${t.itemKind} <> 'asset' OR ${t.qty} = 1`),
    check('transfer_items_name_chk', sql`btrim(${t.nameRaw}) <> ''`),
    check(
      'transfer_items_purpose_chk',
      sql`${t.purpose} IS NULL OR ${t.purpose} IN ('own_forces', 'realization', 'tolling_act', 'contractor_materials', 'realization_tolling')`,
    ),
  ],
);

export type TransferEventSourceDb = 'portal' | 'tablet' | 'system';

// История по фактам, только добавление. Без FK на заявку — переживает удаление
// (как delivery_dispatcher_events). (transfer_id, event_key) уникален: повтор того
// же запроса событие не плодит.
export const transferEvents = pgTable(
  'transfer_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    transferId: uuid('transfer_id').notNull(),
    eventKey: text('event_key').notNull(),
    event: varchar('event', { length: 32 }).notNull(),
    source: varchar('source', { length: 8 }).$type<TransferEventSourceDb>().notNull(),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    // МОЛ по заявке — отдельно от пользователя, нажавшего кнопку: учётки к МОЛ не
    // привязаны.
    molId: uuid('mol_id').references(() => responsiblePersons.id, { onDelete: 'set null' }),
    shipmentId: uuid('shipment_id'),
    deliveryId: uuid('delivery_id'),
    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
    // Время факта (с устройства или серверное) и время записи — раздельно: при
    // офлайне они расходятся на часы.
    occurredAt: timestamp('occurred_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    recordedAt: timestamp('recorded_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    uniqueIndex('transfer_events_key_unique').on(t.transferId, t.eventKey),
    index('transfer_events_transfer_idx').on(t.transferId, t.id),
    check('transfer_events_source_chk', sql`${t.source} IN ('portal', 'tablet', 'system')`),
  ],
);

// ─── Склады: загрузки остатков держателям (0173) ───────────────────────────
// Загрузка задаёт остаток одного держателя (МОЛ или подрядчика) «на начало дня» as_of и
// заменяет его целиком; пустая загрузка — явный ноль. На одну дату действует последняя
// по created_at; отменённая не учитывается. Расчёт — domain/warehouse/ledger.ts.
export const warehouseUploads = pgTable(
  'warehouse_uploads',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    molId: uuid('mol_id').references(() => responsiblePersons.id, { onDelete: 'restrict' }),
    contractorCustomerId: uuid('contractor_customer_id').references(
      () => customerCounterparties.id,
      { onDelete: 'restrict' },
    ),
    asOf: timestamp('as_of', { withTimezone: true }).notNull(),
    fileName: text('file_name'),
    sha256: varchar('sha256', { length: 64 }),
    // Хеш тела запроса сохранения: повтор с тем же id и телом — та же загрузка.
    requestHash: varchar('request_hash', { length: 64 }).notNull(),
    rowsCount: integer('rows_count').notNull().default(0),
    comment: text('comment'),
    uploadedByUserId: uuid('uploaded_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancelledByUserId: uuid('cancelled_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
  },
  (t) => [
    index('warehouse_uploads_mol_idx')
      .on(t.molId, t.asOf, t.createdAt)
      .where(sql`${t.molId} is not null`),
    index('warehouse_uploads_contractor_idx')
      .on(t.contractorCustomerId, t.asOf, t.createdAt)
      .where(sql`${t.contractorCustomerId} is not null`),
    check(
      'warehouse_uploads_holder_chk',
      sql`(${t.molId} IS NOT NULL) <> (${t.contractorCustomerId} IS NOT NULL)`,
    ),
    check(
      'warehouse_uploads_cancel_chk',
      sql`${t.cancelledAt} IS NOT NULL OR ${t.cancelledByUserId} IS NULL`,
    ),
  ],
);

export const warehouseUploadItems = pgTable(
  'warehouse_upload_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    uploadId: uuid('upload_id')
      .notNull()
      .references(() => warehouseUploads.id, { onDelete: 'cascade' }),
    rowNo: integer('row_no').notNull(),
    siteId: uuid('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'restrict' }),
    itemKind: itemKindEnum('item_kind').notNull().default('material'),
    nameRaw: text('name_raw').notNull(),
    unit: varchar('unit', { length: 16 }).notNull(),
    qty: numeric('qty', { precision: 18, scale: 4 }).notNull(),
    inventoryNumber: text('inventory_number'),
    serialNumber: text('serial_number'),
    purpose: varchar('purpose', { length: 24 }),
    /** Счёт 1С — только для типа материала (0176); в ответы API не отдаётся. */
    accountCode: varchar('account_code', { length: 16 }),
    /** Название в 1С как в файле остатков (0178); 1С находит по нему номенклатуру. */
    onecName: text('onec_name'),
  },
  (t) => [
    index('warehouse_upload_items_upload_idx').on(t.uploadId),
    check('warehouse_upload_items_qty_chk', sql`${t.qty} > 0`),
    check('warehouse_upload_items_name_chk', sql`btrim(${t.nameRaw}) <> ''`),
    check(
      'warehouse_upload_items_purpose_chk',
      sql`${t.purpose} IS NULL OR ${t.purpose} IN ('own_forces', 'realization', 'tolling_act', 'contractor_materials', 'realization_tolling')`,
    ),
  ],
);

export const transferAttachments = pgTable(
  'transfer_attachments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    transferId: uuid('transfer_id')
      .notNull()
      .references(() => transfers.id, { onDelete: 'cascade' }),
    // Ключ по uuid; имя файла — отдельно (плюс и пробелы в ключ не попадают).
    s3Key: text('s3_key').notNull(),
    fileName: text('file_name').notNull(),
    mime: varchar('mime', { length: 128 }).notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    contentHash: varchar('content_hash', { length: 64 }).notNull(),
    uploadedByUserId: uuid('uploaded_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    uploadedAt: timestamp('uploaded_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    deletedByUserId: uuid('deleted_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
  },
  (t) => [
    uniqueIndex('transfer_attachments_s3_key_unique').on(t.s3Key),
    uniqueIndex('transfer_attachments_hash_unique')
      .on(t.transferId, t.contentHash)
      .where(sql`${t.deletedAt} is null`),
    index('transfer_attachments_orphan_idx')
      .on(t.createdAt)
      .where(sql`${t.uploadedAt} is null`),
    check(
      'transfer_attachments_size_chk',
      sql`${t.sizeBytes} > 0 AND ${t.sizeBytes} <= 20971520`,
    ),
  ],
);

export const shipmentPhotos = pgTable(
  'shipment_photos',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shipmentId: uuid('shipment_id')
      .notNull()
      .references(() => shipments.id, { onDelete: 'cascade' }),
    kind: photoKindEnum('kind').notNull().default('cargo'),
    stage: shipmentPhotoStageEnum('stage').notNull().default('before'),
    s3Key: text('s3_key').notNull(),
    thumbS3Key: text('thumb_s3_key'),
    contentHash: varchar('content_hash', { length: 64 }),
    idempotencyKey: uuid('idempotency_key'),
    takenAt: timestamp('taken_at', { withTimezone: true }).notNull().defaultNow(),
    uploadedAt: timestamp('uploaded_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('shipment_photo_content_unique')
      .on(t.shipmentId, t.stage, t.contentHash)
      .where(sql`${t.contentHash} is not null`),
    uniqueIndex('shipment_photo_idempotency_unique')
      .on(t.shipmentId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} is not null`),
    // По created_at, а не takenAt: с 1.0.33 время съёмки присылает планшет и
    // у офлайн-фото оно может быть суточной давности (см. photo-orphan-cleanup).
    index('shipment_photos_orphan_idx')
      .on(t.createdAt)
      .where(sql`${t.uploadedAt} is null`),
  ],
);

// ─── Кэш распознавания фото-документа ─────────────────────────────────────
// См. миграцию 0058. Polymorphic FK: ровно одна из ссылок — delivery или
// shipment, гарантировано CHECK photo_recognized_one_photo_chk на уровне БД.
// items — JSONB-массив { nameRaw, qty, unit, price, sum, invNumber } из
// LLM-парсера (domain/edo/waybill-batch.parser.ts).
//
// Тип items не делаем строго типизированным через $type<...> чтобы не
// связываться с public-контрактом WaybillBatchParsed: формат может
// меняться, а кэш — служебный (читается только из routes/photos.ts +
// возвращается через PhotoRecognitionItemSchema).

export const photoRecognizedItems = pgTable(
  'photo_recognized_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    deliveryPhotoId: uuid('delivery_photo_id').references(() => deliveryPhotos.id, {
      onDelete: 'cascade',
    }),
    shipmentPhotoId: uuid('shipment_photo_id').references(() => shipmentPhotos.id, {
      onDelete: 'cascade',
    }),
    items: jsonb('items')
      .notNull()
      .default(sql`'[]'::jsonb`),
    docForm: varchar('doc_form', { length: 32 }),
    docNumber: text('doc_number'),
    docDate: timestamp('doc_date', { withTimezone: false, mode: 'string' }),
    totalSum: numeric('total_sum', { precision: 20, scale: 2 }),
    confidence: numeric('confidence', { precision: 3, scale: 2 }),
    model: text('model'),
    errorMessage: text('error_message'),
    // Каким путём разобрано фото (миграция 0122): 'photo_v1' — терпимый
    // промпт накладных, 'upd_vision' — основной УПД-парсер. Различие не
    // косметическое: у первого items.sum — стоимость БЕЗ налога (графа 5),
    // у второго — С налогом (графа 9). NOT NULL с дефолтом 'photo_v1',
    // потому что все записи до миграции сделаны именно им.
    parser: varchar('parser', { length: 16 }).notNull().default('photo_v1'),
    // Полный UpdValidation по этому же результату — обе группы, checks и
    // warnings. Считается при распознавании, а не при чтении: у записей
    // photo_v1 нет ни построчного НДС, ни rowNo, и пересчёт по ним дал бы
    // неверную сверку. NULL — сверки не было.
    validation: jsonb('validation'),
    // След правила восстановления количества по этому снимку (миграция 0123).
    // Версия разбора здесь — updated_at записи: dispatch_generation на
    // фото-кэш не распространяется.
    qtyRepair: jsonb('qty_repair').$type<QtyRepairTrace | null>(),
    qtyScale: jsonb('qty_scale').$type<QtyScaleTrace | null>(),
    // Шапочные поля УПД-ветки.
    vatSum: numeric('vat_sum', { precision: 20, scale: 2 }),
    itemsCount: integer('items_count'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('photo_recognized_delivery_uidx')
      .on(t.deliveryPhotoId)
      .where(sql`${t.deliveryPhotoId} is not null`),
    uniqueIndex('photo_recognized_shipment_uidx')
      .on(t.shipmentPhotoId)
      .where(sql`${t.shipmentPhotoId} is not null`),
    check(
      'photo_recognized_one_photo_chk',
      sql`((${t.deliveryPhotoId} IS NOT NULL)::int + (${t.shipmentPhotoId} IS NOT NULL)::int) = 1`,
    ),
  ],
);

// ─── Entity deletions (журнал hard-delete для офлайн-клиента) ──────────────

export const entityDeletions = pgTable(
  'entity_deletions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // 'delivery' | 'shipment' | 'source_document' | 'asset' | 'responsible_person' —
    // CHECK в миграциях 0025 (исходный) и 0032 (расширение).
    entityType: text('entity_type').notNull(),
    entityId: uuid('entity_id').notNull(),
    siteId: uuid('site_id').references(() => sites.id, { onDelete: 'set null' }),
    deletedByUserId: uuid('deleted_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('entity_deletions_since_idx').on(t.entityType, t.deletedAt),
    index('entity_deletions_site_idx')
      .on(t.entityType, t.siteId, t.deletedAt)
      .where(sql`${t.siteId} is not null`),
    check(
      'entity_deletions_type_chk',
      sql`${t.entityType} in ('delivery', 'shipment', 'source_document', 'asset', 'responsible_person')`,
    ),
  ],
);

// ─── S3 cleanup outbox (transactional) ──────────────────────────────────────
// Надёжная дочистка S3-объектов при удалении приёмки/отгрузки. Строки пишутся
// В ТОЙ ЖЕ транзакции, что и удаление операции (см. routes/deliveries|shipments),
// поэтому недоступность Redis/S3 в момент удаления не теряет задание — воркер
// заберёт его позже. Обработка воркером: батч под FOR UPDATE SKIP LOCKED →
// пометка processing_at → идемпотентный DELETE S3-объекта → успех: строка
// удаляется; ошибка: attempts++ и next_attempt_at с backoff. processing_at —
// лизинг: зависшие после краша воркера строки возвращаются в очередь по истечении.
export const s3CleanupOutbox = pgTable(
  's3_cleanup_outbox',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    s3Key: text('s3_key').notNull(),
    // Трассировка источника (не FK — операция уже удалена каскадом).
    entityType: text('entity_type').notNull(),
    entityId: uuid('entity_id').notNull(),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lastError: text('last_error'),
    processingAt: timestamp('processing_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Выборка готовых к обработке: next_attempt_at <= now() среди «свободных».
    index('s3_cleanup_outbox_ready_idx')
      .on(t.nextAttemptAt)
      .where(sql`${t.processingAt} is null`),
  ],
);

// ─── Job outbox (надёжная постановка задач в очередь) ─────────────────────

// Задание пишется в ТОЙ ЖЕ транзакции, что и бизнес-запись (пакет, документ),
// поэтому недоступность Redis в момент коммита больше не оставляет пакет в
// статусе queued без job. Consumer в воркере разбирает строки батчем
// (FOR UPDATE SKIP LOCKED + лизинг) и ставит их в BullMQ.
//
// dedupe_key — ДИСПЕТЧЕРСКИЙ идентификатор попытки (`bundle~<id>~parse~<gen>`),
// а не идентификатор сущности: BullMQ хранит завершённые jobs сутки
// (removeOnComplete), поэтому jobId вида `bundle:<id>` заставил бы намеренный
// повторный разбор молча не запуститься. Он же передаётся в queue.add как
// jobId, поэтому повторная обработка ТОЙ ЖЕ строки outbox дубля не создаёт.
export const jobOutbox = pgTable(
  'job_outbox',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    queue: text('queue').notNull(),
    jobName: text('job_name').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    dedupeKey: text('dedupe_key').notNull(),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lastError: text('last_error'),
    processingAt: timestamp('processing_at', { withTimezone: true }),
    // Legacy-флаг миграции 0086. Новый recovery никогда не переиспользует
    // терминальный jobId: он повышает dispatch_generation и создаёт новый ключ.
    // Колонку сохраняем ради rolling deploy со старыми экземплярами.
    replaceTerminal: boolean('replace_terminal').notNull().default(false),
    parkedAt: timestamp('parked_at', { withTimezone: true }),
    supersededAt: timestamp('superseded_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Одна попытка диспетчеризации — одна строка.
    uniqueIndex('job_outbox_dedupe_key_unique').on(t.dedupeKey),
    // Parked и superseded остаются для диагностики, но не доставляются.
    index('job_outbox_ready_idx')
      .on(t.nextAttemptAt)
      .where(
        sql`${t.processingAt} is null
          and ${t.parkedAt} is null
          and ${t.supersededAt} is null`,
      ),
  ],
);

// Append-only история диспетчеризации. FK намеренно нет: событие переживает
// удаление документа/пакета при откате.
export const recognitionDispatchEvents = pgTable(
  'recognition_dispatch_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workType: text('work_type').notNull(),
    entityId: uuid('entity_id').notNull(),
    generation: integer('generation').notNull(),
    jobId: text('job_id').notNull(),
    event: text('event').notNull(),
    observedState: text('observed_state'),
    reason: text('reason'),
    actor: text('actor').notNull(),
    metadata: jsonb('metadata').$type<Record<string, unknown> | null>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('recognition_dispatch_events_entity_idx').on(t.workType, t.entityId, t.createdAt)],
);

// Append-only доказательства классификации и сборки. Они не имеют FK, чтобы
// откат технических документов не уничтожал исходный вердикт и page mapping.
export const recognitionEvidenceEvents = pgTable(
  'recognition_evidence_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    bundleId: uuid('bundle_id').notNull(),
    sourceDocumentId: uuid('source_document_id'),
    generation: integer('generation').notNull(),
    evidenceType: text('evidence_type').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('recognition_evidence_events_bundle_idx').on(t.bundleId, t.generation, t.createdAt),
    // Отдельно по возрасту: ретенция удаляет строки по created_at, а у
    // составного индекса ведущая колонка другая — по нему чистка сканировала
    // бы таблицу целиком на каждом батче.
    index('recognition_evidence_events_created_at_idx').on(t.createdAt),
  ],
);

// ─── Почтовый канал приёма документов ─────────────────────────────────────

// mail_receipts — ТОЛЬКО транспорт: что удалось забрать из IMAP. Строка
// создаётся ДО загрузки тела письма, поэтому падению на fetch/MIME/S3 есть
// куда записать попытку.
export const mailReceipts = pgTable(
  'mail_receipts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    mailAccountId: uuid('mail_account_id')
      .notNull()
      .references(() => mailAccounts.id, { onDelete: 'cascade' }),
    uid: bigint('uid', { mode: 'number' }).notNull(),
    uidValidity: bigint('uid_validity', { mode: 'number' }).notNull(),
    // fetching | parsed | skipped_by_size | fetch_failed | parse_failed | vanished
    // Терминальные двигают watermark; fetch_failed/parse_failed — только после
    // исчерпания попыток.
    status: text('status').notNull().default('fetching'),
    rfc822Size: bigint('rfc822_size', { mode: 'number' }),
    rawS3Key: text('raw_s3_key'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    // Оператор попросил забрать письмо заново. Отдельная отметка, а не статус
    // `fetching`: тот же статус стоит у попытки, которая идёт прямо сейчас.
    // Письмо с исчерпанными попытками watermark уже перешагнул, и вернуться к
    // нему можно только точечным дозабором по UID.
    replayRequestedAt: timestamp('replay_requested_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('mail_receipts_uid_unique').on(t.mailAccountId, t.uidValidity, t.uid),
    index('mail_receipts_status_idx').on(t.mailAccountId, t.status),
    index('mail_receipts_replay_idx')
      .on(t.mailAccountId, t.uidValidity, t.uid)
      .where(sql`replay_requested_at is not null`),
  ],
);

// mail_messages — ТОЛЬКО бизнес-состояние письма. Строка создаётся для
// КАЖДОГО разобранного письма, включая ignored/no_attachments/rejected_sender:
// иначе эти исходы негде хранить и письмо пропадает из наблюдаемости.
export const mailMessages = pgTable(
  'mail_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    mailAccountId: uuid('mail_account_id')
      .notNull()
      .references(() => mailAccounts.id, { onDelete: 'cascade' }),
    receiptId: uuid('receipt_id').references(() => mailReceipts.id, { onDelete: 'set null' }),
    // sha256 от СЫРОГО .eml, не от Message-ID: хеш по заголовку позволил бы
    // отправителю подделать Message-ID настоящего письма и добиться того, что
    // подлинный УПД молча отбросится как дубль.
    messageHash: varchar('message_hash', { length: 64 }).notNull(),
    messageIdHeader: text('message_id_header'),
    fromAddress: text('from_address'),
    subject: text('subject'),
    receivedAt: timestamp('received_at', { withTimezone: true }),
    // quarantined | resolving | ingested | rejected | ignored | no_attachments | rejected_sender
    status: text('status').notNull().default('quarantined'),
    rejectReason: text('reject_reason'),
    bundleId: uuid('bundle_id').references(() => sourceBundles.id, { onDelete: 'set null' }),
    // Токен саги resolve: T2 закрывается только своим токеном, поэтому
    // повторный resolve чужой попытки не «докатывает» её наполовину.
    resolveToken: uuid('resolve_token'),
    resolveStartedAt: timestamp('resolve_started_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    suggestedSiteId: uuid('suggested_site_id').references(() => sites.id, { onDelete: 'set null' }),
    suggestedDirection: sourceDirectionEnum('suggested_direction'),
    rawS3Key: text('raw_s3_key'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('mail_messages_hash_unique').on(t.mailAccountId, t.messageHash),
    index('mail_messages_status_idx').on(t.status, t.createdAt),
    // Для компенсации зависших саг.
    index('mail_messages_resolving_idx')
      .on(t.resolveStartedAt)
      .where(sql`status = 'resolving'`),
  ],
);

// Нормализованная таблица, не jsonb: даёт FK, индексы и атомарный restore
// вложения вместо перезаписи json-массива.
export const mailAttachments = pgTable(
  'mail_attachments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    mailMessageId: uuid('mail_message_id')
      .notNull()
      .references(() => mailMessages.id, { onDelete: 'cascade' }),
    idx: integer('idx').notNull(),
    filename: text('filename'),
    declaredMime: text('declared_mime'),
    sniffedMime: text('sniffed_mime'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull().default(0),
    sha256: varchar('sha256', { length: 64 }),
    stagingS3Key: text('staging_s3_key'),
    // kept | suspected_signature | skipped | restored
    // Фильтр подписей ничего не удаляет: мелкая картинка (< 25 КБ) и штамп
    // почтового клиента откладываются, файл остаётся в хранилище и виден
    // оператору. Ошибка обратима кнопкой «Вернуть» — состояние `restored`
    // идёт в пакет наравне с `kept`.
    state: text('state').notNull().default('kept'),
    skipReason: text('skip_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('mail_attachments_message_idx_unique').on(t.mailMessageId, t.idx),
    index('mail_attachments_staging_key_idx')
      .on(t.stagingS3Key)
      .where(sql`${t.stagingS3Key} is not null`),
  ],
);

// Правила предзаполнения карточки разбора. Матчинг темы — substring/glob,
// НЕ regex: выражение приходит от пользователя и regex открывает ReDoS.
export const mailRoutes = pgTable(
  'mail_routes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    mailAccountId: uuid('mail_account_id')
      .notNull()
      .references(() => mailAccounts.id, { onDelete: 'cascade' }),
    // from | subject
    matchType: text('match_type').notNull(),
    matchValue: text('match_value').notNull(),
    siteId: uuid('site_id').references(() => sites.id, { onDelete: 'set null' }),
    direction: sourceDirectionEnum('direction'),
    contractorId: uuid('contractor_id').references(() => counterparties.id, {
      onDelete: 'set null',
    }),
    // admin-only: manager через «запомнить маршрут» создаёт правило только с
    // auto_process = false. Автообработка требует проверенных SPF/DKIM/DMARC.
    autoProcess: boolean('auto_process').notNull().default(false),
    priority: integer('priority').notNull().default(100),
    isActive: boolean('is_active').notNull().default(true),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('mail_routes_account_idx')
      .on(t.mailAccountId, t.priority)
      .where(sql`is_active = true`),
  ],
);

// Provenance пакета отдельной таблицей: один пакет может прийти вручную И
// несколькими письмами, поэтому одиночные mail_account_id/message_id в самом
// пакете были бы неверны.
export const ingestEvents = pgTable(
  'ingest_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    bundleId: uuid('bundle_id')
      .notNull()
      .references(() => sourceBundles.id, { onDelete: 'cascade' }),
    // manual | mail | public
    channel: text('channel').notNull(),
    mailMessageId: uuid('mail_message_id').references(() => mailMessages.id, {
      onDelete: 'set null',
    }),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    // Попытка загрузить тот же контент в другой scope — фиксируем, а не
    // молча возвращаем чужой пакет.
    crossScopeOf: uuid('cross_scope_of').references((): AnyPgColumn => sourceBundles.id, {
      onDelete: 'set null',
    }),
    // ─── channel='public': отправка с публичной страницы /uploads ───
    // Непрозрачный идентификатор обращения — единственное, что уходит наружу.
    // Внутренний bundle_id поставщику не отдаётся: иначе статус-эндпоинт
    // принимал бы внутренние UUID и, зная чужой id, аноним опрашивал бы
    // состояние внутренних пакетов.
    publicTicket: varchar('public_ticket', { length: 32 }),
    // Свободный комментарий поставщика к этой поставке («две машины, вторая
    // после обеда»). Недоверенный текст: только для показа менеджеру, ни на
    // что в системе не влияет. Контактные поля отсюда убраны миграцией 0082 —
    // телефон был персональными данными без реальной пользы.
    submissionComment: text('submission_comment'),
    // Техническая запись на случай разбора злоупотреблений: наружу и в
    // интерфейс не выводится.
    submitterIp: text('submitter_ip'),
    submitterUserAgent: text('submitter_user_agent'),
    // Имена файлов ИМЕННО ЭТОЙ отправки и вердикт входного фильтра по каждому:
    // [{ filename, accepted, reason? }]. Пакет может быть переиспользован, а
    // те же байты внутри могли быть загружены под другими именами — без
    // манифеста публичный статус раскрыл бы внутреннее имя файла.
    submissionManifest: jsonb('submission_manifest'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('ingest_events_bundle_idx').on(t.bundleId, t.createdAt),
    uniqueIndex('ingest_events_public_ticket_unique')
      .on(t.publicTicket)
      .where(sql`${t.publicTicket} is not null`),
  ],
);

// ─── Share-tokens (публичные ссылки на просмотр приёмки/отгрузки) ─────────

// Менеджер генерирует ссылку, отправляет внешнему получателю (например,
// поставщику). Тот открывает /share/{token} без авторизации и видит
// read-only карточку с фото и материалами. TTL по умолчанию 10 дней.
// Фото проксируются через API (см. routes/share.ts), S3-URL не светится.
export const shareTokens = pgTable(
  'share_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    entityType: text('entity_type').notNull(), // 'delivery' | 'shipment'
    entityId: uuid('entity_id').notNull(),
    token: varchar('token', { length: 64 }).notNull().unique(),
    createdByUserId: uuid('created_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    accessedCount: integer('accessed_count').notNull().default(0),
    lastAccessedAt: timestamp('last_accessed_at', { withTimezone: true }),
    lastAccessedIp: text('last_accessed_ip'),
    lastAccessedUserAgent: text('last_accessed_user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('share_tokens_entity_active_idx')
      .on(t.entityType, t.entityId)
      .where(sql`${t.revokedAt} is null`),
  ],
);

// ─── Share messages: чат на публичной share-странице ──────────────────────
//
// Привязка к share_tokens по CASCADE. sender_type='external' — без логина
// (поля name/email из формы). sender_type='manager' — автор ссылки (или
// другой админ/менеджер с доступом), берём ФИО из users.
// Для уведомлений у менеджера в портале: badge показывает сумму external+
// is_read=false по токенам, где created_by_user_id = me.
export const shareMessages = pgTable(
  'share_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shareTokenId: uuid('share_token_id')
      .notNull()
      .references(() => shareTokens.id, { onDelete: 'cascade' }),
    senderType: text('sender_type').notNull(), // 'external' | 'manager'
    senderUserId: uuid('sender_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    senderName: text('sender_name'),
    senderEmail: text('sender_email'),
    body: text('body').notNull(),
    isRead: boolean('is_read').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('share_messages_token_created_idx').on(t.shareTokenId, t.createdAt),
    index('share_messages_unread_partial_idx')
      .on(t.shareTokenId)
      .where(sql`${t.isRead} = false and ${t.senderType} = 'external'`),
  ],
);

// ─── Claim группы: одна машина — одна операция ─────────────────────────────
//
// Объявлено в конце файла намеренно: таблица ссылается и на deliveries, и на
// shipments, а shipments описан ниже deliveries.
//
// Проверкой в коде инвариант не удержать — два планшета создают операцию по
// одной группе одновременно, и оба видят её свободной. PRIMARY KEY
// (operationKind, groupId) превращает второй заезд в ошибку уникальности внутри
// транзакции создания.
//
// Группа занята ЛЮБОЙ неудалённой операцией, включая завершённую
// (confirmed_mol): иначе ту же машину можно принять повторно на следующий день.
// Сценарий «несколько рейсов по одному УПД» — осознанное действие менеджера: оно
// пишет событие release и удаляет активную строку.
//
// Приёмки и отгрузки в одной таблице, а не в двух зеркальных: групповой путь
// отгрузки на планшете уже реализован, и отдельная таблица понадобилась бы сразу.
export const operationGroupClaims = pgTable(
  'operation_group_claims',
  {
    // 'delivery' | 'shipment'. text + CHECK вместо enum: новое значение enum
    // нельзя использовать в той же транзакции (55P04, грабли миграции 0015).
    operationKind: text('operation_kind').notNull(),
    // Корневой пакет машины.
    groupId: uuid('group_id')
      .notNull()
      .references(() => sourceBundles.id, { onDelete: 'cascade' }),
    // Ровно одна из двух ссылок заполнена — какая, определяет operationKind.
    // Полиморфный operationId без FK оставил бы claim жить после удаления
    // операции, заблокировав группу навсегда.
    deliveryId: uuid('delivery_id').references(() => deliveries.id, { onDelete: 'cascade' }),
    shipmentId: uuid('shipment_id').references(() => shipments.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
  },
  (t) => [
    primaryKey({ columns: [t.operationKind, t.groupId] }),
    check('operation_group_claims_kind_check', sql`${t.operationKind} in ('delivery', 'shipment')`),
    check(
      'operation_group_claims_one_operation_check',
      sql`(${t.operationKind} = 'delivery' and ${t.deliveryId} is not null and ${t.shipmentId} is null)
          or (${t.operationKind} = 'shipment' and ${t.shipmentId} is not null and ${t.deliveryId} is null)`,
    ),
    // Одна операция держит не больше одной группы: приёмка из двух машин заняла
    // бы обе, и освободить их по отдельности стало бы нечем.
    uniqueIndex('operation_group_claims_delivery_uniq')
      .on(t.deliveryId)
      .where(sql`${t.deliveryId} is not null`),
    uniqueIndex('operation_group_claims_shipment_uniq')
      .on(t.shipmentId)
      .where(sql`${t.shipmentId} is not null`),
  ],
);

// История claim'ов. Отдельной таблицей, потому что активная строка при
// освобождении удаляется, и аудит ушёл бы вместе с ней.
//
// FK на группу и операцию НАМЕРЕННО НЕТ: история обязана пережить удаление и
// пакета, и приёмки — именно тогда вопрос «кто снял claim» и задают.
export const operationGroupClaimEvents = pgTable(
  'operation_group_claim_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    operationKind: text('operation_kind').notNull(),
    groupId: uuid('group_id').notNull(),
    operationId: uuid('operation_id'),
    // 'create' | 'release' | 'reclaim' | 'override'.
    // override — менеджер на портале осознанно привязал документ занятой машины
    // ко второй операции (allowSecondOperation); claim при этом не меняется.
    event: text('event').notNull(),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      'operation_group_claim_events_kind_check',
      sql`${t.operationKind} in ('delivery', 'shipment')`,
    ),
    check(
      'operation_group_claim_events_event_check',
      sql`${t.event} in ('create', 'release', 'reclaim', 'override')`,
    ),
    index('operation_group_claim_events_group_idx').on(t.groupId, t.createdAt),
  ],
);

// ─── Объединение машин ─────────────────────────────────────────────────────
//
// Отправка-участник → отправка-голова. Голова машины документа —
// coalesce(target_root_id своего корня, сам корень). Документы не меняются;
// объединение снимается удалением строк. Голова никогда не стоит в
// member_root_id — инвариант держит machine-merge.ts под замком машины.
// См. миграцию 0155_machine_merges.sql.
export const machineMerges = pgTable(
  'machine_merges',
  {
    memberRootId: uuid('member_root_id')
      .primaryKey()
      .references(() => sourceBundles.id, { onDelete: 'cascade' }),
    targetRootId: uuid('target_root_id')
      .notNull()
      .references(() => sourceBundles.id, { onDelete: 'cascade' }),
    // Операция «Объединить», которой участник попал в машину: отмена снимает
    // объединение, только если состав создан именно ею.
    mergeId: uuid('merge_id').notNull(),
    mergedByUserId: uuid('merged_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    mergedAt: timestamp('merged_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('machine_merges_not_self_check', sql`${t.memberRootId} <> ${t.targetRootId}`),
    index('machine_merges_target_idx').on(t.targetRootId),
  ],
);

// ─── Журнал видимости документов на планшете ───────────────────────────────
//
// Документ может перестать быть видимым, оставаясь в базе: ушёл из parsed при
// переразборе, потерял объект или дату, попал в группу, где соседний документ
// ещё обрабатывается. Дельта /sync отбирает по updated_at и такого не покажет —
// у скрытого документа он не менялся. Планшет продолжал бы видеть машину,
// которой больше нет.
//
// Журнал, а не вычисление на лету: «что пропало с прошлого since» выводится
// только из сравнения двух снимков, а второго снимка нет ни у сервера, ни у
// клиента. Планшет уходит в офлайн на дни — за это время документ мог скрыться
// и снова появиться.
export const sourceDocumentVisibilityEvents = pgTable(
  'source_document_visibility_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    // Без FK: событие «скрыт» обязано пережить удаление документа, иначе
    // вернувшийся из офлайна планшет не узнает об исчезновении.
    sourceDocumentId: uuid('source_document_id').notNull(),
    // 'hidden' | 'visible'
    visibility: text('visibility').notNull(),
    // Для фильтра инспектора КПП по своему объекту. NULL допустим — документ мог
    // остаться без объекта, из-за чего и скрылся.
    siteId: uuid('site_id'),
    // Заполнена, когда документ скрыт вместе со всей машиной.
    groupId: uuid('group_id'),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      'source_document_visibility_events_visibility_check',
      sql`${t.visibility} in ('hidden', 'visible')`,
    ),
    index('source_document_visibility_events_cursor_idx').on(t.createdAt, t.id),
    index('source_document_visibility_events_document_idx').on(
      t.sourceDocumentId,
      desc(t.createdAt),
    ),
    index('source_document_visibility_events_site_idx')
      .on(t.siteId, t.createdAt)
      .where(sql`${t.siteId} is not null`),
  ],
);

// ─── Sync log ──────────────────────────────────────────────────────────────

export const syncLog = pgTable('sync_log', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  kind: varchar('kind', { length: 32 }).notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  itemsIn: integer('items_in').notNull().default(0),
  itemsOut: integer('items_out').notNull().default(0),
  errorText: text('error_text'),
});

// ─── EstiMat: заказы поставщикам (миграция 0141) ─────────────────────────────

/** Подрядчик заказа в том виде, как его отдаёт EstiMat. */
export type EstimatOrderContractor = {
  id: string;
  name: string;
  inn: string | null;
  type: string | null;
};

/**
 * Зеркало заказа поставщику из EstiMat. Ключ — id заказа в EstiMat. Строки не
 * удаляются: пропавший из полного обхода заказ получает deleted_at.
 * site_id пересчитывается каждым обходом по коду объекта (matchSite).
 */
export const estimatSupplierOrders = pgTable(
  'estimat_supplier_orders',
  {
    id: uuid('id').primaryKey(),
    orderNo: integer('order_no'),
    subNo: integer('sub_no'),
    estimatProjectId: uuid('estimat_project_id'),
    projectCode: text('project_code'),
    projectName: text('project_name'),
    siteId: uuid('site_id').references(() => sites.id, { onDelete: 'set null' }),
    contractors: jsonb('contractors').$type<EstimatOrderContractor[]>().notNull().default([]),
    supplierName: text('supplier_name'),
    supplierInn: text('supplier_inn'),
    amount: numeric('amount', { precision: 18, scale: 2 }),
    sourcingStatus: text('sourcing_status').notNull(),
    procurementMethod: text('procurement_method'),
    acquisitionType: text('acquisition_type'),
    contractNumber: text('contract_number'),
    contractDate: text('contract_date'),
    awardedAt: timestamp('awarded_at', { withTimezone: true }),
    supplyApprovedAt: timestamp('supply_approved_at', { withTimezone: true }),
    estimatCreatedAt: timestamp('estimat_created_at', { withTimezone: true }),
    estimatUpdatedAt: timestamp('estimat_updated_at', { withTimezone: true }),
    raw: jsonb('raw').$type<Record<string, unknown>>().notNull(),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    /** Попытка обхода, в которой заказ видели последним (без FK — см. миграцию). */
    lastSeenPassId: uuid('last_seen_pass_id').notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [
    index('estimat_supplier_orders_site_idx').on(t.siteId),
    index('estimat_supplier_orders_status_idx').on(t.sourcingStatus),
    index('estimat_supplier_orders_supplier_inn_idx').on(t.supplierInn),
    index('estimat_supplier_orders_number_idx').on(t.orderNo, t.subNo),
    index('estimat_supplier_orders_contractors_idx').using(
      'gin',
      sql`${t.contractors} jsonb_path_ops`,
    ),
    index('estimat_supplier_orders_live_idx')
      .on(t.estimatProjectId)
      .where(sql`${t.deletedAt} is null`),
  ],
);

export type EstimatOrderEventKind =
  | 'first_seen'
  | 'approved'
  | 'approval_revoked'
  | 'reapproved'
  | 'status_changed'
  | 'deleted'
  | 'restored'
  | 'delivery_linked'
  | 'delivery_unlinked';

/** Журнал заказа: виза, стадия, удаление, привязки. run_id и delivery_id без FK. */
export const estimatSupplierOrderEvents = pgTable(
  'estimat_supplier_order_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => estimatSupplierOrders.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<EstimatOrderEventKind>().notNull(),
    fromValue: text('from_value'),
    toValue: text('to_value'),
    details: jsonb('details').$type<Record<string, unknown>>(),
    runId: uuid('run_id'),
    deliveryId: uuid('delivery_id'),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('estimat_supplier_order_events_order_idx').on(t.orderId, t.id),
    check(
      'estimat_supplier_order_events_kind_check',
      sql`${t.kind} in ('first_seen', 'approved', 'approval_revoked', 'reapproved', 'status_changed', 'deleted', 'restored', 'delivery_linked', 'delivery_unlinked')`,
    ),
  ],
);

export type EstimatSyncTrigger = 'auto' | 'manual' | 'script';
export type EstimatSyncOutcome = 'running' | 'completed' | 'error' | 'stopped' | 'skipped';

/** Журнал обходов EstiMat. Один running одновременно — частичный уникальный индекс. */
export const estimatSyncRuns = pgTable(
  'estimat_sync_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    trigger: text('trigger').$type<EstimatSyncTrigger>().notNull(),
    triggeredByUserId: uuid('triggered_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    outcome: text('outcome').$type<EstimatSyncOutcome>().notNull().default('running'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    currentPassId: uuid('current_pass_id').notNull().defaultRandom(),
    pages: integer('pages').notNull().default(0),
    ordersSeen: integer('orders_seen').notNull().default(0),
    inserted: integer('inserted').notNull().default(0),
    updated: integer('updated').notNull().default(0),
    approvalChanges: integer('approval_changes').notNull().default(0),
    statusChanges: integer('status_changes').notNull().default(0),
    markedDeleted: integer('marked_deleted').notNull().default(0),
    restored: integer('restored').notNull().default(0),
    invalidRows: integer('invalid_rows').notNull().default(0),
    invalidRowsNoId: integer('invalid_rows_no_id').notNull().default(0),
    restarts: integer('restarts').notNull().default(0),
    unmatchedSites: integer('unmatched_sites').notNull().default(0),
    tokenProjectId: uuid('token_project_id'),
    scopeConfirmed: boolean('scope_confirmed').notNull().default(false),
    deletionSkippedReason: text('deletion_skipped_reason'),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    requestId: text('request_id'),
    tokenFingerprint: text('token_fingerprint'),
  },
  (t) => [
    uniqueIndex('estimat_sync_runs_one_running_idx')
      .on(t.outcome)
      .where(sql`${t.outcome} = 'running'`),
    index('estimat_sync_runs_started_idx').on(t.startedAt),
    check('estimat_sync_runs_trigger_check', sql`${t.trigger} in ('auto', 'manual', 'script')`),
    check(
      'estimat_sync_runs_outcome_check',
      sql`${t.outcome} in ('running', 'completed', 'error', 'stopped', 'skipped')`,
    ),
  ],
);

/** Связь приёмки с заказами EstiMat (несколько к нескольким). deliveries не меняется. */
export const deliverySupplierOrders = pgTable(
  'delivery_supplier_orders',
  {
    deliveryId: uuid('delivery_id')
      .notNull()
      .references(() => deliveries.id, { onDelete: 'cascade' }),
    orderId: uuid('order_id')
      .notNull()
      .references(() => estimatSupplierOrders.id, { onDelete: 'restrict' }),
    linkedByUserId: uuid('linked_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    linkedAt: timestamp('linked_at', { withTimezone: true }).notNull().defaultNow(),
    /** Объект заказа отличался от объекта приёмки, привязку подтвердили явно. */
    siteMismatch: boolean('site_mismatch').notNull().default(false),
  },
  (t) => [
    primaryKey({ name: 'delivery_supplier_orders_pkey', columns: [t.deliveryId, t.orderId] }),
    index('delivery_supplier_orders_order_idx').on(t.orderId),
  ],
);

// ─── Договоры с контрагентами из 1С (миграция 0144) ───────────────────────

export type SupplierContractKind = 'supplier' | 'buyer' | 'other';
export type SupplierContractSiteStatus = 'exact' | 'group' | 'conflict' | 'none';

/**
 * Справочник договоров из выгрузки 1С. Пишет только scripts/import-contracts.ts;
 * строки не удаляются — пропавший из выгрузки договор получает missing_since.
 * Объект (site_*) — подсказка подбора по правилам domain/supplier-contracts/site-rules.ts.
 */
export const supplierContracts = pgTable(
  'supplier_contracts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    onecId: uuid('onec_id').notNull(),
    counterpartyOnecId: uuid('counterparty_onec_id'),
    counterpartyName: text('counterparty_name').notNull(),
    counterpartyInn: text('counterparty_inn').notNull(),
    name: text('name').notNull(),
    number: text('number'),
    contractDate: date('contract_date', { mode: 'string' }),
    kind: text('kind').$type<SupplierContractKind>().notNull(),
    objectText: text('object_text'),
    siteStatus: text('site_status').$type<SupplierContractSiteStatus>().notNull().default('none'),
    siteIds: uuid('site_ids').array().notNull().default(sql`'{}'::uuid[]`),
    siteRule: text('site_rule'),
    missingSince: timestamp('missing_since', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('supplier_contracts_onec_id_uq').on(t.onecId),
    index('supplier_contracts_inn_idx').on(t.counterpartyInn),
    index('supplier_contracts_site_ids_idx').using('gin', t.siteIds),
    check('supplier_contracts_kind_check', sql`${t.kind} in ('supplier', 'buyer', 'other')`),
    check(
      'supplier_contracts_site_status_check',
      sql`${t.siteStatus} in ('exact', 'group', 'conflict', 'none')`,
    ),
  ],
);

/** Применённые импорты договоров. Действующий — последний без reverted_at. */
export const supplierContractImports = pgTable(
  'supplier_contract_imports',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appliedAt: timestamp('applied_at', { withTimezone: true }).notNull(),
    fileName: text('file_name').notNull(),
    fileSha256: text('file_sha256').notNull(),
    fingerprint: text('fingerprint').notNull(),
    rowsTotal: integer('rows_total').notNull(),
    inserted: integer('inserted').notNull(),
    updated: integer('updated').notNull(),
    missing: integer('missing').notNull(),
    returned: integer('returned').notNull(),
    revertedAt: timestamp('reverted_at', { withTimezone: true }),
  },
  (t) => [index('supplier_contract_imports_applied_idx').on(t.appliedAt)],
);

/**
 * Договор приёмки: общая строка (source_document_id IS NULL) плюс по одной на
 * документ в режиме «Разные получатели по документам» (миграция 0146).
 * Уникальность (delivery_id, source_document_id) — NULLS NOT DISTINCT.
 * deliveries не меняется.
 */
export const deliveryContracts = pgTable(
  'delivery_contracts',
  {
    deliveryId: uuid('delivery_id')
      .notNull()
      .references(() => deliveries.id, { onDelete: 'cascade' }),
    /** NULL — общий договор приёмки; иначе — договор этого документа. */
    sourceDocumentId: uuid('source_document_id'),
    contractId: uuid('contract_id')
      .notNull()
      .references(() => supplierContracts.id, { onDelete: 'restrict' }),
    linkedByUserId: uuid('linked_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    linkedAt: timestamp('linked_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('delivery_contracts_scope_uq').on(t.deliveryId, t.sourceDocumentId).nullsNotDistinct(),
    foreignKey({
      name: 'delivery_contracts_source_fk',
      columns: [t.deliveryId, t.sourceDocumentId],
      foreignColumns: [deliverySources.deliveryId, deliverySources.sourceDocumentId],
    }).onDelete('cascade'),
    index('delivery_contracts_contract_idx').on(t.contractId),
  ],
);

export type DeliveryContractEventKind = 'linked' | 'replaced' | 'unlinked';
/** Почему договор снят без действия человека. */
export type DeliveryContractEventReason = 'mode_off' | 'document_unlinked';

/** Журнал привязок договора к приёмке. delivery_id без FK — переживает удаление приёмки. */
export const deliveryContractEvents = pgTable(
  'delivery_contract_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    deliveryId: uuid('delivery_id').notNull(),
    contractId: uuid('contract_id'),
    previousContractId: uuid('previous_contract_id'),
    kind: text('kind').$type<DeliveryContractEventKind>().notNull(),
    /** NULL — общий договор; иначе — договор документа (без FK, как delivery_id). */
    sourceDocumentId: uuid('source_document_id'),
    /** Договор УПД из ЭДО без скана (0152); без FK — переживает удаление связи. */
    edoMatchId: uuid('edo_match_id'),
    reason: text('reason').$type<DeliveryContractEventReason>(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('delivery_contract_events_delivery_idx').on(t.deliveryId, t.id),
    check(
      'delivery_contract_events_kind_check',
      sql`${t.kind} in ('linked', 'replaced', 'unlinked')`,
    ),
    check(
      'delivery_contract_events_reason_check',
      sql`${t.reason} is null or ${t.reason} in ('mode_off', 'document_unlinked')`,
    ),
  ],
);

// ─────────────────────────── Интеграция с 1С ───────────────────────────────
// Миграция 0147. Машинные учётки (docs/fin_auth.md §2) и состояние выгрузки
// приёмок в 1С (pull + ack). Протокол — docs/ONEC_API.md.

/** Машинная учётка внешней системы: client_id + секрет (в базе только sha256). */
export const serviceAccounts = pgTable(
  'service_accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    clientId: varchar('client_id', { length: 64 }).notNull(),
    name: text('name').notNull(),
    secretHash: varchar('secret_hash', { length: 64 }).notNull(),
    /** Попадает в machine-токен (claim gen): ротация секрета отзывает выданные токены. */
    secretGeneration: integer('secret_generation').notNull().default(1),
    scopes: text('scopes').array().notNull().default(sql`'{}'::text[]`),
    /** NULL — без ограничения по сети. */
    allowedCidrs: text('allowed_cidrs').array(),
    isActive: boolean('is_active').notNull().default(true),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    lastTokenAt: timestamp('last_token_at', { withTimezone: true }),
    lastTokenIp: varchar('last_token_ip', { length: 64 }),
    // 0157 — вкладка «API-доступ».
    description: text('description'),
    /** NULL — бессрочно. Проверяется при выдаче токена и на каждом запросе. */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    /** Последнее обращение с токеном; пишется не чаще раза в минуту. */
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('service_accounts_client_id_uq').on(t.clientId),
    check('service_accounts_client_id_format', sql`${t.clientId} ~ '^[a-z0-9][a-z0-9_-]{1,63}$'`),
    check('service_accounts_secret_hash_format', sql`${t.secretHash} ~ '^[0-9a-f]{64}$'`),
    check('service_accounts_generation_positive', sql`${t.secretGeneration} >= 1`),
  ],
);

export type OnecQueueReason = 'changed' | 'deleted' | 'restored';

/**
 * Что лежит в 1С по приёмке. delivery_id без FK — строка переживает жёсткое
 * удаление приёмки, иначе 1С не узнала бы об удалении.
 */
export const deliveryOnecExports = pgTable(
  'delivery_onec_exports',
  {
    deliveryId: uuid('delivery_id').primaryKey(),
    displayId: bigint('display_id', { mode: 'number' }),
    /** NULL — успешного подтверждения ещё не было; 'deleted' — 1С применила удаление. */
    contentHash: varchar('content_hash', { length: 64 }),
    hashVersion: integer('hash_version'),
    /** Когда 1С подтвердила ЭТОТ хеш; от него отсчитывается окно поиска изменений. */
    exportedAt: timestamp('exported_at', { withTimezone: true }),
    firstExportedAt: timestamp('first_exported_at', { withTimezone: true }),
    lastAckAt: timestamp('last_ack_at', { withTimezone: true }),
    ackCount: integer('ack_count').notNull().default(0),
    queueReason: text('queue_reason').$type<OnecQueueReason>(),
    /** Устойчивое время причины — порядок очереди; меняется только со сменой причины. */
    queueSince: timestamp('queue_since', { withTimezone: true }),
    /** Для 'changed' — последний вычисленный текущий хеш. */
    pendingHash: varchar('pending_hash', { length: 64 }),
    lastError: text('last_error'),
    lastErrorAt: timestamp('last_error_at', { withTimezone: true }),
    serviceAccountId: uuid('service_account_id').references(() => serviceAccounts.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('delivery_onec_exports_exported_at_idx').on(t.exportedAt),
    index('delivery_onec_exports_queue_idx')
      .on(t.queueSince, t.deliveryId)
      .where(sql`${t.queueReason} IS NOT NULL`),
    check(
      'delivery_onec_exports_hash_format',
      sql`${t.contentHash} IS NULL OR ${t.contentHash} = 'deleted' OR ${t.contentHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'delivery_onec_exports_pending_format',
      sql`${t.pendingHash} IS NULL OR ${t.pendingHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'delivery_onec_exports_reason_check',
      sql`${t.queueReason} IS NULL OR ${t.queueReason} IN ('changed', 'deleted', 'restored')`,
    ),
    check(
      'delivery_onec_exports_reason_needs_hash',
      sql`${t.contentHash} IS NOT NULL OR ${t.queueReason} IS NULL`,
    ),
    check(
      'delivery_onec_exports_reason_since',
      sql`(${t.queueReason} IS NULL) = (${t.queueSince} IS NULL)`,
    ),
    check(
      'delivery_onec_exports_hash_exported_at',
      sql`(${t.contentHash} IS NULL) = (${t.exportedAt} IS NULL)`,
    ),
    check(
      'delivery_onec_exports_hash_version',
      sql`${t.contentHash} IS NULL OR ${t.contentHash} = 'deleted' OR ${t.hashVersion} IS NOT NULL`,
    ),
  ],
);

/**
 * Что лежит в 1С по каждому перемещению (0178) — как deliveryOnecExports, плюс версия,
 * которую 1С прочитала, но не подтвердила: domain/onec/transfers/.
 */
export const transferOnecExports = pgTable(
  'transfer_onec_exports',
  {
    transferId: uuid('transfer_id').primaryKey(),
    displayId: bigint('display_id', { mode: 'number' }),
    /** NULL — успешного подтверждения ещё не было; 'deleted' — 1С применила удаление. */
    contentHash: varchar('content_hash', { length: 64 }),
    hashVersion: integer('hash_version'),
    exportedAt: timestamp('exported_at', { withTimezone: true }),
    firstExportedAt: timestamp('first_exported_at', { withTimezone: true }),
    lastAckAt: timestamp('last_ack_at', { withTimezone: true }),
    ackCount: integer('ack_count').notNull().default(0),
    /** Версия, отданная 1С последней и ещё не подтверждённая: 1С могла её загрузить. */
    servedHash: varchar('served_hash', { length: 64 }),
    servedAt: timestamp('served_at', { withTimezone: true }),
    queueReason: text('queue_reason').$type<OnecQueueReason>(),
    queueSince: timestamp('queue_since', { withTimezone: true }),
    pendingHash: varchar('pending_hash', { length: 64 }),
    lastError: text('last_error'),
    lastErrorAt: timestamp('last_error_at', { withTimezone: true }),
    serviceAccountId: uuid('service_account_id').references(() => serviceAccounts.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('transfer_onec_exports_queue_idx')
      .on(t.queueSince, t.transferId)
      .where(sql`${t.queueReason} IS NOT NULL`),
    check(
      'transfer_onec_exports_hash_format',
      sql`${t.contentHash} IS NULL OR ${t.contentHash} = 'deleted' OR ${t.contentHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'transfer_onec_exports_pending_format',
      sql`${t.pendingHash} IS NULL OR ${t.pendingHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'transfer_onec_exports_served_format',
      sql`${t.servedHash} IS NULL OR ${t.servedHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'transfer_onec_exports_reason_check',
      sql`${t.queueReason} IS NULL OR ${t.queueReason} IN ('changed', 'deleted', 'restored')`,
    ),
    check(
      'transfer_onec_exports_reason_needs_hash',
      sql`${t.contentHash} IS NOT NULL OR ${t.queueReason} IS NULL
          OR (${t.queueReason} = 'deleted' AND ${t.servedHash} IS NOT NULL)`,
    ),
    check(
      'transfer_onec_exports_reason_since',
      sql`(${t.queueReason} IS NULL) = (${t.queueSince} IS NULL)`,
    ),
    check(
      'transfer_onec_exports_hash_exported_at',
      sql`(${t.contentHash} IS NULL) = (${t.exportedAt} IS NULL)`,
    ),
    check(
      'transfer_onec_exports_hash_version',
      sql`${t.contentHash} IS NULL OR ${t.contentHash} = 'deleted' OR ${t.hashVersion} IS NOT NULL`,
    ),
  ],
);

/** Одна строка: последний проход поиска изменений для 1С. */
export const onecDetectionState = pgTable(
  'onec_detection_state',
  {
    id: integer('id').primaryKey().default(1),
    lastPassStartedAt: timestamp('last_pass_started_at', { withTimezone: true }),
    lastPassFinishedAt: timestamp('last_pass_finished_at', { withTimezone: true }),
    lastPassRows: integer('last_pass_rows'),
    lastPassMs: integer('last_pass_ms'),
  },
  (t) => [check('onec_detection_state_singleton', sql`${t.id} = 1`)],
);

// ─── Автокатегоризация строк юридических УПД (0169) ────────────────────────

export type UpdCategorizationStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

export type UpdCategorizationLineStatus =
  | 'classified'
  | 'low_confidence'
  | 'unclassified'
  | 'service'
  | 'failed';

export type UpdCategorizationSubcategorySkipped = 'no_subcategories' | 'category_not_assigned';

/**
 * Очередь и итог автокатегоризации: одна строка на ДОКУМЕНТ (УПД из ЭДО или ручную /
 * импортированную карточку), не на привязку к приёмке. `doc_key` — `edo:<uuid>` или
 * `src:<uuid>`, как у lineOwners в verified-body.ts. Исполнитель берёт документ с арендой
 * (`lease_token`, `lease_until`); запись результата без своего токена отклоняется.
 * Все времена ставит БД. Миграция 0169; функция выключена настройкой sorting.auto_upd_enabled.
 */
export const updCategorizations = pgTable(
  'upd_categorizations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    docKey: text('doc_key').notNull(),
    exportDocumentId: uuid('export_document_id').references(() => edoExportDocuments.id, {
      onDelete: 'cascade',
    }),
    sourceDocumentId: uuid('source_document_id').references(() => sourceDocuments.id, {
      onDelete: 'cascade',
    }),
    status: text('status').$type<UpdCategorizationStatus>().notNull().default('pending'),
    /** +1 при каждой записи результатов; входит в отпечаток ② (этап Э3). */
    revision: integer('revision').notNull().default(0),
    enrolledAt: timestamp('enrolled_at', { withTimezone: true }).notNull().defaultNow(),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    leaseToken: uuid('lease_token'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    lastErrorCode: text('last_error_code'),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    directoryVersion: text('directory_version'),
    decisionModel: text('decision_model'),
    thresholds: jsonb('thresholds').$type<unknown>(),
    /** Только src:: подпись набора строк при последнем прогоне. */
    linesSignature: text('lines_signature'),
    calls: integer('calls').notNull().default(0),
    inputTokens: integer('input_tokens').notNull().default(0),
    /** numeric приходит строкой. */
    costUsd: numeric('cost_usd', { precision: 12, scale: 6 }).notNull().default('0'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('upd_categorizations_doc_key_uq').on(t.docKey),
    check(
      'upd_categorizations_one_document_chk',
      sql`num_nonnulls(${t.exportDocumentId}, ${t.sourceDocumentId}) = 1`,
    ),
    check(
      'upd_categorizations_doc_key_chk',
      sql`${t.docKey} = CASE WHEN ${t.exportDocumentId} IS NOT NULL THEN 'edo:' || ${t.exportDocumentId}::text ELSE 'src:' || ${t.sourceDocumentId}::text END`,
    ),
    check(
      'upd_categorizations_status_chk',
      sql`${t.status} IN ('pending', 'running', 'done', 'failed', 'skipped')`,
    ),
    index('upd_categorizations_queue_idx')
      .on(t.nextAttemptAt)
      .where(sql`${t.status} IN ('pending', 'running')`),
    index('upd_categorizations_export_idx')
      .on(t.exportDocumentId)
      .where(sql`${t.exportDocumentId} IS NOT NULL`),
    index('upd_categorizations_source_idx')
      .on(t.sourceDocumentId)
      .where(sql`${t.sourceDocumentId} IS NOT NULL`),
  ],
);

/**
 * Итог по строке документа. `row_key` — sha256 от содержимого строки (наименование, единица,
 * признак «услуга»): устойчивого id у строки УПД нет. Наименование не хранится. Коды без
 * внешнего ключа: код записи справочника неизменяем. `steps` — оба захода сортировщика
 * целиком, наружу не отдаётся.
 *
 * Соглашение для читателей (портал, снимок ②): у документа в `failed` строка документа без
 * записи в этой таблице считается `failed`. Документ, закрытый как `failed` из-за истёкших
 * аренд (исполнитель пять раз пропал), строк не пишет вовсе — он не читался.
 */
export const updCategorizationLines = pgTable(
  'upd_categorization_lines',
  {
    categorizationId: uuid('categorization_id')
      .notNull()
      .references(() => updCategorizations.id, { onDelete: 'cascade' }),
    rowKey: text('row_key').notNull(),
    status: text('status').$type<UpdCategorizationLineStatus>().notNull(),
    /** ClassificationReason итога строки, `service` либо код сбоя у failed. */
    reason: text('reason'),
    categoryCode: text('category_code'),
    categoryConfidence: numeric('category_confidence', { precision: 5, scale: 4 }),
    subcategoryCode: text('subcategory_code'),
    subcategoryConfidence: numeric('subcategory_confidence', { precision: 5, scale: 4 }),
    subcategorySkipped: text('subcategory_skipped').$type<UpdCategorizationSubcategorySkipped>(),
    steps: jsonb('steps').$type<unknown>(),
    directoryVersion: text('directory_version'),
    /** В каком прогоне (ревизии документа) записана. */
    revision: integer('revision').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'upd_categorization_lines_pk', columns: [t.categorizationId, t.rowKey] }),
    check(
      'upd_categorization_lines_status_chk',
      sql`${t.status} IN ('classified', 'low_confidence', 'unclassified', 'service', 'failed')`,
    ),
    check(
      'upd_categorization_lines_skipped_chk',
      sql`${t.subcategorySkipped} IS NULL OR ${t.subcategorySkipped} IN ('no_subcategories', 'category_not_assigned')`,
    ),
  ],
);
