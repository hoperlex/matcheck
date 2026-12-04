/**
 * Отчёт «поставщик на объекте» — один лист xlsx: что привёз поставщик, по
 * строкам материалов, с суммами там, где они есть. Только чтение; можно
 * запускать под read-only ролью.
 *
 * Зачем отдельный отчёт, а не выгрузка «Принятых»: штатный фильтр поставщика
 * находит приёмку только по привязанному документу. Поставщик, который возит
 * без УПД, виден лишь по метке инспектора в комментарии этапа и по фото
 * накладной. Отбор приёмок объекта (основание пишется в колонку «Почему …»):
 *   1) документ поставщика — тот же охват, что у фильтра портала
 *      (expandSupplierFilterIds: группа дублей справочника и операционные
 *      контрагенты по её ИНН);
 *   2) поставщик — покупатель или грузополучатель по документу (закупил у
 *      третьего лица и привёз): ИНН стороны = ИНН поставщика или имя стороны
 *      подходит под --mark;
 *   3) метка инспектора — deliveries.comment подходит под --mark
 *      (регулярное выражение Postgres, без учёта регистра: '[ао]вад' ловит и
 *      «авада», и «овада»);
 *   4) --extra-ids — приёмки, добавленные явно; основание — --extra-reason.
 *
 * Строки приёмки берутся из ОДНОГО источника, чтобы суммы не задвоились:
 *   - «фото накладной»: photo_recognized_items. Один документ часто снят на
 *     нескольких фото («до» и «после») — распознавания группируются по номеру
 *     (без пробелов, похожие русские буквы → латинские: «A-23» = «А-23»), из
 *     группы берётся одно: больше строк с деньгами → больше строк → выше
 *     уверенность → позже. Отбрасываются фото без номера и без строк и
 *     документы старше прибытия больше чем на год (договор, а не накладная);
 *   - «приёмка на портале»: delivery_items.
 *   Побеждает источник, где больше строк с деньгами (цены документа, который
 *   не распознан полностью, не считаются), затем — где больше строк, затем
 *   портал. Что видно в другом источнике — в «Комментарии».
 *
 * «Сумма проверена = да» — только если в документе кол-во × цена = сумма
 * (±0,5 %). Остальные суммы помечены «нет» с причиной; внизу два итога:
 * по проверенным и по всем суммам.
 *
 * Запуск (с adm1 под read-only ролью; URL в чат не печатать):
 *   set -a; . infra/secrets/mcp-db.env; set +a
 *   DATABASE_URL=$MATCHECK_DB_RO_URL DATABASE_POOL_MAX=2 \
 *   NODE_EXTRA_CA_CERTS=/root/projects/matcheck/infra/secrets/yandex-ca/root.crt \
 *     pnpm --filter @matcheck/api exec tsx scripts/supplier-site-report.ts \
 *     --site-code ИНДЖ --supplier-id <suppliers.id> --mark '[ао]вад' \
 *     [--extra-ids 274 --extra-reason "…"] [--note "…"]… --out <файл.xlsx>
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { sql as drSql } from 'drizzle-orm';
import type { Cell, Row } from 'exceljs';
import { db, sql } from '../src/db/client.js';
import { expandSupplierFilterIds } from '../src/domain/directories/supplier-filter-groups.js';

function argValue(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1]! : null;
}

function argValues(flag: string): string[] {
  const out: string[] = [];
  process.argv.forEach((a, i) => {
    if (a === flag && i + 1 < process.argv.length) out.push(process.argv[i + 1]!);
  });
  return out;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Комментарий приёмки пишет мобильный клиент: «1 Этап: "…"», «2 Этап: "…"»,
// «Примечание: …». Регулярки — те же, что в
// apps/web/src/shared/utils/parseDeliveryComment.ts (в API своего парсера нет).
const STAGE1_RE = /^1 Этап:\s*"(.*)"$/;
const STAGE2_RE = /^2 Этап:\s*"(.*)"$/;
const NOTE_RE = /^Примечание:\s*(.+)$/;

function parseComment(raw: string | null): { stage1: string; stage2: string } {
  let stage1 = '';
  let stage2 = '';
  const rest: string[] = [];
  for (const line of (raw ?? '').split('\n')) {
    const s = line.trim();
    if (!s) continue;
    const m1 = STAGE1_RE.exec(s);
    if (m1) {
      stage1 = (m1[1] ?? '').trim();
      continue;
    }
    const m2 = STAGE2_RE.exec(s);
    if (m2) {
      stage2 = (m2[1] ?? '').trim();
      continue;
    }
    if (NOTE_RE.test(s)) continue;
    rest.push(s);
  }
  // Старый формат без маркеров — хвостом 2 этапа, как на портале.
  if (!stage2 && rest.length > 0) stage2 = rest.join(' ');
  return { stage1, stage2 };
}

// Подписи — как на портале (apps/web/src/shared/utils/sourceKindLabel.ts).
const KIND_LABELS: Record<string, string> = {
  upd: 'УПД',
  transport_waybill: 'Накладная',
  os2_transfer: 'Накладная',
  request: 'Заявка',
};

// Форма документа, распознанного по фото (photo_recognized_items.doc_form).
const PHOTO_FORM_LABELS: Record<string, string> = {
  upd: 'УПД',
  tn_2116: 'ТН',
  torg12: 'ТОРГ-12',
};

// Русские буквы, которые распознавание путает с латинскими.
const HOMOGLYPHS: Record<string, string> = {
  А: 'A',
  В: 'B',
  Е: 'E',
  К: 'K',
  М: 'M',
  Н: 'H',
  О: 'O',
  Р: 'P',
  С: 'C',
  Т: 'T',
  Х: 'X',
};

/** Номер документа для сравнения: «A-23», «А-23» и «А- 23» — один номер. */
function docNumberKey(raw: string | null): string {
  return (raw ?? '')
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/[АВЕКМНОРСТХ]/g, (ch) => HOMOGLYPHS[ch] ?? ch);
}

