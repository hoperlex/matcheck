import { createHash } from 'node:crypto';
import {
  RD_LOCAL_CODES,
  RdError,
  rdTransportError,
  safeRdCode,
  sanitizeRdText,
  type RdOp,
} from './errors.js';
import {
  parseCapabilities,
  parseCreateResponse,
  parseStatus,
  type RdCapabilities,
  type RdCreateResponse,
  type RdStatus,
  type RdUploadTarget,
} from './parse.js';

/**
 * Клиент RD API `/api/document-ocr/v1` (контракт RD OCR v1, результат
 * `rdweb.document_ocr.result.v1`). Одна заявка — один файл. Только транспорт и разбор:
 * ничего не пишет в БД и ничего не логирует — журнал ведёт вызывающий код по белому
 * списку (`request_id`, `external_request_id`, `rd_state`, `error.code`, `X-Request-ID`).
 *
 * Утечки. Токен уходит ТОЛЬКО в заголовок `Authorization` вызовов к RD и
 * никогда на загрузку; ссылка загрузки подписана RD и сама несёт доступ. Из
 * исключений они исключены структурно: все ошибки — `RdError` с белым списком
 * полей (см. errors.ts), а тексты ответов проходят `sanitizeRdText`.
 */

export const RD_API_PREFIX = '/api/document-ocr/v1';

/** Сроки (план 1.5): JSON-вызовы — 15 с, результат — 30 с, загрузка — от 60 с. */
export const RD_JSON_TIMEOUT_MS = 15_000;
export const RD_RESULT_TIMEOUT_MS = 30_000;
export const RD_UPLOAD_MIN_TIMEOUT_MS = 60_000;

/** Срок загрузки: `max(60 с, размер / 1 МБ/с)`. */
export function uploadTimeoutMs(sizeBytes: number): number {
  return Math.max(RD_UPLOAD_MIN_TIMEOUT_MS, Math.ceil(sizeBytes / 1_048_576) * 1000);
}

/** Паузы быстрых повторов при сети/таймауте/5xx: до двух повторов. */
export const RD_FAST_RETRY_DELAYS_MS: readonly number[] = [500, 1500];
/**
 * `429` (и `503` с `Retry-After`) с `Retry-After` не дольше этого ждём в самом
 * клиенте и повторяем один раз; больше — сразу `RdError` с `retryAfterSec`.
 */
export const RD_MAX_INLINE_RETRY_AFTER_SEC = 5;

/**
 * Худший срок ВЫЗОВА целиком (а не одной попытки): начальная попытка + два
 * быстрых повтора + один повтор после `Retry-After`, каждая — на полный срок, и
 * все паузы между ними. Нужен Б3 для захвата опроса (`next_poll_at`) и бюджета
 * отправки: больше этого один вызов клиента не идёт (при сроках по умолчанию).
 */
export const RD_MAX_ATTEMPTS = 1 + RD_FAST_RETRY_DELAYS_MS.length + 1;
export function rdWorstCaseMs(attemptTimeoutMs: number): number {
  const pauses =
    RD_FAST_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0) + RD_MAX_INLINE_RETRY_AFTER_SEC * 1000;
  return RD_MAX_ATTEMPTS * attemptTimeoutMs + pauses;
}
/** Любой JSON-вызов (capabilities, создание, complete, статус, отмена): 4 × 15 с + 7 с = 67 с. */
export const RD_JSON_WORST_CASE_MS = rdWorstCaseMs(RD_JSON_TIMEOUT_MS);
/** `getResult`: 4 × 30 с + 7 с = 127 с. */
export const RD_RESULT_WORST_CASE_MS = rdWorstCaseMs(RD_RESULT_TIMEOUT_MS);
/** Загрузка одного файла: 4 × max(60 с, размер / 1 МБ/с) + 7 с. */
export function rdUploadWorstCaseMs(sizeBytes: number): number {
  return rdWorstCaseMs(uploadTimeoutMs(sizeBytes));
}
/** Один опрос заявки (`getStatus`, затем `getResult`): 67 с + 127 с = 194 с. */
export const RD_POLL_WORST_CASE_MS = RD_JSON_WORST_CASE_MS + RD_RESULT_WORST_CASE_MS;

