import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  updCategorizationLines,
  updCategorizations,
  type UpdCategorizationLineStatus,
  type UpdCategorizationSubcategorySkipped,
} from '../../db/schema.js';
import { categorizationScopeSql } from './scope.js';
import { currentLinesSignatureSql } from './signature.js';

/**
 * Очередь автокатегоризации УПД — операции над `upd_categorizations` и
 * `upd_categorization_lines` (миграция 0169; план «Автокатегоризация УПД», разделы 3.3, 3.4, 4).
 * Очередь — сама таблица: документ берётся с арендой (`lease_token`, `lease_until`), результат
 * записывается только под своим токеном. ВСЕ времена — часы БД (`now()`, интервалы в SQL):
 * часы воркера и API в сравнениях не участвуют.
 *
 * Функции принимают `db` параметром и не импортируют боевое подключение — тесты передают своё.
 */

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type Executor = Db | Tx;

/** Всего попыток на документ; после пятой неудачи документ — `failed`. */
export const MAX_ATTEMPTS = 5;

/** Пауза после неудачи №1…№4 (минуты). После пятой повторов нет. */
const RETRY_DELAYS_MINUTES = [1, 2, 5, 10] as const;

/** Срок аренды документа по умолчанию, минут. */
export const DEFAULT_LEASE_MINUTES = 15;

/** Пауза «ручная УПД ещё распознаётся», минут: попытка не считается. */
export const POSTPONE_MINUTES = 1;

/**
 * Через сколько минут повторить документ после неудачи с номером `attemptsAfterFailure`
 * (1-я → 1, 2-я → 2, 3-я → 5, 4-я → 10). Пятая и дальше — null: попытки кончились.
 */
export function retryDelayMinutes(attemptsAfterFailure: number): number | null {
  if (attemptsAfterFailure >= MAX_ATTEMPTS) return null;
  return RETRY_DELAYS_MINUTES[Math.max(1, attemptsAfterFailure) - 1] ?? null;
}

/** Итог строки документа — колонки `upd_categorization_lines` (кроме служебных). */
export type LineResult = {
  rowKey: string;
  status: UpdCategorizationLineStatus;
  /** `ClassificationReason` итога строки, `service` либо код сбоя у `failed`. */
  reason: string | null;
  categoryCode: string | null;
  categoryConfidence: number | null;
  subcategoryCode: string | null;
  subcategoryConfidence: number | null;
  subcategorySkipped: UpdCategorizationSubcategorySkipped | null;
  /** Оба захода сортировщика целиком (`{category, subcategory}`), для разбора «почему так». */
  steps: unknown | null;
  directoryVersion: string | null;
};

/** Документ, захваченный исполнителем. */
export type Claimed = {
  id: string;
  docKey: string;
  exportDocumentId: string | null;
  sourceDocumentId: string | null;
  leaseToken: string;
  /**
   * Сколько неудачных попыток засчитано документу. Если это перехват просроченной аренды
   * (`takeover`), счёт уже включает исчезнувшего исполнителя.
   */
  attempts: number;
  revision: number;
  linesSignature: string | null;
  /**
   * Документ перехвачен у исполнителя, чья аренда истекла (воркер упал, завис или бросил
   * исключение до записи): это засчитанная неудача, `last_error_code = 'lease_expired'`.
   * Обычный захват `pending` — false.
   */
  takeover: boolean;
};

/** Документ, закрытый как `failed` из-за истёкших аренд (см. `closeExpiredLeases`). */
export type ClosedDocument = {
  id: string;
  docKey: string;
  exportDocumentId: string | null;
  sourceDocumentId: string | null;
};

/**
 * Чем кончился прогон:
 *  - `'done'` — у всех строк есть итог;
 *  - `retry` — сбой вызова или хранилища: успешные строки сохраняются, документ повторяется
 *    по расписанию, а после пятой неудачи становится `failed`;
 *  - `skipped` — строк нет (XML не разобран или больше предела, ручная УПД не распознана или
 *    в архиве): `reason` — код причины.
 */
export type RunOutcome =
  | 'done'
  | { kind: 'retry'; errorCode: string }
  | { kind: 'skipped'; reason: string };

