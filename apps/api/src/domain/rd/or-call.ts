// Вызов OpenRouter для извлечения документа в окне RD (ядро, без БД и маршрута).
//
// Что делает: берёт готовые листы (картинки) и готовый текст промта, делает ОДИН
// вызов модели (до двух попыток) и возвращает разобранный `UpdPdfParsed` либо
// код ошибки. Что НЕ делает: не читает S3 и БД, не берёт аренду, не пишет
// `llm_calls` / `rd_or_extractions` — запись попыток идёт через `onAttempt`, её
// делает маршрут (этап Э3б).
//
// Образец — `callModel` скрипта замера (`scripts/rd-or-model-bench.ts`): там
// проверены `finish_reason`, `usage.cost` и токены рассуждений. Тело запроса
// строит боевой сериализатор (`serializeOpenRouterBody` / `fitOpenRouterBody`
// из upd-vision.parser.ts) — тот же формат и те же ступени подгонки под 8 МБ,
// что у боевого vision-пути; добавлено только `usage: {include: true}`.
//
// Правила, которые нельзя ослаблять:
//  - значения ответа модели не нормализуются и не правятся: схема `UpdPdfParsedSchema` —
//    ВОРОТА (годен / `schema_mismatch` / один повтор), а не преобразование. В `outcome.answer`
//    — сам ответ модели после снятия ограждений ``` и разворота массива из одного элемента;
//    `outcome.parsed` (после схемы: единица «шт», `null` вместо мусора, без лишних ключей) —
//    только для `llm_calls.response_parsed`, как в боевом пути;
//  - ни ключ OpenRouter, ни тело ответа провайдера, ни текст ответа модели не
//    попадают в `message` ошибок: сообщение строится из кодов, чисел и коротких
//    очищенных фрагментов;
//  - в `onAttempt` нет картинок: только метка листов (размеры, DPI, ступень
//    сжатия) и начало промта.

import type { ZodError } from 'zod';
import { UpdPdfParsedSchema, type RdOrErrorCode, type UpdPdfParsed } from '@matcheck/contracts';
import {
  VISION_REQUEST_MAX_BYTES,
  VisionPayloadTooLargeError,
  fitOpenRouterBody,
  stripJsonFences,
} from '../edo/upd-vision.parser.js';
import { isRetriableNetworkError, llmFetchWithOverloadRetry } from '../llm/overload-retry.js';
import { sanitizeRdText } from './errors.js';

// ── Константы ──

/** Одна попытка — как `VISION_ATTEMPT_TIMEOUT_MS` боевого vision-пути. */
export const RD_OR_ATTEMPT_TIMEOUT_MS = 180_000;
/** Общий бюджет на все попытки — как `VISION_TOTAL_TIMEOUT_MS`. */
export const RD_OR_TOTAL_BUDGET_MS = 240_000;
/** Меньше этого остатка бюджета на повтор не идём — как `VISION_MIN_RETRY_BUDGET_MS`. */
export const RD_OR_MIN_RETRY_BUDGET_MS = 30_000;
/** Попыток всего: исходная и один повтор — как `VISION_TRANSIENT_RETRIES = 1`. */
export const RD_OR_MAX_ATTEMPTS = 2;
/**
 * Температура и потолок токенов — значения боевого провайдера по умолчанию
 * (`llm_providers`, см. temp/rd-web/model-bench.md §3). Саму таблицу окно не
 * читает; при необходимости вызывающий передаёт свои.
 */
export const RD_OR_TEMPERATURE = 0.2;
export const RD_OR_MAX_TOKENS = 16_000;
/** Сколько символов промта попадает в журнал попытки — как у боевой записи `llm_calls`. */
export const RD_OR_LOG_PROMPT_MAX = 4_000;
/** Заголовок блока OCR в промте: по нему журнал отрезает текст листов (см. `promptHeadForLog`). */
export const RD_OCR_BLOCK_TITLE = '# Текст листов (OCR)';

// ── Типы ──

/**
 * Лист для модели: готовая картинка (PNG) и откуда она. `mimeType` нужен
 * боевому сериализатору; `fileNo` и `pageInFile` — только для метки в журнале.
 */
