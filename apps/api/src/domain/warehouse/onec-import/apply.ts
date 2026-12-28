// Разовый импорт остатков МОЛ из 1С: запись (scripts/import-warehouse-1c.ts).
//
// dry-run — одна read-only транзакция (repeatable read): можно под read-only ролью.
// apply — одна транзакция, всё или ничего:
//   1. lock_timeout/statement_timeout (на бою lock_timeout=0 — ждали бы вечно);
//   2. try-lock на импорт целиком — второй параллельный запуск выходит (код 2);
//   3. состояние → план → сверка отпечатка с подтверждённым dry-run;
//      load: все перемещения до даты остатков уже должны быть в 1С (unsettledTransfers) —
//      загрузка заменяет остатки МОЛ целиком, и непроведённое в 1С исчезло бы из «Складов»;
//   4. load: по каждому МОЛ со статусом «new» — validateUpload (архивные объекты и любые единицы можно) +
//      writeUploadTx (своя блокировка держателя, как у ручной загрузки);
//      cancel: по каждой действующей загрузке плана — cancelUpload;
//   5. повторный план обязан быть пуст (ops = 0), иначе откат.

import { sql } from 'drizzle-orm';
import type { Db } from '../../../db/client.js';
import type { TransferScope } from '../../onec/transfers/eligible.js';
import { unsettledTransfers, type UnsettledTransfer } from '../../onec/transfers/queue.js';
import { mskDayStart } from '../key.js';
import { cancelUpload, validateUpload, writeUploadTx } from '../upload.js';
import {
  FINGERPRINT_SHOWN,
  planOnecImport,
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

export async function runOnecImport(
  db: Db,
  file: OnecFile,
  opts: OnecImportOptions,
): Promise<OnecImportResult> {
  const planOpts = { mode: opts.mode, asOfDate: opts.asOfDate, actorEmail: opts.actorEmail };
  const findUnsettled = (tx: Parameters<typeof unsettledTransfers>[0]) =>
    opts.mode === 'load'
      ? unsettledTransfers(tx, { scope: opts.transfers, before: mskDayStart(opts.asOfDate) })
      : Promise.resolve([]);
  if (!opts.apply) {
    return db.transaction(
      async (tx) => {
        const { plan } = await planOnecImport(tx, file, planOpts);
        return { applied: false, plan, changed: 0, unsettled: await findUnsettled(tx), timings: null };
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
    const actorId = state.actor?.id ?? null;
    if (opts.mode === 'load') {
      for (const u of plan.uploads) {
        if (u.status !== 'new') continue;
        await validateUpload(tx, u.holder, u.input, state.start, { asInOnec: true });
        const res = await writeUploadTx(tx, u.holder, u.input, actorId, {
          accounts: u.accounts,
          names: u.onecNames,
        });
        if (res.changed) changed++;
      }
    } else {
      for (const u of plan.uploads) {
        if (u.status !== 'same') continue;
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
      unsettled,
      timings: { lockWaitMs: locked - started, lockHeldMs: Date.now() - locked },
    };
  });
}
