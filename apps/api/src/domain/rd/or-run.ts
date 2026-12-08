/**
 * Сценарий извлечения полей документа вызовом OpenRouter по тексту OCR из RD (окно RD,
 * `POST /api/v1/admin/rd/runs/:id/extract`, только admin). Документ, позиции и статусы не
 * трогаются: пишутся только попытка (`rd_or_extractions`) и журнал вызовов (`llm_calls`).
 *
 * Порядок:
 *  1. Ворота БЕЗ попытки (бросают `RdExtractError`, строки попытки нет, модель не вызывалась):
 *     прогона нет → 404; OCR готов не у всех файлов или результат не разобрался → 409
 *     `ocr_not_ready`; вердикт (вид без промта / > 5 листов) → 422; ключа OpenRouter нет → 503
 *     `creds_missing`; ограничитель занят → `LimiterBusyError` (маршрут: 503 `limiter_busy`).
 *     Число листов — по составу прогона ДО рендера.
 *  2. Захват попытки в короткой транзакции: брошенная (аренда истекла) закрывается
 *     `lease_expired`, живая — 409 `extraction_in_progress`; новая — `running` с арендой.
 *     Гонку решает частичный уникальный индекс `rd_or_extractions_open_run_uq` (тоже 409).
 *  3. Ожидание слота ограничителя, байты файлов состава (по одному: прочитал → отрисовал →
 *     отпустил; сверка размера и sha256), рендер листов, текст OCR по сквозным номерам листов,
 *     один вызов модели (до двух попыток внутри ядра `or-call.ts`), запись `llm_calls` на каждую
 *     попытку. От захвата до закрытия аренда продлевается сердцебиением (раз в минуту): аренда
 *     означает «процесс жив», а не «уложились в N минут». Не продлилась (попытку закрыла другая) —
 *     работа прерывается общим `AbortController` (ожидание слота, чтение S3, вызов модели).
 *  4. Закрытие попытки условным UPDATE (`WHERE phase = 'running'`): результат или `error_code`.
 *     Ошибка извлечения — это ИТОГ попытки, а не ошибка запроса: ответ 200 с закрытой
 *     попыткой. Неожиданный сбой после захвата (в том числе при самом закрытии) — тоже итог
 *     `internal_error` плюс `describeUnexpected` и `reportUnexpected('extract', …)`. Если закрыть не удалось (0 строк: попытку уже закрыла другая по истёкшей
 *     аренде), отдаётся её актуальное состояние — как оно записано в БД.
 *
 * HTTP-вызовы (S3, OpenRouter) идут ВНЕ транзакций БД. Ключ OpenRouter, текст OCR и ответ
 * модели в логи и сообщения ошибок не попадают.
 */
import { and, eq, lt, ne, sql } from 'drizzle-orm';
import type { RdExtractionVerdict, RdOrErrorCode, RdOrExtraction } from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import { llmCalls, rdExtractionRequests, rdOcrRequests, rdOrExtractions } from '../../db/schema.js';
import { resolvePrompt, type ActivePrompt } from '../prompts/registry.js';
import { getRdOrModel } from '../settings/app-settings.js';
import { RdError, sanitizeRdText } from './errors.js';
import { RdFileBytesError, readRdFileBytes, type RdFileRef } from './file-bytes.js';
import { listExtractionsForRun } from './extractions-dto.js';
import { isRdRunOcrReady, type RdOcrNotReadyReason } from './ocr-ready.js';
import { loadRdOpenRouterCreds, type RdOpenRouterCreds } from './or-creds.js';
import {
  buildRdExtractionPrompt,
  buildRdOcrBlock,
  newRdOcrTag,
  renderRdPages,
  runRdOrExtraction,
  type RdOcrPageText,
  type RdOrAttemptLog,
  type RdVisionPage,
} from './or-extract.js';
import { reserveRdOrSlot } from './or-limiter.js';
import { loadRdDocKind, rdExtractionVerdict } from './or-verdict.js';
import { parseOcrResult } from './parse.js';
import { describeUnexpected, jsonSafe, markReported, reportUnexpected } from './runs-util.js';

export { LimiterBusyError } from './or-limiter.js';

/**
 * Аренда попытки, с. Это НЕ «срок, за который вызов обязан уложиться» (чтение S3 до 3 × 60 с на
 * файл, рендер до 75 с на PDF, модель до 240 с — вместе заметно больше любых N минут), а «процесс
 * жив»: пока попытка идёт, сердцебиение продлевает её раз в `RD_OR_LEASE_HEARTBEAT_MS` до
 * `now() + аренда` — от захвата до закрытия, включая ожидание слота ограничителя. Аренда живёт
 * дольше двух пропущенных ударов (180 с против 60 с): единичный сбой БД её не обрывает. Брошенная
 * рестартом API попытка освобождается за ≤ 180 с (окно покажет «оборвана», повтор — кнопкой).
 * Бюджет самой модели (240 с) этим не урезается.
 */