function toNum(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v.replace(/\s/g, '').replace(',', '.'));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

const moneyRu = new Intl.NumberFormat('ru-RU', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const qtyRu = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 });

/** '2026-08-05' → '05.08.2026'. */
function isoToRu(iso: string | null): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? '');
  return m ? `${m[3]}.${m[2]}.${m[1]}` : '';
}

// Excel хранит дату без пояса: полночь UTC даёт ровно этот календарный день.
function isoToExcelDate(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!));
}

type DeliveryRow = {
  id: string;
  display_id: number;
  arrived_iso: string;
  status: string;
  comment: string | null;
  has_recipient: boolean;
  by_supplier: boolean;
  by_party: boolean;
  by_mark: boolean;
  by_extra: boolean;
};

type DocRow = {
  delivery_id: string;
  id: string;
  kind: string;
  status: string;
  doc_number: string | null;
  doc_date: string | null;
  supplier_name: string | null;
  buyer_name: string | null;
  consignee_name: string | null;
  by_supplier: boolean;
  by_party: boolean;
};

type ItemRow = {
  delivery_id: string;
  line_no: number;
  name_raw: string;
  qty_planned: string | null;
  qty_actual: string | null;
  unit: string | null;
  price: string | null;
  source_document_id: string | null;
};

type PhotoRecRow = {
  delivery_id: string;
  id: string;
  doc_form: string | null;
  doc_number: string | null;
  doc_date: string | null;
  total_sum: string | null;
  confidence: string | null;
  items: unknown;
  created_at: string;
};

type PhotoLine = {
  name: string;
  qty: number | null;
  unit: string;
  price: number | null;
  sum: number | null;
};

type PhotoRec = {
  form: string | null;
  number: string | null;
  dateIso: string | null;
  total: number | null;
  confidence: number;
  createdAt: string;
  lines: PhotoLine[];
};

type PhotoGroup = { key: string; best: PhotoRec; totals: number[] };

type OutRow = {
  date: Date;
  displayId: number;
  doc: string;
  name: string;
  qty: number | null;
  unit: string;
  price: number | null;
  sum: number | null;
  checked: 'да' | 'нет' | '';
  source: string;
  why: string;
  comment: string;
  band: number;
};

function parsePhotoLines(items: unknown): PhotoLine[] {
  if (!Array.isArray(items)) return [];
  const out: PhotoLine[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const o = raw as Record<string, unknown>;
    const name = typeof o.nameRaw === 'string' ? o.nameRaw.trim() : '';
    if (!name) continue;
    out.push({
      name,
      qty: toNum(o.qty),
      unit: typeof o.unit === 'string' ? o.unit.trim() : '',
      price: toNum(o.price),
      sum: toNum(o.sum),
    });
  }
  return out;
}

const hasMoney = (l: { qty: number | null; price: number | null; sum?: number | null }) =>
  l.sum != null || (l.qty != null && l.price != null);

