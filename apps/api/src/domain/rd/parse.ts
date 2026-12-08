import { z } from 'zod';
import { RD_LOCAL_CODES, RdError, safeRdCode, sanitizeRdText, type RdOp } from './errors.js';

/**
 * Терпимый разбор ответов RD OCR v1 (`/api/document-ocr/v1`). Правила: незнакомые поля
 * игнорируем и сохраняем (`passthrough`, плюс сырой JSON рядом с разобранным),
 * необязательные поля считаем необязательными, незнакомое значение — как есть. Обязательно
 * ровно то, без чего вызывающий код не может работать; нет его —
 * `RdError('bad_response')` без значений полей (в них могут быть данные документа).
 */

// ------------------------------------------------------------------- состояния

/** Двенадцать состояний запроса (контракт §5), в порядке жизненного цикла. */
export const RD_OCR_STATES = [
  'uploading',
  'uploaded',
  'rendering',
  'ready',
  'launching',
  'queued',
  'running',
  'completed',
  'completed_with_issues',
  'failed',
  'canceled',
  'expired',
] as const;
export type RdOcrState = (typeof RD_OCR_STATES)[number];

/** Терминальные состояния (5). `assembling` из контракта v2 больше не существует. */
export const RD_OCR_TERMINAL_STATES = [
  'completed',
  'completed_with_issues',
  'failed',
  'canceled',
  'expired',
] as const;

/** Состояния, в которых `result_available = true` (контракт §3). */
export const RD_OCR_RESULT_STATES = ['completed', 'completed_with_issues'] as const;

export function isRdOcrTerminalState(state: string): boolean {
  return (RD_OCR_TERMINAL_STATES as readonly string[]).includes(state);
}

/** Причины ожидания (`waiting_reason`, контракт §5): ожидание, не ошибка. Незнакомая — тоже строка. */
export const RD_OCR_WAITING_REASONS = [
  'document_ocr_disabled',
  'inflight_limit',
  'intake_closed',
  'route_unavailable',
  'document_job_active',
] as const;

export const RD_OCR_RESULT_SCHEMA = 'rdweb.document_ocr.result.v1';

/** Статусы листа в результате (контракт §3). Незнакомый статус сохраняется строкой. */
export const RD_OCR_PAGE_STATUSES = ['recognized', 'failed', 'non_retriable', 'missing'] as const;

const lenient = <T extends z.ZodTypeAny>(schema: T) => schema.nullish().catch(null);

function strings(value: unknown[] | null | undefined): string[] {
  return (value ?? []).filter((v): v is string => typeof v === 'string');
}

function badResponse(op: RdOp, what: string, xRequestId: string | null): RdError {
  return new RdError({
    op,
    code: RD_LOCAL_CODES.badResponse,
    message: what,
    xRequestId,
  });
}

/** Описание проблемы схемы без значений: только пути полей и вид несоответствия. */
function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((i) => `${i.path.join('.') || 'тело'}: ${i.code}`)
    .join('; ');
}

// ---------------------------------------------------------------- capabilities

const capabilitiesSchema = z
  .object({
    schema_version: lenient(z.string()),
    enabled: z.boolean(),
    max_file_bytes: z.number().nonnegative(),
    max_pages: z.number().nonnegative(),
    allowed_mime_types: lenient(z.array(z.unknown())),
    modes: lenient(z.array(z.unknown())),
  })
  .passthrough();

export type RdCapabilities = {
  /** Версия схемы ответа; нет в ответе — null (не ошибка). */
  schemaVersion: string | null;
  /** `false` — токен признан, но новые запросы сейчас не принимаются (ответ всё равно `200`). */
  enabled: boolean;
  /** Лимит на КАЖДЫЙ файл (контракт OCR v1, §7), не на все вместе. */
  maxFileBytes: number;
  /** Листов (кадров TIFF) в КАЖДОМ файле. */
  maxPages: number;
  allowedMimeTypes: string[];
  /** Режимы, которые RD принимает сейчас; `careful` — бережное чтение фрагмента (мы не шлём). */
  modes: string[];
  /** Весь ответ как пришёл (хранит и показывает вызывающий). */
  raw: unknown;
};

export function parseCapabilities(json: unknown, xRequestId: string | null): RdCapabilities {
  const r = capabilitiesSchema.safeParse(json);
  if (!r.success) {
    throw badResponse(
      'capabilities',
      `неожиданный ответ capabilities (${describeIssues(r.error)})`,
      xRequestId,
    );
  }
  const d = r.data;
  return {
    schemaVersion: d.schema_version ?? null,
    enabled: d.enabled,
    maxFileBytes: d.max_file_bytes,
    maxPages: d.max_pages,
    allowedMimeTypes: strings(d.allowed_mime_types),
    modes: strings(d.modes),
    raw: json,
  };
}