export const RD_OR_LEASE_SEC = 3 * 60;
/** Как часто сердцебиение продлевает аренду живой попытки, мс. */
export const RD_OR_LEASE_HEARTBEAT_MS = 60_000;

/**
 * Срок и такт аренды. Объект изменяемый ТОЛЬКО ради тестов (сжать до сотен миллисекунд); в боевом
 * процессе значения не меняются (как `rdRunTuning`).
 */
export const rdOrTuning = {
  leaseSec: RD_OR_LEASE_SEC,
  heartbeatMs: RD_OR_LEASE_HEARTBEAT_MS,
};
if (process.env.NODE_ENV === 'production') Object.freeze(rdOrTuning);

// ── Ошибки ворот ──

export type RdExtractErrorStatus = 404 | 409 | 422 | 503;

/** Отказ ДО попытки (или 409 при захвате): ответ `{ error: code, message, details? }`. */
export class RdExtractError extends Error {
  constructor(
    readonly code: string,
    readonly status: RdExtractErrorStatus,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'RdExtractError';
  }
}

// ── Метка листов попытки (`rd_or_extractions.pages`) ──

/** Состояние текста OCR листа в блоке промта. */
export type RdOrPageOcr = 'recognized' | 'blank' | 'missing';

/**
 * Что записывается в `rd_or_extractions.pages` (jsonb) — без картинок. Форму читает окно
 * (вкладка «Служебное»); незнакомые поля оно пропускает.
 */
export type RdOrAttemptPages = {
  v: 1;
  /** Файлы состава по порядку: сколько листов ждали по составу, сколько отрисовано, сколько в OCR. */
  files: Array<{
    fileIndex: number;
    name: string;
    mime: string;
    derived: boolean;
    /** Листов в файле по составу (`page_count`). */
    composedPages: number;
    /** Листов отрисовано; null — до рендера не дошли. */
    renderedPages: number | null;
    /** Листов в результате OCR RD; null — результат файла не читался. */
    ocrPages: number | null;
  }>;
  /** Листы, ушедшие в модель, по сквозному номеру (как `<<<OCR_PAGE n` и картинка n). */
  pages: Array<{
    no: number;
    fileIndex: number;
    pageInFile: number;
    width: number | null;
    height: number | null;
    /** Размер PNG листа до подгонки, байты. */
    bytes: number;
    dpi: number | null;
    ocr: RdOrPageOcr;
    /** Почему текста нет (`ocr: 'missing'`): причина RD, `not_in_result`, `empty_text`. */
    ocrReason: string | null;
  }>;
  /** Размер тела запроса к модели после подгонки, байты; null — запрос не собирался. */
  bodyBytes: number | null;
  /** Ступень сжатия картинок (JPEG); null — тело влезло как есть. */
  payloadFit: { quality: number; scale: number } | null;
  /** Файлы, у которых число листов OCR не совпало с отрисованными. */
  ocrMismatch: Array<{ fileIndex: number; rendered: number; ocr: number }>;
  /** Попытки модели (каждая — строка `llm_calls`). */
  attempts: Array<{
    attemptNo: number;
    llmCallId: string | null;
    latencyMs: number;
    httpStatus: number | null;
    finishReason: string | null;
    promptTokens: number | null;
    completionTokens: number | null;
    reasoningTokens: number | null;
    costUsd: number | null;
    errorCode: string | null;
  }>;
};

// ── Файлы состава ──

type RunFile = RdFileRef & { page_count: number };

function runFilesOf(raw: unknown): RunFile[] {
  const list = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
  return list
    .map((f) => ({
      file_index: Number(f.file_index),
      name: String(f.name ?? ''),
      mime: String(f.mime ?? ''),
      size: Number(f.size),
      sha256: String(f.sha256 ?? ''),
      s3_key: typeof f.s3_key === 'string' ? f.s3_key : null,
      derived: f.derived === true,
      page_count:
        typeof f.page_count === 'number' && Number.isFinite(f.page_count) && f.page_count >= 0
          ? f.page_count
          : 1,
    }))
    .sort((a, b) => a.file_index - b.file_index);
}

// ── Текст OCR ──

/** Лист результата OCR в том виде, который нужен блоку промта. */
type OcrPage = { status: string; markdown: string | null; blank: boolean; reason: string | null };
type OcrFileTexts = { pages: Map<number, OcrPage> };

const NOT_READY_LABEL: Record<RdOcrNotReadyReason, string> = {
  no_request: 'заявка в RD не создана',
  not_finished: 'RD ещё обрабатывает файл',
  not_completed: 'RD не вернул результат',
  no_result: 'результат не сохранён',
  parse_failed: 'результат не разобран',
};

/**
 * Единственное место, где извлечение обращается к разбору результата RD (`parse.ts`).
 * Бросает `RdError` (не JSON, другая схема, неверные листы) — вызывающий ловит.
 */
