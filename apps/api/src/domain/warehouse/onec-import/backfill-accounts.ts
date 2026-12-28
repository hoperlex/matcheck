// Разовое заполнение колонки 1С у уже загруженных остатков (scripts/backfill-warehouse-accounts.ts):
// счёта (0176, «Тип материала») или исходного названия (0178, перемещения для 1С).
//
// Импорт 22.12.2026 их прочитал, но не сохранил. План строится тем же кодом из того же
// файла; трогаем только загрузки со статусом «same» (уже записаны, не отменены). Каждая
// строка базы сверяется с файлом по номеру, объекту, виду, названию, единице, количеству и
// инв. №. Любое расхождение — отказ целиком: половина типов хуже, чем ни одного.
// Меняется только эта колонка; остатки, загрузки и их request_hash остаются прежними.

import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Db } from '../../../db/client.js';
import type { DbOrTx } from '../../transfers/service.js';
import { canonQty } from '../../transfers/service.js';
import { typeOfAccount } from '../material-type.js';
import { ONEC_IMPORT_LOCK_KEY, OnecImportError } from './apply.js';
import { FINGERPRINT_SHOWN, planOnecImport, type OnecFile, type PlannedUpload } from './plan.js';

/** Что дозаполняется: колонка и её значения в плане импорта. */
export type BackfillColumn = 'account_code' | 'onec_name';
const LABEL: Record<BackfillColumn, string> = { account_code: 'счёт', onec_name: 'название 1С' };
const valuesOf = (u: Pick<PlannedUpload, 'accounts' | 'onecNames'>, column: BackfillColumn) =>
  column === 'account_code' ? u.accounts : u.onecNames;

type StoredRow = {
  id: string;
  row_no: number;
  site_id: string;
  item_kind: string;
  name_raw: string;
  unit: string;
  qty: string;
  inventory_number: string | null;
  account_code: string | null;
  onec_name: string | null;
};

export type ColumnUpdate = { id: string; value: string };

export type BackfillUpload = {
  id: string;
  molName: string;
  status: PlannedUpload['status'];
  rows: number;
  updates: ColumnUpdate[];
};

export type BackfillPlan = {
  uploads: BackfillUpload[];
  /** Строк в загрузках «same» — у них значение будет записано или уже записано. */
  rows: number;
  /** Сколько строк изменит запись. */
  ops: number;
  /** Строк по счетам (всех «same») — для отчёта. */
  accounts: { account: string; typed: boolean; rows: number }[];
  /** Расхождения: запись невозможна. */
  problems: string[];
  /** Строк действующих загрузок этого файла, которые план не нашёл: значения не получат. */
  uncovered: number;
  fingerprint: string;
};

async function rows<T>(ex: Pick<DbOrTx, 'execute'>, q: ReturnType<typeof sql>): Promise<T[]> {
  return (await ex.execute(q)) as unknown as T[];
}

/** Сверка строк одной загрузки с файлом: что записать и что не сошлось. */
export function matchUploadRows(
  u: Pick<PlannedUpload, 'input' | 'accounts' | 'onecNames'>,
  stored: StoredRow[],
  column: BackfillColumn = 'account_code',
): { updates: ColumnUpdate[]; problems: string[] } {
  const updates: ColumnUpdate[] = [];
  const problems: string[] = [];
  if (stored.length !== u.input.rows.length) {
    problems.push(`строк в базе ${stored.length}, в файле ${u.input.rows.length}`);
    return { updates, problems };
  }
  const byNo = new Map(stored.map((r) => [Number(r.row_no), r]));
  u.input.rows.forEach((want, i) => {
    const got = byNo.get(i + 1);
    if (!got) {
      problems.push(`строки ${i + 1} нет в базе`);
      return;
    }
    const diff = [
      got.site_id !== want.siteId && 'объект',
      got.item_kind !== want.itemKind && 'вид',
      got.name_raw !== want.nameRaw && 'название',
      got.unit !== want.unit && 'единица',
      canonQty(String(got.qty)) !== canonQty(String(want.qty)) && 'количество',
      (got.inventory_number ?? null) !== (want.inventoryNumber ?? null) && 'инв. №',
    ].filter(Boolean);
    if (diff.length) {
      problems.push(`строка ${i + 1} «${got.name_raw}»: не совпадает ${diff.join(', ')}`);
      return;
    }
    const value = valuesOf(u, column)[i] ?? null;
    if (got[column] === value) return;
    if (got[column] !== null || value === null) {
      problems.push(`строка ${i + 1} «${got.name_raw}»: ${LABEL[column]} уже записан и другой`);
      return;
    }
    updates.push({ id: got.id, value });
  });
  return { updates, problems };
}