export type RdVisionPage = {
  buffer: Buffer;
  mimeType: string;
  /** Номер файла в составе заявки, с 1. */
  fileNo: number;
  /** Номер листа внутри файла, с 1. */
  pageInFile: number;
  width: number | null;
  height: number | null;
  /** DPI рендера PDF; у фото — `null`. */
  dpi: number | null;
};

/**
 * Коды ошибок, которые порождает ядро: подмножество `RD_OR_ERROR_CODES`
 * контрактов. Через `Extract` строки сверяются с контрактом при компиляции —
 * переименование кода в контракте сломает сборку здесь, а не молча разойдётся.
 */
export type RdOrCoreErrorCode = Extract<
  RdOrErrorCode,
  | 'payload_too_large'
  | 'openrouter_http'
  | 'openrouter_timeout'
  | 'output_truncated'
  | 'invalid_json'
  | 'schema_mismatch'
  | 'budget_exceeded'
>;

export type RdOrUsage = {
  promptTokens: number | null;
  completionTokens: number | null;
  reasoningTokens: number | null;
  /** `usage.cost` OpenRouter, доллары; `null` — прокси стоимость не вернул. */
  costUsd: number | null;
};

export type RdPayloadFit = { quality: number; scale: number };

/** Метка листов попытки: без картинок, достаточно, чтобы понять, что ушло модели. */
export type RdOrPagesLabel = {
  pages: Array<{
    fileNo: number;
    pageInFile: number;
    width: number | null;
    height: number | null;
    /** Размер исходного PNG листа до подгонки, байты. */
    bytes: number;
    dpi: number | null;
  }>;
  /** Размер тела запроса, байты (после подгонки). */
  bodyBytes: number;
  /** Ступень сжатия; `null` — тело влезло как есть. */
  payloadFit: RdPayloadFit | null;
};

/** Запись одной попытки для журнала `llm_calls` (без картинок). */
export type RdOrAttemptLog = {
  /** С 1. */
  attemptNo: number;
  model: string;
  startedAt: Date;
  latencyMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  reasoningTokens: number | null;
  costUsd: number | null;
  finishReason: string | null;
  httpStatus: number | null;
  /** Содержимое ответа модели как есть; `null` — ответа не было. */
  responseRaw: string | null;
  /** Ответ после схемы (как увидел бы боевой путь); только у успешной попытки. */
  parsed: UpdPdfParsed | null;
  errorCode: RdOrCoreErrorCode | null;
  errorMessage: string | null;
  pages: RdOrPagesLabel;
  /** Готовая строка-метка для `request_messages` (листы, тело, ступень). */
  requestLabel: string;
  /** Начало промта (≤ 4000 символов) БЕЗ блока OCR и хвоста. */
  promptText: string;
};

/**
 * Итог. `latencyMs`, `usage`, `raw`, `finishReason` относятся к ПОСЛЕДНЕЙ
 * попытке (той, что дала `parsed` или итоговую ошибку) — они совпадают со
 * строкой `llm_calls` этой попытки; `attempts` — сколько попыток сделано.
 */
export type RdOrOutcome =
  | {
      ok: true;
      /** Ответ модели КАК ЕСТЬ (после ограждений и разворота массива), прошедший ворота схемы. */
      answer: unknown;
      /** Тот же ответ после схемы УПД — для журнала `llm_calls.response_parsed`. */
      parsed: UpdPdfParsed;
      raw: string;
      finishReason: string | null;
      usage: RdOrUsage;
      latencyMs: number;
      payloadFit: RdPayloadFit | null;
      bodyBytes: number;
      attempts: number;
    }
  | {
      ok: false;
      code: RdOrCoreErrorCode;
      message: string;
      raw?: string;
      finishReason?: string | null;
      usage?: RdOrUsage;
      latencyMs: number;
      payloadFit?: RdPayloadFit | null;
      bodyBytes?: number;
      attempts: number;
    };

export type RunRdOrExtractionArgs = {
  creds: { apiKey: string; baseUrl: string };
  model: string;
  pages: RdVisionPage[];
  /** Готовый текст промта целиком (`buildRdExtractionPrompt`). */
  promptText: string;
  signal?: AbortSignal;
  onAttempt?: (a: RdOrAttemptLog) => Promise<void>;
  temperature?: number;
  maxTokens?: number;
  /** `reasoning.effort`; по умолчанию не передаётся (как в бою). */
  reasoningEffort?: string;
  /** Пределы времени — для тестов; по умолчанию константы выше. */
  limits?: { attemptTimeoutMs?: number; totalBudgetMs?: number; minRetryBudgetMs?: number };
};