function readOcrTexts(raw: string): OcrFileTexts {
  const r = parseOcrResult(raw);
  return {
    pages: new Map(
      r.pages.map((p) => [
        p.pageIndex,
        { status: p.status, markdown: p.markdown, blank: p.blank, reason: p.reason },
      ]),
    ),
  };
}

/** Статус листа для блока промта. `blank: true` и пустой текст — разные вещи (см. план §4.1). */
function pageOcrStatus(p: OcrPage | undefined): { status: RdOrPageOcr; reason: string | null } {
  if (!p) return { status: 'missing', reason: 'not_in_result' };
  if (p.status !== 'recognized') return { status: 'missing', reason: p.reason ?? p.status };
  if (p.blank) return { status: 'blank', reason: null };
  if ((p.markdown ?? '').trim()) return { status: 'recognized', reason: null };
  return { status: 'missing', reason: 'empty_text' };
}

/**
 * Листы для блока OCR по сквозному номеру: номер листа внутри файла плюс листы предыдущих
 * файлов — это порядковый номер отрисованного листа (картинки идут в том же порядке).
 * Сопоставление с OCR — по `page_index = номер листа в файле − 1`; недостающее — `missing`.
 */
function mapOcrPages(
  files: RunFile[],
  rendered: RdVisionPage[],
  ocrByFile: Map<number, OcrFileTexts>,
): {
  texts: RdOcrPageText[];
  pages: RdOrAttemptPages['pages'];
  mismatch: RdOrAttemptPages['ocrMismatch'];
} {
  const texts: RdOcrPageText[] = [];
  const pages: RdOrAttemptPages['pages'] = [];
  rendered.forEach((p, k) => {
    const file = files[p.fileNo - 1]!;
    const ocr = ocrByFile.get(file.file_index)?.pages.get(p.pageInFile - 1);
    const { status, reason } = pageOcrStatus(ocr);
    const no = k + 1;
    texts.push({ pageNo: no, status, markdown: status === 'recognized' ? ocr!.markdown : null });
    pages.push({
      no,
      fileIndex: file.file_index,
      pageInFile: p.pageInFile,
      width: p.width,
      height: p.height,
      bytes: p.buffer.length,
      dpi: p.dpi,
      ocr: status,
      ocrReason: reason,
    });
  });
  const mismatch: RdOrAttemptPages['ocrMismatch'] = [];
  files.forEach((f, i) => {
    const renderedCount = rendered.filter((p) => p.fileNo === i + 1).length;
    const ocrCount = ocrByFile.get(f.file_index)?.pages.size ?? 0;
    if (renderedCount !== ocrCount) {
      mismatch.push({ fileIndex: f.file_index, rendered: renderedCount, ocr: ocrCount });
    }
  });
  return { texts, pages, mismatch };
}

// ── Захват попытки ──

const isUniqueViolation = (err: unknown): boolean => {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  return e?.code === '23505' || e?.cause?.code === '23505';
};

const isForeignKeyViolation = (err: unknown): boolean => {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  return e?.code === '23503' || e?.cause?.code === '23503';
};

const inProgress = () =>
  new RdExtractError(
    'extraction_in_progress',
    409,
    'Извлечение по этому прогону уже идёт — дождитесь результата',
  );

const alreadyAttempted = () =>
  new RdExtractError(
    'extraction_already_attempted',
    409,
    'По этому прогону извлечение уже запускалось — новая попытка только кнопкой «Извлечь заново»',
  );

const runGone = () => new RdExtractError('run_not_found', 404, 'Прогон удалён во время извлечения');

const LEASE_EXPIRED_MESSAGE =
  'Попытка брошена: аренда истекла — сервер перезапускался или вызов оборвался. Результата нет.';

/** Любая попытка по прогону (авто-запуск окна «ровно один раз»: сервер отказывает, если она есть). */
async function hasAnyAttempt(db: Pick<Db, 'select'>, runId: string): Promise<boolean> {
  const [any] = await db
    .select({ id: rdOrExtractions.id })
    .from(rdOrExtractions)
    .where(eq(rdOrExtractions.runId, runId))
    .limit(1);
  return Boolean(any);
}