const JSON_BODY_MAX = 2 * 1024 * 1024;
/**
 * Потолок тела результата: 16 МБ. Реальные результаты — сотни КБ; больший потолок
 * тянул бы за собой копии тела в памяти API (строка, JSON, параметр UPDATE) мимо
 * ограничителя процесса. Ниже не опускать: `response_too_large` у результата —
 * окончательный отказ (повтор тот же ответ вернёт), и слишком низкий потолок
 * оставил бы документ без результата навсегда.
 */
export const RD_RESULT_BODY_MAX_BYTES = 16 * 1024 * 1024;
const RESULT_BODY_MAX = RD_RESULT_BODY_MAX_BYTES;
const ERROR_BODY_MAX = 64 * 1024;

/**
 * Адрес и токен. ВНИМАНИЕ: `token` у `RdConfigured` (config.ts) — неперечисляемое
 * свойство; `{ ...config }` и `structuredClone(config)` его теряют. Передавайте
 * сам объект конфигурации либо `{ baseUrl: config.baseUrl, token: config.token }`.
 * Потерянный токен клиент ловит при создании (`config_invalid`).
 */
export type RdClientConfig = {
  baseUrl: string;
  /** Токен `rdext_…`; только в `Authorization` вызовов к RD. */
  token: string;
};

/** Необязательные настройки одного вызова. */
export type RdCallOptions = {
  /**
   * Внешняя отмена (срок отправки, закрытие процесса). Складывается со сроком
   * самого вызова; сработала — повторы и паузы прекращаются, идущая загрузка
   * рвётся, ошибка `RdError` с кодом `aborted` (не transient).
   */
  signal?: AbortSignal;
  /**
   * Номер файла в прогоне (с нуля): у RD v1 заявка одна на файл и в ответах RD номера
   * файла нет, поэтому метку для ошибок («файл N») ставит вызывающий. Попадает только в
   * `RdError.fileIndex`.
   */
  fileIndex?: number;
  /**
   * Только `getResult`: настоящий sha256 в `ETag`, который не совпал с телом, НЕ бросает
   * `etag_mismatch`, а отдаёт тело с `etagMismatch: true` — вызывающий решает сам (опрос
   * перечитывает один раз и сравнивает sha256 двух чтений). По умолчанию — как раньше, бросает.
   */
  tolerateEtagMismatch?: boolean;
};

export type RdClientOptions = {
  /** Подмена `fetch` (тесты). По умолчанию — глобальный. */
  fetchImpl?: typeof fetch;
  /** Подмена паузы (тесты). Получает `signal` вызова: пауза должна прерываться отменой. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Подмена сроков (тесты); по умолчанию — константы выше. */
  timeouts?: {
    jsonMs?: number;
    resultMs?: number;
    uploadMs?: (sizeBytes: number) => number;
  };
};

export type RdResultBody = {
  /** Тело результата ТЕКСТОМ как пришло (строгий UTF-8, BOM сохранён). */
  raw: string;
  /** Нормализованный `ETag` RD (без кавычек и `W/`, строчными); null — RD его не прислал. */
  etag: string | null;
  /**
   * true — `ETag` есть, это sha256 (64 hex) и он равен sha256 тела. false — `ETag`
   * не прислан либо это не sha256 (чужая метка): тело не проверено, но отдано.
   */
  etagVerified: boolean;
  /**
   * true — `ETag` — настоящий sha256, но не равен sha256 тела (только при
   * `tolerateEtagMismatch`; иначе такой ответ — `etag_mismatch`). Тогда `etagVerified: false`.
   */
  etagMismatch: boolean;
  /** Наш sha256 байтов тела (hex) — отдельно от `etag`, есть всегда. */
  sha256: string;
  xRequestId: string | null;
};