export type CommitRunInput = {
  id: string;
  leaseToken: string;
  /** Строки с итогом этого прогона (они перезаписывают только `failed`). */
  results: readonly LineResult[];
  /**
   * Ключи строк без итога из-за сбоя. Пишутся строками `failed` (reason = errorCode) только
   * когда попытки кончились; пока попытки есть, строки остаются без записи.
   */
  unresolvedRowKeys: readonly string[];
  /**
   * Что известно о строках без итога после ПОСЛЕДНЕГО прогона: сортировщик ответил `error`, но
   * захода успели записать (например, сбой захода 2 при назначенной категории — категория
   * сохраняется, план «два захода», раздел 4). Статус `failed`, `reason` — причина строки.
   * Используется только когда попытки кончились (документ становится `failed`): вместо голой
   * строки `failed` пишется эта запись. Пока попытки есть — не пишется: ключ остаётся без итога
   * и уходит в модель снова. Ключи, которых нет в `unresolvedRowKeys`, игнорируются.
   */
  failedResults?: readonly LineResult[];
  outcome: RunOutcome;
  /** Прибавляются к суммам документа. */
  usage: { calls: number; inputTokens: number; costUsd: number };
  /** С чем считалось; null — прогон модель не вызывал, поля документа не меняются. */
  meta: {
    directoryVersion: string | null;
    decisionModel: string | null;
    thresholds: unknown;
  } | null;
  /**
   * Подпись набора строк (только `src:`). Не передана, а документ `src:` закрывается (`done`,
   * `failed`, `skipped`) — хранилище записывает ТЕКУЩУЮ подпись само (`currentLinesSignatureSql`):
   * без подписи обход подписей возвращал бы закрытый документ в очередь с `attempts = 0` каждую
   * минуту. У документа реестра (`edo:`) поле не пишется никогда. Пока документ не закрыт
   * (`pending` после неудачи), не передана — не меняется.
   */
  linesSignature?: string | null;
};

/** Строк в одном INSERT результатов: 250 × 12 параметров — далеко от предела протокола. */
const LINES_CHUNK = 250;

const asRows = <T>(result: unknown): T[] => Array.from(result as ArrayLike<T>);

/**
 * Обход: ставит в очередь документы с новой привязкой к приёмке, которых там ещё нет
 * (правило `categorizationScopeSql`). Строка — `pending`, `next_attempt_at = now()`.
 * Возвращает, сколько документов поставлено. Повторный и параллельный вызовы безопасны:
 * `doc_key` уникален, конфликт — молча пропуск.
 */
export async function enrollNewDocuments(
  db: Executor,
  opts: { since: string; limit?: number },
): Promise<number> {
  const limit = Math.max(1, Math.floor(opts.limit ?? 100));
  const rows = await db.execute(sql`
    INSERT INTO upd_categorizations (doc_key, export_document_id, source_document_id)
    SELECT s.doc_key, s.export_document_id, s.source_document_id
      FROM (${categorizationScopeSql(opts.since)}) s
     WHERE NOT EXISTS (SELECT 1 FROM upd_categorizations c WHERE c.doc_key = s.doc_key)
     LIMIT ${limit}
    ON CONFLICT (doc_key) DO NOTHING
    RETURNING id`);
  return asRows(rows).length;
}

/**
 * Закрывает «мёртвые» документы: `running` с истёкшей арендой, у которых перехват стал бы
 * пятой неудачей (`attempts + 1 >= MAX_ATTEMPTS`). Документ с исполнителем, который пять раз
 * подряд исчез (падение, нехватка памяти, зависание, исключение до записи), иначе брался бы
 * заново каждые 15 минут вечно, а ② оставалась бы закрыта причиной `categories_pending`.
 * Становится: `failed`, `last_error_code = 'lease_expired'`, `attempts = MAX_ATTEMPTS`,
 * `revision + 1`, `finished_at = now()`, аренда снята. Строк с итогом не пишет: у исчезнувшего
 * исполнителя их нет, документ не читался. Соглашение для читателей (портал, снимок ②,
 * этапы Э2 и Э3): у документа в `failed` строка документа без записи в
 * `upd_categorization_lines` считается `failed`. У документа `src:` пишется текущая подпись
 * строк (`lines_signature`): иначе обход подписей поднял бы закрытый документ обратно в очередь
 * в обход предела попыток. Возвращает закрытые документы: такт воркера публикует по ним SSE
 * (`claimNext` сообщает о закрытых через `onClosed`).
 * `claimNext` вызывает её сам первым шагом, так что забыть вызов нельзя; такт может вызвать
 * её раньше ради списка закрытых. Освобождение при остановке (`releaseLeases`) сюда не
 * относится: оно возвращает документ в `pending` без счёта.
 */