export async function planColumnBackfill(
  ex: DbOrTx,
  file: OnecFile,
  opts: { asOfDate: string; column?: BackfillColumn },
): Promise<BackfillPlan> {
  const column = opts.column ?? 'account_code';
  const { plan } = await planOnecImport(ex, file, { mode: 'load', asOfDate: opts.asOfDate });
  const problems = [...plan.fatal];
  const same = plan.uploads.filter((u) => u.status === 'same');
  if (!same.length) problems.push('В базе нет действующих загрузок из этого файла на эту дату');
  const stored = new Map<string, StoredRow[]>();
  if (same.length) {
    const found = await rows<StoredRow & { upload_id: string }>(
      ex,
      sql`SELECT id, upload_id, row_no, site_id, item_kind::text AS item_kind, name_raw, unit,
                 qty::text AS qty, inventory_number, account_code, onec_name
            FROM warehouse_upload_items
           WHERE upload_id = ANY(${sql.param(same.map((u) => u.input.id))}::uuid[])
           ORDER BY upload_id, row_no`,
    );
    for (const r of found) {
      const list = stored.get(r.upload_id);
      if (list) list.push(r);
      else stored.set(r.upload_id, [r]);
    }
  }
  const byAccount = new Map<string, number>();
  const uploads = plan.uploads.map((u): BackfillUpload => {
    const base = { id: u.input.id, molName: u.mol.fullName, status: u.status, rows: u.input.rows.length };
    if (u.status !== 'same') return { ...base, updates: [] };
    for (const a of u.accounts) byAccount.set(a ?? '—', (byAccount.get(a ?? '—') ?? 0) + 1);
    const res = matchUploadRows(u, stored.get(u.input.id) ?? [], column);
    problems.push(...res.problems.map((p) => `${u.mol.fullName}: ${p}`));
    return { ...base, updates: res.updates };
  });
  // МОЛ переименовали или убрали из справочника — его загрузки в плане нет, строки остались.
  const [other] = await rows<{ n: string }>(
    ex,
    sql`SELECT count(*)::text AS n FROM warehouse_upload_items i JOIN warehouse_uploads u ON u.id = i.upload_id
         WHERE u.sha256 = ${file.sha256} AND u.cancelled_at IS NULL
           AND u.id <> ALL(${sql.param(same.map((u) => u.input.id))}::uuid[])`,
  );
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        kind: column === 'account_code' ? 'warehouse-accounts' : 'warehouse-onec-names',
        file: file.sha256,
        asOfDate: opts.asOfDate,
        uploads: uploads.map((u) => [u.id, u.status, u.updates.map((x) => [x.id, x.value])]),
        problems,
      }),
    )
    .digest('hex');
  return {
    uploads,
    rows: same.reduce((s, u) => s + u.input.rows.length, 0),
    ops: uploads.reduce((s, u) => s + u.updates.length, 0),
    accounts: [...byAccount]
      .map(([account, n]) => ({ account, typed: typeOfAccount(account) !== null, rows: n }))
      .sort((a, b) => a.account.localeCompare(b.account)),
    problems,
    uncovered: Number(other!.n),
    fingerprint,
  };
}

/** Отпечаток всего, кроме заполняемой колонки: до и после записи обязан совпасть. */
async function contentChecksum(ex: DbOrTx, column: BackfillColumn): Promise<string> {
  const [r] = await rows<{ sum: string }>(
    ex,
    sql`SELECT count(*) || ':' || COALESCE(sum(qty), 0) || ':' ||
               md5(COALESCE(string_agg(md5((to_jsonb(i) - ${column}::text)::text), '' ORDER BY i.id), '')) AS sum
          FROM warehouse_upload_items i`,
  );
  return r!.sum;
}