export type RdClient = {
  getCapabilities(
    opts?: RdCallOptions,
  ): Promise<{ capabilities: RdCapabilities; xRequestId: string | null }>;
  /** `body` — готовая строка JSON (`buildRdOcrRequestBody`), уходит байт в байт. */
  createRequest(
    body: string,
    opts?: RdCallOptions,
  ): Promise<{ request: RdCreateResponse; xRequestId: string | null }>;
  /**
   * PUT на ссылку S3: заголовки ровно `required_headers`, без `Authorization`.
   * `target` нельзя копировать spread'ом (`url` и `requiredHeaders` неперечисляемые).
   * Ошибка при отсутствии/негодности ссылки метится `opts.fileIndex`.
   */
  uploadFile(
    target: RdUploadTarget,
    bytes: Buffer,
    opts?: RdCallOptions,
  ): Promise<{ httpStatus: number; xRequestId: null }>;
  /**
   * `status` — null, если RD ответил `2xx` без разбираемого статуса. `409 upload_missing`
   * (объекта ещё нет) — повторить через несколько секунд; `409 invalid_state` — запрос уже
   * `canceled` / `expired`. Повтор после успеха безопасен.
   */
  completeRequest(
    requestId: string,
    opts?: RdCallOptions,
  ): Promise<{ status: RdStatus | null; xRequestId: string | null }>;
  /** Статус запроса; опрашивать не чаще `poll_after_sec`. */
  getStatus(
    requestId: string,
    opts?: RdCallOptions,
  ): Promise<{ status: RdStatus; xRequestId: string | null }>;
  /**
   * Тело результата (`rdweb.document_ocr.result.v1`) текстом; разбирает `parseOcrResult`.
   * `409 result_not_ready` (запрос ещё не терминален) и `409 result_unavailable`
   * (терминален, распознавания не было) приходят как `RdError`, не transient; различает их
   * `classifyRdError`. `failed` по распознаванию и отмена после запуска отдают результат по
   * листам, что успели, хотя `result_available` у них `false`. `ETag` — настоящий sha256 и
   * не совпал с телом — `etag_mismatch` (transient; при `tolerateEtagMismatch` — не ошибка, а
   * `etagMismatch: true`); `ETag` нет или это не sha256 — не ошибка: `etagVerified: false`,
   * решает вызывающий.
   */
  getResult(requestId: string, opts?: RdCallOptions): Promise<RdResultBody>;
  /**
   * До запуска (`launching`) отмена окончательна: `state: canceled`. После — флаг
   * `cancel_requested: true`, `canceled` появится через один-два опроса. Повтор безопасен.
   */
  cancelRequest(
    requestId: string,
    opts?: RdCallOptions,
  ): Promise<{ status: RdStatus | null; xRequestId: string | null }>;
};

type CallSpec = {
  op: RdOp;
  method: 'GET' | 'POST' | 'PUT';
  url: string;
  headers: Record<string, string>;
  body?: string | Buffer;
  timeoutMs: number;
  /** Потолок тела успешного ответа. */
  maxBody: number;
  fileIndex?: number | null;
  /** Значения, которые нельзя показывать ни в каком виде (токен, ссылка загрузки). */
  secrets: readonly string[];
  /** Внешняя отмена вызова. */
  signal?: AbortSignal | undefined;
};

type RawResponse = {
  status: number;
  bytes: Buffer;
  xRequestId: string | null;
  retryAfterSec: number | null;
  etag: string | null;
};

/** Пауза, которую прерывает `signal` (прервалась — просто выходим, вызывающий проверит отмену). */
const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });

const SAFE_REQUEST_ID_HEADER = /^[A-Za-z0-9._:/@+=-]{1,128}$/;

function cleanRequestIdHeader(value: string | null): string | null {
  return value && SAFE_REQUEST_ID_HEADER.test(value) ? value : null;
}

/**
 * `Retry-After`: секунды (в том числе дробные — округляются вверх) либо HTTP-дата
 * → целые секунды ≥ 0; нет/мусор — null. Дату разбираем только у строк с буквами:
 * `Date.parse('1.5')` в V8 даёт 2001 год, а это секунды.
 */
export function parseRetryAfterSec(header: string | null, now = Date.now()): number | null {
  if (!header) return null;
  const text = header.trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Math.min(Math.ceil(Number(text)), 86_400);
  if (!/[A-Za-z]/.test(text)) return null;
  const date = Date.parse(text);
  if (Number.isFinite(date)) return Math.min(Math.max(Math.ceil((date - now) / 1000), 0), 86_400);
  return null;
}

