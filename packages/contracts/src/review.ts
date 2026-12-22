import { z } from 'zod';

/**
 * Отметка проверки качества (роль «Мониторинг»). Ортогональна операционному
 * статусу приёмки/отгрузки: запись остаётся «Подтверждено МОЛ», а поверх лежит
 * независимая отметка контроля качества.
 *   approved — «Проверено» (фото/материалы/суммы в порядке).
 *   issues   — «Есть замечания» (требует обязательного комментария).
 * NULL в DTO (reviewState) = «Не проверено».
 */
export const ReviewStateSchema = z.enum(['approved', 'issues']);
export type ReviewState = z.infer<typeof ReviewStateSchema>;

/**
 * Тело запроса простановки/смены отметки: PATCH /api/v1/{deliveries|shipments}/:id/review.
 * Снятия отметки (state: null) нет — только approved/issues. Для «Есть замечания»
 * комментарий обязателен.
 */
export const ReviewRequestSchema = z
  .object({
    state: ReviewStateSchema,
    note: z.string().trim().max(2000).nullable().optional(),
  })
  .refine((b) => b.state !== 'issues' || (b.note != null && b.note.trim().length > 0), {
    message: 'Для «Есть замечания» комментарий обязателен',
    path: ['note'],
  });
export type ReviewRequest = z.infer<typeof ReviewRequestSchema>;

/**
 * Поля отметки проверки в DTO приёмки/отгрузки (spread в Delivery/Shipment).
 * Видны только admin/manager/monitor — для прочих ролей сервер обнуляет их в
 * buildDeliveryDto/buildShipmentDto (внутренняя QC-кухня менеджмента).
 *
 * .optional() — намеренно: мобильный sync переиспользует Delivery/ShipmentSchema
 * (SyncDeltaResponseSchema), но review-поля в sync-payload НЕ кладёт. optional
 * позволяет sync-билдеру их опускать без ошибки сериализации (review в мобилку не
 * уходит вовсе), а web-билдер их всегда проставляет (null или значение).
 */
export const ReviewFieldsShape = {
  reviewState: ReviewStateSchema.nullable().optional(),
  reviewNote: z.string().nullable().optional(),
  reviewedByUserId: z.string().uuid().nullable().optional(),
  reviewedByUserEmail: z.string().nullable().optional(),
  reviewedAt: z.string().nullable().optional(),
};

/**
 * Отметка «Диспетчер» у приёмки: ставят и видят те же роли, что «Проверено»
 * (действие `review`). Независима от reviewState. В отличие от «Проверено»,
 * снимается: PATCH /api/v1/deliveries/:id/dispatcher-check { checked: false }.
 * optional — по той же причине, что ReviewFieldsShape: в /sync не уходит.
 */
export const DispatcherCheckRequestSchema = z.object({ checked: z.boolean() });
export type DispatcherCheckRequest = z.infer<typeof DispatcherCheckRequestSchema>;

/**
 * Отметка «Диспетчер» у многих приёмок разом — строка группы и отмеченные
 * строки «Принятых»: POST /api/v1/deliveries/bulk-dispatcher-check.
 * Уже стоящие отметки не перезаписываются (автор и время сохраняются),
 * снятие трогает только отмеченные.
 */
export const DispatcherBulkCheckRequestSchema = z.object({
  ids: z
    .array(z.string().uuid())
    .min(1)
    .max(500)
    .refine((list) => new Set(list).size === list.length, 'Приёмка указана дважды'),
  checked: z.boolean(),
});
export type DispatcherBulkCheckRequest = z.infer<typeof DispatcherBulkCheckRequestSchema>;

/**
 * Почему приёмка не изменилась: не найдена, помечена на удаление, ещё не
 * оформлена или уже в нужном состоянии.
 */
export const DispatcherBulkSkipReasonSchema = z.enum([
  'not_found',
  'pending_deletion',
  'not_reviewable',
  'already',
  // Снять ① «УПД есть» нельзя, пока стоит ② «Проверено».
  'verified',
]);
export type DispatcherBulkSkipReason = z.infer<typeof DispatcherBulkSkipReasonSchema>;

export const DispatcherBulkCheckResponseSchema = z.object({
  changed: z.array(z.string().uuid()),
  skipped: z.array(z.object({ id: z.string().uuid(), reason: DispatcherBulkSkipReasonSchema })),
});
export type DispatcherBulkCheckResponse = z.infer<typeof DispatcherBulkCheckResponseSchema>;

