// Разовое заполнение счетов 1С у уже загруженных остатков (scripts/backfill-warehouse-accounts.ts,
// план temp/transfers-v2/plan-2026-12-23.md, «Тип материала»).
//
// Импорт 22.12.2026 счёт прочитал, но не сохранил. План строится тем же кодом из того же
// файла; трогаем только загрузки со статусом «same» (уже записаны, не отменены). Каждая
// строка базы сверяется с файлом по номеру, объекту, виду, названию, единице, количеству и
// инв. №. Любое расхождение — отказ целиком: половина типов хуже, чем ни одного.
// Меняется только account_code; остатки, загрузки и их request_hash остаются прежними.

import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Db } from '../../../db/client.js';
import type { DbOrTx } from '../../transfers/service.js';
import { canonQty } from '../../transfers/service.js';
import { typeOfAccount } from '../material-type.js';
import { ONEC_IMPORT_LOCK_KEY, OnecImportError } from './apply.js';
import { FINGERPRINT_SHOWN, planOnecImport, type OnecFile, type PlannedUpload } from './plan.js';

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
};

export type AccountUpdate = { id: string; account: string };

export type BackfillUpload = {
  id: string;
  molName: string;
  status: PlannedUpload['status'];
  rows: number;
  updates: AccountUpdate[];
};

export type BackfillPlan = {
  uploads: BackfillUpload[];
  /** Строк в загрузках «same» — у них счёт будет записан или уже записан. */
  rows: number;
  /** Сколько строк изменит запись. */
  ops: number;
  /** Строк по счетам (всех «same») — для отчёта. */
  accounts: { account: string; typed: boolean; rows: number }[];
  /** Расхождения: запись невозможна. */
  problems: string[];
  fingerprint: string;
};

async function rows<T>(ex: Pick<DbOrTx, 'execute'>, q: ReturnType<typeof sql>): Promise<T[]> {
  return (await ex.execute(q)) as unknown as T[];
}

/** Сверка строк одной загрузки с файлом: что записать и что не сошлось. */
export function matchUploadRows(
  u: Pick<PlannedUpload, 'input' | 'accounts'>,
  stored: StoredRow[],
): { updates: AccountUpdate[]; problems: string[] } {
  const updates: AccountUpdate[] = [];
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
    const account = u.accounts[i] ?? null;
    if (got.account_code === account) return;
    if (got.account_code !== null || account === null) {
      problems.push(`строка ${i + 1} «${got.name_raw}»: счёт уже записан и другой`);
      return;
    }
    updates.push({ id: got.id, account });
  });
  return { updates, problems };
}

export async function planAccountBackfill(
  ex: DbOrTx,
  file: OnecFile,
  opts: { asOfDate: string },
): Promise<BackfillPlan> {
  const { plan } = await planOnecImport(ex, file, { mode: 'load', asOfDate: opts.asOfDate });
  const problems = [...plan.fatal];
  const same = plan.uploads.filter((u) => u.status === 'same');
  if (!same.length) problems.push('В базе нет действующих загрузок из этого файла на эту дату');
  const stored = new Map<string, StoredRow[]>();
  if (same.length) {
    const found = await rows<StoredRow & { upload_id: string }>(
      ex,
      sql`SELECT id, upload_id, row_no, site_id, item_kind::text AS item_kind, name_raw, unit,
                 qty::text AS qty, inventory_number, account_code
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
    const res = matchUploadRows(u, stored.get(u.input.id) ?? []);
    problems.push(...res.problems.map((p) => `${u.mol.fullName}: ${p}`));
    return { ...base, updates: res.updates };
  });
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        kind: 'warehouse-accounts',
        file: file.sha256,
        asOfDate: opts.asOfDate,
        uploads: uploads.map((u) => [u.id, u.status, u.updates.map((x) => [x.id, x.account])]),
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
    fingerprint,
  };
}

/** Отпечаток всего, кроме account_code: до и после записи обязан совпасть. */
async function contentChecksum(ex: DbOrTx): Promise<string> {
  const [r] = await rows<{ sum: string }>(
    ex,
    sql`SELECT count(*) || ':' || COALESCE(sum(qty), 0) || ':' ||
               md5(COALESCE(string_agg(md5((to_jsonb(i) - 'account_code')::text), '' ORDER BY i.id), '')) AS sum
          FROM warehouse_upload_items i`,
  );
  return r!.sum;
}

export async function runAccountBackfill(
  db: Db,
  file: OnecFile,
  opts: { asOfDate: string; apply: boolean; confirm?: string; lockTimeoutMs?: number },
): Promise<{ applied: boolean; plan: BackfillPlan; changed: number }> {
  if (!opts.apply) {
    return db.transaction(
      async (tx) => ({ applied: false, plan: await planAccountBackfill(tx, file, opts), changed: 0 }),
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

      const plan = await planAccountBackfill(tx, file, opts);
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
      const before = await contentChecksum(tx);
      let changed = 0;
      const updates = plan.uploads.flatMap((u) => u.updates);
      for (let i = 0; i < updates.length; i += 5000) {
        const chunk = updates.slice(i, i + 5000);
        const done = await rows<{ id: string }>(
          tx,
          sql`UPDATE warehouse_upload_items w SET account_code = v.account
                FROM unnest(${sql.param(chunk.map((x) => x.id))}::uuid[],
                            ${sql.param(chunk.map((x) => x.account))}::text[]) AS v(id, account)
               WHERE w.id = v.id AND w.account_code IS NULL
           RETURNING w.id`,
        );
        changed += done.length;
      }
      const after = await contentChecksum(tx);
      const replan = await planAccountBackfill(tx, file, opts);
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
