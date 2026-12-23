// «Склады → Объекты»: Центральный склад объекта = материалы его МОЛ (СУ-10) + материалы его
// подрядчиков. Подрядчики объекта — с остатком или со связью «Контрагенты → Объекты и вид»
// (без остатка — ноль). Привязки МОЛ к объекту в базе нет: на объекте те, у кого там что-то
// числится, остальные — отдельным списком.

import { sql } from 'drizzle-orm';
import type { WarehouseSiteHolder, WarehouseSiteRow } from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import { loadHolderNames, loadSiteStock, loadSiteTransit, type SiteStockRow } from './ledger.js';
import { LINKED_KIND } from './member-options.js';

type SiteRef = { id: string; code: string; name: string };
type Link = { siteId: string; holder: string; kind: NonNullable<WarehouseSiteHolder['siteKind']> };

async function loadLinks(db: Db, siteIds: string[] | null): Promise<Link[]> {
  return [
    ...((await db.execute(sql`
      SELECT ccs.site_id AS "siteId", 'contractor:' || ccs.customer_counterparty_id AS holder,
             ${LINKED_KIND} AS kind
        FROM customer_counterparty_sites ccs
       WHERE ${LINKED_KIND} IS NOT NULL
         ${siteIds ? sql`AND ccs.site_id = ANY(${sql.param(siteIds)}::uuid[])` : sql``}`)) as unknown as Link[]),
  ];
}

const isMol = (holder: string) => holder.startsWith('mol:');
const count = (list: SiteStockRow[]) => ({
  positions: list.reduce((s, r) => s + r.positions, 0),
  assets: list.reduce((s, r) => s + r.assets, 0),
});

/** Объекты: действующие и те, где что-то числится или в пути. */
export async function loadSiteRows(
  db: Db,
  p: { start: Date | null; end: Date; siteIds: string[] | null; q?: string },
): Promise<WarehouseSiteRow[]> {
  const f = p.start ? { start: p.start, end: p.end, siteIds: p.siteIds } : null;
  const [siteRows, stock, transit, links] = await Promise.all([
    db.execute(sql`SELECT id, code, name, is_active FROM sites
      ${p.siteIds ? sql`WHERE id = ANY(${sql.param(p.siteIds)}::uuid[])` : sql``} ORDER BY code`),
    f ? loadSiteStock(db, f) : [],
    f ? loadSiteTransit(db, f) : new Map<string, { out: number; in: number }>(),
    loadLinks(db, p.siteIds),
  ]);
  const norm = (s: string) => s.toLowerCase().replace(/ё/g, 'е');
  const needle = p.q ? norm(p.q) : null;
  return ([...siteRows] as unknown as (SiteRef & { is_active: boolean })[]).flatMap((s) => {
    const own = stock.filter((r) => r.siteId === s.id);
    const way = transit.get(s.id) ?? { out: 0, in: 0 };
    if (!s.is_active && !own.length && !way.out && !way.in) return [];
    if (needle && !norm(`${s.code} ${s.name}`).includes(needle)) return [];
    const mols = own.filter((r) => isMol(r.holder));
    const contractors = own.filter((r) => !isMol(r.holder));
    const present = new Set([
      ...contractors.map((r) => r.holder),
      ...links.filter((l) => l.siteId === s.id).map((l) => l.holder),
    ]);
    return [
      {
        id: s.id,
        code: s.code,
        name: s.name,
        mols: { holders: mols.length, ...count(mols) },
        contractors: { holders: present.size, withStock: contractors.length, ...count(contractors) },
        total: count(own),
        inTransitOut: way.out,
        inTransitIn: way.in,
      },
    ];
  });
}

export async function loadSiteCard(
  db: Db,
  siteId: string,
  p: { start: Date | null; end: Date },
): Promise<{
  site: SiteRef;
  mols: WarehouseSiteHolder[];
  contractors: WarehouseSiteHolder[];
  otherMols: { id: string; name: string }[];
} | null> {
  const [site] = [
    ...((await db.execute(
      sql`SELECT id, code, name FROM sites WHERE id = ${siteId}`,
    )) as unknown as SiteRef[]),
  ];
  if (!site) return null;
  const [stock, links, allMols] = await Promise.all([
    p.start ? loadSiteStock(db, { start: p.start, end: p.end, siteIds: [siteId] }) : [],
    loadLinks(db, [siteId]),
    db.execute(
      sql`SELECT id, full_name AS name FROM responsible_persons WHERE is_active ORDER BY full_name`,
    ),
  ]);
  const kinds = new Map(links.map((l) => [l.holder, l.kind]));
  const holders = [...new Set([...stock.map((r) => r.holder), ...kinds.keys()])];
  const names = await loadHolderNames(db, holders);
  const list = holders
    .map((holder): WarehouseSiteHolder => {
      const r = stock.find((x) => x.holder === holder);
      return {
        ...names.get(holder)!,
        positions: r?.positions ?? 0,
        assets: r?.assets ?? 0,
        stored: r?.stored ?? 0,
        siteKind: kinds.get(holder) ?? null,
      };
    })
    .sort((a, b) => b.positions - a.positions || a.name.localeCompare(b.name, 'ru'));
  const here = new Set(stock.map((r) => r.holder));
  return {
    site,
    mols: list.filter((h) => h.kind === 'mol'),
    contractors: list.filter((h) => h.kind !== 'mol'),
    otherMols: ([...allMols] as unknown as { id: string; name: string }[]).filter(
      (m) => !here.has(`mol:${m.id}`),
    ),
  };
}
