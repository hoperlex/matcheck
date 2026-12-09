import { sql } from 'drizzle-orm';
import {
  effectiveDocumentRecipient,
  isOnecExcludedPurpose,
  type DeliveryPurpose,
} from '@matcheck/contracts';
import type { Executor } from '../onec/export-loader.js';

/**
 * Признак УПД «Материалы подрядчика» (`ONEC_EXCLUDED_PURPOSES`) и автокатегоризация: портал
 * следует за ② и 1С.
 *
 * Тело ② (`buildOne`, dispatcher/verified-body.ts) не несёт категорий у УПД, чей ЭФФЕКТИВНЫЙ
 * признак в ЭТОЙ приёмке исключён из выгрузки в 1С: такая УПД в снимок и в 1С не попадает, а итог
 * её категоризации не должен ни блокировать ② (`categories_pending`), ни делать её устаревшей.
 * Карточка приёмки обязана говорить то же: без столбца «Категория», без «определяются», без
 * опроса и без «Повторить». Признак берётся ТЕМ ЖЕ правилом, что у тела:
 *   - УПД в блоке документа приёмки (`section_document_id`, документ известен приёмке): строка
 *     `delivery_sources` этого документа, если она есть, иначе общий признак приёмки;
 *   - УПД ко всей приёмке: собственный признак привязки;
 *   - «собственный или общий» решает `effectiveDocumentRecipient` — то же правило, что у
 *     `documentRecipient` (onec/export-payload.ts).
 *
 * Постановка в очередь (обход воркера, `categorizationScopeSql`) от признака НЕ зависит: признак
 * приёмки может смениться позже, и тогда результаты уже готовы. Скрывается только показ и повтор.
 */
export async function effectiveEdoMatchPurpose(
  ex: Executor,
  deliveryId: string,
  matchId: string,
): Promise<{ found: boolean; purpose: string | null }> {
  const [row] = Array.from(
    (await ex.execute(sql`
      SELECT d.purpose AS general_purpose,
             (m.section_document_id IS NOT NULL
              AND EXISTS (SELECT 1 FROM source_documents sd
                           WHERE sd.id = m.section_document_id AND NOT sd.is_technical)
              AND (ds.delivery_id IS NOT NULL
                   OR EXISTS (SELECT 1 FROM delivery_items i
                               WHERE i.delivery_id = m.delivery_id
                                 AND i.source_document_id = m.section_document_id))) AS section_known,
             ds.delivery_id IS NOT NULL AS has_link,
             ds.own_purpose AS link_own_purpose, ds.purpose AS link_purpose,
             m.own_purpose AS own_purpose, m.purpose AS own_value
        FROM delivery_edo_matches m
        JOIN deliveries d ON d.id = m.delivery_id
        LEFT JOIN delivery_sources ds
               ON ds.delivery_id = m.delivery_id AND ds.source_document_id = m.section_document_id
       WHERE m.id = ${matchId} AND m.delivery_id = ${deliveryId}`)) as ArrayLike<{
      general_purpose: string | null;
      section_known: boolean;
      has_link: boolean;
      link_own_purpose: boolean | null;
      link_purpose: string | null;
      own_purpose: boolean;
      own_value: string | null;
    }>,
  );
  if (!row) return { found: false, purpose: null };

  const general = row.general_purpose as DeliveryPurpose | null;
  // Как в `buildOne`: у УПД в известном блоке — строка этого блока (нет строки — общий признак),
  // иначе — собственные поля привязки.
  const link = row.section_known
    ? row.has_link
      ? { ownPurpose: row.link_own_purpose === true, purpose: row.link_purpose }
      : null
    : { ownPurpose: row.own_purpose, purpose: row.own_value };
  if (!link) return { found: true, purpose: general };
  const effective = effectiveDocumentRecipient(
    { contractorId: null, recipientMolId: null, purpose: general },
    {
      ownRecipient: false,
      contractorId: null,
      recipientMolId: null,
      ownPurpose: link.ownPurpose,
      purpose: link.purpose as DeliveryPurpose | null,
    },
  );
  return { found: true, purpose: effective.purpose };
}

/**
 * Автокатегоризация этой УПД в этой приёмке скрыта: её эффективный признак исключён из выгрузки в
 * 1С (`isOnecExcludedPurpose`), как и в теле ②. Нет привязки — не исключена (404 отвечает вызывающий).
 */
export async function categorizationHiddenByPurpose(
  ex: Executor,
  deliveryId: string,
  matchId: string,
): Promise<boolean> {
  const { purpose } = await effectiveEdoMatchPurpose(ex, deliveryId, matchId);
  return isOnecExcludedPurpose(purpose);
}
