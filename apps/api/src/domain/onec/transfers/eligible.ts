/**
 * Что из перемещений уходит в 1С — одно условие для всех причин очереди, для тела и для
 * проверки перед загрузкой остатков.
 *
 * Правило: 1С получает то, что провели «Склады». Отбор строк повторяет tr_lines и записи
 * transfer_in/transfer_out книги (domain/warehouse/ledger.ts): основная подтверждённая
 * приёмка заявки, строка связана с заявкой, движение вида move с обоими держателями.
 * Отличие одно: «Материалы подрядчика» в 1С не уходят (ONEC_EXCLUDED_PURPOSES), как и с
 * приёмками. Совпадение с книгой держит тест onec-transfers.int.test.ts.
 */
import { sql, type SQL } from 'drizzle-orm';
import { ONEC_EXCLUDED_PURPOSES } from '@matcheck/contracts';
import { movementsLateral } from '../../transfers/movements.js';

const EXCLUDED = sql`string_to_array(${ONEC_EXCLUDED_PURPOSES.join(',')}, ',')`;

/** Строка с признаком, который 1С не получает (псевдоним строки заявки — ti). */
export const EXCLUDED_PURPOSE = sql`COALESCE(ti.purpose = ANY(${EXCLUDED}), false)`;

/** Движение m меняет держателя или объект, и обе стороны известны. */
export const POSTABLE_MOVE = sql`(m.kind = 'move' AND m.from_holder IS NOT NULL AND m.to_holder IS NOT NULL)`;

/** Основная действующая приёмка d заявки t подтверждена. */
export const MAIN_RECEIPT = sql`(d.transfer_id = t.id AND d.pending_deletion_at IS NULL AND NOT d.transfer_duplicate
  AND EXISTS (SELECT 1 FROM statuses st
               WHERE st.id = d.status_id AND st.entity_type = 'delivery' AND st.code = 'confirmed_mol'))`;

/** Момент проведения — тот же, что в книге «Складов». */
export const POSTED_AT = 'COALESCE(d.confirmed_by_mol_at, d.arrived_at)';

/** Проведённые строки: FROM … WHERE с псевдонимами t, d, di, ti, m. */
export const POSTED_LINES: SQL = sql`
  FROM transfers t
  JOIN deliveries d ON ${MAIN_RECEIPT}
  JOIN delivery_items di ON di.delivery_id = d.id AND di.qty_actual > 0
  JOIN transfer_items ti ON ti.id = di.transfer_item_id AND ti.transfer_id = t.id
  JOIN ${movementsLateral()} ON true
 WHERE ${POSTABLE_MOVE} AND NOT ${EXCLUDED_PURPOSE}`;

/**
 * Перемещение проведено, и 1С есть что проводить. Именно IN, а не EXISTS: выражение слева
 * вычисляется снаружи, и псевдоним t вызывающего не перехватывается подзапросом.
 */
export function postedSql(transferId: SQL): SQL {
  return sql`(${transferId} IN (SELECT t.id ${POSTED_LINES}))`;
}

/** Настройки очереди (env): с какого номера отдавать и какие объекты — пробные. */
export type TransferScope = { fromNumber: number; skipSites: readonly string[] };

/** ONEC_TRANSFERS_FROM_NUMBER; null — не задан или не число (очередь отвечает 503). */
export function parseFromNumber(raw: string | undefined): number | null {
  const v = raw?.trim() ?? '';
  return /^[1-9]\d{0,8}$/.test(v) ? Number(v) : null;
}

export function parseSkipSites(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Перемещение t подлежит первой выдаче. Номер, а не дата приёмки: время ставит планшет, и
 * принятое без связи может прийти через несколько дней — по дате оно потерялось бы.
 */
export function inScopeSql(scope: TransferScope): SQL {
  return sql`(t.display_id >= ${scope.fromNumber}
    AND NOT EXISTS (SELECT 1 FROM sites sk
                     WHERE sk.id IN (t.from_site_id, t.to_site_id)
                       AND lower(sk.code) = ANY(string_to_array(${scope.skipSites.join(',')}, ','))))`;
}