export async function closeExpiredLeases(db: Executor): Promise<ClosedDocument[]> {
  const rows = asRows<{
    id: string;
    doc_key: string;
    export_document_id: string | null;
    source_document_id: string | null;
  }>(
    await db.execute(sql`
      UPDATE upd_categorizations c
         SET status = 'failed',
             last_error_code = 'lease_expired',
             attempts = ${MAX_ATTEMPTS},
             revision = c.revision + 1,
             finished_at = now(),
             lease_token = NULL,
             lease_until = NULL,
             lines_signature = CASE
               WHEN c.source_document_id IS NOT NULL
                 THEN ${currentLinesSignatureSql(sql`c.source_document_id`)}
               ELSE c.lines_signature END,
             updated_at = now()
       WHERE c.id IN (
         SELECT id FROM upd_categorizations
          WHERE status = 'running' AND lease_until < now() AND attempts + 1 >= ${MAX_ATTEMPTS}
            FOR UPDATE SKIP LOCKED)
      RETURNING c.id, c.doc_key, c.export_document_id, c.source_document_id`),
  );
  return rows.map((r) => ({
    id: r.id,
    docKey: r.doc_key,
    exportDocumentId: r.export_document_id,
    sourceDocumentId: r.source_document_id,
  }));
}

/**
 * Захват одного документа: `pending`, которому пора (`next_attempt_at <= now()`), либо
 * `running` с истёкшей арендой (исполнитель пропал). Выбор — `FOR UPDATE SKIP LOCKED`: два
 * исполнителя одного документа не получат. Выдаётся новый `lease_token`; запись результата
 * прежнего исполнителя после перехвата не пройдёт. null — брать нечего.
 *
 * Перехват просроченной аренды засчитывается неудачей: `attempts + 1`,
 * `last_error_code = 'lease_expired'`, в ответе `takeover = true`. Обычный захват `pending`
 * ни счёт, ни код не меняет. Документ, у которого перехват был бы пятой неудачей, не
 * перехватывается: перед захватом такие закрываются (`closeExpiredLeases`).
 */
export async function claimNext(
  db: Executor,
  opts: {
    leaseMinutes?: number;
    /**
     * Вызывается со списком документов, закрытых как `failed` перед захватом (мёртвые аренды),
     * если он не пуст: у них выросла ревизия, вызывающий должен оповестить приёмки.
     */
    onClosed?: (closed: ClosedDocument[]) => void;
  } = {},
): Promise<Claimed | null> {
  const closed = await closeExpiredLeases(db);
  if (closed.length > 0) opts.onClosed?.(closed);
  const leaseMinutes = Math.max(1, Math.floor(opts.leaseMinutes ?? DEFAULT_LEASE_MINUTES));
  const rows = asRows<{
    id: string;
    doc_key: string;
    export_document_id: string | null;
    source_document_id: string | null;
    lease_token: string;
    attempts: number;
    revision: number;
    lines_signature: string | null;
    takeover: boolean;
  }>(
    await db.execute(sql`
      WITH picked AS (
        SELECT id, (status = 'running') AS takeover
          FROM upd_categorizations
         WHERE (status = 'pending' AND next_attempt_at <= now())
            OR (status = 'running' AND lease_until < now() AND attempts + 1 < ${MAX_ATTEMPTS})
         ORDER BY next_attempt_at
         LIMIT 1
           FOR UPDATE SKIP LOCKED)
      UPDATE upd_categorizations c
         SET status = 'running',
             lease_token = gen_random_uuid(),
             lease_until = now() + make_interval(mins => ${leaseMinutes}),
             attempts = c.attempts + CASE WHEN p.takeover THEN 1 ELSE 0 END,
             last_error_code = CASE WHEN p.takeover THEN 'lease_expired' ELSE c.last_error_code END,
             updated_at = now()
        FROM picked p
       WHERE c.id = p.id
      RETURNING c.id, c.doc_key, c.export_document_id, c.source_document_id, c.lease_token,
                c.attempts, c.revision, c.lines_signature, p.takeover`),
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    docKey: row.doc_key,
    exportDocumentId: row.export_document_id,
    sourceDocumentId: row.source_document_id,
    leaseToken: row.lease_token,
    attempts: row.attempts,
    revision: row.revision,
    linesSignature: row.lines_signature,
    takeover: row.takeover,
  };
}