async function captureAttempt(
  db: Db,
  p: {
    runId: string;
    model: string;
    promptId: string;
    promptDocKind: string;
    userId: string | null;
    /** Авто-запуск окна: при любой уже существующей попытке — 409 `extraction_already_attempted`. */
    auto: boolean;
  },
): Promise<{ id: string; attemptNo: number }> {
  try {
    return await db.transaction(async (tx) => {
      // Авто-запуск не создаёт вторую попытку: проверка в той же транзакции, до чистки брошенной.
      if (p.auto && (await hasAnyAttempt(tx, p.runId))) throw alreadyAttempted();
      // Брошенная попытка (аренда истекла по часам БД) закрывается, а не мешает.
      await tx
        .update(rdOrExtractions)
        .set({
          phase: 'finished',
          finishedAt: sql`now()`,
          leaseUntil: null,
          errorCode: 'lease_expired',
          errorMessage: LEASE_EXPIRED_MESSAGE,
        })
        .where(
          and(
            eq(rdOrExtractions.runId, p.runId),
            eq(rdOrExtractions.phase, 'running'),
            lt(rdOrExtractions.leaseUntil, sql`now()`),
          ),
        );
      const [open] = await tx
        .select({ id: rdOrExtractions.id })
        .from(rdOrExtractions)
        .where(and(eq(rdOrExtractions.runId, p.runId), ne(rdOrExtractions.phase, 'finished')))
        .limit(1);
      if (open) throw inProgress();
      const [last] = await tx
        .select({ maxNo: sql<number | null>`max(${rdOrExtractions.attemptNo})` })
        .from(rdOrExtractions)
        .where(eq(rdOrExtractions.runId, p.runId));
      const attemptNo = (last?.maxNo ?? 0) + 1;
      const [row] = await tx
        .insert(rdOrExtractions)
        .values({
          runId: p.runId,
          attemptNo,
          phase: 'running',
          leaseUntil: sql`now() + ${rdOrTuning.leaseSec}::int * interval '1 second'`,
          model: p.model,
          promptId: p.promptId,
          promptDocKind: p.promptDocKind,
          createdBy: p.userId,
        })
        .returning({ id: rdOrExtractions.id });
      return { id: row!.id, attemptNo };
    });
  } catch (err) {
    // Две попытки одновременно: проигравшую остановил частичный уникальный индекс.
    if (isUniqueViolation(err)) throw inProgress();
    // Прогон удалён между воротами и захватом (внешний ключ): отдаём 404, а не 500.
    if (isForeignKeyViolation(err)) throw runGone();
    throw err;
  }
}

/**
 * Продлить аренду живой попытки до `now() + аренда` (часы БД). Условие — только `id` и
 * `phase = 'running'`: аренду, истёкшую, но никем не закрытую, продлеваем (процесс-то жив);
 * `false` — попытку уже закрыли (другая по истёкшей аренде) или прогон удалён.
 */
async function extendLease(db: Db, attemptId: string): Promise<boolean> {
  const rows = await db
    .update(rdOrExtractions)
    .set({ leaseUntil: sql`now() + ${rdOrTuning.leaseSec}::int * interval '1 second'` })
    .where(and(eq(rdOrExtractions.id, attemptId), eq(rdOrExtractions.phase, 'running')))
    .returning({ id: rdOrExtractions.id });
  return rows.length > 0;
}

/**
 * Сердцебиение: раз в `heartbeatMs` продлевает аренду, пока попытка идёт. Не продлилось
 * (попытку закрыла другая) — `onLost` (общий `AbortController` прерывает работу) и сердцебиение
 * останавливается. Сбой БД — не потеря аренды: следующий удар попробует снова (аренда держит
 * два пропуска). Удары не накладываются друг на друга.
 */
function startLeaseHeartbeat(
  db: Db,
  attemptId: string,
  onLost: () => void,
  log: RdOrLog | undefined,
): { stop(): void } {
  let stopped = false;
  let busy = false;
  const timer = setInterval(() => {
    if (stopped || busy) return;
    busy = true;
    extendLease(db, attemptId)
      .then((alive) => {
        if (alive || stopped) return;
        stop();
        onLost();
      })
      .catch((err: unknown) => {
        log?.error(
          { attemptId, ...describeUnexpected(err) },
          'rd: не удалось продлить аренду попытки извлечения',
        );
      })
      .finally(() => {
        busy = false;
      });
  }, rdOrTuning.heartbeatMs);
  // Таймер не должен удерживать процесс (остановка сервера, тесты).
  timer.unref();
  function stop(): void {
    stopped = true;
    clearInterval(timer);
  }
  return { stop };
}

/** Дождаться слота ограничителя или потери аренды: `false` — аренду потеряли, слота не ждём. */
function slotOrLost(ready: Promise<void>, lost: AbortSignal): Promise<boolean> {
  if (lost.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onLost = () => resolve(false);
    lost.addEventListener('abort', onLost, { once: true });
    void ready.then(() => {
      lost.removeEventListener('abort', onLost);
      resolve(true);
    });
  });
}

// ── Итог попытки ──

type CloseFields = {
  errorCode: RdOrErrorCode | null;
  errorMessage: string | null;
  /** Ответ модели КАК ЕСТЬ (схема УПД — ворота, а не преобразование); у неудачной попытки — null. */
  result: unknown;
  latencyMs: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  reasoningTokens: number | null;
  costUsd: number | null;
  finishReason: string | null;
  llmCallId: string | null;
};

const emptyClose = (): CloseFields => ({
  errorCode: null,
  errorMessage: null,
  result: null,
  latencyMs: null,
  promptTokens: null,
  completionTokens: null,
  reasoningTokens: null,
  costUsd: null,
  finishReason: null,
  llmCallId: null,
});