// ── Разбор ответа ──

type OrEnvelope = {
  error?: { message?: unknown; code?: unknown };
  choices?: Array<{
    finish_reason?: string | null;
    message?: { content?: unknown };
  }>;
  usage?: {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    cost?: unknown;
    completion_tokens_details?: { reasoning_tokens?: unknown };
  };
};

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function usageOf(env: OrEnvelope | null): RdOrUsage {
  const u = env?.usage;
  return {
    promptTokens: num(u?.prompt_tokens),
    completionTokens: num(u?.completion_tokens),
    reasoningTokens: num(u?.completion_tokens_details?.reasoning_tokens),
    costUsd: num(u?.cost),
  };
}

/** Статусы, после которых повтор имеет смысл (перегрузка и сбои провайдера). */
const isTransientStatus = (status: number) => status === 408 || status === 429 || status >= 500;

/** Начало промта для журнала: без блока OCR и хвоста, ≤ 4000 символов. */
function promptHeadForLog(promptText: string): string {
  const cut = promptText.indexOf(`\n\n${RD_OCR_BLOCK_TITLE}`);
  const head = cut >= 0 ? promptText.slice(0, cut) : promptText;
  return head.slice(0, RD_OR_LOG_PROMPT_MAX);
}

function pagesLabelOf(
  pages: RdVisionPage[],
  bodyBytes: number,
  payloadFit: RdPayloadFit | null,
): RdOrPagesLabel {
  return {
    pages: pages.map((p) => ({
      fileNo: p.fileNo,
      pageInFile: p.pageInFile,
      width: p.width,
      height: p.height,
      bytes: p.buffer.length,
      dpi: p.dpi,
    })),
    bodyBytes,
    payloadFit,
  };
}

const mb = (bytes: number) => (bytes / 1024 / 1024).toFixed(2);

function requestLabelOf(attemptNo: number, model: string, label: RdOrPagesLabel): string {
  const pages = label.pages
    .map((p) => {
      const size = p.width && p.height ? ` ${p.width}x${p.height}` : '';
      const dpi = p.dpi ? ` @${p.dpi}dpi` : '';
      return `${p.fileNo}.${p.pageInFile}${size}${dpi} ${mb(p.bytes)}МБ`;
    })
    .join('; ');
  const fit = label.payloadFit
    ? `JPEG q${label.payloadFit.quality} x${label.payloadFit.scale}`
    : 'без сжатия';
  return (
    `[rd-or attempt=${attemptNo}: ${model}; листов ${label.pages.length} (${pages}); ` +
    `тело ${mb(label.bodyBytes)} МБ, ${fit}]`
  );
}

/** Сообщение о несовпадении со схемой: пути и коды, без значений из ответа модели. */
function zodSummary(error: ZodError): string {
  const parts = error.issues.slice(0, 3).map((i) => {
    const path = i.path.length ? i.path.join('.') : '(корень)';
    const detail =
      i.code === 'invalid_type' ? `ожидалось ${i.expected}, получено ${i.received}` : i.code;
    return `${path}: ${detail}`;
  });
  const more = error.issues.length > 3 ? `; ещё ${error.issues.length - 3}` : '';
  return `ответ не подходит под схему УПД: ${parts.join('; ')}${more}`;
}

/** Пауза, которую прерывает сигнал, — иначе отмена ждала бы конца задержки повтора. */
function abortableSleep(signal: AbortSignal): (ms: number) => Promise<void> {
  return (ms) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done, { once: true });
    });
}

// ── Одна попытка ──

type AttemptResult = {
  log: RdOrAttemptLog;
  /** Для повтора: ошибка временная (перегрузка, обрыв, битый ответ). */
  transient: boolean;
  /** Успех: разобранный ответ. */
  ok: boolean;
  /** Успех: ответ модели как есть (после ограждений и разворота массива). */
  answer?: unknown;
};

type AttemptCtx = {
  args: RunRdOrExtractionArgs;
  url: string;
  body: string;
  label: RdOrPagesLabel;
  promptHead: string;
  deadline: number;
  attemptTimeoutMs: number;
};

