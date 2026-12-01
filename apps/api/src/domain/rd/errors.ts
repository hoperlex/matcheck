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
} as const;

/** `409` — результат ещё не готов: не ошибка заявки, опрос продолжается. */
export const RD_CODE_RESULT_NOT_READY = 'result_not_ready';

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