const failClose = (code: RdOrErrorCode, message: string): CloseFields => ({
  ...emptyClose(),
  errorCode: code,
  errorMessage: message,
});

/** Сумма по попыткам; null, если ни у одной значения нет. */
function sumOf(values: Array<number | null>): number | null {
  const known = values.filter((v): v is number => v !== null);
  return known.length ? known.reduce((a, b) => a + b, 0) : null;
}

async function closeAttempt(
  db: Db,
  attemptId: string,
  c: CloseFields,
  pages: RdOrAttemptPages,
): Promise<boolean> {
  const rows = await db
    .update(rdOrExtractions)
    .set({
      phase: 'finished',
      finishedAt: sql`now()`,
      leaseUntil: null,
      latencyMs: c.latencyMs === null ? null : Math.round(c.latencyMs),
      promptTokens: c.promptTokens === null ? null : Math.round(c.promptTokens),
      completionTokens: c.completionTokens === null ? null : Math.round(c.completionTokens),
      reasoningTokens: c.reasoningTokens === null ? null : Math.round(c.reasoningTokens),
      costUsd: c.costUsd === null ? null : String(c.costUsd),
      finishReason: c.finishReason,
      llmCallId: c.llmCallId,
      // Нулевой символ Postgres в jsonb не принимает (22P05): вырезается — единственная правка значения.
      resultJson: c.result === null ? null : jsonSafe(c.result),
      errorCode: c.errorCode,
      errorMessage: c.errorMessage,
      pages,
    })
    .where(and(eq(rdOrExtractions.id, attemptId), eq(rdOrExtractions.phase, 'running')))
    .returning({ id: rdOrExtractions.id });
  return rows.length > 0;
}

// ── Основной сценарий ──

