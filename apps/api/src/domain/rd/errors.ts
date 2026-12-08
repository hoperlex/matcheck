/**
 * Ошибка клиента RD — единственный класс, который выходит из `domain/rd/client.ts`.
 *
 * Зачем отдельный класс с белым списком. Исключение уходит дальше сразу в
 * несколько мест: в `error_message` прогона (БД и ответы API), в журнал и — если
 * оно дошло до обработчика — в `http_5xx` и Sentry (`beforeSend` не чистит
 * `event.exception`). Поэтому в нём нет ничего, кроме полей ниже: ни URL (в
 * ссылке загрузки подпись `X-Amz-Signature`), ни заголовков (там токен), ни тела
 * ответа (там данные документа и XML S3 со `StringToSign`), ни `cause` (его
 * сообщение несёт адрес запроса). Текст `message` собирается ТОЛЬКО из этих полей.
 * Образец духа — `domain/edo/diadoc.http.ts`: «тела ответов в исключения не
 * попадают».
 */

export type RdOp =
  /** Сам клиент (настройка, не вызов RD). */
  'client' | 'capabilities' | 'create' | 'upload' | 'complete' | 'status' | 'result' | 'cancel';

const OP_LABEL: Record<RdOp, string> = {
  client: 'клиент RD',
  capabilities: 'capabilities',
  create: 'создание заявки',
  upload: 'загрузка файла',
  complete: 'подтверждение загрузки',
  status: 'статус заявки',
  result: 'результат',
  cancel: 'отмена',
};

/** Коды, которые выдумываем мы (у RD и S3 такого кода быть не может). */
export const RD_LOCAL_CODES = {
  network: 'network_error',
  timeout: 'timeout',
  etagMismatch: 'etag_mismatch',
  badResponse: 'bad_response',
  redirect: 'redirect_not_followed',
  requestInvalid: 'request_invalid',
  tooLarge: 'response_too_large',
  uploadFailed: 'upload_failed',
  /** Вызывающий код отменил вызов (`signal`); повторять не нужно. */
  aborted: 'aborted',
  /** Токен или адрес потеряны (например, конфиг скопирован spread'ом). */
  configInvalid: 'config_invalid',
  /** Результат RD другой версии схемы: разобрать нечем (`parseOcrResult`). */
  schemaUnsupported: 'result_schema_unsupported',
} as const;

/** `409` у `/result` — запрос ещё не терминален: не ошибка заявки, опрос продолжается. */
export const RD_CODE_RESULT_NOT_READY = 'result_not_ready';
/**
 * `409` у `/result` — запрос терминален, а распознавания не было (отказ приёма, отмена
 * до запуска, `expired`): результата не будет, повтор ничего не изменит.
 */
export const RD_CODE_RESULT_UNAVAILABLE = 'result_unavailable';

/**
 * Предел ожидания ЗАЯВКИ ФАЙЛА от её отправки (`submitted_at`), минуты. У RD OCR v1 нет
 * срока обработки (раньше он был двухчасовой, отсюда прежние 150 минут), поэтому порог —
 * наш: 6 ч, пока RD не назовёт свой. Прогон закрывает «брошенную» заявку локально и
 * пытается отменить её в RD. Использует Э2б (`runs*.ts`); здесь только значение.
 */
export const RD_OCR_ABANDON_AFTER_MINUTES = 360;

export const RD_MESSAGE_MAX = 300;

/** Код из ответа RD/S3: только безопасные символы и короткая длина. */
const SAFE_CODE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

export function safeRdCode(value: unknown): string | null {
  return typeof value === 'string' && SAFE_CODE.test(value) ? value : null;
}

