// Разовый импорт остатков МОЛ из 1С: запись (scripts/import-warehouse-1c.ts).
//
// dry-run — одна read-only транзакция (repeatable read): можно под read-only ролью.
// apply — одна транзакция, всё или ничего:
//   1. lock_timeout/statement_timeout (на бою lock_timeout=0 — ждали бы вечно);
//   2. try-lock на импорт целиком — второй параллельный запуск выходит (код 2);
//   3. состояние → план → сверка отпечатка с подтверждённым dry-run;
//      load: все перемещения до даты остатков уже должны быть в 1С (unsettledTransfers) —
//      загрузка заменяет остатки МОЛ целиком, и непроведённое в 1С исчезло бы из «Складов»;
//   4. load: новые МОЛ (createMissing) — под блокировкой ФИО, выключенными; затем
//      по каждому МОЛ со статусом «new» — validateUpload (архивные объекты и любые единицы можно) +
//      writeUploadTx (своя блокировка держателя, как у ручной загрузки);
//      cancel: по каждой действующей загрузке плана (addedOnly — только догруженных) — cancelUpload;
//      заведённые МОЛ остаются в справочнике выключенными;
//   5. повторный план обязан быть пуст (ops = 0), иначе откат.

import { sql } from 'drizzle-orm';
import type { Db } from '../../../db/client.js';
import { responsiblePersons } from '../../../db/schema.js';
import { lockMolName } from '../../mol/name-lock.js';
import type { TransferScope } from '../../onec/transfers/eligible.js';
import { unsettledTransfers, type UnsettledTransfer } from '../../onec/transfers/queue.js';
import { norm } from '../../transfers/items-import.js';
import { mskDayStart } from '../key.js';
import { cancelUpload, validateUpload, writeUploadTx } from '../upload.js';
import {
  FINGERPRINT_SHOWN,
  planOnecImport,
  type NewMol,
  type OnecFile,
  type OnecMode,
  type OnecPlan,
} from './plan.js';

export const ONEC_IMPORT_LOCK_KEY = 'matcheck:warehouse-1c-import';
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;

export type OnecImportErrorCode =
  | 'busy'
  | 'fingerprint'
  | 'plan_fatal'
  | 'plan_not_empty'
  | 'unsettled_transfers'
  | 'bad_option';

export class OnecImportError extends Error {
  constructor(
    readonly code: OnecImportErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'OnecImportError';
  }
}

export type OnecImportOptions = {
  mode: OnecMode;
  asOfDate: string;
  apply: boolean;
  confirm?: string;
  lockTimeoutMs?: number;
  actorEmail?: string | null;
  /** load: завести выключенными людей не из справочника, у которых есть что загрузить. */
  createMissing?: boolean;
  /** cancel: отменить только догруженных (заведённых импортом и из OWNER_PERSON_MAP). */
  addedOnly?: boolean;
  /** Какие перемещения уходят в 1С (настройки очереди). */
  transfers: TransferScope;
  /** Загрузить, даже если 1С провела не все перемещения: их строки пропадут из остатков. */
  ignoreUnsettled?: boolean;
};

export type OnecImportResult = {
  applied: boolean;
  plan: OnecPlan;
  /** Сколько загрузок записано (load) или отменено (cancel). */
  changed: number;
  /** Сколько МОЛ заведено в справочник (load с createMissing). */
  createdMols: number;
  /** Перемещения до даты остатков, которых в 1С ещё нет (load). */
  unsettled: UnsettledTransfer[];
  timings: { lockWaitMs: number; lockHeldMs: number } | null;
};

const UNSETTLED_LABELS: Record<UnsettledTransfer['reason'], string> = {
  not_loaded: '1С ещё не загрузила',
  changed: 'исправлено, 1С ещё не загрузила правку',
  not_removed: 'отменено, 1С ещё не удалила',
};

export function unsettledMessage(list: readonly UnsettledTransfer[]): string {
  const shown = list.slice(0, 50).map((u) => `№ ${u.displayId} — ${UNSETTLED_LABELS[u.reason]}`);
  if (list.length > shown.length) shown.push(`… ещё ${list.length - shown.length}`);
  return (
    `в 1С нет перемещений, принятых до даты остатков (${list.length}): загрузка стёрла бы их из «Складов»\n  ` +
    `${shown.join('\n  ')}\nДождитесь, пока 1С их загрузит и подтвердит, и выгрузите остатки заново`
  );
}

/**
 * Новые записи МОЛ — выключенные, с id из плана. Под блокировкой ФИО справочник читается ещё
 * раз: тёзка, заведённый между планом и записью, — отказ, как при любом изменении плана.
 */