export type RdOrLog = {
  info(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
};

export type RunRdExtractionOpts = {
  /** Кто нажал «Извлечь» (`created_by` попытки). */
  userId: string | null;
  /**
   * Авто-запуск окна: если у прогона уже есть ЛЮБАЯ попытка — 409 `extraction_already_attempted`,
   * без попытки и без вызова модели («ровно один раз на прогон» держит сервер, а не только вкладка).
   * Кнопка «Извлечь заново» шлёт без этого признака.
   */
  auto?: boolean;
  log?: RdOrLog;
};

type AttemptCtx = {
  db: Db;
  runId: string;
  sourceDocumentId: string;
  attemptId: string;
  files: RunFile[];
  creds: RdOpenRouterCreds;
  model: string;
  prompt: ActivePrompt;
  promptDocKind: 'upd' | 'm15';
  verdict: RdExtractionVerdict;
  ocrByFile: Map<number, OcrFileTexts>;
  meta: RdOrAttemptPages;
  /** Срабатывает, когда аренда потеряна (попытку закрыла другая): работу прерывать. */
  signal: AbortSignal;
};

function newMeta(files: RunFile[], ocrByFile: Map<number, OcrFileTexts>): RdOrAttemptPages {
  return {
    v: 1,
    files: files.map((f) => ({
      fileIndex: f.file_index,
      name: f.name,
      mime: f.mime,
      derived: f.derived,
      composedPages: f.page_count,
      renderedPages: null,
      ocrPages: ocrByFile.get(f.file_index)?.pages.size ?? null,
    })),
    pages: [],
    bodyBytes: null,
    payloadFit: null,
    ocrMismatch: [],
    attempts: [],
  };
}

/** Аренда потеряна посреди работы: попытку уже закрыла другая — своё закрытие ничего не запишет. */
const lostClose = (): CloseFields => failClose('lease_expired', LEASE_EXPIRED_MESSAGE);

/**
 * Тело попытки после захвата и слота: байты → рендер → текст OCR → модель. Итог — поля закрытия.
 * Файлы состава идут по одному: прочитал → отрисовал → отпустил буфер, следующий (в памяти не
 * больше одного файла, а не все сразу).
 */
async function executeAttempt(ctx: AttemptCtx): Promise<CloseFields> {
  const { db, files, meta, signal } = ctx;

  // 1–2. Байты файлов состава и рендер листов — по одному файлу.
  const pages: RdVisionPage[] = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]!;
    if (signal.aborted) return lostClose();
    let bytes: Buffer;
    try {
      bytes = await readRdFileBytes(db, ctx.runId, file, signal);
    } catch (err) {
      if (signal.aborted) return lostClose();
      if (!(err instanceof RdFileBytesError)) throw err;
      // Хранилище не ответило — `storage_failed` (повтор позже); байты изменились или пропали —
      // `source_changed`.
      const code: RdOrErrorCode = err.kind === 'storage' ? 'storage_failed' : 'source_changed';
      return failClose(code, err.message);
    }
    try {
      pages.push(...(await renderRdPages([{ bytes, mime: file.mime }], i + 1)));
    } catch (err) {
      const detail = sanitizeRdText(
        err instanceof Error ? err.message : String(err),
        [ctx.creds.apiKey],
        200,
      );
      return failClose('render_failed', `Не удалось подготовить листы для модели: ${detail}`);
    }
    // Буфер файла отпускается здесь: в `pages` остались только картинки листов.
  }
  if (signal.aborted) return lostClose();
  meta.files.forEach((f, i) => {
    f.renderedPages = pages.filter((p) => p.fileNo === i + 1).length;
  });
  // Состав обещал не больше предела, но рендер видит файлы целиком: страховка против обхода ворот.
  if (pages.length > ctx.verdict.maxPages) {
    return failClose(
      'too_many_pages',
      `После рендера листов ${pages.length}, предел для одного вызова — ${ctx.verdict.maxPages}`,
    );
  }

  // 3–4. Текст OCR по сквозным номерам листов и промт.
  const mapped = mapOcrPages(files, pages, ctx.ocrByFile);
  meta.pages = mapped.pages;
  meta.ocrMismatch = mapped.mismatch;
  // Метка границ листов — своя на каждый вызов: текст документа подделать маркер не может.
  const promptText = buildRdExtractionPrompt(
    ctx.prompt.content,
    buildRdOcrBlock(mapped.texts, newRdOcrTag()),
  );
  const ocrLine =
    '[OCR по листам: ' +
    mapped.pages
      .map((p) => `${p.no} — ${{ recognized: 'текст', blank: 'пусто', missing: 'нет' }[p.ocr]}`)
      .join('; ') +
    ']';

  // 5. Вызов модели; каждая попытка ядра — строка llm_calls (без картинок и без текста OCR).
  const onAttempt = async (a: RdOrAttemptLog): Promise<void> => {
    let llmCallId: string | null = null;
    try {
      const [row] = await db
        .insert(llmCalls)
        .values({
          sourceDocumentId: ctx.sourceDocumentId,
          providerId: null,
          promptId: ctx.prompt.id,
          docKind: `rd_or_${ctx.promptDocKind}`,
          model: a.model,
          requestMessages: [
            { role: 'user', content: `${a.requestLabel}\n${ocrLine}\n${a.promptText}` },
          ],
          // Нулевой символ не принимают ни text, ни jsonb: вырезается, иначе вставка падает молча
          // и у попытки пропадает ссылка на сырой ответ.
          responseRaw: a.responseRaw === null ? null : (jsonSafe(a.responseRaw) as string),
          responseParsed: a.parsed === null ? null : jsonSafe(a.parsed),
          promptTokens: a.promptTokens,
          completionTokens: a.completionTokens,
          latencyMs: a.latencyMs,
          errorCode: a.errorCode,
          errorMessage: a.errorMessage,
        })
        .returning({ id: llmCalls.id });
      llmCallId = row?.id ?? null;
    } catch {
      /* журнал не критичен для результата — как в боевом пути */
    }
    meta.attempts.push({
      attemptNo: a.attemptNo,
      llmCallId,
      latencyMs: a.latencyMs,
      httpStatus: a.httpStatus,
      finishReason: a.finishReason,
      promptTokens: a.promptTokens,
      completionTokens: a.completionTokens,
      reasoningTokens: a.reasoningTokens,
      costUsd: a.costUsd,
      errorCode: a.errorCode,
    });
  };

  let outcome: Awaited<ReturnType<typeof runRdOrExtraction>>;
  try {
    outcome = await runRdOrExtraction({
      creds: ctx.creds,
      model: ctx.model,
      pages,
      promptText,
      onAttempt,
      signal,
    });
  } catch (err) {
    // Ядро бросает только при сбое подготовки (картинка не перекодируется в JPEG и т. п.).
    const detail = sanitizeRdText(
      err instanceof Error ? err.message : String(err),
      [ctx.creds.apiKey],
      200,
    );
    return failClose('render_failed', `Не удалось подготовить запрос к модели: ${detail}`);
  }

  meta.bodyBytes = outcome.bodyBytes ?? null;
  meta.payloadFit = outcome.payloadFit ?? null;
  const attempts = meta.attempts;
  const last = attempts[attempts.length - 1];
  const close: CloseFields = {
    ...emptyClose(),
    latencyMs: attempts.length
      ? (sumOf(attempts.map((a) => a.latencyMs)) ?? null)
      : outcome.latencyMs,
    // Токены и стоимость — по всем попыткам модели: повтор тоже стоит денег.
    promptTokens: sumOf(attempts.map((a) => a.promptTokens)),
    completionTokens: sumOf(attempts.map((a) => a.completionTokens)),
    reasoningTokens: sumOf(attempts.map((a) => a.reasoningTokens)),
    costUsd: sumOf(attempts.map((a) => a.costUsd)),
    finishReason: outcome.finishReason ?? last?.finishReason ?? null,
    llmCallId: last?.llmCallId ?? null,
  };
  // Результат попытки — ответ модели как есть (`answer`), а не `parsed` после схемы.
  if (outcome.ok) return { ...close, result: outcome.answer };
  return { ...close, errorCode: outcome.code, errorMessage: outcome.message };
}