// --------------------------------------------------------------------- создание

/** Ссылка разбирается строго: молча подставить чужую нельзя. */
const uploadItemSchema = z
  .object({
    method: z.string().nullish(),
    url: z.string().min(1),
    required_headers: z.record(z.unknown()).nullish(),
    expires_in: lenient(z.number().nonnegative()),
  })
  .passthrough();

const createSchema = z
  .object({
    request_id: z.string().min(1),
    duplicate: lenient(z.boolean()),
    state: z.string().min(1),
    upload: z.unknown(),
  })
  .passthrough();

/**
 * Куда и как загружать файл. `url` и `requiredHeaders` — НЕ перечисляемые
 * свойства: ссылка подписана (`X-Amz-Signature`), и случайный
 * `JSON.stringify(ответ)` или `logger.info({ ответ })` не должен её вынести.
 * Читать можно только явно: `target.url`. Копировать spread'ом (`{ ...target }`)
 * нельзя: неперечисляемые свойства теряются, `uploadFile` откажет с `bad_response`.
 */
export type RdUploadTarget = {
  method: 'PUT';
  readonly url: string;
  readonly requiredHeaders: Readonly<Record<string, string>>;
  /** Срок ссылки, секунды (сейчас 900); нет в ответе — null. */
  expiresIn: number | null;
};

export type RdCreateResponse = {
  requestId: string;
  duplicate: boolean;
  state: string;
  /**
   * Ссылка на загрузку: есть, только пока запрос в `uploading` (первая постановка и повтор
   * с тем же телом — свежая ссылка). Иначе RD присылает `upload: null`, и здесь тоже null;
   * что делать дальше, решает вызывающий по `state`.
   */
  upload: RdUploadTarget | null;
};

function makeUploadTarget(
  item: z.infer<typeof uploadItemSchema>,
  xRequestId: string | null,
): RdUploadTarget {
  const method = (item.method ?? 'PUT').toUpperCase();
  if (method !== 'PUT') {
    throw badResponse('create', 'RD выдал ссылку загрузки не для PUT', xRequestId);
  }
  // Адрес ссылки здесь не проверяется: допустимость (только https; http — лишь при
  // http-адресе RD_BASE_URL) решает `uploadFile` до отправки байтов. Отказ на создании
  // не дал бы вызывающему записать `request_id`, и заявку у RD было бы нечем отменить.
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(item.required_headers ?? {})) {
    if (typeof value !== 'string') {
      throw badResponse('create', 'RD выдал заголовки загрузки в неверном формате', xRequestId);
    }
    headers[name] = value;
  }
  const target = {
    method: 'PUT' as const,
    expiresIn: item.expires_in ?? null,
  } as RdUploadTarget;
  Object.defineProperty(target, 'url', { value: item.url, enumerable: false });
  Object.defineProperty(target, 'requiredHeaders', {
    value: Object.freeze(headers),
    enumerable: false,
  });
  return target;
}

export function parseCreateResponse(json: unknown, xRequestId: string | null): RdCreateResponse {
  const r = createSchema.safeParse(json);
  if (!r.success) {
    throw badResponse(
      'create',
      `неожиданный ответ создания заявки (${describeIssues(r.error)})`,
      xRequestId,
    );
  }
  const d = r.data;
  // Ссылку читаем и проверяем ТОЛЬКО пока запрос ждёт загрузки. Повторный POST по уже
  // принятому/закрытому запросу отдаёт `upload: null` или ненужное (протухшее, странное):
  // вызывающий его не читает, и отказывать из-за него нельзя — иначе «прошлый /complete
  // прошёл, ответ потерялся» превратился бы в ошибку.
  let upload: RdUploadTarget | null = null;
  if (d.state === 'uploading') {
    if (d.upload === null || d.upload === undefined) {
      throw badResponse('create', 'RD не выдал ссылку загрузки', xRequestId);
    }
    const item = uploadItemSchema.safeParse(d.upload);
    if (!item.success) {
      throw badResponse('create', 'RD выдал ссылку загрузки в неверном формате', xRequestId);
    }
    upload = makeUploadTarget(item.data, xRequestId);
  }
  return {
    requestId: d.request_id,
    duplicate: d.duplicate ?? false,
    state: d.state,
    upload,
  };
}

// ----------------------------------------------------------------------- статус

const nonNegInt = lenient(z.number().int().nonnegative());