const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]*/gi;
const TOKEN_RE = /\brdext_[A-Za-z0-9._~+/=-]*/gi;
const BEARER_RE = /\bBearer\s+\S+/gi;
const AMZ_PARAM_RE = /\bX-Amz-[A-Za-z0-9-]+=[^\s&"'<>]*/gi;

/**
 * Очистка текста из ответа RD перед тем, как он станет частью ошибки: ссылки,
 * токены и подписи заменяются метками, затем пробелы схлопываются и текст
 * обрезается до 300 символов. Очистка идёт ДО обрезки — иначе половина ссылки
 * проскочила бы за границу. `secrets` — точные значения (токен клиента, ссылка
 * загрузки), которые нельзя показывать ни в каком виде.
 */
export function sanitizeRdText(
  text: string,
  secrets: readonly string[] = [],
  max = RD_MESSAGE_MAX,
): string {
  let out = text;
  for (const secret of secrets) {
    // typeof: секрет мог потеряться (spread не копирует неперечисляемые свойства).
    if (typeof secret === 'string' && secret.length >= 6) out = out.split(secret).join('[скрыто]');
  }
  out = out
    .replace(URL_RE, '[ссылка]')
    .replace(AMZ_PARAM_RE, '[подпись]')
    .replace(BEARER_RE, 'Bearer [скрыто]')
    .replace(TOKEN_RE, '[токен]')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

export type RdErrorInit = {
  op: RdOp;
  /** Код RD/S3 (`detail.code`, `<Code>`) либо наш локальный (`RD_LOCAL_CODES`). */
  code: string;
  /** Текст RD: сюда кладут только то, что прошло `sanitizeRdText`. */
  message?: string | null;
  httpStatus?: number | null;
  xRequestId?: string | null;
  fileIndex?: number | null;
  retryAfterSec?: number | null;
  /** Сеть, таймаут, 5xx, 429, `etag_mismatch`: повтор позже имеет смысл. */
  transient?: boolean;
};

export type RdErrorJson = {
  op: RdOp;
  httpStatus: number | null;
  code: string;
  message: string;
  xRequestId: string | null;
  fileIndex: number | null;
  retryAfterSec: number | null;
  transient: boolean;
};

export class RdError extends Error {
  readonly op: RdOp;
  readonly httpStatus: number | null;
  /** Всегда непустая строка: код RD, код S3 либо `http_<статус>` / локальный код. */
  readonly code: string;
  readonly xRequestId: string | null;
  readonly fileIndex: number | null;
  readonly retryAfterSec: number | null;
  readonly transient: boolean;

  constructor(init: RdErrorInit) {
    const httpStatus = init.httpStatus ?? null;
    const fileIndex = init.fileIndex ?? null;
    const retryAfterSec = init.retryAfterSec ?? null;
    const xRequestId = init.xRequestId ?? null;
    const note = init.message ? sanitizeRdText(init.message) : '';
    // Единственное место, где собирается текст. Только поля из белого списка.
    const text =
      `RD, ${OP_LABEL[init.op]}` +
      (httpStatus !== null ? `: HTTP ${httpStatus}` : '') +
      ` ${init.code}` +
      (note ? ` — ${note}` : '') +
      (fileIndex !== null ? ` (файл ${fileIndex + 1})` : '') +
      (retryAfterSec !== null ? `; повтор не раньше чем через ${retryAfterSec} с` : '') +
      (xRequestId ? `; X-Request-ID ${sanitizeRdText(xRequestId, [], 80)}` : '');
    super(text);
    this.op = init.op;
    this.httpStatus = httpStatus;
    this.code = init.code;
    this.xRequestId = xRequestId;
    this.fileIndex = fileIndex;
    this.retryAfterSec = retryAfterSec;
    this.transient = init.transient ?? false;
  }

  toJSON(): RdErrorJson {
    return {
      op: this.op,
      httpStatus: this.httpStatus,
      code: this.code,
      message: this.message,
      xRequestId: this.xRequestId,
      fileIndex: this.fileIndex,
      retryAfterSec: this.retryAfterSec,
      transient: this.transient,
    };
  }
}

// `name` — на прототипе, не собственным перечисляемым свойством: в `Object.keys(err)`,
// выводе pino и `JSON.stringify` остаются только поля белого списка.
Object.defineProperty(RdError.prototype, 'name', { value: 'RdError' });

export function isRdError(value: unknown): value is RdError {
  return value instanceof RdError;
}

// ---------------------------------------------------------------- коды отказа RD OCR v1

/**
 * Поможет ли повтор для терминального отказа заявки (контракт OCR v1, §6):
 * - `no` — нет: файл или документ не годятся, повторная постановка вернёт то же;
 * - `new_key` — перепоставить под новым ключом (`<id>:r2`, `:r3`…): сбой был у RD или
 *   байты не дошли целыми;
 * - `new_key_later` — то же, но не сразу: RD сейчас не смог распознать.
 */
export type RdFailureRetry = 'no' | 'new_key' | 'new_key_later';

export type RdFailureInfo = {
  retry: RdFailureRetry;
  /** Коротко по-русски, для `error_message` прогона. Без данных документа. */
  text: string;
};

/**
 * `error.code` терминального запроса (`failed`, а также `expired` — `upload_expired`),
 * таблица §6 контракта один в один.
 */
export const RD_OCR_FAILURE_CODES = {
  too_many_pages: { retry: 'no', text: 'в файле больше страниц, чем принимает RD' },
  pdf_encrypted: { retry: 'no', text: 'PDF защищён паролем' },
  empty_document: { retry: 'no', text: 'в документе нет страниц' },
  corrupt_file: { retry: 'no', text: 'файл повреждён' },
  image_too_large: { retry: 'no', text: 'изображение больше допустимого числа пикселей' },
  image_too_small: { retry: 'no', text: 'сторона изображения меньше допустимой' },
  content_mismatch: { retry: 'new_key', text: 'загруженные байты не совпали с заявленными' },
  unsupported_content: { retry: 'no', text: 'формат файла RD не поддерживает' },
  source_missing: { retry: 'new_key', text: 'файл пропал в RD до обработки' },
  intake_failed: { retry: 'new_key', text: 'приём файла не удался (сбой RD)' },
  // «Обычно нет»: страницы не отрисовались, у того же файла повторится то же.
  document_render_failed: { retry: 'no', text: 'RD не смог отрисовать страницы' },
  no_recognizable_pages: { retry: 'no', text: 'распознавать нечего' },
  recognition_failed: { retry: 'new_key_later', text: 'RD не распознал ни одной страницы' },
  job_canceled: { retry: 'new_key', text: 'распознавание отменено в RD оператором' },
  job_missing: { retry: 'new_key', text: 'запуск распознавания удалён в RD до завершения' },
  upload_expired: { retry: 'new_key', text: 'загрузка не подтверждена за отведённый срок' },
} as const satisfies Record<string, RdFailureInfo>;

export type RdFailureCode = keyof typeof RD_OCR_FAILURE_CODES;

export type RdFailureClass =
  | ({ known: true; code: RdFailureCode } & RdFailureInfo)
  | { known: false; code: string | null; retry: 'unknown'; text: string };

/** Классификация `error.code` терминальной заявки; незнакомый код — `retry: 'unknown'`. */
export function classifyRdFailureCode(code: string | null | undefined): RdFailureClass {
  if (code && Object.prototype.hasOwnProperty.call(RD_OCR_FAILURE_CODES, code)) {
    const key = code as RdFailureCode;
    return { known: true, code: key, ...RD_OCR_FAILURE_CODES[key] };
  }
  return {
    known: false,
    code: code ?? null,
    retry: 'unknown',
    text: 'RD закрыл заявку с неизвестным кодом',
  };
}

// ---------------------------------------------------------------- отказы вызовов RD

/**
 * Что значит отказ вызова клиента (таблицы `POST /requests`, `complete`, `result` контракта
 * OCR v1 и транспорт). Решать по `kind`, а не по тексту.
 * - `backlog` — `429` (`client_backlog_full`, `rate_limited`): RD занят, ждать `retryAfterSec`
 *   и повторить ТЕМ ЖЕ запросом; попытку не тратить;
 * - `unavailable` — сеть, таймаут, `5xx`, в том числе `503 storage_unavailable` /
 *   `database_unavailable`, и `etag_mismatch`: временный сбой, повтор позже;
 * - `disabled` — `404 document_ocr_disabled` / `recognition_mode_disabled`: контур или режим
 *   выключены в RD; отложить заявку тем же телом, попыток не тратить;
 * - `access` — `401` / `403` (токен, права `dococr:*`, внешний проект): настройка на стороне RD;
 * - `rejected` — RD отверг тело или файл (`409 request_conflict`, `413 file_too_large`, `422
 *   invalid_request` / `unsupported_media_type` / `recognition_mode_not_allowed` /
 *   `content_mismatch` / `unsupported_content`): тем же телом повтор даст то же;
 * - `upload_pending` — `complete` до того, как объект появился (`409 upload_missing`): повторить
 *   `complete` через несколько секунд;
 * - `reupload` — `complete`: пустой или не того размера объект (`422 upload_empty` /
 *   `size_mismatch`): перезалить байты (свежая ссылка — повторный `POST`) и снова `complete`;
 * - `not_found` — `404 request_not_found`: заявки нет или она не наша;
 * - `invalid_state` — `409 invalid_state`: запрос уже `canceled` или `expired`;
 * - `result_not_ready` — `409` у `/result`: запрос ещё не терминален, опрос продолжается;
 * - `result_unavailable` — `409` у `/result`: терминален, распознавания не было, результата
 *   не будет;
 * - `local` — наши коды (`aborted`, `config_invalid`, `bad_response`, `response_too_large`,
 *   `request_invalid`, редирект): к RD повтор не относится;
 * - `unknown` — остальное: повтор по `err.transient`.
 */
export type RdCallErrorKind =
  | 'backlog'
  | 'unavailable'
  | 'disabled'
  | 'access'
  | 'rejected'
  | 'upload_pending'
  | 'reupload'
  | 'not_found'
  | 'invalid_state'
  | 'result_not_ready'
  | 'result_unavailable'
  | 'local'
  | 'unknown';

export type RdCallErrorClass = {
  kind: RdCallErrorKind;
  /**
   * Тот же вызов, повторённый позже (после `retryAfterSec` или обычной паузы), может
   * пройти. `false` — повтор тем же запросом бессмыслен (нужны правка, перезаливка или
   * новый ключ).
   */
  retrySame: boolean;
};

const LOCAL_CALL_CODES: ReadonlySet<string> = new Set([
  RD_LOCAL_CODES.aborted,
  RD_LOCAL_CODES.configInvalid,
  RD_LOCAL_CODES.badResponse,
  RD_LOCAL_CODES.tooLarge,
  RD_LOCAL_CODES.requestInvalid,
  RD_LOCAL_CODES.redirect,
  RD_LOCAL_CODES.schemaUnsupported,
]);

export function classifyRdError(err: RdError): RdCallErrorClass {
  const { httpStatus: status, code } = err;
  if (LOCAL_CALL_CODES.has(code)) return { kind: 'local', retrySame: false };
  if (status === 429) return { kind: 'backlog', retrySame: true };
  if (
    code === RD_LOCAL_CODES.network ||
    code === RD_LOCAL_CODES.timeout ||
    code === RD_LOCAL_CODES.etagMismatch ||
    (status !== null && status >= 500)
  ) {
    return { kind: 'unavailable', retrySame: true };
  }
  if (status === 401 || status === 403) return { kind: 'access', retrySame: false };
  if (code === 'document_ocr_disabled' || code === 'recognition_mode_disabled') {
    return { kind: 'disabled', retrySame: true };
  }
  if (code === RD_CODE_RESULT_NOT_READY) return { kind: 'result_not_ready', retrySame: true };
  if (code === RD_CODE_RESULT_UNAVAILABLE) return { kind: 'result_unavailable', retrySame: false };
  if (code === 'request_not_found') return { kind: 'not_found', retrySame: false };
  if (code === 'invalid_state') return { kind: 'invalid_state', retrySame: false };
  if (code === 'upload_missing') return { kind: 'upload_pending', retrySame: true };
  if (code === 'upload_empty' || code === 'size_mismatch') {
    return { kind: 'reupload', retrySame: false };
  }
  if (
    code === 'request_conflict' ||
    code === 'file_too_large' ||
    code === 'invalid_request' ||
    code === 'unsupported_media_type' ||
    code === 'recognition_mode_not_allowed' ||
    code === 'content_mismatch' ||
    code === 'unsupported_content'
  ) {
    return { kind: 'rejected', retrySame: false };
  }
  return { kind: 'unknown', retrySame: err.transient };
}

const NETWORK_TEXT: Record<string, string> = {
  ENOTFOUND: 'имя хоста не разрешается (DNS)',
  ECONNREFUSED: 'соединение отклонено',
  ECONNRESET: 'соединение оборвано',
  ETIMEDOUT: 'соединение не установилось (таймаут сети)',
  EAI_AGAIN: 'временный сбой DNS',
  EHOSTUNREACH: 'хост недостижим',
  ENETUNREACH: 'сеть недостижима',
  EPIPE: 'соединение закрыто сервером',
  CERT_HAS_EXPIRED: 'сертификат сервера просрочен',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'не проверяется сертификат сервера',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'самоподписанный сертификат сервера',
  UND_ERR_CONNECT_TIMEOUT: 'соединение не установилось за отведённое время',
  UND_ERR_SOCKET: 'сервер закрыл соединение',
  UND_ERR_HEADERS_TIMEOUT: 'сервер не прислал ответ вовремя',
  UND_ERR_BODY_TIMEOUT: 'ответ сервера оборвался на середине',
};

/**
 * Сбой транспорта (`fetch` бросил) → RdError. Исходная ошибка и её `cause` в
 * результат НЕ попадают: у undici в них бывают адрес и заголовки. Из `cause`
 * берётся только короткий код вида `ECONNREFUSED`.
 */
export function rdTransportError(
  op: RdOp,
  err: unknown,
  fileIndex?: number | null,
  /** true — сбой при чтении тела ответа: TypeError там означает обрыв, а не плохой запрос. */
  duringBody = false,
): RdError {
  const name = err instanceof Error ? err.name : '';
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new RdError({
      op,
      code: RD_LOCAL_CODES.timeout,
      message: 'истекло время ожидания ответа',
      fileIndex: fileIndex ?? null,
      transient: true,
    });
  }
  const cause = err instanceof Error ? (err as { cause?: unknown }).cause : undefined;
  // TypeError без cause — не сеть, а негодные аргументы запроса (например,
  // недопустимый символ в заголовке): повтор не поможет, а текст исходной ошибки
  // может содержать значение заголовка.
  if (!duringBody && err instanceof TypeError && cause === undefined) {
    return new RdError({
      op,
      code: RD_LOCAL_CODES.requestInvalid,
      message: 'не удалось сформировать запрос',
      fileIndex: fileIndex ?? null,
    });
  }
  const causeCode =
    cause && typeof cause === 'object' && 'code' in cause
      ? String((cause as { code: unknown }).code)
      : '';
  const known = NETWORK_TEXT[causeCode];
  return new RdError({
    op,
    code: RD_LOCAL_CODES.network,
    message: known ?? 'сетевая ошибка',
    fileIndex: fileIndex ?? null,
    transient: true,
  });
}