/**
 * Запустить извлечение по прогону. Возвращает закрытую попытку (успех или код ошибки в самой
 * попытке). Бросает `RdExtractError` (ворота и 409), `LimiterBusyError` (ограничитель занят) и
 * неожиданные сбои БД — их маршрут отдаёт как 500.
 */
export async function runRdExtraction(
  db: Db,
  runId: string,
  opts: RunRdExtractionOpts,
): Promise<RdOrExtraction> {
  // ── Ворота без попытки ──
  const [run] = await db
    .select({
      id: rdExtractionRequests.id,
      sourceDocumentId: rdExtractionRequests.sourceDocumentId,
      files: rdExtractionRequests.files,
    })
    .from(rdExtractionRequests)
    .where(eq(rdExtractionRequests.id, runId))
    .limit(1);
  if (!run) throw new RdExtractError('run_not_found', 404, 'Прогон не найден');
  // Авто-запуск окна не создаёт вторую попытку: ровно один раз на прогон держит сервер (две вкладки,
  // повторное открытие окна). Дешёвая проверка до чтения файлов; окончательная — внутри захвата.
  if (opts.auto && (await hasAnyAttempt(db, runId))) throw alreadyAttempted();
  const files = runFilesOf(run.files);

  // OCR готов у каждого файла состава (тела результатов тут не читаются — только признак).
  const rows = await db
    .select({
      fileIndex: rdOcrRequests.fileIndex,
      phase: rdOcrRequests.phase,
      rdState: rdOcrRequests.rdState,
      errorCode: rdOcrRequests.errorCode,
      hasResult: sql<boolean>`${rdOcrRequests.resultRaw} IS NOT NULL`,
    })
    .from(rdOcrRequests)
    .where(eq(rdOcrRequests.runId, runId));
  const ready = isRdRunOcrReady(
    files.map((f) => ({ fileIndex: f.file_index })),
    rows,
  );
  if (!ready.ready) {
    const text = files.length
      ? ready.notReady
          .map((n) => `файл ${n.fileIndex + 1} — ${NOT_READY_LABEL[n.reason]}`)
          .join('; ')
      : 'в составе прогона нет файлов';
    throw new RdExtractError('ocr_not_ready', 409, `OCR ещё не готов: ${text}`, {
      notReady: ready.notReady,
    });
  }

  // Вердикт: вид документа → промт, число листов — по составу, ДО рендера.
  const docKind = await loadRdDocKind(db, run.sourceDocumentId);
  const model = await getRdOrModel();
  const verdict = rdExtractionVerdict({
    docKind,
    pageCount: files.reduce((sum, f) => sum + f.page_count, 0),
    model,
  });
  if (!verdict.available || !verdict.promptDocKind) {
    const code = verdict.reason === 'too_many_pages' ? 'too_many_pages' : 'no_prompt_for_kind';
    const text =
      code === 'too_many_pages'
        ? `В составе ${verdict.pageCount} листов, для одного вызова модели допустимо не больше ${verdict.maxPages}`
        : `Для вида документа «${verdict.docKind ?? 'не определён'}» промта нет — извлечение недоступно`;
    throw new RdExtractError(code, 422, text, { verdict });
  }
  const promptDocKind = verdict.promptDocKind;

  // Ключ OpenRouter.
  let creds: RdOpenRouterCreds | null;
  try {
    creds = await loadRdOpenRouterCreds();
  } catch {
    // Запись есть, но ключ не прочитан или не расшифрован: текст исходной ошибки не берём
    // (у ошибок БД и шифрования в нём бывают куски запроса и конверта).
    throw new RdExtractError(
      'creds_missing',
      503,
      'Ключ OpenRouter недоступен: не удалось прочитать или расшифровать',
    );
  }
  if (!creds) {
    throw new RdExtractError('creds_missing', 503, 'Ключ OpenRouter не настроен');
  }

  // Ограничитель: бронь сразу (занято — отказ без попытки), ожидание слота — после захвата.
  const ticket = reserveRdOrSlot();
  try {
    // Промт и текст OCR читаются ДО захвата: отказ здесь — ворота, а не итог попытки.
    let prompt: ActivePrompt;
    try {
      prompt = await resolvePrompt(promptDocKind);
    } catch {
      throw new RdExtractError(
        'no_prompt_for_kind',
        422,
        `Активный промт «${promptDocKind}» не найден в справочнике промтов`,
        { verdict },
      );
    }
    const ocrByFile = new Map<number, OcrFileTexts>();
    for (const f of files) {
      const [r] = await db
        .select({ raw: rdOcrRequests.resultRaw })
        .from(rdOcrRequests)
        .where(and(eq(rdOcrRequests.runId, runId), eq(rdOcrRequests.fileIndex, f.file_index)))
        .limit(1);
      let parseFailure: string | null = null;
      if (r?.raw == null) parseFailure = NOT_READY_LABEL.no_result;
      else {
        try {
          ocrByFile.set(f.file_index, readOcrTexts(r.raw));
        } catch (err) {
          // В тексте ошибки разбора нет данных документа (пути и коды); берём только код RD.
          parseFailure = `${NOT_READY_LABEL.parse_failed}${err instanceof RdError ? ` (${err.code})` : ''}`;
        }
      }
      if (parseFailure !== null) {
        throw new RdExtractError(
          'ocr_not_ready',
          409,
          `OCR ещё не готов: файл ${f.file_index + 1} — ${parseFailure}`,
          {
            notReady: [
              { fileIndex: f.file_index, reason: r?.raw == null ? 'no_result' : 'parse_failed' },
            ],
          },
        );
      }
    }

    // ── Захват попытки ──
    const attempt = await captureAttempt(db, {
      runId,
      model,
      promptId: prompt.id,
      promptDocKind,
      userId: opts.userId,
      auto: opts.auto === true,
    });
    const meta = newMeta(files, ocrByFile);
    // Потеря аренды (попытку закрыла другая) прерывает всю работу: ожидание слота, чтение S3, вызов модели.
    const lost = new AbortController();
    const ctx: AttemptCtx = {
      db,
      runId,
      sourceDocumentId: run.sourceDocumentId,
      attemptId: attempt.id,
      files,
      creds,
      model,
      prompt,
      promptDocKind,
      verdict,
      ocrByFile,
      meta,
      signal: lost.signal,
    };

    // ── После захвата всё заканчивается закрытой попыткой ──
    // Сердцебиение живёт от захвата до закрытия, включая ожидание слота ограничителя.
    const heartbeat = startLeaseHeartbeat(db, attempt.id, () => lost.abort(), opts.log);
    const sentry = { reported: false };
    let close: CloseFields | null = null;
    try {
      // Аренду потеряли (попытку закрыла следующая), пока ждали слот, — работы нет, close = null.
      if ((await slotOrLost(ticket.ready, lost.signal)) && (await extendLease(db, attempt.id))) {
        close = await executeAttempt(ctx);
      }
    } catch (err) {
      // Неожиданное (не ворота): в журнал и Sentry — безопасный описатель (без текста ошибки).
      close = unexpectedClose(opts.log, runId, attempt.attemptNo, err, sentry);
    } finally {
      heartbeat.stop();
    }
    if (close === null) return await loadExtraction(db, runId, attempt.id);

    let closed: boolean;
    try {
      closed = await closeAttempt(db, attempt.id, close, meta);
    } catch (err) {
      // Закрыть не удалось (например, значение не легло в jsonb): закрываем попыткой без результата,
      // иначе она «шла» бы до конца аренды, а маршрут ответил бы 500.
      close = unexpectedClose(opts.log, runId, attempt.attemptNo, err, sentry);
      try {
        closed = await closeAttempt(db, attempt.id, close, meta);
      } catch (again) {
        // И повторное закрытие не удалось (БД недоступна): ошибка уйдёт в маршрут (500), но событие
        // в Sentry по этой попытке уже отправлено — маршрут повторно не отчитывается.
        throw markReported(again);
      }
    }
    opts.log?.info(
      {
        runId,
        attemptNo: attempt.attemptNo,
        closed,
        errorCode: close.errorCode,
        latencyMs: close.latencyMs,
        costUsd: close.costUsd,
      },
      'rd: извлечение завершено',
    );
    // 0 строк: попытку уже закрыла следующая по истёкшей аренде — отдаём то, что записано в БД.
    return await loadExtraction(db, runId, attempt.id);
  } finally {
    ticket.release();
  }
}

/**
 * Неожиданный сбой после захвата: журнал и Sentry без текста ошибки, итог попытки — `internal_error`.
 * В Sentry — ОДНО событие на попытку (`state.reported`): при сбое закрытия повторное закрытие
 * идёт тем же путём, а второе событие о том же было бы шумом.
 */
function unexpectedClose(
  log: RdOrLog | undefined,
  runId: string,
  attemptNo: number,
  err: unknown,
  state: { reported: boolean },
): CloseFields {
  const info = describeUnexpected(err);
  log?.error({ runId, attemptNo, ...info }, 'rd: сбой извлечения после захвата попытки');
  if (!state.reported) {
    state.reported = true;
    reportUnexpected('extract', info);
  }
  return failClose('internal_error', 'Сбой извлечения — подробности в журнале сервера');
}

async function loadExtraction(db: Db, runId: string, attemptId: string): Promise<RdOrExtraction> {
  const all = await listExtractionsForRun(runId, db);
  const found = all.find((e) => e.id === attemptId);
  // Прогон (или документ) удалён посреди извлечения: каскад унёс и попытку — это 404, не сбой.
  if (!found) throw runGone();
  return found;
}