/** Ключи строк документа, у которых уже есть итог не `failed`: их повторно в модель не шлют. */
export async function existingResultKeys(
  db: Executor,
  categorizationId: string,
): Promise<Set<string>> {
  const rows = await db
    .select({ rowKey: updCategorizationLines.rowKey })
    .from(updCategorizationLines)
    .where(
      and(
        eq(updCategorizationLines.categorizationId, categorizationId),
        sql`${updCategorizationLines.status} <> 'failed'`,
      ),
    );
  return new Set(rows.map((r) => r.rowKey));
}

const num = (v: number | null): string | null => (v === null ? null : String(v));

/**
 * Одна запись на ключ строки. Один INSERT … ON CONFLICT DO UPDATE с одним ключом дважды падает
 * («cannot affect row a second time»), транзакция откатывается, документ остаётся `running`.
 * Повтор ключа среди итогов — не ошибка вызывающего (одинаковые строки документа дают один
 * ключ): остаётся первый итог, а `failed` уступает не-`failed`. Порядок первого появления
 * сохраняется.
 */
function collapseByRowKey(lines: readonly LineResult[]): LineResult[] {
  const byKey = new Map<string, LineResult>();
  for (const line of lines) {
    const seen = byKey.get(line.rowKey);
    if (!seen || (seen.status === 'failed' && line.status !== 'failed'))
      byKey.set(line.rowKey, line);
  }
  return [...byKey.values()];
}

/**
 * Запись итогов строк. Итог перезаписывает только строку `failed` (`setWhere`): готовая
 * категория не меняется ни повторным прогоном, ни параллельным исполнителем.
 */
async function upsertLines(
  tx: Executor,
  categorizationId: string,
  input: readonly LineResult[],
  revision: number,
): Promise<void> {
  const lines = collapseByRowKey(input);
  for (let i = 0; i < lines.length; i += LINES_CHUNK) {
    const chunk = lines.slice(i, i + LINES_CHUNK);
    await tx
      .insert(updCategorizationLines)
      .values(
        chunk.map((r) => ({
          categorizationId,
          rowKey: r.rowKey,
          status: r.status,
          reason: r.reason,
          categoryCode: r.categoryCode,
          categoryConfidence: num(r.categoryConfidence),
          subcategoryCode: r.subcategoryCode,
          subcategoryConfidence: num(r.subcategoryConfidence),
          subcategorySkipped: r.subcategorySkipped,
          steps: r.steps,
          directoryVersion: r.directoryVersion,
          revision,
        })),
      )
      .onConflictDoUpdate({
        target: [updCategorizationLines.categorizationId, updCategorizationLines.rowKey],
        set: {
          status: sql`excluded.status`,
          reason: sql`excluded.reason`,
          categoryCode: sql`excluded.category_code`,
          categoryConfidence: sql`excluded.category_confidence`,
          subcategoryCode: sql`excluded.subcategory_code`,
          subcategoryConfidence: sql`excluded.subcategory_confidence`,
          subcategorySkipped: sql`excluded.subcategory_skipped`,
          steps: sql`excluded.steps`,
          directoryVersion: sql`excluded.directory_version`,
          revision: sql`excluded.revision`,
        },
        setWhere: sql`${updCategorizationLines.status} = 'failed'`,
      });
  }
}

/** Строка без итога после исчерпанных попыток: статус `failed`, причина — код сбоя. */
function failedLine(rowKey: string, errorCode: string): LineResult {
  return {
    rowKey,
    status: 'failed',
    reason: errorCode,
    categoryCode: null,
    categoryConfidence: null,
    subcategoryCode: null,
    subcategoryConfidence: null,
    subcategorySkipped: null,
    steps: null,
    directoryVersion: null,
  };
}