const statusSchema = z
  .object({
    request_id: lenient(z.string()),
    external_request_id: lenient(z.string()),
    state: z.string().min(1),
    terminal: lenient(z.boolean()),
    result_available: lenient(z.boolean()),
    poll_after_sec: lenient(z.number().nonnegative()),
    waiting_reason: lenient(z.string()),
    cancel_requested: lenient(z.boolean()),
    pages: lenient(
      z.object({ total: nonNegInt, recognized: nonNegInt, failed: nonNegInt }).passthrough(),
    ),
    file: lenient(
      z
        .object({
          file_name: lenient(z.string()),
          mime_type: lenient(z.string()),
          detected_mime_type: lenient(z.string()),
          size_bytes: lenient(z.number().nonnegative()),
          sha256: lenient(z.string()),
        })
        .passthrough(),
    ),
    error: lenient(
      z.object({ code: lenient(z.string()), message: lenient(z.string()) }).passthrough(),
    ),
    created_at: lenient(z.string()),
    updated_at: lenient(z.string()),
    completed_at: lenient(z.string()),
  })
  .passthrough();

export type RdStatusPages = {
  /** Листов в файле; null — ещё не посчитаны (до `rendering`). */
  total: number | null;
  recognized: number | null;
  failed: number | null;
};

export type RdStatusFile = {
  fileName: string | null;
  mimeType: string | null;
  /** Тип по байтам (после приёма); до него null. */
  detectedMimeType: string | null;
  sizeBytes: number | null;
  sha256: string | null;
};

export type RdStatus = {
  requestId: string | null;
  externalRequestId: string | null;
  /** Одно из `RD_OCR_STATES`; незнакомое состояние передаётся как есть. */
  state: string;
  terminal: boolean;
  /** RD: `true` ровно в `completed` и `completed_with_issues`. Нет поля — выводится из состояния. */
  resultAvailable: boolean;
  pollAfterSec: number | null;
  /** Причина ожидания (ожидание, не ошибка); незнакомая — строкой как есть. */
  waitingReason: string | null;
  /** `true` — отмена заказана после запуска, `canceled` появится через один-два опроса. */
  cancelRequested: boolean;
  pages: RdStatusPages | null;
  file: RdStatusFile | null;
  /** Ошибка заявки: код и очищенный текст (≤ 300). */
  error: { code: string | null; message: string | null } | null;
  createdAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
  /** Весь JSON статуса как пришёл — его хранит вызывающий в `last_status`. */
  raw: unknown;
};

export function parseStatus(op: RdOp, json: unknown, xRequestId: string | null): RdStatus {
  const r = statusSchema.safeParse(json);
  if (!r.success) {
    throw badResponse(
      op,
      `неожиданный ответ о статусе заявки (${describeIssues(r.error)})`,
      xRequestId,
    );
  }
  const d = r.data;
  return {
    requestId: d.request_id ?? null,
    externalRequestId: d.external_request_id ?? null,
    state: d.state,
    terminal: d.terminal ?? isRdOcrTerminalState(d.state),
    resultAvailable:
      d.result_available ?? (RD_OCR_RESULT_STATES as readonly string[]).includes(d.state),
    pollAfterSec: d.poll_after_sec ?? null,
    waitingReason: d.waiting_reason ?? null,
    cancelRequested: d.cancel_requested ?? false,
    pages: d.pages
      ? {
          total: d.pages.total ?? null,
          recognized: d.pages.recognized ?? null,
          failed: d.pages.failed ?? null,
        }
      : null,
    file: d.file
      ? {
          fileName: d.file.file_name ?? null,
          mimeType: d.file.mime_type ?? null,
          detectedMimeType: d.file.detected_mime_type ?? null,
          sizeBytes: d.file.size_bytes ?? null,
          sha256: d.file.sha256 ?? null,
        }
      : null,
    error: d.error
      ? {
          code: safeRdCode(d.error.code),
          message: d.error.message ? sanitizeRdText(d.error.message) : null,
        }
      : null,
    createdAt: d.created_at ?? null,
    updatedAt: d.updated_at ?? null,
    completedAt: d.completed_at ?? null,
    raw: json,
  };
}

// --------------------------------------------------------------------- результат

const resultPageSchema = z
  .object({
    page_index: z.number().int().nonnegative(),
    status: z.string().min(1),
    markdown: lenient(z.string()),
    text: lenient(z.string()),
    blank: lenient(z.boolean()),
    reason: lenient(z.string()),
    layout: z.unknown(),
    executors: z.unknown(),
  })
  .passthrough();

const resultSchema = z
  .object({
    schema_version: z.string(),
    request_id: lenient(z.string()),
    state: lenient(z.string()),
    page_count: nonNegInt,
    pages: z.array(resultPageSchema),
    markdown: lenient(z.string()),
    text: lenient(z.string()),
    recognition: lenient(
      z
        .object({
          job_id: lenient(z.string()),
          model_id: lenient(z.string()),
          prompt_profile_id: lenient(z.string()),
          refinement: lenient(z.boolean()),
        })
        .passthrough(),
    ),
    generated_at: lenient(z.string()),
  })
  .passthrough();