export async function runColumnBackfill(
  db: Db,
  file: OnecFile,
  opts: { asOfDate: string; apply: boolean; confirm?: string; lockTimeoutMs?: number; column?: BackfillColumn },
): Promise<{ applied: boolean; plan: BackfillPlan; changed: number }> {
  if (!opts.apply) {
    return db.transaction(
      async (tx) => ({ applied: false, plan: await planColumnBackfill(tx, file, opts), changed: 0 }),
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }
  const confirm = (opts.confirm ?? '').trim().toLowerCase();
  if (confirm.length < FINGERPRINT_SHOWN) {
    throw new OnecImportError(
      'fingerprint',
      `для записи нужен --confirm с первыми ${FINGERPRINT_SHOWN} символами отпечатка из dry-run`,
    );
  }
  const lockTimeoutMs = opts.lockTimeoutMs ?? 10_000;
  if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs <= 0) {
    throw new OnecImportError('bad_option', `lock timeout должен быть целым > 0, получено ${lockTimeoutMs}`);
  }
  const column = opts.column ?? 'account_code';
  // repeatable read: контрольная сумма до и после не видит чужих загрузок, записанных рядом.
  return db.transaction(
    async (tx) => {
      await tx.execute(sql.raw(`set local lock_timeout = '${lockTimeoutMs}ms'`));
      await tx.execute(sql.raw(`set local statement_timeout = '300s'`));
      const [lock] = await rows<{ ok: boolean }>(
        tx,
        sql`SELECT pg_try_advisory_xact_lock(hashtext(${ONEC_IMPORT_LOCK_KEY})) AS ok`,
      );
      if (!lock?.ok) throw new OnecImportError('busy', 'импорт остатков из 1С уже идёт в другой сессии');

      const plan = await planColumnBackfill(tx, file, opts);
      if (plan.problems.length) {
        throw new OnecImportError(
          'plan_fatal',
          `есть расхождения (${plan.problems.length}) — ничего не записано:\n  ${plan.problems.slice(0, 20).join('\n  ')}`,
        );
      }
      if (!plan.fingerprint.startsWith(confirm)) {
        throw new OnecImportError(
          'fingerprint',
          `план изменился после dry-run: сейчас ${plan.fingerprint.slice(0, FINGERPRINT_SHOWN)}, ` +
            `подтверждён ${confirm.slice(0, FINGERPRINT_SHOWN)} — запустите dry-run заново`,
        );
      }
      const before = await contentChecksum(tx, column);
      let changed = 0;
      const updates = plan.uploads.flatMap((u) => u.updates);
      for (let i = 0; i < updates.length; i += 5000) {
        const chunk = updates.slice(i, i + 5000);
        const done = await rows<{ id: string }>(
          tx,
          sql`UPDATE warehouse_upload_items w SET ${sql.raw(column)} = v.value
                FROM unnest(${sql.param(chunk.map((x) => x.id))}::uuid[],
                            ${sql.param(chunk.map((x) => x.value))}::text[]) AS v(id, value)
               WHERE w.id = v.id AND w.${sql.raw(column)} IS NULL
           RETURNING w.id`,
        );
        changed += done.length;
      }
      const after = await contentChecksum(tx, column);
      const replan = await planColumnBackfill(tx, file, opts);
      if (changed !== plan.ops || replan.ops > 0 || replan.problems.length || before !== after) {
        throw new OnecImportError(
          'plan_not_empty',
          `проверка после записи не прошла (записано ${changed} из ${plan.ops}, осталось ${replan.ops}, ` +
            `остальные данные ${before === after ? 'прежние' : 'ИЗМЕНИЛИСЬ'}) — откат, нужен разбор`,
        );
      }
      return { applied: true, plan, changed };
    },
    { isolationLevel: 'repeatable read' },
  );
}
