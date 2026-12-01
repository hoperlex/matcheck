import { z } from 'zod';
import { RD_LOCAL_CODES, RdError, safeRdCode, sanitizeRdText, type RdOp } from './errors.js';

/**
 * Терпимый разбор ответов RD. Правила (итоговый отчёт RD, §5.1): незнакомые поля
 * игнорируем и сохраняем (`passthrough`, плюс сырой JSON рядом с разобранным),
 * необязательные поля (`execution`, `pages.items`, `features`) считаем
 * необязательными, незнакомое значение — как есть. Обязательно ровно то, без чего
 * вызывающий код не может работать; нет его — `RdError('bad_response')` без
 * значений полей (в них могут быть данные документа).
 */

/** Терминальные состояния заявки RD — на случай, если `terminal` не прислали. */
export const RD_TERMINAL_STATES: readonly string[] = ['completed', 'failed', 'canceled', 'expired'];

export const RD_RESULT_SCHEMA_V2 = 'rdweb.document_extraction.v2';

const lenient = <T extends z.ZodTypeAny>(schema: T) => schema.nullish().catch(null);

// ---------------------------------------------------------------- capabilities

const capabilitiesSchema = z
  .object({
    enabled: z.boolean(),
    max_file_bytes: z.number().nonnegative(),
    max_pages: z.number().nonnegative(),
    max_files: lenient(z.number().int().positive()),
    allowed_mime_types: lenient(z.array(z.unknown())),
    document_types: lenient(z.array(z.unknown())),
    max_prompt_hint_chars: lenient(z.number().nonnegative()),
    result_schema_version: lenient(z.string()),
    features: lenient(z.array(z.unknown())),
  })
  .passthrough();

export type RdCapabilities = {
  enabled: boolean;
  /** Лимит на ВСЕ файлы заявки вместе (итоговый отчёт RD, §3), не на каждый. */
  maxFileBytes: number;
  maxPages: number;
  /** Нет в ответе (RD до выпуска `files`) — 1: заявка с одним файлом. */
  maxFiles: number;
  allowedMimeTypes: string[];
  documentTypes: string[];
  maxPromptHintChars: number;
  /** Нет в ответе — пустая строка (проверка версии выдаст предупреждение). */
  resultSchemaVersion: string;
  /** Нет в ответе — `[]`: новые поля запроса не отправляем. */
  features: string[];
  /** Весь ответ как пришёл (хранит и показывает Б3). */
  raw: unknown;
};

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
    enabled: d.enabled,
    maxFileBytes: d.max_file_bytes,
    maxPages: d.max_pages,
    maxFiles: d.max_files ?? 1,
    allowedMimeTypes: strings(d.allowed_mime_types),
    documentTypes: strings(d.document_types),
    maxPromptHintChars: d.max_prompt_hint_chars ?? 2000,
    resultSchemaVersion: d.result_schema_version ?? '',
    features: strings(d.features),
    raw: json,
  };
}

// --------------------------------------------------------------------- создание

/** Элемент ссылки разбирается строго: молча подставить чужой file_index нельзя. */
const uploadItemSchema = z
  .object({
    file_index: z.number().int().nonnegative().nullish(),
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
    uploads: z.unknown(),
  })
  .passthrough();

/**
 * Куда и как загружать один файл. `url` и `requiredHeaders` — НЕ перечисляемые
 * свойства: ссылка подписана (`X-Amz-Signature`), и случайный
 * `JSON.stringify(ответ)` или `logger.info({ ответ })` не должен её вынести.
 * Читать можно только явно: `target.url`. Копировать spread'ом (`{ ...target }`)
 * нельзя: неперечисляемые свойства теряются, `uploadFile` откажет с `bad_response`.
 */
export type RdUploadTarget = {
  fileIndex: number;
  method: 'PUT';
  readonly url: string;
  readonly requiredHeaders: Readonly<Record<string, string>>;
  expiresIn: number | null;
};

export type RdCreateResponse = {
  requestId: string;
  duplicate: boolean;
  state: string;
  /**
   * Ссылки на загрузку (всегда массив). Заявка, прошедшая стадию `uploading`,
   * ссылок не получает — массив пуст, это решает вызывающий по `state`.
   */
  uploads: RdUploadTarget[];
};

function makeUploadTarget(
  item: z.infer<typeof uploadItemSchema>,
  position: number,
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
    fileIndex: item.file_index ?? position,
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
  // Ссылки читаем и проверяем ТОЛЬКО пока заявка ждёт загрузки. Повторный POST по уже
  // принятой/закрытой заявке отдаёт состояние без ссылок или с ненужными (протухшими,
  // странными): вызывающий их не читает, и отказывать из-за них нельзя — иначе
  // «прошлый /complete прошёл, ответ потерялся» превратился бы в ошибку.
  const uploads: RdUploadTarget[] = [];
  if (d.state === 'uploading') {
    // `uploads[]` приходит всегда; запасной путь — одиночный `upload` как элемент 0.
    const rawItems =
      Array.isArray(d.uploads) && d.uploads.length > 0
        ? (d.uploads as unknown[])
        : d.upload !== null && d.upload !== undefined
          ? [d.upload]
          : [];
    rawItems.forEach((raw, i) => {
      const item = uploadItemSchema.safeParse(raw);
      if (!item.success) {
        throw badResponse('create', 'RD выдал ссылку загрузки в неверном формате', xRequestId);
      }
      uploads.push(makeUploadTarget(item.data, i, xRequestId));
    });
    if (uploads.length === 0) {
      throw badResponse('create', 'RD не выдал ссылок загрузки', xRequestId);
    }
    const seen = new Set<number>();
    for (const u of uploads) {
      if (seen.has(u.fileIndex)) {
        throw badResponse('create', 'RD выдал две ссылки на один файл', xRequestId);
      }
      seen.add(u.fileIndex);
    }
  }
  return {
    requestId: d.request_id,
    duplicate: d.duplicate ?? false,
    state: d.state,
    uploads,
  };
}

// ----------------------------------------------------------------------- статус

const statusSchema = z
  .object({
    state: z.string().min(1),
    terminal: lenient(z.boolean()),
    result_available: lenient(z.boolean()),
    poll_after_sec: lenient(z.number().nonnegative()),
    waiting_reason: lenient(z.string()),
    deadline_at: lenient(z.string()),
    progress: lenient(z.object({ run_kind: lenient(z.string()) }).passthrough()),
    error: lenient(
      z.object({ code: lenient(z.string()), message: lenient(z.string()) }).passthrough(),
    ),
  })
  .passthrough();

export type RdStatus = {
  state: string;
  terminal: boolean;
  resultAvailable: boolean;
  pollAfterSec: number | null;
  waitingReason: string | null;
  deadlineAt: string | null;
  /** Этап `progress.run_kind` (`ocr` → `extract`). */
  runKind: string | null;
  /** Ошибка заявки: код и очищенный текст (≤ 300). */
  error: { code: string | null; message: string | null } | null;
  /** Весь JSON статуса как пришёл — его хранит Б3 в `last_status`. */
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
    state: d.state,
    terminal: d.terminal ?? RD_TERMINAL_STATES.includes(d.state),
    resultAvailable: d.result_available ?? false,
    pollAfterSec: d.poll_after_sec ?? null,
    waitingReason: d.waiting_reason ?? null,
    deadlineAt: d.deadline_at ?? null,
    runKind: d.progress?.run_kind ?? null,
    error: d.error
      ? {
          code: safeRdCode(d.error.code),
          message: d.error.message ? sanitizeRdText(d.error.message) : null,
        }
      : null,
    raw: json,
  };
}