/** Лист результата. Значения как отдал RD: ничего не нормализуется и не правится. */
export type RdOcrPage = {
  /** С нуля, внутри файла. */
  pageIndex: number;
  /** `recognized` | `failed` | `non_retriable` | `missing` (`RD_OCR_PAGE_STATUSES`); иное — как есть. */
  status: string;
  /** `recognized` — текст (у пустого листа — пустая строка, `blank: true`); иначе null. */
  markdown: string | null;
  text: string | null;
  /** `true` — на листе нет читаемого текста (статус при этом `recognized`). */
  blank: boolean;
  /** Причина у `failed` / `non_retriable` / `missing` (`output_truncated`, `page_render_failed`, `not_recognized`…). */
  reason: string | null;
  /** Разметка модели по регионам как пришла; null — разметки нет. Читать необязательно. */
  layout: unknown;
  /** Где посчитан лист (`[{phase, endpoint_id, kind}]`): диагностика, как пришло. */
  executors: unknown;
  /** Объект листа целиком (незнакомые поля сохраняются). */
  raw: Record<string, unknown>;
};

export type RdOcrRecognition = {
  jobId: string | null;
  modelId: string | null;
  promptProfileId: string | null;
  refinement: boolean | null;
};

export type RdOcrResult = {
  schemaVersion: string;
  requestId: string | null;
  state: string | null;
  pageCount: number | null;
  /** В порядке `page_index` по возрастанию. */
  pages: RdOcrPage[];
  /** Распознанные непустые листы, склеенные пустой строкой (как у RD). */
  markdown: string | null;
  text: string | null;
  recognition: RdOcrRecognition | null;
  generatedAt: string | null;
  /** Весь разобранный JSON как пришёл (незнакомые поля сохраняются). */
  raw: unknown;
};

/**
 * Разбор результата `rdweb.document_ocr.result.v1` из текста тела (`getResult().raw`).
 * Терпимый: незнакомые поля сохраняются (`raw` у результата и у каждого листа), статус
 * листа и состояние не сверяются со списком. Строго только то, без чего листы не
 * прочитать: JSON, `schema_version`, массив `pages`, `page_index` (целое ≥ 0, без
 * повторов) и `status` каждого листа. Бросает `RdError` (`op: 'result'`):
 * `result_schema_unsupported` — другая версия схемы (её нечем разбирать, показать можно
 * только сырой JSON); `bad_response` — не JSON или структура листов неверна. В тексте
 * ошибки нет значений полей (там данные документа), только пути и версия схемы.
 */
export function parseOcrResult(raw: string, xRequestId: string | null = null): RdOcrResult {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw badResponse('result', 'результат RD не JSON', xRequestId);
  }
  // Версию читаем до полной проверки: «другая схема» — отдельная понятная ошибка, а не
  // россыпь «неверная структура».
  const version =
    json && typeof json === 'object' && !Array.isArray(json)
      ? (json as Record<string, unknown>).schema_version
      : undefined;
  if (typeof version !== 'string') {
    throw badResponse('result', 'в результате RD нет schema_version', xRequestId);
  }
  if (version !== RD_OCR_RESULT_SCHEMA) {
    throw new RdError({
      op: 'result',
      code: RD_LOCAL_CODES.schemaUnsupported,
      message: `RD отдал схему результата «${sanitizeRdText(version, [], 80)}», окно разбирает ${RD_OCR_RESULT_SCHEMA}`,
      xRequestId,
    });
  }
  const r = resultSchema.safeParse(json);
  if (!r.success) {
    throw badResponse(
      'result',
      `неожиданная структура результата (${describeIssues(r.error)})`,
      xRequestId,
    );
  }
  const d = r.data;
  const seen = new Set<number>();
  for (const p of d.pages) {
    if (seen.has(p.page_index)) {
      throw badResponse('result', 'в результате повторяется page_index', xRequestId);
    }
    seen.add(p.page_index);
  }
  const pages: RdOcrPage[] = d.pages
    .map((p) => ({
      pageIndex: p.page_index,
      status: p.status,
      markdown: p.markdown ?? null,
      text: p.text ?? null,
      blank: p.blank ?? false,
      reason: p.reason ?? null,
      layout: p.layout ?? null,
      executors: p.executors ?? null,
      raw: p as Record<string, unknown>,
    }))
    .sort((a, b) => a.pageIndex - b.pageIndex);
  return {
    schemaVersion: d.schema_version,
    requestId: d.request_id ?? null,
    state: d.state ?? null,
    pageCount: d.page_count ?? null,
    pages,
    markdown: d.markdown ?? null,
    text: d.text ?? null,
    recognition: d.recognition
      ? {
          jobId: d.recognition.job_id ?? null,
          modelId: d.recognition.model_id ?? null,
          promptProfileId: d.recognition.prompt_profile_id ?? null,
          refinement: d.recognition.refinement ?? null,
        }
      : null,
    generatedAt: d.generated_at ?? null,
    raw: json,
  };
}