/** `ETag` без кавычек и `W/`, в нижнем регистре. */
function normalizeEtag(header: string | null): string | null {
  if (!header) return null;
  const value = header
    .trim()
    .replace(/^W\//i, '')
    .replace(/^"(.*)"$/, '$1')
    .trim();
  return value ? value.toLowerCase() : null;
}

type ParsedErrorBody = { code: string | null; message: string | null };

/**
 * Ошибка RD: основной конверт `{"detail": {"code","message"}}`, запасной путь —
 * `{"code","message"}` верхнего уровня. `detail` строкой (FastAPI по умолчанию) — только
 * текст. Кода нет — null.
 */
function parseErrorBody(text: string): ParsedErrorBody {
  const empty: ParsedErrorBody = { code: null, message: null };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return empty;
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return empty;
  const top = json as Record<string, unknown>;
  const detail = top.detail;
  const pick = (src: Record<string, unknown>): ParsedErrorBody => ({
    code: safeRdCode(src.code),
    message: typeof src.message === 'string' ? src.message : null,
  });
  if (detail && typeof detail === 'object' && !Array.isArray(detail)) {
    const inner = pick(detail as Record<string, unknown>);
    const outer = pick(top);
    return {
      code: inner.code ?? outer.code,
      message: inner.message ?? outer.message,
    };
  }
  if (typeof detail === 'string') return { ...pick(top), message: detail };
  if (Array.isArray(detail)) {
    // Ошибка проверки тела (FastAPI): только `msg` первого элемента, без `input`.
    const first = detail[0];
    const msg =
      first && typeof first === 'object' && typeof (first as { msg?: unknown }).msg === 'string'
        ? (first as { msg: string }).msg
        : null;
    return { ...pick(top), message: msg };
  }
  return pick(top);
}

/** `<Code>` из XML-ответа S3; остальное тело (в нём `StringToSign`) не читаем. */
function parseS3Code(text: string): string | null {
  const m = /<Code>\s*([A-Za-z0-9_.-]{1,64})\s*<\/Code>/.exec(text);
  return m ? m[1]! : null;
}

async function readCapped(
  res: Response,
  cap: number,
): Promise<{ bytes: Buffer; truncated: boolean }> {
  if (!res.body) return { bytes: Buffer.alloc(0), truncated: false };
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => undefined);
      return { bytes: Buffer.concat(chunks), truncated: true };
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return { bytes: Buffer.concat(chunks), truncated: false };
}