/** Лучшее распознавание группы: деньги → строки → уверенность → свежесть. */
function betterRec(a: PhotoRec, b: PhotoRec): PhotoRec {
  const score = (r: PhotoRec) => [
    r.lines.filter((l) => hasMoney(l)).length,
    r.lines.length,
    r.confidence,
  ];
  const sa = score(a);
  const sb = score(b);
  for (let i = 0; i < sa.length; i++) {
    if (sa[i]! !== sb[i]!) return sa[i]! > sb[i]! ? a : b;
  }
  return a.createdAt >= b.createdAt ? a : b;
}

function photoDocLabel(g: PhotoGroup): string {
  const kind = PHOTO_FORM_LABELS[g.best.form ?? ''] ?? 'Накладная';
  const date = g.best.dateIso ? ` от ${isoToRu(g.best.dateIso)}` : '';
  return g.best.number?.trim()
    ? `${kind} № ${g.best.number.trim()}${date}`
    : `Документ без номера${date}`;
}

function portalDocLabel(d: DocRow): string {
  const kind = KIND_LABELS[d.kind] ?? d.kind;
  const num = d.doc_number ? ` № ${d.doc_number}` : ' без номера';
  const date = d.doc_date ? ` от ${d.doc_date}` : '';
  return `${kind}${num}${date}`;
}

/** Строка с фото → количество, цена, сумма, признак проверки и пометки. */
function evalPhotoLine(l: PhotoLine) {
  const notes: string[] = [];
  let qty = l.qty;
  // Количество без единицы в шесть и больше знаков — это код груза из
  // транспортной накладной (660007 — «изделия из стекла»), а не штуки.
  if (qty != null && !l.unit && Number.isInteger(qty) && qty >= 100000) {
    notes.push(`количество не распознано (прочитан код ${qty})`);
    qty = null;
  }
  const price = l.price;
  let sum = l.sum;
  let checked: OutRow['checked'] = '';
  if (sum != null) {
    if (qty != null && price != null) {
      const calc = qty * price;
      if (Math.abs(calc - sum) <= Math.max(0.01, Math.abs(sum) * 0.005)) {
        checked = 'да';
      } else {
        checked = 'нет';
        notes.push(`кол-во × цена = ${moneyRu.format(calc)}, а в документе ${moneyRu.format(sum)}`);
      }
    } else {
      checked = 'нет';
      notes.push('цена в документе не распознана — сумма не проверена');
    }
  } else if (qty != null && price != null) {
    sum = round2(qty * price);
    checked = 'нет';
    notes.push('сумма рассчитана: кол-во × цена');
  }
  return { qty, price, sum, checked, notes };
}

function describePortalLines(items: ItemRow[]): string {
  if (items.length > 2) return `${items.length} поз.`;
  return items
    .map((it) => {
      const q = toNum(it.qty_actual) ?? toNum(it.qty_planned);
      return `${it.name_raw.trim()} — ${q != null ? qtyRu.format(q) : '?'} ${it.unit ?? ''}`.trim();
    })
    .join('; ');
}

function describePhotoGroups(groups: PhotoGroup[]): string {
  return groups
    .map((g) => {
      const parts = [photoDocLabel(g)];
      if (g.best.lines.length > 0) parts.push(`${g.best.lines.length} поз.`);
      if (g.totals.length > 0)
        parts.push(`итог ${g.totals.map((t) => moneyRu.format(t)).join(' / ')}`);
      return parts.join(', ');
    })
    .join('; ');
}