export const DispatcherCheckFieldsShape = {
  /** ① «УПД есть» (колонки 0142; до двух этапов — отметка «Диспетчер»). */
  dispatcherCheckedAt: z.string().nullable().optional(),
  dispatcherCheckedByUserEmail: z.string().nullable().optional(),
  /** ② «Проверено» диспетчером (0166): с этого момента приёмка готова для 1С. */
  dispatcherVerifiedAt: z.string().nullable().optional(),
  dispatcherVerifiedByUserEmail: z.string().nullable().optional(),
  /**
   * После ② поменялось то, что уходит в 1С (признак, получатель, договор, УПД
   * или её строки), — нужна повторная ②. Считается только в списке.
   */
  dispatcherVerifiedStale: z.boolean().nullable().optional(),
};

/**
 * ② «Проверено» диспетчером: POST /api/v1/deliveries/:id/dispatcher-verify.
 * `expectedFingerprint` — отпечаток из GET …/dispatcher, по которому диспетчер
 * смотрел карточку: изменилось между просмотром и нажатием — 409 `changed`.
 */
export const DispatcherVerifyRequestSchema = z.object({
  expectedFingerprint: z.string().min(1).max(128),
});
export type DispatcherVerifyRequest = z.infer<typeof DispatcherVerifyRequestSchema>;

/** Почему ② недоступна. Коды совпадают с кодами 422/409 POST …/dispatcher-verify. */
export const DispatcherBlockerCodeSchema = z.enum([
  'not_confirmed',
  'pending_deletion',
  'transfer',
  'no_stage1',
  'no_legal_upd',
  'upd_not_ready',
  'no_purpose',
  // У УПД, которая уходит в 1С, нет получателя — ни подрядчика, ни МОЛ.
  'no_recipient',
  // Автокатегоризация включена, и категории строк УПД ещё определяются (обычно до минуты).
  'categories_pending',
  // Среди УПД, которые уходят в 1С, есть только УПД доп. услуг (доставка, работы, услуги) — материалов нет.
  'only_expenses',
]);
export type DispatcherBlockerCode = z.infer<typeof DispatcherBlockerCodeSchema>;

export const DispatcherWarningCodeSchema = z.enum([
  // Блок скана УПД без УПД из ЭДО или ручной — его материалы в 1С не уйдут.
  'uncovered_block',
  // Две юридические УПД с одним номером (исправление вместе с исходной).
  'same_number',
  // УПД распознана с замечаниями (неполные строки, расхождение сумм).
  'upd_incomplete',
  // УПД со статусом 2 (ДОП) — без счёта-фактуры: НДС к вычету без отдельного СФ не принять.
  'upd_not_invoice',
  // Статус УПД (1 — есть счёт-фактура, 2 — нет) не определён: ручная PDF/фото.
  'upd_invoice_unknown',
  // Категории строк УПД не получены (сбой автокатегоризации): строки уйдут в 1С без категорий.
  'categories_failed',
]);
export type DispatcherWarningCode = z.infer<typeof DispatcherWarningCodeSchema>;

const DispatcherNoteSchema = <T extends z.ZodTypeAny>(code: T) =>
  z.object({ code, message: z.string() });

/** Состояние двух этапов в карточке: GET /api/v1/deliveries/:id/dispatcher. */
export const DispatcherStateSchema = z.object({
  stage1: z.object({ at: z.string(), byEmail: z.string().nullable() }).nullable(),
  stage2: z
    .object({ at: z.string(), byEmail: z.string().nullable(), stale: z.boolean() })
    .nullable(),
  /** Отпечаток того, что сейчас уйдёт в 1С, — передаётся в POST …/dispatcher-verify. */
  fingerprint: z.string(),
  blockers: z.array(DispatcherNoteSchema(DispatcherBlockerCodeSchema)),
  warnings: z.array(DispatcherNoteSchema(DispatcherWarningCodeSchema)),
  /** Юридические УПД приёмки: из ЭДО (Диадок/СБИС) или загруженные вручную. */
  legalUpds: z.array(
    z.object({
      key: z.string(),
      /** Привязка УПД к приёмке — по ней портал читает строки (GET …/edo-matches/:matchId/items). */
      matchId: z.string(),
      label: z.string(),
      operator: z.string(),
      /**
       * Версия правок «доп. услуга / материал» этой УПД (sha256 троек ключ–правка–название):
       * сменилась — правку сделали в другой приёмке той же УПД, строки в кэше устарели. Тот же
       * `marksVersion`, что у GET …/items.
       */
      marksVersion: z.string(),
      /** ready — строки есть; processing — распознаётся; failed — не распозналась. */
      state: z.enum(['ready', 'processing', 'failed']),
    }),
  ),
});
export type DispatcherState = z.infer<typeof DispatcherStateSchema>;