export function createRdClient(config: RdClientConfig, options: RdClientOptions = {}): RdClient {
  // Токен у RdConfigured неперечисляемый: `{ ...config }` его теряет, а TypeScript
  // этого не видит. Без проверки на RD ушло бы `Bearer undefined`, и администратора
  // отправили бы разбираться с доступом на стороне RD.
  if (
    typeof config?.token !== 'string' ||
    config.token === '' ||
    typeof config.baseUrl !== 'string' ||
    config.baseUrl === ''
  ) {
    throw new RdError({
      op: 'client',
      code: RD_LOCAL_CODES.configInvalid,
      message:
        'токен или адрес RD потеряны (конфигурацию нельзя копировать spread-ом: token неперечисляемый)',
    });
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const jsonMs = options.timeouts?.jsonMs ?? RD_JSON_TIMEOUT_MS;
  const resultMs = options.timeouts?.resultMs ?? RD_RESULT_TIMEOUT_MS;
  const uploadMs = options.timeouts?.uploadMs ?? uploadTimeoutMs;
  const apiRoot = `${config.baseUrl.replace(/\/+$/, '')}${RD_API_PREFIX}`;
  // Ссылка загрузки несёт байты документа с ПДн: только https. Исключение — когда
  // сам RD_BASE_URL на http (подставной RD в тестах): там и токен идёт без шифрования.
  const baseIsHttp = (() => {
    try {
      return new URL(config.baseUrl).protocol === 'http:';
    } catch {
      return false;
    }
  })();
  function uploadUrlAllowed(url: string): boolean {
    try {
      const protocol = new URL(url).protocol;
      return protocol === 'https:' || (protocol === 'http:' && baseIsHttp);
    } catch {
      return false;
    }
  }

  /** Ошибка отмены вызова внешним `signal` (не сбой RD и не таймаут). */
  function abortedError(spec: CallSpec): RdError {
    return new RdError({
      op: spec.op,
      code: RD_LOCAL_CODES.aborted,
      message: 'вызов прерван вызывающим кодом',
      fileIndex: spec.fileIndex ?? null,
    });
  }

  /** Одна попытка: сеть, чтение тела, потолок размера. Бросает только RdError. */
  async function attempt(spec: CallSpec): Promise<RawResponse> {
    const timeout = AbortSignal.timeout(spec.timeoutMs);
    const signal = spec.signal ? AbortSignal.any([timeout, spec.signal]) : timeout;
    let res: Response;
    try {
      res = await fetchImpl(spec.url, {
        method: spec.method,
        headers: spec.headers,
        ...(spec.body !== undefined ? { body: spec.body } : {}),
        signal,
        // Редирект не выполняем: он унёс бы запрос на чужой адрес. Ответ 3xx
        // говорит о неверном RD_BASE_URL и разбирается как ошибка.
        redirect: 'manual',
      });
    } catch (err) {
      throw spec.signal?.aborted
        ? abortedError(spec)
        : rdTransportError(spec.op, err, spec.fileIndex);
    }
    const ok = res.status >= 200 && res.status < 300;
    let body: { bytes: Buffer; truncated: boolean };
    try {
      body = await readCapped(res, ok ? spec.maxBody : ERROR_BODY_MAX);
    } catch (err) {
      throw spec.signal?.aborted
        ? abortedError(spec)
        : rdTransportError(spec.op, err, spec.fileIndex, true);
    }
    const xRequestId = cleanRequestIdHeader(res.headers.get('x-request-id'));
    if (ok && body.truncated) {
      throw new RdError({
        op: spec.op,
        code: RD_LOCAL_CODES.tooLarge,
        message: 'ответ RD больше допустимого размера',
        httpStatus: res.status,
        xRequestId,
        fileIndex: spec.fileIndex ?? null,
      });
    }
    return {
      status: res.status,
      bytes: body.bytes,
      xRequestId,
      retryAfterSec: parseRetryAfterSec(res.headers.get('retry-after')),
      etag: res.headers.get('etag'),
    };
  }

  /** Ответ не 2xx → RdError. Тело разбирается здесь и дальше не уходит. */
  function errorFromResponse(spec: CallSpec, raw: RawResponse): RdError {
    const text = raw.bytes.toString('utf8');
    const common = {
      op: spec.op,
      httpStatus: raw.status,
      xRequestId: raw.xRequestId,
      retryAfterSec: raw.retryAfterSec,
    };
    if (raw.status >= 300 && raw.status < 400) {
      return new RdError({
        ...common,
        code: RD_LOCAL_CODES.redirect,
        // Ссылка загрузки — адрес хранилища RD, а не RD_BASE_URL: подсказка про
        // RD_BASE_URL увела бы администратора не туда.
        message:
          spec.op === 'upload'
            ? 'хранилище RD ответило редиректом'
            : 'RD ответил редиректом: проверьте RD_BASE_URL',
        retryAfterSec: null,
        fileIndex: spec.fileIndex ?? null,
      });
    }
    const transient = raw.status >= 500 || raw.status === 429;
    if (spec.op === 'upload') {
      // S3: только статус и <Code>; тело (StringToSign, подписи) не читаем.
      const code = parseS3Code(text);
      return new RdError({
        ...common,
        code: code ?? RD_LOCAL_CODES.uploadFailed,
        fileIndex: spec.fileIndex ?? null,
        transient: transient || code === 'RequestTimeout',
      });
    }
    const parsed = parseErrorBody(text);
    return new RdError({
      ...common,
      code: parsed.code ?? `http_${raw.status}`,
      message: parsed.message ? sanitizeRdText(parsed.message, spec.secrets) : null,
      fileIndex: spec.fileIndex ?? null,
      transient,
    });
  }

  function isFastRetryable(err: RdError): boolean {
    if (err.code === RD_LOCAL_CODES.network || err.code === RD_LOCAL_CODES.timeout) return true;
    if (err.httpStatus !== null && err.httpStatus >= 500) return true;
    return err.op === 'upload' && err.code === 'RequestTimeout';
  }

  /** Сервер просит подождать: `429` всегда, `503` — если прислал `Retry-After`. */
  function isRetryAfterCase(err: RdError): boolean {
    return err.httpStatus === 429 || (err.httpStatus === 503 && err.retryAfterSec !== null);
  }

  /**
   * Вызов с быстрыми повторами: сеть/таймаут/5xx — до двух повторов с паузами
   * 0,5 и 1,5 с; `429`/`503` с `Retry-After` ≤ 5 с — один повтор после ожидания,
   * иначе сразу `RdError` с `retryAfterSec` и без быстрых повторов (ждать дольше
   * в обработчике HTTP нельзя). Всё прочее — без повторов. Внешний `signal`
   * прекращает и повторы, и паузы (`aborted`). Худший срок — `rdWorstCaseMs`.
   */
  async function execute(spec: CallSpec): Promise<RawResponse> {
    let fastRetries = 0;
    let rateRetried = false;
    for (;;) {
      if (spec.signal?.aborted) throw abortedError(spec);
      let failure: RdError;
      try {
        const raw = await attempt(spec);
        if (raw.status >= 200 && raw.status < 300) return raw;
        failure = errorFromResponse(spec, raw);
      } catch (err) {
        if (!(err instanceof RdError)) throw err;
        failure = err;
      }
      if (failure.code === RD_LOCAL_CODES.aborted) throw failure;
      if (isRetryAfterCase(failure)) {
        const wait = failure.retryAfterSec;
        if (!rateRetried && wait !== null && wait <= RD_MAX_INLINE_RETRY_AFTER_SEC) {
          rateRetried = true;
          await sleep(wait * 1000, spec.signal);
          continue;
        }
        throw failure;
      }
      const delay = RD_FAST_RETRY_DELAYS_MS[fastRetries];
      if (isFastRetryable(failure) && delay !== undefined) {
        fastRetries += 1;
        await sleep(delay, spec.signal);
        continue;
      }
      throw failure;
    }
  }

  function rdCall(
    op: RdOp,
    method: 'GET' | 'POST',
    path: string,
    extra: {
      body?: string;
      timeoutMs?: number;
      maxBody?: number;
      signal?: AbortSignal | undefined;
      fileIndex?: number | undefined;
    } = {},
  ): CallSpec {
    return {
      op,
      method,
      url: `${apiRoot}${path}`,
      headers: {
        Authorization: `Bearer ${config.token}`,
        Accept: 'application/json',
        ...(extra.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(extra.body !== undefined ? { body: extra.body } : {}),
      timeoutMs: extra.timeoutMs ?? jsonMs,
      maxBody: extra.maxBody ?? JSON_BODY_MAX,
      secrets: [config.token],
      signal: extra.signal,
      fileIndex: extra.fileIndex,
    };
  }

  function requestPath(op: RdOp, requestId: string, suffix = ''): string {
    if (!requestId || requestId.length > 200) {
      throw new RdError({
        op,
        code: RD_LOCAL_CODES.requestInvalid,
        message: 'не задан идентификатор заявки RD',
      });
    }
    return `/requests/${encodeURIComponent(requestId)}${suffix}`;
  }

  function parseJson(op: RdOp, raw: RawResponse): unknown {
    try {
      return JSON.parse(raw.bytes.toString('utf8'));
    } catch {
      throw new RdError({
        op,
        code: RD_LOCAL_CODES.badResponse,
        message: 'RD вернул не JSON',
        httpStatus: raw.status,
        xRequestId: raw.xRequestId,
      });
    }
  }

  /** Статус из ответа `complete`/`cancel`: не разобрался — null, вызов всё равно успешен. */
  function lenientStatus(op: RdOp, raw: RawResponse): RdStatus | null {
    if (raw.bytes.length === 0) return null;
    try {
      return parseStatus(op, JSON.parse(raw.bytes.toString('utf8')), raw.xRequestId);
    } catch {
      return null;
    }
  }

  return {
    async getCapabilities(opts) {
      const raw = await execute(rdCall('capabilities', 'GET', '/capabilities', opts));
      return {
        capabilities: parseCapabilities(parseJson('capabilities', raw), raw.xRequestId),
        xRequestId: raw.xRequestId,
      };
    },

    async createRequest(body, opts) {
      const raw = await execute(rdCall('create', 'POST', '/requests', { body, ...opts }));
      // Безопасность ссылки проверяет только `uploadFile` (до отправки байтов): здесь
      // отказ не дал бы вызывающему записать `request_id`, и заявку у RD было бы нечем
      // отменить — до 20 минут она держала бы квоту «одна заявка разом».
      const request = parseCreateResponse(parseJson('create', raw), raw.xRequestId);
      return { request, xRequestId: raw.xRequestId };
    },

    async uploadFile(target, bytes, opts) {
      // Ссылку и заголовки целевого объекта spread теряет (неперечисляемые):
      // без проверки fetch(undefined) выглядел бы сетевой ошибкой с повторами.
      const headersOk =
        !!target?.requiredHeaders &&
        typeof target.requiredHeaders === 'object' &&
        Object.values(target.requiredHeaders).every((v) => typeof v === 'string');
      if (typeof target?.url !== 'string' || target.url === '' || !headersOk) {
        throw new RdError({
          op: 'upload',
          code: RD_LOCAL_CODES.badResponse,
          message: 'ссылка загрузки потеряна (цель загрузки нельзя копировать spread-ом)',
          fileIndex: opts?.fileIndex ?? null,
        });
      }
      if (!uploadUrlAllowed(target.url)) {
        throw new RdError({
          op: 'upload',
          code: RD_LOCAL_CODES.badResponse,
          message: 'ссылка загрузки не по https',
          fileIndex: opts?.fileIndex ?? null,
        });
      }
      // Заголовки — ровно `required_headers`: ничего своего, никакого
      // Authorization и x-amz-* сверх выданных. Ссылка подписана под них, и S3
      // отвергает лишний или недостающий. Клиент aws4fetch не используется: он
      // подписывает сам и добавляет x-amz-*.
      const raw = await execute({
        op: 'upload',
        method: target.method,
        url: target.url,
        headers: { ...target.requiredHeaders },
        body: bytes,
        timeoutMs: uploadMs(bytes.length),
        maxBody: ERROR_BODY_MAX,
        fileIndex: opts?.fileIndex,
        secrets: [config.token, target.url],
        signal: opts?.signal,
      });
      return { httpStatus: raw.status, xRequestId: null };
    },

    async completeRequest(requestId, opts) {
      const raw = await execute(
        rdCall('complete', 'POST', requestPath('complete', requestId, '/complete'), opts),
      );
      return { status: lenientStatus('complete', raw), xRequestId: raw.xRequestId };
    },

    async getStatus(requestId, opts) {
      const raw = await execute(rdCall('status', 'GET', requestPath('status', requestId), opts));
      return {
        status: parseStatus('status', parseJson('status', raw), raw.xRequestId),
        xRequestId: raw.xRequestId,
      };
    },

    async getResult(requestId, opts) {
      const raw = await execute(
        rdCall('result', 'GET', requestPath('result', requestId, '/result'), {
          timeoutMs: resultMs,
          maxBody: RESULT_BODY_MAX,
          ...opts,
        }),
      );
      // ETag RD = sha256 байтов тела. Хешируем байты, а текст берём строго по
      // UTF-8 (BOM не отбрасываем): сохранённая строка тогда даёт тот же sha256.
      const sha = createHash('sha256').update(raw.bytes).digest('hex');
      const etag = normalizeEtag(raw.etag);
      // ETag RD по контракту — sha256 тела (64 hex). Настоящий sha256, который не
      // совпал, — тело испорчено в пути, повтор имеет смысл. ETag нет или это не
      // sha256 (прокси снял его либо подставил свой, например MD5 хранилища) —
      // не ошибка: тело отдаём без отметки проверки.
      const comparable = etag !== null && /^[0-9a-f]{64}$/.test(etag);
      const mismatch = comparable && etag !== sha;
      if (mismatch && !opts?.tolerateEtagMismatch) {
        throw new RdError({
          op: 'result',
          code: RD_LOCAL_CODES.etagMismatch,
          message: 'ETag не совпал с sha256 тела результата',
          httpStatus: raw.status,
          xRequestId: raw.xRequestId,
          transient: true,
        });
      }
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw.bytes);
      } catch {
        throw new RdError({
          op: 'result',
          code: RD_LOCAL_CODES.badResponse,
          message: 'результат RD не в UTF-8',
          httpStatus: raw.status,
          xRequestId: raw.xRequestId,
        });
      }
      return {
        raw: text,
        etag,
        etagVerified: comparable && !mismatch,
        etagMismatch: mismatch,
        sha256: sha,
        xRequestId: raw.xRequestId,
      };
    },

    async cancelRequest(requestId, opts) {
      const raw = await execute(
        rdCall('cancel', 'POST', requestPath('cancel', requestId, '/cancel'), opts),
      );
      return { status: lenientStatus('cancel', raw), xRequestId: raw.xRequestId };
    },
  };
}