async function main(): Promise<number> {
  const siteCode = argValue('--site-code');
  const supplierId = argValue('--supplier-id');
  const mark = argValue('--mark')?.trim() ?? '';
  const out = argValue('--out');
  const extraReason = argValue('--extra-reason')?.trim() ?? '';
  const notesArg = argValues('--note')
    .map((n) => n.trim())
    .filter(Boolean);
  const extraIdsRaw = argValue('--extra-ids') ?? '';
  const extraIds = extraIdsRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number);
  if (!siteCode || !supplierId || !out) {
    console.error('нужны --site-code <код объекта> --supplier-id <suppliers.id> --out <файл.xlsx>');
    return 3;
  }
  if (!UUID_RE.test(supplierId)) {
    console.error('--supplier-id — uuid записи справочника «Поставщики»');
    return 3;
  }
  if (mark.length > 0 && mark.length < 3) {
    console.error('--mark — не короче 3 символов, иначе в отбор попадёт лишнее');
    return 3;
  }
  if (extraIds.some((n) => !Number.isInteger(n) || n <= 0)) {
    console.error('--extra-ids — номера приёмок через запятую');
    return 3;
  }
  if (extraIds.length > 0 && !extraReason) {
    console.error('для --extra-ids нужен --extra-reason: почему приёмка отнесена к поставщику');
    return 3;
  }

  try {
    const sites = (await db.execute(drSql`
      select id, name, code from sites where code = ${siteCode}`)) as unknown as Array<{
      id: string;
      name: string;
      code: string;
    }>;
    if (sites.length !== 1) {
      console.error(`объект с кодом «${siteCode}» не найден (или их несколько: ${sites.length})`);
      return 3;
    }
    const site = sites[0]!;

    const supplierRows = (await db.execute(drSql`
      select id, name, inn from suppliers where id = ${supplierId}`)) as unknown as Array<{
      id: string;
      name: string;
      inn: string | null;
    }>;
    if (supplierRows.length !== 1) {
      console.error(`поставщик ${supplierId} не найден в справочнике`);
      return 3;
    }
    const supplier = supplierRows[0]!;
    const innDigits = (supplier.inn ?? '').replace(/\D/g, '');

    // Тот же охват поставщика, что у фильтра «Принятых». Функции нужен только
    // app.db — скрипту Fastify поднимать незачем.
    const { dirIds, opIds } = await expandSupplierFilterIds({ db } as unknown as FastifyInstance, [
      supplierId,
    ]);

    const docSupplierCond =
      opIds.length > 0
        ? drSql`(sd.supplier_directory_id in ${dirIds} or sd.supplier_id in ${opIds})`
        : drSql`sd.supplier_directory_id in ${dirIds}`;
    const ownSupplierCond = opIds.length > 0 ? drSql`d.supplier_id in ${opIds}` : drSql`false`;
    const innCond =
      innDigits.length >= 10
        ? drSql`(regexp_replace(coalesce(sd.buyer_inn_raw, ''), '[^0-9]', '', 'g') = ${innDigits}
              or regexp_replace(coalesce(sd.consignee_inn_raw, ''), '[^0-9]', '', 'g') = ${innDigits})`
        : drSql`false`;
    const partyNameCond = mark
      ? drSql`(coalesce(sd.buyer_name_raw, '') ~* ${mark} or coalesce(sd.consignee_name_raw, '') ~* ${mark})`
      : drSql`false`;
    const partyCond = drSql`(${innCond} or ${partyNameCond})`;
    const markCond = mark ? drSql`coalesce(d.comment, '') ~* ${mark}` : drSql`false`;
    const extraCond = extraIds.length > 0 ? drSql`d.display_id in ${extraIds}` : drSql`false`;

    const deliveries = (await db.execute(drSql`
      select * from (
        select d.id,
               -- bigint драйвер отдаёт строкой; номеру приёмки int хватает с запасом.
               d.display_id::int as display_id,
               to_char(d.arrived_at at time zone 'Europe/Moscow', 'YYYY-MM-DD') as arrived_iso,
               st.label as status, d.comment,
               (d.contractor_id is not null or d.recipient_mol_id is not null) as has_recipient,
               (${ownSupplierCond} or exists (
                  select 1 from delivery_sources ds
                  join source_documents sd on sd.id = ds.source_document_id
                  where ds.delivery_id = d.id and ${docSupplierCond})) as by_supplier,
               exists (
                  select 1 from delivery_sources ds
                  join source_documents sd on sd.id = ds.source_document_id
                  where ds.delivery_id = d.id and ${partyCond}) as by_party,
               ${markCond} as by_mark,
               ${extraCond} as by_extra,
               d.arrived_at as arrived_at_raw
          from deliveries d
          join statuses st on st.id = d.status_id
         where d.site_id = ${site.id}
           and d.pending_deletion_at is null
      ) x
      where x.by_supplier or x.by_party or x.by_mark or x.by_extra
      order by x.arrived_at_raw, x.display_id`)) as unknown as DeliveryRow[];

    const missingExtra = extraIds.filter((n) => !deliveries.some((d) => d.display_id === n));
    if (missingExtra.length > 0) {
      console.error(`приёмки из --extra-ids не найдены на объекте: ${missingExtra.join(', ')}`);
      return 3;
    }

    const ids = deliveries.map((d) => d.id);
    const docs: DocRow[] = ids.length
      ? ((await db.execute(drSql`
          select ds.delivery_id, sd.id, sd.kind, sd.status, sd.doc_number,
                 to_char(sd.doc_date at time zone 'Europe/Moscow', 'DD.MM.YYYY') as doc_date,
                 coalesce(s.name, cp.name) as supplier_name,
                 sd.buyer_name_raw as buyer_name, sd.consignee_name_raw as consignee_name,
                 ${docSupplierCond} as by_supplier,
                 ${partyCond} as by_party
            from delivery_sources ds
            join source_documents sd on sd.id = ds.source_document_id
            left join suppliers s on s.id = sd.supplier_directory_id
            left join counterparties cp on cp.id = sd.supplier_id
           where ds.delivery_id in ${ids}
           order by sd.doc_date nulls last, sd.created_at`)) as unknown as DocRow[])
      : [];
    const items: ItemRow[] = ids.length
      ? ((await db.execute(drSql`
          select di.delivery_id, di.line_no, di.name_raw, di.qty_planned::text as qty_planned,
                 di.qty_actual::text as qty_actual, di.unit, di.price::text as price,
                 di.source_document_id
            from delivery_items di
           where di.delivery_id in ${ids}
           order by di.delivery_id, di.line_no`)) as unknown as ItemRow[])
      : [];
    const photoRecs: PhotoRecRow[] = ids.length
      ? ((await db.execute(drSql`
          select p.delivery_id, r.id, r.doc_form, r.doc_number, r.doc_date::text as doc_date,
                 r.total_sum::text as total_sum, r.confidence::text as confidence, r.items,
                 r.created_at::text as created_at
            from delivery_photos p
            join photo_recognized_items r on r.delivery_photo_id = p.id
           where p.delivery_id in ${ids}
             and r.error_message is null
           order by r.created_at`)) as unknown as PhotoRecRow[])
      : [];

    const docsByDelivery = new Map<string, DocRow[]>();
    const docById = new Map<string, DocRow>();
    for (const d of docs) {
      const arr = docsByDelivery.get(d.delivery_id) ?? [];
      arr.push(d);
      docsByDelivery.set(d.delivery_id, arr);
      docById.set(d.id, d);
    }
    const itemsByDelivery = new Map<string, ItemRow[]>();
    for (const it of items) {
      const arr = itemsByDelivery.get(it.delivery_id) ?? [];
      arr.push(it);
      itemsByDelivery.set(it.delivery_id, arr);
    }
    const recsByDelivery = new Map<string, PhotoRecRow[]>();
    for (const r of photoRecs) {
      const arr = recsByDelivery.get(r.delivery_id) ?? [];
      arr.push(r);
      recsByDelivery.set(r.delivery_id, arr);
    }

    const rows: OutRow[] = [];
    const stats = { photo: 0, portal: 0, none: 0 };

    deliveries.forEach((d, band) => {
      const date = isoToExcelDate(d.arrived_iso);
      const { stage1, stage2 } = parseComment(d.comment);
      const dDocs = docsByDelivery.get(d.id) ?? [];
      const dItems = itemsByDelivery.get(d.id) ?? [];

      // ── Почему это поставщик ────────────────────────────────────────────
      const why: string[] = [];
      for (const doc of dDocs) {
        if (doc.by_supplier) {
          why.push(`${portalDocLabel(doc)}, поставщик ${doc.supplier_name ?? supplier.name}`);
        } else if (doc.by_party) {
          const party = doc.buyer_name ?? doc.consignee_name ?? supplier.name;
          why.push(`${portalDocLabel(doc)} от ${doc.supplier_name ?? '?'} на ${party}`);
        }
      }
      if (d.by_mark) why.push(`метка инспектора «${stage1 || 'в комментарии'}»`);
      if (d.by_extra) why.push(`добавлена вручную: ${extraReason}`);

      // ── Фото: группы по номеру документа ────────────────────────────────
      const yearBefore = new Date(isoToExcelDate(d.arrived_iso).getTime() - 365 * 86400000)
        .toISOString()
        .slice(0, 10);
      const groupsMap = new Map<string, { recs: PhotoRec[] }>();
      for (const r of recsByDelivery.get(d.id) ?? []) {
        const rec: PhotoRec = {
          form: r.doc_form,
          number: r.doc_number,
          dateIso: r.doc_date,
          total: toNum(r.total_sum),
          confidence: toNum(r.confidence) ?? 0,
          createdAt: r.created_at,
          lines: parsePhotoLines(r.items),
        };
        const key = docNumberKey(rec.number);
        if (!key && rec.lines.length === 0) continue; // ни номера, ни строк
        if (rec.dateIso && rec.dateIso < yearBefore) continue; // договор, а не накладная
        const g = groupsMap.get(key) ?? { recs: [] };
        g.recs.push(rec);
        groupsMap.set(key, g);
      }
      const groups: PhotoGroup[] = [...groupsMap.entries()].map(([key, g]) => ({
        key,
        best: g.recs.reduce(betterRec),
        totals: [
          ...new Set(
            g.recs
              .map((r) => r.total)
              .filter((t): t is number => t != null)
              .map(round2),
          ),
        ],
      }));

      // ── Выбор источника ─────────────────────────────────────────────────
      const photoLines = groups.flatMap((g) => g.best.lines);
      const photoMoney = photoLines.filter((l) => hasMoney(l)).length;
      const portalMoney = dItems.filter((it) => {
        const q = toNum(it.qty_actual) ?? toNum(it.qty_planned);
        if (q == null || toNum(it.price) == null) return false;
        const src = it.source_document_id ? docById.get(it.source_document_id) : undefined;
        return !src || src.status === 'parsed';
      }).length;
      let source: 'photo' | 'portal' | 'none';
      if (photoMoney !== portalMoney) source = photoMoney > portalMoney ? 'photo' : 'portal';
      else if (photoLines.length !== dItems.length)
        source = photoLines.length > dItems.length ? 'photo' : 'portal';
      else if (dItems.length > 0) source = 'portal';
      else source = groups.length > 0 ? 'photo' : 'none';
      stats[source]++;

      const baseComment: string[] = [];
      if (stage2) baseComment.push(`инспектор: ${stage2}`);
      const base = { date, displayId: d.display_id, why: why.join('; '), band };

      if (source === 'photo') {
        if (dItems.length > 0)
          baseComment.push(`на портале в приёмке: ${describePortalLines(dItems)}`);
        for (const g of groups) {
          const doc = photoDocLabel(g);
          const otherTotals = g.totals.filter((t) => t !== round2(g.best.total ?? NaN));
          const groupNotes: string[] = [];
          if (g.best.lines.length === 0) {
            // Номер есть, строк нет: итог документа — только если он один.
            const sum = g.totals.length === 1 ? g.totals[0]! : null;
            if (g.totals.length > 1) {
              groupNotes.push(
                `итог на разных фото прочитан по-разному: ${g.totals.map((t) => moneyRu.format(t)).join(' / ')}`,
              );
            } else if (sum != null) {
              groupNotes.push('сумма — итог документа, строки не распознаны');
            }
            rows.push({
              ...base,
              doc,
              name: 'Состав по фото не распознан',
              qty: null,
              unit: '',
              price: null,
              sum,
              checked: sum != null ? 'нет' : '',
              source: 'фото накладной',
              comment: [...baseComment, ...groupNotes].join('; '),
            });
            continue;
          }
          if (otherTotals.length > 0) {
            groupNotes.push(
              `на другом фото итог: ${otherTotals.map((t) => moneyRu.format(t)).join(' / ')}`,
            );
          }
          for (const l of g.best.lines) {
            const e = evalPhotoLine(l);
            let { sum, checked } = e;
            const notes = [...e.notes];
            if (sum == null && g.best.lines.length === 1 && g.totals.length === 1) {
              sum = g.totals[0]!;
              checked = 'нет';
              notes.push('сумма — итог документа');
            }
            rows.push({
              ...base,
              doc,
              name: l.name,
              qty: e.qty,
              unit: l.unit,
              price: e.price,
              sum,
              checked,
              source: 'фото накладной',
              comment: [...baseComment, ...groupNotes, ...notes].join('; '),
            });
          }
        }
      } else if (source === 'portal') {
        if (groups.length > 0) baseComment.push(`на фото: ${describePhotoGroups(groups)}`);
        // Строки введены вручную, документа в приёмке нет, а на фото он один —
        // его и показываем: инспектор переписывал строки с этой накладной.
        const numbered = groups.filter((g) => g.key);
        const manualDoc =
          dDocs.length === 0 && numbered.length === 1
            ? `${photoDocLabel(numbered[0]!)} (по фото)`
            : 'введено вручную';
        for (const it of dItems) {
          const src = it.source_document_id
            ? docById.get(it.source_document_id)
            : dDocs.length === 1
              ? dDocs[0]
              : undefined;
          const qty = toNum(it.qty_actual) ?? toNum(it.qty_planned);
          const price = toNum(it.price);
          const notes: string[] = [];
          let sum: number | null = null;
          if (qty != null && price != null) {
            sum = round2(qty * price);
            notes.push('сумма рассчитана: кол-во × цена');
            if (src && src.status !== 'parsed') {
              notes.push('цена из документа, распознанного не полностью — сверить');
            }
          }
          rows.push({
            ...base,
            doc: src ? portalDocLabel(src) : it.source_document_id ? '' : manualDoc,
            name: it.name_raw.trim(),
            qty,
            unit: it.unit ?? '',
            price,
            sum,
            checked: sum != null ? 'нет' : '',
            source: 'приёмка на портале',
            comment: [...baseComment, ...notes].join('; '),
          });
        }
      } else {
        rows.push({
          ...base,
          doc: dDocs.map(portalDocLabel).join('; '),
          name: 'Состав не распознан — см. фото приёмки на портале',
          qty: null,
          unit: '',
          price: null,
          sum: null,
          checked: '',
          source: 'только фото',
          comment: baseComment.join('; '),
        });
      }
    });

    // ── Лист ──────────────────────────────────────────────────────────────
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    const sheetName = `${supplier.name} — ${site.code}`.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31);
    const ws = wb.addWorksheet(sheetName);
    const HEADER_ROW = 4;
    ws.columns = [
      { key: 'date', width: 11 },
      { key: 'displayId', width: 9 },
      { key: 'doc', width: 26 },
      { key: 'name', width: 46 },
      { key: 'qty', width: 10 },
      { key: 'unit', width: 7 },
      { key: 'price', width: 12 },
      { key: 'sum', width: 15 },
      { key: 'checked', width: 10 },
      { key: 'source', width: 14 },
      { key: 'why', width: 32 },
      { key: 'comment', width: 40 },
    ];
    const lastCol = ws.columns.length;

    const firstIso = deliveries[0]?.arrived_iso ?? null;
    const lastIso = deliveries.at(-1)?.arrived_iso ?? null;
    const title = ws.getRow(1);
    title.getCell(1).value =
      `${supplier.name}${supplier.inn ? ` (ИНН ${supplier.inn})` : ''} — ${site.name}` +
      (firstIso ? `: поставки ${isoToRu(firstIso)}–${isoToRu(lastIso)}` : '');
    title.font = { bold: true, size: 13 };
    ws.mergeCells(1, 1, 1, lastCol);

    const statusCounts = new Map<string, number>();
    for (const d of deliveries) statusCounts.set(d.status, (statusCounts.get(d.status) ?? 0) + 1);
    const statusText =
      statusCounts.size === 1
        ? `все — «${[...statusCounts.keys()][0]}»`
        : [...statusCounts.entries()].map(([k, v]) => `«${k}» — ${v}`).join(', ');
    const now = new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
    const sub = ws.getRow(2);
    sub.getCell(1).value = `Приёмок: ${deliveries.length}, ${statusText}. Выгружено ${now} (МСК).`;
    sub.font = { color: { argb: 'FF555555' } };
    ws.mergeCells(2, 1, 2, lastCol);

    const header = ws.getRow(HEADER_ROW);
    header.values = [
      'Дата',
      'Приёмка',
      'Документ',
      'Наименование',
      'Кол-во',
      'Ед.',
      'Цена, ₽',
      'Сумма, ₽',
      'Сумма проверена',
      'Источник',
      `Почему ${supplier.name}`,
      'Комментарий',
    ];
    header.font = { bold: true };
    header.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    header.height = 32;

    const thin = { style: 'thin' as const, color: { argb: 'FFBFBFBF' } };
    const border = { top: thin, left: thin, bottom: thin, right: thin };
    const fillHeader = {
      type: 'pattern' as const,
      pattern: 'solid' as const,
      fgColor: { argb: 'FFE7EDF5' },
    };
    const fillBand = {
      type: 'pattern' as const,
      pattern: 'solid' as const,
      fgColor: { argb: 'FFF6F8FB' },
    };
    header.eachCell((c: Cell) => {
      c.fill = fillHeader;
      c.border = border;
    });

    const MONEY = '#,##0.00';
    for (const r of rows) {
      const row: Row = ws.addRow({
        date: r.date,
        displayId: r.displayId,
        doc: r.doc,
        name: r.name,
        qty: r.qty,
        unit: r.unit,
        price: r.price,
        sum: r.sum,
        checked: r.checked,
        source: r.source,
        why: r.why,
        comment: r.comment,
      });
      row.alignment = { vertical: 'top', wrapText: true };
      row.getCell('date').numFmt = 'dd.mm.yyyy';
      row.getCell('qty').numFmt = r.qty != null && !Number.isInteger(r.qty) ? '#,##0.###' : '#,##0';
      row.getCell('price').numFmt = MONEY;
      row.getCell('sum').numFmt = MONEY;
      for (const key of ['date', 'displayId', 'unit', 'checked']) {
        row.getCell(key).alignment = { vertical: 'top', horizontal: 'center', wrapText: true };
      }
      for (let c = 1; c <= lastCol; c++) {
        const cell = row.getCell(c);
        cell.border = border;
        if (r.band % 2 === 1) cell.fill = fillBand;
      }
    }

    const firstData = HEADER_ROW + 1;
    const lastData = HEADER_ROW + rows.length;
    ws.views = [{ state: 'frozen', ySplit: HEADER_ROW }];
    ws.autoFilter = {
      from: { row: HEADER_ROW, column: 1 },
      to: { row: Math.max(HEADER_ROW, lastData), column: lastCol },
    };

    const sumAll = round2(rows.reduce((s, r) => s + (r.sum ?? 0), 0));
    const sumChecked = round2(
      rows.reduce((s, r) => s + (r.checked === 'да' ? (r.sum ?? 0) : 0), 0),
    );
    let cursor = lastData + 2;
    if (rows.length > 0) {
      const totals: Array<[string, string, number]> = [
        [
          'Итого, проверенные суммы',
          `SUMIFS(H${firstData}:H${lastData},I${firstData}:I${lastData},"да")`,
          sumChecked,
        ],
        ['Итого, все суммы (вместе с непроверенными)', `SUM(H${firstData}:H${lastData})`, sumAll],
      ];
      for (const [label, formula, result] of totals) {
        const row = ws.getRow(cursor++);
        row.getCell(1).value = label;
        row.getCell(1).alignment = { horizontal: 'right' };
        ws.mergeCells(row.number, 1, row.number, 7);
        row.getCell(8).value = { formula, result };
        row.getCell(8).numFmt = MONEY;
        row.font = { bold: true };
      }
      cursor++;
    }

    const notes: string[] = [
      '«Фото накладной» — состав и суммы распознаны автоматически по фото документов, сделанным при приёмке. «Приёмка на портале» — строки, заведённые в приёмку. Для каждой приёмки взят один источник, чтобы суммы не задвоились; что видно в другом — в «Комментарии».',
      '«Сумма проверена — да»: в документе кол-во × цена = сумма. «Нет» — сумма прочитана или рассчитана, но проверить её по документу нечем (причина в «Комментарии»); такие суммы стоит сверить с бумажным документом.',
    ];
    if (!deliveries.some((d) => d.has_recipient)) {
      notes.push('Подрядчик и получатель (МОЛ) в приёмках не указаны.');
    }
    notes.push(...notesArg);
    const notesTitle = ws.getRow(cursor++);
    notesTitle.getCell(1).value = 'Примечания';
    notesTitle.font = { bold: true };
    for (const n of notes) {
      const row = ws.getRow(cursor++);
      row.getCell(1).value = `• ${n}`;
      row.alignment = { vertical: 'top', wrapText: true };
      ws.mergeCells(row.number, 1, row.number, lastCol);
      // Объединённые ячейки Excel по высоте не подгоняет — считаем сами.
      row.height = Math.max(15, Math.ceil(n.length / 190) * 15);
    }

    ws.pageSetup = {
      orientation: 'landscape',
      paperSize: 9,
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
      printTitlesRow: `${HEADER_ROW}:${HEADER_ROW}`,
    };

    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, Buffer.from(await wb.xlsx.writeBuffer()));

    console.info(`Объект: ${site.code} · ${site.name}`);
    console.info(
      `Поставщик: ${supplier.name} (группа: ${dirIds.length} зап., опер.: ${opIds.length})`,
    );
    console.info(
      `Приёмок: ${deliveries.length} (документ поставщика ${deliveries.filter((d) => d.by_supplier).length}, ` +
        `покупатель/грузополучатель ${deliveries.filter((d) => d.by_party).length}, ` +
        `метка ${deliveries.filter((d) => d.by_mark).length}, вручную ${deliveries.filter((d) => d.by_extra).length})`,
    );
    console.info(
      `Источник строк: фото ${stats.photo}, портал ${stats.portal}, нет состава ${stats.none}`,
    );
    console.info(`Строк в отчёте: ${rows.length}`);
    console.info(
      `Итого проверенные: ${moneyRu.format(sumChecked)}; все: ${moneyRu.format(sumAll)}`,
    );
    console.info(`Отчёт: ${out}`);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    return 1;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

process.exitCode = await main();