async function insertNewMols(
  tx: Parameters<Parameters<Db['transaction']>[0]>[0],
  mols: readonly NewMol[],
): Promise<number> {
  if (!mols.length) return 0;
  for (const m of [...mols].sort((a, b) => a.id.localeCompare(b.id))) await lockMolName(tx, m.fullName);
  const now = await tx.select({ fullName: responsiblePersons.fullName }).from(responsiblePersons);
  const taken = new Set(now.map((r) => norm(r.fullName)));
  const clash = mols.filter((m) => taken.has(norm(m.fullName)));
  if (clash.length) {
    throw new OnecImportError(
      'fingerprint',
      `в справочнике МОЛ уже появились: ${clash.map((m) => m.fullName).join(', ')} — запустите dry-run заново`,
    );
  }
  const made = await tx
    .insert(responsiblePersons)
    .values(mols.map((m) => ({ id: m.id, fullName: m.fullName, isActive: false })))
    .returning({ id: responsiblePersons.id });
  return made.length;
}

export async function runOnecImport(
  db: Db,
  file: OnecFile,
  opts: OnecImportOptions,
): Promise<OnecImportResult> {
  if ((opts.createMissing && opts.mode !== 'load') || (opts.addedOnly && opts.mode !== 'cancel')) {
    throw new OnecImportError(
      'bad_option',
      'заводить людей можно только при загрузке, «только догруженные» — только при отмене',
    );
  }
  const planOpts = {
    mode: opts.mode,
    asOfDate: opts.asOfDate,
    actorEmail: opts.actorEmail,
    createMissing: opts.createMissing,
    addedOnly: opts.addedOnly,
  };
  const findUnsettled = (tx: Parameters<typeof unsettledTransfers>[0]) =>
    opts.mode === 'load'
      ? unsettledTransfers(tx, { scope: opts.transfers, before: mskDayStart(opts.asOfDate) })
      : Promise.resolve([]);
  if (!opts.apply) {
    return db.transaction(
      async (tx) => {
        const { plan } = await planOnecImport(tx, file, planOpts);
        const unsettled = await findUnsettled(tx);
        return { applied: false, plan, changed: 0, createdMols: 0, unsettled, timings: null };
      },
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
  const lockTimeoutMs = opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs <= 0) {
    throw new OnecImportError(
      'bad_option',
      `lock timeout должен быть целым > 0, получено ${lockTimeoutMs}`,
    );
  }

  const started = Date.now();
  return db.transaction(async (tx) => {
    await tx.execute(sql.raw(`set local lock_timeout = '${lockTimeoutMs}ms'`));
    await tx.execute(sql.raw(`set local statement_timeout = '300s'`));
    const busy = await tx.execute(
      sql`select pg_try_advisory_xact_lock(hashtext(${ONEC_IMPORT_LOCK_KEY})) as ok`,
    );
    if (!(busy as unknown as Array<{ ok: boolean }>)[0]?.ok) {
      throw new OnecImportError('busy', 'импорт остатков из 1С уже идёт в другой сессии');
    }
    const locked = Date.now();

    const { state, plan } = await planOnecImport(tx, file, planOpts);
    if (plan.fatal.length) {
      throw new OnecImportError(
        'plan_fatal',
        `в плане есть ошибки — записывать нельзя:\n  ${plan.fatal.join('\n  ')}`,
      );
    }
    if (!plan.fingerprint.startsWith(confirm)) {
      throw new OnecImportError(
        'fingerprint',
        `план изменился после dry-run: сейчас ${plan.fingerprint.slice(0, FINGERPRINT_SHOWN)}, ` +
          `подтверждён ${confirm.slice(0, FINGERPRINT_SHOWN)} — запустите dry-run заново`,
      );
    }

    const unsettled = await findUnsettled(tx);
    if (unsettled.length && !opts.ignoreUnsettled) {
      throw new OnecImportError('unsettled_transfers', unsettledMessage(unsettled));
    }

    let changed = 0;
    let createdMols = 0;
    const actorId = state.actor?.id ?? null;
    if (opts.mode === 'load') {
      createdMols = await insertNewMols(tx, plan.newMols);
      for (const u of plan.uploads) {
        if (!u.todo) continue;
        await validateUpload(tx, u.holder, u.input, state.start, { asInOnec: true });
        const res = await writeUploadTx(tx, u.holder, u.input, actorId, {
          accounts: u.accounts,
          names: u.onecNames,
        });
        if (res.changed) changed++;
      }
    } else {
      for (const u of plan.uploads) {
        if (!u.todo) continue;
        const res = await cancelUpload(tx, u.input.id, actorId);
        if (res.changed) changed++;
      }
    }

    const { plan: replan } = await planOnecImport(tx, file, planOpts);
    if (replan.ops > 0) {
      throw new OnecImportError(
        'plan_not_empty',
        `после записи план не пуст (${replan.ops} операций) — откат, нужен разбор`,
      );
    }
    return {
      applied: true,
      plan,
      changed,
      createdMols,
      unsettled,
      timings: { lockWaitMs: locked - started, lockHeldMs: Date.now() - locked },
    };
  });
}