/**
 * Запись итога прогона — ОДНА транзакция под условием «документ мой»: `id`, `lease_token`
 * и `status = 'running'`. Аренду перехватили (токен другой) или документ уже закрыт — ничего
 * не записано, возвращается false. Иначе true.
 *
 * Что пишется по `outcome`:
 *  - `done` — итоги строк; `status = done`, `revision + 1`, `finished_at = now()`,
 *    `attempts = 0` (прогон закончился без сбоя; следующий сбой после правки строк начнёт счёт
 *    заново), `last_error_code = null`. Только когда у ВСЕХ строк есть итог: `failed` среди
 *    `results` или непустой `unresolvedRowKeys` — ошибка вызывающего, `Error` до записи;
 *  - `retry` — итоги успешных строк; `attempts + 1`. Попытки есть (меньше 5) — `pending` и
 *    `next_attempt_at = now() + 1 / 2 / 5 / 10 мин`; пятая неудача — `failed`, строки
 *    `unresolvedRowKeys` пишутся `failed` (`failedResults` — с известной категорией и шагами,
 *    иначе reason = errorCode), `revision + 1`, `finished_at`;
 *  - `skipped` — `status = skipped`, `last_error_code = reason`, `finished_at = now()`,
 *    `attempts = 0`; `revision` НЕ растёт: итогов строк нет, ② отличит документ по состоянию
 *    `skipped`. `linesSignature` записывается и здесь: обход подписей (src:) вернёт
 *    документ в очередь, когда строки появятся или изменятся;
 * Во всех случаях аренда снимается, `calls` / `input_tokens` / `cost_usd` прибавляются к
 * суммам документа, а `meta` и `linesSignature` (если переданы) записываются; у закрытого
 * документа `src:` без переданной подписи — текущая, посчитанная в SQL (см. `linesSignature`).
 * `revision` строки — ревизия документа, которую даст этот прогон (`revision + 1`).
 */
export async function commitRun(db: Db, input: CommitRunInput): Promise<boolean> {
  if (
    input.outcome === 'done' &&
    (input.unresolvedRowKeys.length > 0 || input.results.some((r) => r.status === 'failed'))
  ) {
    throw new Error(
      'commitRun: «done» нельзя записать со строками без итога или со статусом failed — ' +
        'документ не должен закрываться готовым при незавершённых строках',
    );
  }
  return db.transaction(async (tx) => {
    const [doc] = await tx
      .select({
        attempts: updCategorizations.attempts,
        revision: updCategorizations.revision,
        sourceDocumentId: updCategorizations.sourceDocumentId,
      })
      .from(updCategorizations)
      .where(
        and(
          eq(updCategorizations.id, input.id),
          eq(updCategorizations.leaseToken, input.leaseToken),
          eq(updCategorizations.status, 'running'),
        ),
      )
      .for('update');
    if (!doc) return false;

    const nextRevision = doc.revision + 1;
    const outcome = input.outcome;
    // Неудача, после которой документ закрывается (`failed`): код сбоя пишется в строки без итога.
    let giveUpWith: string | null = null;
    let retryInMinutes: number | null = null;
    let status: 'pending' | 'done' | 'failed' | 'skipped' = 'done';
    // Прогон без сбоя (`done`, `skipped`) обнуляет счёт; сбой его наращивает.
    let attempts = 0;
    let errorCode: string | null = null;

    if (outcome !== 'done' && outcome.kind === 'retry') {
      attempts = doc.attempts + 1;
      errorCode = outcome.errorCode;
      retryInMinutes = retryDelayMinutes(attempts);
      if (retryInMinutes === null) {
        status = 'failed';
        giveUpWith = outcome.errorCode;
      } else {
        status = 'pending';
      }
    } else if (outcome !== 'done') {
      status = 'skipped';
      errorCode = outcome.reason;
    }

    await upsertLines(tx, input.id, input.results, nextRevision);
    if (giveUpWith !== null) {
      const resolved = new Set(input.results.map((r) => r.rowKey));
      const unresolved = [...new Set(input.unresolvedRowKeys)].filter((k) => !resolved.has(k));
      const known = new Map((input.failedResults ?? []).map((r) => [r.rowKey, r]));
      await upsertLines(
        tx,
        input.id,
        unresolved.map((rowKey) => {
          const partial = known.get(rowKey);
          // Известное с последней попытки сохраняется (категория при сбое захода 2); статус —
          // всегда `failed`, по нему строку повторят вместе с документом.
          return partial
            ? { ...partial, status: 'failed' as const }
            : failedLine(rowKey, giveUpWith);
        }),
        nextRevision,
      );
    }

    await tx
      .update(updCategorizations)
      .set({
        status,
        // Ревизия растёт, когда итоги строк стали видны окончательно: `done` и `failed`.
        ...(status === 'done' || status === 'failed' ? { revision: nextRevision } : {}),
        attempts,
        ...(retryInMinutes !== null
          ? { nextAttemptAt: sql`now() + make_interval(mins => ${retryInMinutes})` }
          : {}),
        leaseToken: null,
        leaseUntil: null,
        lastErrorCode: errorCode,
        ...(status !== 'pending' ? { finishedAt: sql`now()` } : {}),
        calls: sql`${updCategorizations.calls} + ${input.usage.calls}`,
        inputTokens: sql`${updCategorizations.inputTokens} + ${input.usage.inputTokens}`,
        costUsd: sql`${updCategorizations.costUsd} + ${input.usage.costUsd}`,
        ...(input.meta
          ? {
              directoryVersion: input.meta.directoryVersion,
              decisionModel: input.meta.decisionModel,
              thresholds: input.meta.thresholds ?? null,
            }
          : {}),
        ...(input.linesSignature !== undefined
          ? { linesSignature: input.linesSignature }
          : status !== 'pending' && doc.sourceDocumentId
            ? {
                // Закрытие без подписи от вызывающего: пишем текущую, чтобы обход подписей не
                // считал закрытый документ изменённым.
                linesSignature: currentLinesSignatureSql(sql`${doc.sourceDocumentId}::uuid`),
              }
            : {}),
        updatedAt: sql`now()`,
      })
      .where(eq(updCategorizations.id, input.id));
    return true;
  });
}

