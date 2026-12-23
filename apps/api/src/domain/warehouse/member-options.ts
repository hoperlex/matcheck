// Варианты формы перемещения «Пользователя» (склады, этап Э4b) — одни и те же для
// GET /warehouses/me/transfer-options и для проверки его заявки на сервере
// (routes/transfers.ts): что форма предлагает, то сервер и принимает.

import { sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { getSetting } from '../settings/app-settings.js';
import { mskDayEnd, mskDayStart, mskToday, type HolderRef } from './key.js';
import { loadPositions } from './ledger.js';

/** Ключ начала учёта в settings (день МСК строкой, 'YYYY-MM-DD'). */
export const WAREHOUSE_START_KEY = 'warehouse.start_at';
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Начало учёта: день и момент (начало дня МСК); не задано — null. */
export async function readWarehouseStart(
  db: Pick<Db, 'select'>,
): Promise<{ startDate: string | null; start: Date | null }> {
  const raw = await getSetting<unknown>(WAREHOUSE_START_KEY, null, db);
  const day = typeof raw === 'string' && DAY_RE.test(raw) ? raw : null;
  return { startDate: day, start: day ? mskDayStart(day) : null };
}

type SiteRow = { id: string; code: string; name: string };

/**
 * Подрядчик есть на объекте: действующий вид — ручной, иначе из 1С; ручное «нет» скрывает
 * связь (как effectiveKind в domain/contractor-sites/card.ts). ccs — псевдоним связи.
 */
export const LINKED_KIND = sql`(CASE WHEN ccs.manual_kind = 'none' THEN NULL
  ELSE coalesce(ccs.manual_kind, ccs.onec_kind) END)`;

export type TransferOptions = {
  fromSites: SiteRow[];
  toSites: SiteRow[];
  recipients: { id: string; name: string }[];
  contractors: { id: string; name: string; siteIds: string[] }[];
  units: { code: string; name: string }[];
};

/**
 * Откуда — объекты, где у держателя сегодня что-то числится (до начала учёта — нигде); у
 * подрядчика ещё и его объекты по связи: остатков подрядчиков в MatCheck часто нет.
 * Куда — у МОЛ активные объекты; у подрядчика его объекты из «Контрагенты → Объекты и
 * вид» с действующим видом (LINKED_KIND), только активные.
 * Получатели — Центральный склад, активные МОЛ и подрядчики со своими объектами. Единицы —
 * активные.
 *
 * holderOpIds — операционные контрагенты подрядчика (expandCustomerCounterpartyToOpIds):
 * без них приход подрядчику не найти.
 */
export async function loadTransferOptions(
  db: Db,
  h: HolderRef,
  start: Date | null,
  holderOpIds?: string[],
): Promise<TransferOptions> {
  const stockSites: SiteRow[] = start
    ? (
        await loadPositions(db, {
          start,
          end: mskDayEnd(mskToday()),
          siteIds: null,
          holder: h,
          ...(holderOpIds ? { holderOpIds } : {}),
          current: true,
          limit: 1,
          offset: 0,
        })
      ).sites
        .filter((x) => x.positions > 0)
        .map(({ id, code, name }) => ({ id, code, name }))
    : [];
  const toSites = [
    ...((await db.execute(
      h.kind === 'mol'
        ? sql`SELECT id, code, name FROM sites WHERE is_active ORDER BY code`
        : sql`SELECT s.id, s.code, s.name
                FROM customer_counterparty_sites ccs
                JOIN sites s ON s.id = ccs.site_id
               WHERE ccs.customer_counterparty_id = ${h.id}
                 AND s.is_active
                 AND ${LINKED_KIND} IS NOT NULL
               ORDER BY s.code`,
    )) as unknown as SiteRow[]),
  ];
  const fromSites =
    h.kind === 'mol'
      ? stockSites
      : [...new Map([...stockSites, ...toSites].map((s) => [s.id, s])).values()].sort((a, b) =>
          a.code.localeCompare(b.code, 'ru'),
        );
  const recipients = [
    ...((await db.execute(
      sql`SELECT id, full_name AS name FROM responsible_persons WHERE is_active ORDER BY full_name`,
    )) as unknown as { id: string; name: string }[]),
  ];
  const contractors = [
    ...((await db.execute(
      sql`SELECT cc.id, cc.name, array_agg(s.id::text ORDER BY s.code) AS "siteIds"
            FROM customer_counterparty_sites ccs
            JOIN customer_counterparties cc ON cc.id = ccs.customer_counterparty_id
            JOIN sites s ON s.id = ccs.site_id AND s.is_active
           WHERE ${LINKED_KIND} IS NOT NULL
           GROUP BY cc.id, cc.name ORDER BY cc.name`,
    )) as unknown as { id: string; name: string; siteIds: string[] }[]),
  ];
  const units = [
    ...((await db.execute(
      sql`SELECT code, name FROM units WHERE is_active ORDER BY name`,
    )) as unknown as { code: string; name: string }[]),
  ];
  return { fromSites, toSites, recipients, contractors, units };
}
