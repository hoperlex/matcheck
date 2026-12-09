import { eq, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../../db/client.js';
import { deliveries, deliveryEdoMatches, updCategorizations } from '../../db/schema.js';
import { getAutoUpdSettings } from '../settings/app-settings.js';
import { runSorting } from '../sorting/service.js';
import { publishSseEvent } from '../sse/redis-bridge.js';
import { chunkRows, prepareRows, resultsFromClassification } from './line-results.js';
import { readDocumentLines } from './lines.js';
import { linesSignatureSql } from './signature.js';
import {
  claimNext,
  closeExpiredLeases,
  commitRun,
  enrollNewDocuments,
  existingResultKeys,
  postpone,
  releaseLeases,
  type Claimed,
  type ClosedDocument,
  type CommitRunInput,
  type LineResult,
} from './store.js';

/**
 * Исполнитель автокатегоризации УПД приёмок (план «Автокатегоризация УПД», раздел 4):
 * шаги цикла воркера — постановка (обход), захват одного документа, чтение строк, вызов
 * сортировщика, запись под арендой, SSE приёмкам документа; обход подписей строк ручных УПД;
 * освобождение аренд при остановке.
 *
 * Вызовы модели — только здесь и только по одному документу за раз (внутри — свои 2
 * параллельных вызова сортировщика): в обработчик API и в общую очередь `upd-parse` они не
 * попадают. Функции принимают `db` параметром, воркер передаёт боевое подключение.
 */

/** Сортировщик строк: по умолчанию — `runSorting` (подменяется в тестах поддельным). */
export type ClassifyFn = typeof runSorting;

/** Сколько новых документов ставит один проход обхода. */
const ENROLL_LIMIT = 100;

/** Сколько документов обрабатывает один такт (остальные — в следующем такте). */
const DEFAULT_MAX_DOCS = 10;

/** Код сбоя, когда исполнитель сам упал (БД, непредвиденное исключение), а не вызов модели. */
const RUNNER_FAILED = 'runner_failed';

/** Что стало с документом после прогона (`processClaimed`). */
export type ProcessResult =
  /** Ручная УПД ещё распознаётся: документ отложен на минуту, попытка не считалась. */
  | 'postponed'
  /** Итог записан и документ закрыт: `done`, `failed` или `skipped`. */
  | 'done'
  | 'failed'
  | 'skipped'
  /** Сбой: успешные строки сохранены, документ повторится по расписанию. */
  | 'retry'
  /** Аренда уже не наша (перехват, остановка воркера): ничего не записано. */
  | 'lease_lost';

const noUsage = { calls: 0, inputTokens: 0, costUsd: 0 };

// ───────────────────────────── SSE ─────────────────────────────

/**
 * `delivery_updated` по каждой приёмке, к которой привязан документ (одна УПД бывает общей
 * для нескольких приёмок): у них изменилась ревизия категорий. Так же, как у
 * `notifySourceDocumentUpdated` воркера. `publishSseEvent` не бросает; выборка приёмок —
 * может: сбой уведомления не должен ломать прогон, он только в журнал. Возвращает, сколько
 * приёмок оповещено.
 */
async function notifyDocumentDeliveries(
  db: Db,
  doc: Pick<ClosedDocument, 'exportDocumentId' | 'sourceDocumentId'>,
  log: FastifyBaseLogger,
): Promise<number> {
  try {
    const owner = doc.exportDocumentId
      ? eq(deliveryEdoMatches.exportDocumentId, doc.exportDocumentId)
      : doc.sourceDocumentId
        ? eq(deliveryEdoMatches.sourceDocumentId, doc.sourceDocumentId)
        : null;
    if (!owner) return 0;
    const links = await db
      .select({ deliveryId: deliveryEdoMatches.deliveryId, siteId: deliveries.siteId })
      .from(deliveryEdoMatches)
      .innerJoin(deliveries, eq(deliveries.id, deliveryEdoMatches.deliveryId))
      .where(owner);
    const seen = new Set<string>();
    for (const link of links) {
      if (seen.has(link.deliveryId)) continue;
      seen.add(link.deliveryId);
      await publishSseEvent({
        type: 'delivery_updated',
        entityId: link.deliveryId,
        siteId: link.siteId,
        ts: new Date().toISOString(),
      });
    }
    return seen.size;
  } catch (err) {
    log.warn({ err }, 'upd-categorization: не удалось оповестить приёмки документа');
    return 0;
  }
}

// ───────────────────────────── один документ ─────────────────────────────

type RunPlan =
  | { kind: 'postpone' }
  | { kind: 'commit'; input: CommitRunInput; summary: Record<string, unknown> };

/**
 * Что записать по документу: читает строки, считает недостающие и собирает вход `commitRun`.
 * Сбой вызова модели не бросает: он — строка `unresolvedRowKeys` и исход `retry`.
 */
async function planRun(args: {
  db: Db;
  log: FastifyBaseLogger;
  claimed: Claimed;
  classify: ClassifyFn;
}): Promise<RunPlan> {
  const { db, log, claimed, classify } = args;
  const base = { id: claimed.id, leaseToken: claimed.leaseToken };
  const read = await readDocumentLines(db, claimed, log);

  if (read.kind === 'postpone') return { kind: 'postpone' };
  if (read.kind === 'retry') {
    return {
      kind: 'commit',
      input: {
        ...base,
        results: [],
        unresolvedRowKeys: [],
        outcome: { kind: 'retry', errorCode: read.errorCode },
        usage: noUsage,
        meta: null,
      },
      summary: { outcome: 'retry', errorCode: read.errorCode },
    };
  }
  if (read.kind === 'skipped') {
    return {
      kind: 'commit',
      input: {
        ...base,
        results: [],
        unresolvedRowKeys: [],
        outcome: { kind: 'skipped', reason: read.reason },
        usage: noUsage,
        meta: null,
        // Подпись нужна и закрытому без строк документу `src:`: иначе обход подписей
        // возвращал бы его в очередь каждую минуту.
        ...(read.linesSignature !== undefined ? { linesSignature: read.linesSignature } : {}),
      },
      summary: { outcome: 'skipped', reason: read.reason },
    };
  }

  const existing = await existingResultKeys(db, claimed.id);
  const { serviceResults, toClassify } = prepareRows(read.lines, existing);

  const results: LineResult[] = [...serviceResults];
  const unresolved: string[] = [];
  // Что известно о строках без итога (категория при сбое захода 2): пишется только на пятой неудаче.
  const failedResults: LineResult[] = [];
  const usage = { calls: 0, inputTokens: 0, costUsd: 0 };
  let meta: CommitRunInput['meta'] = null;
  let errorCode: string | null = null;

  for (const rows of chunkRows(toClassify)) {
    let classification;
    try {
      classification = await classify({ db, rows, debug: false, source: 'upd_auto', log });
    } catch (err) {
      // `runSorting` сбой вызова не бросает; сюда доходит ошибка БД или самого вызывающего.
      log.error({ err }, 'upd-categorization: сортировщик бросил исключение');
      unresolved.push(...rows.map((r) => r.rowKey));
      errorCode ??= RUNNER_FAILED;
      continue;
    }
    const part = resultsFromClassification(classification);
    results.push(...part.results);
    unresolved.push(...part.unresolvedRowKeys);
    failedResults.push(...part.failedResults);
    if (part.unresolvedRowKeys.length > 0) {
      // Вызовы удались, но ответ не годится: `error` пуст, код — причина первой такой строки.
      errorCode ??= classification.error?.code ?? part.errorReason ?? 'call_failed';
    }
    usage.calls += classification.usage.calls;
    usage.inputTokens += classification.usage.inputTokens;
    usage.costUsd += classification.usage.costUsd;
    meta = {
      directoryVersion: classification.classifier.directoryVersion,
      decisionModel: classification.classifier.decisionModel,
      thresholds: classification.classifier.thresholds,
    };
  }

  const failedRun = unresolved.length > 0;
  return {
    kind: 'commit',
    input: {
      ...base,
      results,
      unresolvedRowKeys: unresolved,
      failedResults,
      outcome: failedRun ? { kind: 'retry', errorCode: errorCode ?? 'call_failed' } : 'done',
      usage,
      meta,
      // Только `src:`: у документов реестра ЭДО подписи нет, файл неизменен.
      ...(claimed.sourceDocumentId ? { linesSignature: read.linesSignature } : {}),
    },
    summary: {
      outcome: failedRun ? 'retry' : 'done',
      errorCode,
      lines: read.lines.length,
      sent: toClassify.length,
      services: serviceResults.length,
      reused: existing.size,
      unresolved: unresolved.length,
      calls: usage.calls,
    },
  };
}

/**
 * Чем стал документ после записи итога. `done` и `skipped` известны по исходу; неудача (`retry`)
 * становится `failed` на пятой попытке — об этом знает только БД, поэтому читается строка.
 */
async function closedStatus(
  db: Db,
  id: string,
  outcome: CommitRunInput['outcome'],
): Promise<'done' | 'failed' | 'skipped' | 'pending'> {
  if (outcome === 'done') return 'done';
  if (outcome.kind === 'skipped') return 'skipped';
  const [row] = await db
    .select({ status: updCategorizations.status })
    .from(updCategorizations)
    .where(eq(updCategorizations.id, id))
    .limit(1);
  return row?.status === 'failed' ? 'failed' : 'pending';
}

/**
 * Обрабатывает документ, захваченный `claimNext`: строки → сортировщик → запись итога под
 * арендой → SSE. Запись, не прошедшая по аренде (`false`), — не ошибка: итог не пишется, SSE
 * нет. Исключение (БД, непредвиденное) на чтении и вызовах — повтор с кодом `runner_failed`;
 * исключение самой записи пробрасывается (документ вернётся по истечении аренды как перехват).
 *
 * SSE по всем приёмкам документа — когда он закрылся (`done`, `failed`, `skipped`): у `done` и
 * `failed` выросла ревизия, у `skipped` документ перестал быть `pending` (причина ② должна
 * сняться без перезагрузки карточки).
 */
export async function processClaimed(args: {
  db: Db;
  log: FastifyBaseLogger;
  claimed: Claimed;
  classify?: ClassifyFn;
}): Promise<ProcessResult> {
  const { db, claimed } = args;
  const log = args.log.child({ docKey: claimed.docKey, categorizationId: claimed.id });
  const classify = args.classify ?? runSorting;

  let plan: RunPlan;
  try {
    plan = await planRun({ db, log, claimed, classify });
  } catch (err) {
    log.error({ err }, 'upd-categorization: сбой исполнителя до записи, документ будет повторён');
    plan = {
      kind: 'commit',
      input: {
        id: claimed.id,
        leaseToken: claimed.leaseToken,
        results: [],
        unresolvedRowKeys: [],
        outcome: { kind: 'retry', errorCode: RUNNER_FAILED },
        usage: noUsage,
        meta: null,
      },
      summary: { outcome: 'retry', errorCode: RUNNER_FAILED },
    };
  }

  if (plan.kind === 'postpone') {
    const ok = await postpone(db, { id: claimed.id, leaseToken: claimed.leaseToken });
    if (!ok) {
      log.warn('upd-categorization: аренда потеряна, отсрочка не записана');
      return 'lease_lost';
    }
    log.info('upd-categorization: ручная УПД ещё распознаётся, документ отложен');
    return 'postponed';
  }

  const committed = await commitRun(db, plan.input);
  if (!committed) {
    log.warn('upd-categorization: аренда потеряна, итог не записан');
    return 'lease_lost';
  }

  const status = await closedStatus(db, claimed.id, plan.input.outcome);
  log.info({ ...plan.summary, status, takeover: claimed.takeover }, 'upd-categorization: прогон');
  if (status === 'pending') return 'retry';
  await notifyDocumentDeliveries(db, claimed, log);
  return status;
}

// ───────────────────────────── такт воркера ─────────────────────────────

/**
 * Аренды, которые этот процесс держит сейчас. Нужны при остановке: `releaseHeldLeases`
 * возвращает их документы в `pending` без счёта попытки. Токен кладётся сразу после захвата и
 * убирается, когда обработка закончилась (как бы ни закончилась).
 */
const heldLeases = new Set<string>();

/**
 * Остановка воркера (SIGTERM): документы, которые обрабатывает этот процесс, — обратно в
 * `pending`, аренда снимается, попытка не считается (`releaseLeases`). Запись итога, которая
 * придёт после, не пройдёт: токена у документа уже нет. Возвращает число освобождённых.
 */
export async function releaseHeldLeases(db: Db): Promise<number> {
  const tokens = [...heldLeases];
  if (tokens.length === 0) return 0;
  const released = await releaseLeases(db, tokens);
  for (const token of tokens) heldLeases.delete(token);
  return released;
}

export type TickResult = {
  /** Функция включена и есть `since`; иначе такт ничего не трогал. */
  active: boolean;
  /** Поставлено в очередь новых документов. */
  enrolled: number;
  /** Закрыто как `failed` из-за истёкших аренд (мёртвый исполнитель на пятой попытке). */
  expired: number;
  /** Обработано захваченных документов. */
  processed: number;
};

/**
 * Один такт воркера (раз в 10 с). Функция выключена или `since` нет — выходит, не трогая
 * таблицы. Иначе:
 *  1. закрывает «мёртвые» аренды (`closeExpiredLeases`) и сообщает приёмкам их документов —
 *     у закрытых выросла ревизия; делает это ДО захвата, чтобы такие документы не потерялись;
 *  2. ставит в очередь новые документы с привязкой (`enrollNewDocuments`, до 100);
 *  3. берёт документы по одному (`claimNext`) и обрабатывает, пока брать нечего или не набралось
 *     `maxDocs`. Перед каждым следующим захватом настройка перечитывается: выключили функцию —
 *     оставшиеся документы такта не берутся. Документы, которые закрыл сам захват (мёртвые
 *     аренды, истёкшие между захватами), тоже оповещают приёмки (`onClosed`): тихих закрытий нет.
 *     `shouldStop` — остановка воркера: новые документы не берутся.
 * Сбой одного документа не мешает следующим; ошибка БД на захвате обрывает такт (бросается).
 *
 * Фоновая работа намеренно НЕ смотрит на общий переключатель `sorting.enabled` (он про ручные
 * «Группы (бета)»): единственный выключатель — `sorting.auto_upd_enabled` (план, раздел 3.4);
 * от него же зависит причина ② `categories_pending`.
 */
export async function runCategorizationTick(args: {
  db: Db;
  log: FastifyBaseLogger;
  classify?: ClassifyFn;
  maxDocs?: number;
  shouldStop?: () => boolean;
}): Promise<TickResult> {
  const { db, log } = args;
  const settings = await getAutoUpdSettings();
  if (!settings.enabled || !settings.since) {
    return { active: false, enrolled: 0, expired: 0, processed: 0 };
  }

  let expired = 0;
  const reportClosed = async (closed: ClosedDocument[]): Promise<void> => {
    if (closed.length === 0) return;
    expired += closed.length;
    log.warn(
      { docs: closed.map((d) => d.docKey) },
      'upd-categorization: документы закрыты как failed — исполнитель пять раз пропал',
    );
    for (const doc of closed) await notifyDocumentDeliveries(db, doc, log);
  };

  await reportClosed(await closeExpiredLeases(db));

  const enrolled = await enrollNewDocuments(db, { since: settings.since, limit: ENROLL_LIMIT });
  if (enrolled > 0) log.info({ enrolled }, 'upd-categorization: поставлены новые документы');

  const maxDocs = Math.max(1, Math.floor(args.maxDocs ?? DEFAULT_MAX_DOCS));
  let processed = 0;
  while (processed < maxDocs && !args.shouldStop?.()) {
    // Первый захват — по настройке, прочитанной в начале такта; следующие — по свежей.
    if (processed > 0) {
      const fresh = await getAutoUpdSettings();
      if (!fresh.enabled || !fresh.since) break;
    }
    const closedByClaim: ClosedDocument[] = [];
    const claimed = await claimNext(db, { onClosed: (docs) => closedByClaim.push(...docs) });
    await reportClosed(closedByClaim);
    if (!claimed) break;
    // Остановка пришла, пока шёл захват: освобождение аренд уже прошло мимо этого документа.
    if (args.shouldStop?.()) {
      await releaseLeases(db, [claimed.leaseToken]);
      break;
    }
    heldLeases.add(claimed.leaseToken);
    try {
      await processClaimed({ db, log, claimed, classify: args.classify });
    } catch (err) {
      log.error(
        { err, docKey: claimed.docKey },
        'upd-categorization: запись итога не удалась, документ вернётся по истечении аренды',
      );
    } finally {
      heldLeases.delete(claimed.leaseToken);
    }
    processed += 1;
  }
  return { active: true, enrolled, expired, processed };
}

// ───────────────────────────── обход подписей строк ─────────────────────────────

/**
 * Обход раз в минуту: документы `src:` (ручная УПД, карточка Диадока) в `done` / `failed` /
 * `skipped`, у которых набор строк с прошлого прогона изменился (правка, повторное
 * распознавание), возвращаются в очередь: `pending`, `attempts = 0`, `next_attempt_at = now()`,
 * код сбоя сброшен. Подпись — та же формула SQL, что при чтении строк (`signature.ts`); хранилище
 * пишет её при ЛЮБОМ закрытии документа `src:`, поэтому закрытый после пяти сбоев документ
 * (`failed`) обходом не поднимается, пока строки не изменятся. `skipped` включён: ручная УПД,
 * закрытая как не распознанная, получит категории, когда её распознают заново. Возвращаются
 * только документы, которые ещё привязаны к приёмке: отвязанную карточку Диадока (в архив уходит
 * лишь ручная УПД) править можно, а отправлять её строки в модель некому; после повторной
 * привязки следующий обход её вернёт. Проверки привязки при захвате нет намеренно: документ,
 * отвязанный до захвата, обрабатывается (безвредно), а пропуск оставил бы его `skipped` навсегда.
 * Функция выключена или `since` нет — ничего не трогает. Возвращает возвращённые документы
 * (приёмкам нужен `delivery_updated`, см. `runSignatureSweep`). Документы реестра ЭДО (`edo:`)
 * не затрагиваются: файл неизменен.
 */
export async function requeueChangedSourceDocs(db: Db): Promise<ClosedDocument[]> {
  const settings = await getAutoUpdSettings();
  if (!settings.enabled || !settings.since) return [];
  const rows = Array.from(
    (await db.execute(sql`
      UPDATE upd_categorizations c
         SET status = 'pending',
             attempts = 0,
             next_attempt_at = now(),
             last_error_code = NULL,
             updated_at = now()
       WHERE c.source_document_id IS NOT NULL
         AND c.status IN ('done', 'failed', 'skipped')
         AND EXISTS (
           SELECT 1 FROM delivery_edo_matches m
            WHERE m.source_document_id = c.source_document_id)
         AND c.lines_signature IS DISTINCT FROM (
           SELECT ${linesSignatureSql('i')}
             FROM source_document_items i
            WHERE i.source_document_id = c.source_document_id)
      RETURNING c.id, c.doc_key, c.export_document_id, c.source_document_id`)) as ArrayLike<{
      id: string;
      doc_key: string;
      export_document_id: string | null;
      source_document_id: string | null;
    }>,
  );
  return rows.map((r) => ({
    id: r.id,
    docKey: r.doc_key,
    exportDocumentId: r.export_document_id,
    sourceDocumentId: r.source_document_id,
  }));
}

/**
 * Задача обхода подписей для цикла воркера: возвращает документы в очередь и сообщает приёмкам
 * (`delivery_updated`): у документа снова состояние `pending` — в ② (этап Э3) появляется причина
 * `categories_pending`, портал начинает опрос. Возвращает число возвращённых документов.
 */
export async function runSignatureSweep(args: { db: Db; log: FastifyBaseLogger }): Promise<number> {
  const requeued = await requeueChangedSourceDocs(args.db);
  if (requeued.length > 0) {
    args.log.info(
      { docs: requeued.map((d) => d.docKey) },
      'upd-categorization: строки ручных УПД изменились, документы в очереди',
    );
    for (const doc of requeued) await notifyDocumentDeliveries(args.db, doc, args.log);
  }
  return requeued.length;
}

// ───────────────────────────── цикл воркера ─────────────────────────────

/**
 * Единичный полёт: пока предыдущий запуск `task` не закончился, новый не начинается. Возвращает
 * `true`, если задача прошла, `false`, если запуск пропущен. Ошибка задачи уходит вызывающему.
 */
export function singleFlight(task: () => Promise<void>): () => Promise<boolean> {
  let busy = false;
  return async () => {
    if (busy) return false;
    busy = true;
    try {
      await task();
    } finally {
      busy = false;
    }
    return true;
  };
}

export const CATEGORIZATION_TICK_MS = 10_000;
export const CATEGORIZATION_SWEEP_MS = 60_000;
/** Первый такт — через 10 с от старта: даём воркеру подняться, как у очереди чистки S3. */
export const CATEGORIZATION_FIRST_DELAY_MS = 10_000;

/**
 * Цикл воркера: такт раз в 10 с и обход подписей раз в минуту, каждый — единичным полётом
 * (пока предыдущий не кончился, новый пропускается). Ошибки — в журнал, наружу не идут. Не
 * держит процесс (`unref`). `stop()` — для остановки воркера: новые такты не запускаются, не
 * берутся новые документы, свои аренды освобождаются; возвращает число освобождённых.
 */
export function startCategorizationLoop(args: {
  db: Db;
  log: FastifyBaseLogger;
  classify?: ClassifyFn;
  tickMs?: number;
  sweepMs?: number;
  firstDelayMs?: number;
}): { stop: () => Promise<number> } {
  const { db, log } = args;
  let stopping = false;

  const tick = singleFlight(async () => {
    await runCategorizationTick({
      db,
      log,
      classify: args.classify,
      shouldStop: () => stopping,
    });
  });
  const sweep = singleFlight(async () => {
    await runSignatureSweep({ db, log });
  });
  const guarded = (name: string, run: () => Promise<boolean>) => () => {
    if (stopping) return;
    void run().catch((err) => log.error({ err }, `upd-categorization: ${name} не удался`));
  };
  const runTick = guarded('такт', tick);
  const runSweep = guarded('обход подписей', sweep);

  const timers: { first: NodeJS.Timeout; tick?: NodeJS.Timeout; sweep?: NodeJS.Timeout } = {
    first: setTimeout(() => {
      runTick();
      runSweep();
      timers.tick = setInterval(runTick, args.tickMs ?? CATEGORIZATION_TICK_MS).unref();
      timers.sweep = setInterval(runSweep, args.sweepMs ?? CATEGORIZATION_SWEEP_MS).unref();
    }, args.firstDelayMs ?? CATEGORIZATION_FIRST_DELAY_MS).unref(),
  };

  return {
    stop: async () => {
      stopping = true;
      clearTimeout(timers.first);
      if (timers.tick) clearInterval(timers.tick);
      if (timers.sweep) clearInterval(timers.sweep);
      return releaseHeldLeases(db);
    },
  };
}