/**
 * Ручная УПД ещё распознаётся (`queued` / `processing`): документ обратно в `pending`,
 * `next_attempt_at = now() + 1 мин`, попытка НЕ считается, аренда снимается. Под токеном
 * исполнителя: false — документ уже не его.
 */
export async function postpone(
  db: Executor,
  opts: { id: string; leaseToken: string },
): Promise<boolean> {
  const rows = await db
    .update(updCategorizations)
    .set({
      status: 'pending',
      nextAttemptAt: sql`now() + make_interval(mins => ${POSTPONE_MINUTES})`,
      leaseToken: null,
      leaseUntil: null,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(updCategorizations.id, opts.id),
        eq(updCategorizations.leaseToken, opts.leaseToken),
        eq(updCategorizations.status, 'running'),
      ),
    )
    .returning({ id: updCategorizations.id });
  return rows.length > 0;
}

/**
 * Остановка воркера (SIGTERM): свои `running` — обратно в `pending` без счёта попытки,
 * аренда снимается, `next_attempt_at = now()`. Возвращает, сколько документов освобождено.
 */
export async function releaseLeases(db: Executor, leaseTokens: readonly string[]): Promise<number> {
  if (leaseTokens.length === 0) return 0;
  const rows = await db
    .update(updCategorizations)
    .set({
      status: 'pending',
      nextAttemptAt: sql`now()`,
      leaseToken: null,
      leaseUntil: null,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(updCategorizations.status, 'running'),
        inArray(updCategorizations.leaseToken, [...leaseTokens]),
      ),
    )
    .returning({ id: updCategorizations.id });
  return rows.length;
}

/** Что осталось у документа после `retryFailed` (поля, которые портал отдаёт в ответе). */
export type RetriedDocument = {
  finishedAt: Date | null;
  directoryVersion: string | null;
};

/**
 * «Повторить» (admin, портал): документ в `failed` — снова в очередь. ОДИН условный UPDATE
 * `WHERE doc_key = … AND status = 'failed'`: `pending`, `attempts = 0`, `next_attempt_at = now()`
 * (часы БД), аренда снята. Два одновременных нажатия — одно победит (вернёт документ), второе
 * увидит уже не `failed` и получит null.
 *
 * `revision` НЕ трогается: она растёт, когда итоги строк записаны (`commitRun`), а не когда
 * документ вернули в очередь. Строки `upd_categorization_lines` не удаляются: исполнитель сам
 * досылает в модель только строки `failed` и строки без записи (`existingResultKeys` пропускает
 * лишь итоги не `failed`), а готовые категории остаются. `finished_at` и `last_error_code`
 * прошлого прогона не сбрасываются — их перезапишет следующая запись итога.
 * null — документа нет или он не `failed`.
 */
export async function retryFailed(db: Executor, docKey: string): Promise<RetriedDocument | null> {
  const [row] = await db
    .update(updCategorizations)
    .set({
      status: 'pending',
      attempts: 0,
      nextAttemptAt: sql`now()`,
      leaseToken: null,
      leaseUntil: null,
      updatedAt: sql`now()`,
    })
    .where(and(eq(updCategorizations.docKey, docKey), eq(updCategorizations.status, 'failed')))
    .returning({
      finishedAt: updCategorizations.finishedAt,
      directoryVersion: updCategorizations.directoryVersion,
    });
  return row ?? null;
}