async function runAttempt(ctx: AttemptCtx, attemptNo: number): Promise<AttemptResult> {
  const { args } = ctx;
  const startedAt = new Date();
  const t0 = Date.now();

  const timeoutSignal = AbortSignal.timeout(
    Math.max(1, Math.min(ctx.attemptTimeoutMs, ctx.deadline - t0)),
  );
  const signal = args.signal ? AbortSignal.any([timeoutSignal, args.signal]) : timeoutSignal;

  const base = {
    attemptNo,
    model: args.model,
    startedAt,
    pages: ctx.label,
    requestLabel: requestLabelOf(attemptNo, args.model, ctx.label),
    promptText: ctx.promptHead,
  };
  const fail = (
    code: RdOrCoreErrorCode,
    message: string,
    extra: Partial<RdOrAttemptLog> = {},
    transient = false,
  ): AttemptResult => ({
    ok: false,
    transient,
    log: {
      ...base,
      latencyMs: Date.now() - t0,
      promptTokens: null,
      completionTokens: null,
      reasoningTokens: null,
      costUsd: null,
      finishReason: null,
      httpStatus: null,
      responseRaw: null,
      parsed: null,
      errorCode: code,
      errorMessage: message,
      ...extra,
    },
  });
  const secrets = [args.creds.apiKey];

  let res: Response;
  let text: string;
  try {
    res = await llmFetchWithOverloadRetry(
      () =>
        fetch(ctx.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${args.creds.apiKey}`,
            'HTTP-Referer': 'https://matcheck.local',
            'X-Title': 'matcheck-rd',
          },
          body: ctx.body,
          signal,
        }),
      { sleep: abortableSleep(signal) },
    );
    text = await res.text();
  } catch (err) {
    if (args.signal?.aborted) {
      return fail('openrouter_timeout', 'вызов прерван вызывающей стороной');
    }
    if (timeoutSignal.aborted) {
      return fail(
        'openrouter_timeout',
        `OpenRouter не ответил за ${Math.round((Date.now() - t0) / 1000)} с`,
      );
    }
    const code = (err as { code?: string; cause?: { code?: string } }).code;
    const causeCode = (err as { cause?: { code?: string } }).cause?.code;
    const what = code ?? causeCode ?? (err instanceof Error ? err.message : 'сбой сети');
    return fail(
      'openrouter_http',
      `сетевая ошибка при вызове OpenRouter: ${sanitizeRdText(String(what), secrets, 120)}`,
      {},
      isRetriableNetworkError(err),
    );
  }

  const latencyMs = Date.now() - t0;
  const httpStatus = res.status;

  if (httpStatus === 413) {
    return fail(
      'payload_too_large',
      `OpenRouter отклонил запрос как слишком большой (${mb(ctx.label.bodyBytes)} МБ)`,
      { httpStatus, latencyMs },
    );
  }
  let env: OrEnvelope | null = null;
  try {
    env = JSON.parse(text) as OrEnvelope;
  } catch {
    env = null;
  }
  if (!res.ok) {
    // Тело ответа провайдера в сообщение не идёт целиком: только короткий
    // очищенный `error.message`, если он есть.
    const detail =
      typeof env?.error?.message === 'string'
        ? sanitizeRdText(env.error.message, secrets, 160)
        : '';
    return fail(
      'openrouter_http',
      `OpenRouter вернул HTTP ${httpStatus}${detail ? `: ${detail}` : ''}`,
      { httpStatus, latencyMs },
      isTransientStatus(httpStatus),
    );
  }
  if (!env || typeof env !== 'object') {
    return fail(
      'openrouter_http',
      'ответ OpenRouter не разобран как JSON',
      { httpStatus, latencyMs },
      true,
    );
  }

  const usage = usageOf(env);
  const choice = env.choices?.[0];
  const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : null;
  const meta = { httpStatus, latencyMs, finishReason, ...usage };

  // OpenRouter иногда отвечает 200 с объектом ошибки вместо choices.
  if (env.error && !choice) {
    const detail =
      typeof env.error.message === 'string' ? sanitizeRdText(env.error.message, secrets, 160) : '';
    const codeNum = num(env.error.code);
    return fail(
      'openrouter_http',
      `OpenRouter вернул ошибку${codeNum !== null ? ` ${codeNum}` : ''}${detail ? `: ${detail}` : ''}`,
      meta,
      codeNum !== null && isTransientStatus(codeNum),
    );
  }

  const content = typeof choice?.message?.content === 'string' ? choice.message.content : '';
  // Ответ оборван по потолку токенов: повтор даст то же самое.
  if (finishReason === 'length') {
    return fail(
      'output_truncated',
      'ответ модели оборван по лимиту токенов (finish_reason=length)',
      { ...meta, responseRaw: content },
    );
  }
  if (!content.trim()) {
    return fail('invalid_json', 'пустой ответ модели', { ...meta, responseRaw: content }, true);
  }

  // Разбор — как в parseUpdVision: без ограждений ```, разворот [{...}], схема.
  let value: unknown;
  try {
    value = JSON.parse(stripJsonFences(content));
  } catch {
    // Текст ошибки JSON.parse цитирует кусок ответа — в сообщение не берём.
    return fail(
      'invalid_json',
      `ответ модели не разобран как JSON (${content.length} символов)`,
      { ...meta, responseRaw: content },
      true,
    );
  }
  if (Array.isArray(value) && value.length === 1) value = value[0];
  const parsed = UpdPdfParsedSchema.safeParse(value);
  if (!parsed.success) {
    return fail(
      'schema_mismatch',
      zodSummary(parsed.error),
      { ...meta, responseRaw: content },
      true,
    );
  }
  return {
    ok: true,
    transient: false,
    // Схема — ворота: хранится сам ответ модели, а не `parsed.data`.
    answer: value,
    log: {
      ...base,
      ...meta,
      responseRaw: content,
      parsed: parsed.data,
      errorCode: null,
      errorMessage: null,
    },
  };
}

// ── Вызов ──

/**
 * Один вызов извлечения: подгонка тела под 8 МБ, до двух попыток, разбор.
 *
 * Повтор (один) — при `invalid_json`, `schema_mismatch` и временной ошибке
 * HTTP/сети, если в бюджете осталось ≥ 30 с. Без повтора: `output_truncated`,
 * `openrouter_timeout`, `payload_too_large`, 4xx кроме 408/429. Внутри попытки
 * перегрузка (429/502/503/504) и обрыв соединения лечатся
 * `llmFetchWithOverloadRetry`; вся попытка — не дольше 180 с вместе с этими
 * паузами.
 *
 * `onAttempt` вызывается после КАЖДОЙ попытки, в том числе неудачной, и
 * ошибки внутри него глотаются (как запись `llm_calls` в боевом пути: потеря
 * журнала не должна ронять извлечение). Для `payload_too_large` без отправки
 * запроса вызывается один раз с нулевой латентностью.
 *
 * Бросает только при неожиданном сбое подготовки (например, битая картинка не
 * перекодируется в JPEG); заранее известные причины возвращает кодом.
 */
export async function runRdOrExtraction(args: RunRdOrExtractionArgs): Promise<RdOrOutcome> {
  const startedAt = Date.now();
  const limits = {
    attemptTimeoutMs: args.limits?.attemptTimeoutMs ?? RD_OR_ATTEMPT_TIMEOUT_MS,
    totalBudgetMs: args.limits?.totalBudgetMs ?? RD_OR_TOTAL_BUDGET_MS,
    minRetryBudgetMs: args.limits?.minRetryBudgetMs ?? RD_OR_MIN_RETRY_BUDGET_MS,
  };
  const deadline = startedAt + limits.totalBudgetMs;
  const promptHead = promptHeadForLog(args.promptText);

  const emit = async (log: RdOrAttemptLog) => {
    if (!args.onAttempt) return;
    try {
      await args.onAttempt(log);
    } catch {
      /* журнал не критичен для результата — как запись llm_calls в боевом пути */
    }
  };

  // Тело строится один раз: повтор уходит тем же телом (картинки не пересобираются).
  let fitted: Awaited<ReturnType<typeof fitOpenRouterBody>>;
  try {
    fitted = await fitOpenRouterBody({
      apiBaseUrl: args.creds.baseUrl,
      apiKey: args.creds.apiKey,
      model: args.model,
      temperature: args.temperature ?? RD_OR_TEMPERATURE,
      maxTokens: args.maxTokens ?? RD_OR_MAX_TOKENS,
      promptText: args.promptText,
      files: args.pages,
      includeUsage: true,
      ...(args.reasoningEffort ? { reasoningEffort: args.reasoningEffort } : {}),
    });
  } catch (err) {
    if (!(err instanceof VisionPayloadTooLargeError)) throw err;
    const label = pagesLabelOf(args.pages, err.actualBytes, null);
    const message =
      `запрос к модели весит ${mb(err.actualBytes)} МБ при пределе ` +
      `${mb(VISION_REQUEST_MAX_BYTES)} МБ даже после сжатия листов`;
    await emit({
      attemptNo: 1,
      model: args.model,
      startedAt: new Date(startedAt),
      latencyMs: 0,
      promptTokens: null,
      completionTokens: null,
      reasoningTokens: null,
      costUsd: null,
      finishReason: null,
      httpStatus: null,
      responseRaw: null,
      parsed: null,
      errorCode: 'payload_too_large',
      errorMessage: message,
      pages: label,
      requestLabel: requestLabelOf(1, args.model, label),
      promptText: promptHead,
    });
    return {
      ok: false,
      code: 'payload_too_large',
      message,
      latencyMs: 0,
      bodyBytes: err.actualBytes,
      attempts: 1,
    };
  }

  const payloadFit = fitted.fit ? { quality: fitted.fit.quality, scale: fitted.fit.scale } : null;
  const label = pagesLabelOf(args.pages, fitted.bytes, payloadFit);
  const ctx: AttemptCtx = {
    args,
    url: `${args.creds.baseUrl.replace(/\/$/, '')}/chat/completions`,
    body: fitted.raw,
    label,
    promptHead,
    deadline,
    attemptTimeoutMs: limits.attemptTimeoutMs,
  };

  let last: AttemptResult | null = null;
  for (let attemptNo = 1; attemptNo <= RD_OR_MAX_ATTEMPTS; attemptNo += 1) {
    if (attemptNo > 1) {
      if (args.signal?.aborted) {
        const prev = last!.log;
        return {
          ok: false,
          code: 'openrouter_timeout',
          message: 'вызов прерван вызывающей стороной',
          finishReason: prev.finishReason,
          usage: usageFromLog(prev),
          latencyMs: prev.latencyMs,
          payloadFit,
          bodyBytes: fitted.bytes,
          attempts: attemptNo - 1,
        };
      }
      const remaining = deadline - Date.now();
      if (remaining < limits.minRetryBudgetMs) {
        const prev = last!.log;
        return {
          ok: false,
          code: 'budget_exceeded',
          message:
            `бюджет ${Math.round(limits.totalBudgetMs / 1000)} с исчерпан: после попытки ${attemptNo - 1} ` +
            `(${prev.errorCode}) осталось ${Math.max(0, Math.round(remaining / 1000))} с`,
          ...(prev.responseRaw !== null ? { raw: prev.responseRaw } : {}),
          finishReason: prev.finishReason,
          usage: usageFromLog(prev),
          latencyMs: prev.latencyMs,
          payloadFit,
          bodyBytes: fitted.bytes,
          attempts: attemptNo - 1,
        };
      }
    }
    const result = await runAttempt(ctx, attemptNo);
    await emit(result.log);
    last = result;
    if (result.ok || !result.transient) break;
  }

  const log = last!.log;
  if (last!.ok && log.parsed) {
    return {
      ok: true,
      answer: last!.answer,
      parsed: log.parsed,
      raw: log.responseRaw ?? '',
      finishReason: log.finishReason,
      usage: usageFromLog(log),
      latencyMs: log.latencyMs,
      payloadFit,
      bodyBytes: fitted.bytes,
      attempts: log.attemptNo,
    };
  }
  return {
    ok: false,
    code: log.errorCode ?? 'openrouter_http',
    message: log.errorMessage ?? 'неизвестная ошибка вызова',
    ...(log.responseRaw !== null ? { raw: log.responseRaw } : {}),
    finishReason: log.finishReason,
    usage: usageFromLog(log),
    latencyMs: log.latencyMs,
    payloadFit,
    bodyBytes: fitted.bytes,
    attempts: log.attemptNo,
  };
}

function usageFromLog(log: RdOrAttemptLog): RdOrUsage {
  return {
    promptTokens: log.promptTokens,
    completionTokens: log.completionTokens,
    reasoningTokens: log.reasoningTokens,
    costUsd: log.costUsd,
  };
}
