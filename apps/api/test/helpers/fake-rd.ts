/**
 * Подставной RD: локальный HTTP-сервер на 127.0.0.1:<случайный порт>, настоящий
 * `fetch` и настоящие заголовки (видно, что именно ушло в `PUT`). Нужен клиенту
 * `domain/rd/client.ts`, прогонам (Б3) и интеграционным тестам.
 *
 * Что умеет (контракт v2 + итоговый отчёт RD от 30.11.2026):
 *  - `capabilities` с `features` и без (старый RD), `enabled: false`;
 *  - создание: идемпотентность по `external_request_id`, строгая проверка тела
 *    (незнакомое поле, `files` без `features.files`, оба варианта файла — `422
 *    invalid_request`), ответ всегда с `uploads[]` (и `upload` у одного файла);
 *  - загрузку на свой адрес `/upload/<заявка>/<файл>?X-Amz-Signature=…`: принимает
 *    ровно `required_headers`; лишний `x-amz-*`, `Authorization` или нехватка —
 *    `403` с XML S3 (`StringToSign` и подпись внутри — нарочно, чтобы тест
 *    секретов ловил утечку);
 *  - `complete` (`upload_missing` с `file_index`, `size_mismatch`), статус с
 *    прогоном состояний «вручную» (`advance`), результат-фикстуры, ETag, отмену;
 *  - внедрение отказа на любой операции (`inject`): статус, код, `Retry-After`,
 *    конверт `detail` либо верхний уровень, обрыв, задержка, сырое тело;
 *  - журнал запросов без значения токена (только факт наличия) и счётчики.
 */
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { readRdConfig, type RdConfigured, type RdEnv } from '../../src/domain/rd/config.js';

export type FakeRdOp =
  | 'capabilities'
  | 'create'
  | 'upload'
  | 'complete'
  | 'status'
  | 'result'
  | 'cancel';

export const FAKE_RD_STATE_ORDER = [
  'uploading',
  'uploaded',
  'rendering',
  'ready',
  'launching',
  'running',
  'assembling',
  'completed',
] as const;

const TERMINAL_STATES = ['completed', 'failed', 'canceled', 'expired'];
const API = '/api/document-extraction/v1';
const CREATE_KEYS = new Set([
  'external_request_id',
  'external_project_id',
  'project_name',
  'file_name',
  'mime_type',
  'size_bytes',
  'sha256',
  'document_type',
  'prompt_hint',
  'include_ocr_text',
  'files',
]);
const FILE_KEYS = new Set(['file_name', 'mime_type', 'size_bytes', 'sha256']);
const EXTERNAL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+=-]{0,127}$/;
/** Заголовки, которые добавляет сам транспорт `fetch`: в сверку не входят. */
const TRANSPORT_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'user-agent',
  'accept',
  'accept-language',
  'accept-encoding',
  'sec-fetch-mode',
  'expect',
  'transfer-encoding',
]);

export type FakeRdFailure = {
  /** К какой операции; `any` — к любой (включая загрузку). */
  op: FakeRdOp | 'any';
  /** Сколько раз сработать (по умолчанию 1; `Infinity` — всегда). */
  times?: number;
  /** Пропустить столько первых подходящих вызовов (отказ на втором и т. д.). */
  skip?: number;
  /** Задержать ответ; без `status`/`code`/`body`/`drop` затем отвечает как обычно. */
  delayMs?: number;
  /** Оборвать соединение без ответа. */
  drop?: boolean;
  /** HTTP-статус отказа (по умолчанию 500, если задан `code`/`message`/`body`/`s3Code`). */
  status?: number;
  code?: string;
  message?: string;
  fileIndex?: number;
  /** Куда класть `{code,message}`: `detail` (по умолчанию), верхний уровень, plain-текст, HTML. */
  envelope?: 'detail' | 'top' | 'text' | 'html';
  retryAfter?: string | number;
  /** Сырое тело вместо собранного. */
  body?: string;
  contentType?: string;
  /** Ответ S3: XML с `<Code>` (для загрузки). */
  s3Code?: string;
};

export type FakeRdLogEntry = {
  n: number;
  op: FakeRdOp | 'unknown';
  method: string;
  /** Путь без строки запроса (в ней подпись ссылки). */
  path: string;
  /** Заголовки запроса; значение `authorization` НЕ хранится. */
  headers: Record<string, string>;
  hasAuthorization: boolean;
  hasSignature: boolean;
  /** Тело JSON-запроса (создание) как пришло; у загрузки — null. */
  bodyText: string | null;
  status: number;
  injected: boolean;
};

export type FakeRdResultFixture =
  | 'basic'
  | 'full'
  | 'partial'
  | 'notV2'
  | { json: unknown }
  | { text: string }
  /** Сырые байты (в том числе не UTF-8); ETag считается по ним. */
  | { bytes: Buffer };

type FakeFile = {
  fileIndex: number;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string | null;
};

type FakeUpload = { headers: Record<string, string>; bytes: Buffer };

export type FakeRdRequest = {
  id: string;
  externalRequestId: string;
  externalProjectId: string;
  projectName: string | null;
  documentType: string;
  promptHint: string | null;
  includeOcrText: boolean;
  files: FakeFile[];
  multi: boolean;
  /** Тело `POST` как пришло — для проверки «байт в байт». */
  rawBody: string;
  fingerprint: string;
  state: string;
  error: { code: string; message: string } | null;
  waitingReason: string | null;
  runKind: string;
  deadlineAt: string | null;
  uploads: Map<number, FakeUpload>;
  /** Выданные подписи ссылок → файл. */
  links: Map<string, number>;
  expiredLinks: Set<string>;
  cancelRequested: boolean;
  resultPublished: boolean;
  resultFixture: FakeRdResultFixture | null;
  resultMode: 'ok' | 'missing' | 'unavailable';
  /** Режим ETag этой заявки (null — общий режим стенда). */
  etagMode: 'ok' | 'corrupt' | 'missing' | 'foreign' | null;
  etagStyle: 'quoted' | 'weak' | 'bare' | null;
  /** Незнакомые поля, подмешанные в статус (`setStatusExtra`). */
  statusExtra: Record<string, unknown>;
  createdAt: string;
};

export type FakeRdOptions = {
  /** Ожидаемый токен (по умолчанию `rdext_FAKE_TOKEN`). */
  token?: string;
  projectId?: string;
  /** `project_name` для `config()` (по умолчанию MatCheck). */
  projectName?: string;
  /** Начало подписи ссылок загрузки: тест секретов ставит маркер. */
  signaturePrefix?: string;
  /** `null` — признака `features` и `max_files` в ответе нет (RD до выпуска). */
  features?: string[] | null;
  capabilities?: Record<string, unknown>;
  /** Ответ на создание с одиночным `upload` и БЕЗ `uploads[]` (запасной путь). */
  legacyUploadOnly?: boolean;
};

const DEFAULT_FEATURES = ['execution', 'page_items', 'files', 'include_ocr_text'];

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fileIndex?: number,
  ) {
    super(message);
  }
}

export class FakeRd {
  readonly token: string;
  readonly projectId: string;
  readonly projectName: string;
  /** `http://127.0.0.1:<порт>` — значение для `RD_BASE_URL`. */
  origin = '';
  readonly log: FakeRdLogEntry[] = [];
  readonly requests = new Map<string, FakeRdRequest>();

  private readonly server: http.Server;
  private readonly signaturePrefix: string;
  private caps: Record<string, unknown>;
  private features: string[] | null;
  private legacyUploadOnly: boolean;
  private failures: Array<{ spec: FakeRdFailure; matched: number; remaining: number }> = [];
  private byKey = new Map<string, FakeRdRequest>();
  private counter = 0;
  private sigCounter = 0;
  private defaultFixture: FakeRdResultFixture = 'basic';
  private etagMode: 'ok' | 'corrupt' | 'missing' | 'foreign' = 'ok';
  private etagStyle: 'quoted' | 'weak' | 'bare' = 'quoted';

  private constructor(options: FakeRdOptions) {
    this.token = options.token ?? 'rdext_FAKE_TOKEN';
    this.projectId = options.projectId ?? 'matcheck';
    this.projectName = options.projectName ?? 'MatCheck';
    this.signaturePrefix = options.signaturePrefix ?? 'FAKESIG';
    this.features = options.features === undefined ? [...DEFAULT_FEATURES] : options.features;
    this.legacyUploadOnly = options.legacyUploadOnly ?? false;
    this.caps = {
      enabled: true,
      max_file_bytes: 67_108_864,
      max_pages: 50,
      allowed_mime_types: [
        'application/pdf',
        'image/jpeg',
        'image/png',
        'image/tiff',
        'image/webp',
        'image/bmp',
      ],
      result_schema_version: 'rdweb.document_extraction.v2',
      document_types: ['plain', 'tabular'],
      max_prompt_hint_chars: 2000,
      ...options.capabilities,
    };
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((err: unknown) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'text/plain' });
        }
        res.end(`fake-rd internal error: ${err instanceof Error ? err.message : 'unknown'}`);
      });
    });
  }

  static async start(options: FakeRdOptions = {}): Promise<FakeRd> {
    const fake = new FakeRd(options);
    await new Promise<void>((resolve) => fake.server.listen(0, '127.0.0.1', resolve));
    fake.origin = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
    return fake;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** `{baseUrl, token}` для `createRdClient`. */
  clientConfig(): { baseUrl: string; token: string } {
    return { baseUrl: this.origin, token: this.token };
  }

  /** Переменные `RD_*`, направленные на этот стенд. */
  env(): Required<RdEnv> {
    return {
      RD_BASE_URL: this.origin,
      RD_EXTRACTION_TOKEN: this.token,
      RD_EXTERNAL_PROJECT_ID: this.projectId,
      RD_PROJECT_NAME: this.projectName,
    };
  }

  /**
   * Готовая конфигурация RD (как её вернул бы `getRdConfig()`), направленная на
   * стенд. `loadEnv()` кэширует env при первом импорте, а порт стенда случайный,
   * поэтому `process.env` для этого не годится: подменяйте `getRdConfig` через
   * `vi.mock` и `fakeRdConfigMock` (helpers/fake-rd-config.ts) либо передавайте
   * эту конфигурацию в код явно.
   */
  config(): RdConfigured {
    const cfg = readRdConfig(this.env());
    if (!cfg.configured) throw new Error(`fake-rd: конфигурация не собралась: ${cfg.error}`);
    return cfg;
  }

  // ---------------------------------------------------------------- настройка

  setFeatures(features: string[] | null): void {
    this.features = features;
  }

  /** Подмешать поля в `capabilities`; значение `undefined` удаляет ключ. */
  setCapabilities(patch: Record<string, unknown>): void {
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete this.caps[k];
      else this.caps[k] = v;
    }
  }

  setLegacyUploadOnly(on: boolean): void {
    this.legacyUploadOnly = on;
  }

  /** Фикстура результата для новых заявок (и для заданной — по `requestId`). */
  setResultFixture(fixture: FakeRdResultFixture, requestId?: string): void {
    if (requestId) this.mustGet(requestId).resultFixture = fixture;
    else this.defaultFixture = fixture;
  }

  /** Режим ETag результата: на весь стенд, а с `requestId` — только на одну заявку. */
  setEtagMode(
    mode: 'ok' | 'corrupt' | 'missing' | 'foreign',
    style: 'quoted' | 'weak' | 'bare' = 'quoted',
    requestId?: string,
  ): void {
    if (requestId) {
      const rec = this.mustGet(requestId);
      rec.etagMode = mode;
      rec.etagStyle = style;
      return;
    }
    this.etagMode = mode;
    this.etagStyle = style;
  }

  /** Подмешать незнакомое поле «из будущего» в статус заявки (верхний уровень). */
  setStatusExtra(requestId: string, extra: Record<string, unknown>): void {
    Object.assign(this.mustGet(requestId).statusExtra, extra);
  }

  /** `result_missing` (410) либо `result_unavailable` (409) вместо результата. */
  setResultMode(requestId: string, mode: 'ok' | 'missing' | 'unavailable'): void {
    this.mustGet(requestId).resultMode = mode;
  }

  setWaitingReason(requestId: string, reason: string | null): void {
    this.mustGet(requestId).waitingReason = reason;
  }

  setRunKind(requestId: string, kind: string): void {
    this.mustGet(requestId).runKind = kind;
  }

  /** Внедрить отказ; возвращает функцию, снимающую его. */
  inject(spec: FakeRdFailure): () => void {
    const entry = { spec, matched: 0, remaining: spec.times ?? 1 };
    this.failures.push(entry);
    return () => {
      this.failures = this.failures.filter((f) => f !== entry);
    };
  }

  clearFailures(): void {
    this.failures = [];
  }

  /** Состояние заявки шагом вперёд (`uploaded → rendering → … → completed`). */
  advance(requestId: string, steps = 1): string {
    const rec = this.mustGet(requestId);
    for (let i = 0; i < steps; i++) {
      if (TERMINAL_STATES.includes(rec.state)) break;
      // Отмена, заказанная после запуска, исполняется на следующем шаге.
      if (rec.cancelRequested) {
        rec.state = 'canceled';
        break;
      }
      // Приём движком: полная сверка sha256 загруженных байтов с заявленным.
      if (rec.state === 'uploaded' && !this.intake(rec)) break;
      const idx = FAKE_RD_STATE_ORDER.indexOf(rec.state as (typeof FAKE_RD_STATE_ORDER)[number]);
      const next = FAKE_RD_STATE_ORDER[idx + 1];
      if (idx === -1 || next === undefined) break;
      this.setState(requestId, next);
    }
    return rec.state;
  }

  /** Приём файлов движком RD: sha256 байтов не совпал с заявленным — `failed`, `content_mismatch`. */
  private intake(rec: FakeRdRequest): boolean {
    for (const f of rec.files) {
      const up = rec.uploads.get(f.fileIndex);
      if (f.sha256 !== null && up && sha256Hex(up.bytes) !== f.sha256.toLowerCase()) {
        rec.state = 'failed';
        rec.error = {
          code: 'content_mismatch',
          message: `файл ${f.fileIndex + 1} (${f.fileName}): sha256 не совпал с заявленным`,
        };
        return false;
      }
    }
    return true;
  }

  setState(requestId: string, state: string): void {
    const rec = this.mustGet(requestId);
    rec.state = state;
    if (state === 'running' && !rec.deadlineAt) {
      rec.deadlineAt = new Date(Date.now() + 2 * 3600_000).toISOString();
    }
    if (state === 'completed') rec.resultPublished = true;
  }

  /** Заявка закрылась `failed` с `error`. */
  fail(requestId: string, code: string, message = 'fake failure'): void {
    const rec = this.mustGet(requestId);
    rec.state = 'failed';
    rec.error = { code, message };
  }

  /** Опубликовать результат независимо от состояния (отмена после публикации). */
  publishResult(requestId: string): void {
    this.mustGet(requestId).resultPublished = true;
  }

  /** Ссылки заявки «протухли»: загрузка по ним — `403 ExpiredToken`. */
  expireLinks(requestId: string): void {
    const rec = this.mustGet(requestId);
    for (const sig of rec.links.keys()) rec.expiredLinks.add(sig);
  }

  // ---------------------------------------------------------------- наблюдение

  count(op: FakeRdOp): number {
    return this.log.filter((e) => e.op === op).length;
  }

  calls(op: FakeRdOp): FakeRdLogEntry[] {
    return this.log.filter((e) => e.op === op);
  }

  request(requestId: string): FakeRdRequest | undefined {
    return this.requests.get(requestId);
  }

  lastRequest(): FakeRdRequest | undefined {
    return [...this.requests.values()].at(-1);
  }

  /** Принятая загрузка: заголовки как пришли и байты. */
  uploaded(requestId: string, fileIndex = 0): FakeUpload | undefined {
    return this.requests.get(requestId)?.uploads.get(fileIndex);
  }

  private mustGet(requestId: string): FakeRdRequest {
    const rec = this.requests.get(requestId);
    if (!rec) throw new Error(`fake-rd: нет заявки ${requestId}`);
    return rec;
  }

  // -------------------------------------------------------------------- сервер

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.origin || 'http://127.0.0.1');
    const method = req.method ?? 'GET';
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const bodyBuf = Buffer.concat(chunks);

    const route = this.route(method, url.pathname);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (k === 'authorization') continue;
      headers[k] = Array.isArray(v) ? v.join(', ') : (v ?? '');
    }
    const entry: FakeRdLogEntry = {
      n: this.log.length + 1,
      op: route?.op ?? 'unknown',
      method,
      path: url.pathname,
      headers,
      hasAuthorization: req.headers.authorization !== undefined,
      hasSignature: url.searchParams.has('X-Amz-Signature'),
      bodyText: route?.op === 'create' ? bodyBuf.toString('utf8') : null,
      status: 0,
      injected: false,
    };
    this.log.push(entry);
    const xRequestId = `fake-${entry.n}`;
    res.on('finish', () => {
      entry.status = res.statusCode;
    });

    const reply = (status: number, hdrs: Record<string, string>, body: string | Buffer = '') => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { 'x-request-id': xRequestId, ...hdrs });
      res.end(body);
    };
    const json = (status: number, payload: unknown, extra: Record<string, string> = {}) =>
      reply(status, { 'content-type': 'application/json', ...extra }, JSON.stringify(payload));
    const detail = (e: ApiError) =>
      json(e.status, {
        detail: {
          code: e.code,
          message: e.message,
          ...(e.fileIndex !== undefined ? { file_index: e.fileIndex } : {}),
        },
      });

    if (!route) {
      return detail(new ApiError(404, 'not_found', 'нет такого пути'));
    }

    // Внедрённый отказ идёт первым — раньше проверки токена и разбора тела.
    const failure = this.takeFailure(route.op);
    if (failure) {
      entry.injected = true;
      if (failure.delayMs) await new Promise((r) => setTimeout(r, failure.delayMs));
      if (failure.drop) {
        req.socket.destroy();
        return;
      }
      const hasResponse =
        failure.status !== undefined ||
        failure.code !== undefined ||
        failure.message !== undefined ||
        failure.body !== undefined ||
        failure.s3Code !== undefined;
      if (hasResponse) {
        this.sendFailure(reply, failure, route.op, url);
        return;
      }
    }

    try {
      if (route.op === 'upload') {
        return this.handleUpload(route, req, url, bodyBuf, reply);
      }
      if (req.headers.authorization !== `Bearer ${this.token}`) {
        throw new ApiError(401, 'invalid_principal', 'токен не принят');
      }
      switch (route.op) {
        case 'capabilities':
          return json(200, this.capabilitiesBody());
        case 'create':
          return json(200, this.handleCreate(bodyBuf.toString('utf8')));
        case 'complete':
          return json(200, this.handleComplete(route.id!));
        case 'status':
          return json(200, this.statusBody(this.find(route.id!)));
        case 'cancel':
          return json(200, this.handleCancel(route.id!));
        case 'result': {
          const r = this.handleResult(route.id!);
          return reply(
            200,
            { 'content-type': 'application/json', ...(r.etag ? { etag: r.etag } : {}) },
            r.body,
          );
        }
      }
    } catch (err) {
      if (err instanceof ApiError) return detail(err);
      throw err;
    }
  }

  private route(
    method: string,
    pathname: string,
  ): { op: FakeRdOp; id?: string; fileIndex?: number } | null {
    if (method === 'PUT') {
      const m = /^\/upload\/([^/]+)\/(\d+)$/.exec(pathname);
      return m ? { op: 'upload', id: decodeURIComponent(m[1]!), fileIndex: Number(m[2]) } : null;
    }
    if (!pathname.startsWith(`${API}/`)) return null;
    const rest = pathname.slice(API.length);
    if (method === 'GET' && rest === '/capabilities') return { op: 'capabilities' };
    if (method === 'POST' && rest === '/requests') return { op: 'create' };
    const m = /^\/requests\/([^/]+)(\/complete|\/result|\/cancel)?$/.exec(rest);
    if (!m) return null;
    const id = decodeURIComponent(m[1]!);
    const tail = m[2];
    if (method === 'POST' && tail === '/complete') return { op: 'complete', id };
    if (method === 'POST' && tail === '/cancel') return { op: 'cancel', id };
    if (method === 'GET' && tail === '/result') return { op: 'result', id };
    if (method === 'GET' && !tail) return { op: 'status', id };
    return null;
  }

  /**
   * Первое подходящее внедрение, которое сейчас должно сработать. Запись с `skip`
   * не заслоняет следующие: пока она пропускает вызовы, ниже по списку отвечают
   * остальные внедрения той же операции.
   */
  private takeFailure(op: FakeRdOp): FakeRdFailure | null {
    for (const entry of this.failures) {
      if (entry.spec.op !== op && entry.spec.op !== 'any') continue;
      entry.matched += 1;
      if (entry.matched <= (entry.spec.skip ?? 0) || entry.remaining <= 0) continue;
      entry.remaining -= 1;
      if (entry.remaining <= 0) this.failures = this.failures.filter((f) => f !== entry);
      return entry.spec;
    }
    return null;
  }

  private sendFailure(
    reply: (status: number, hdrs: Record<string, string>, body?: string | Buffer) => void,
    f: FakeRdFailure,
    op: FakeRdOp,
    url: URL,
  ): void {
    const status = f.status ?? 500;
    const hdrs: Record<string, string> = {};
    if (f.retryAfter !== undefined) hdrs['retry-after'] = String(f.retryAfter);
    if (f.body !== undefined) {
      reply(status, { 'content-type': f.contentType ?? 'text/plain', ...hdrs }, f.body);
      return;
    }
    if (op === 'upload' || f.s3Code !== undefined) {
      reply(
        status,
        { 'content-type': 'application/xml', ...hdrs },
        this.s3Xml(f.s3Code ?? 'InternalError', 'injected failure', url, ''),
      );
      return;
    }
    const code = f.code ?? `fake_${status}`;
    const message = f.message ?? 'injected failure';
    const fileIndex = f.fileIndex !== undefined ? { file_index: f.fileIndex } : {};
    switch (f.envelope ?? 'detail') {
      case 'top':
        reply(
          status,
          { 'content-type': 'application/json', ...hdrs },
          JSON.stringify({ code, message, ...fileIndex }),
        );
        return;
      case 'text':
        reply(status, { 'content-type': 'text/plain', ...hdrs }, message);
        return;
      case 'html':
        reply(
          status,
          { 'content-type': 'text/html', ...hdrs },
          `<html><body>${message}</body></html>`,
        );
        return;
      default:
        reply(
          status,
          { 'content-type': 'application/json', ...hdrs },
          JSON.stringify({ detail: { code, message, ...fileIndex } }),
        );
    }
  }

  /** XML ответа S3. `StringToSign` и подпись внутри — как у настоящего. */
  private s3Xml(code: string, message: string, url: URL, authorization: string): string {
    return (
      `<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${code}</Code>` +
      `<Message>${message}</Message><AWSAccessKeyId>FAKEKEYID</AWSAccessKeyId>` +
      `<StringToSign>PUT ${url.origin}${url.pathname}?${url.searchParams.toString()}</StringToSign>` +
      `<SignatureProvided>${url.searchParams.get('X-Amz-Signature') ?? ''}</SignatureProvided>` +
      (authorization ? `<AuthorizationReceived>${authorization}</AuthorizationReceived>` : '') +
      `<RequestId>FAKES3REQ</RequestId></Error>`
    );
  }

  // ----------------------------------------------------------------- capabilities

  private capabilitiesBody(): Record<string, unknown> {
    const body: Record<string, unknown> = { ...this.caps };
    if (this.features !== null) {
      body.max_files ??= 50;
      body.features = this.features;
    }
    return body;
  }

  // --------------------------------------------------------------------- создание

  private handleCreate(rawBody: string): Record<string, unknown> {
    if (this.caps.enabled === false) {
      throw new ApiError(404, 'document_extraction_disabled', 'приём документов выключен');
    }
    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      throw new ApiError(422, 'invalid_request', 'тело не JSON');
    }
    if (!isObject(body)) throw new ApiError(422, 'invalid_request', 'тело не объект');
    for (const key of Object.keys(body)) {
      if (!CREATE_KEYS.has(key)) throw new ApiError(422, 'invalid_request', `лишнее поле ${key}`);
    }
    const features = this.features ?? [];
    const str = (v: unknown, name: string, optional = false): string | null => {
      if (v === undefined || v === null) {
        if (optional) return null;
        throw new ApiError(422, 'invalid_request', `нет поля ${name}`);
      }
      if (typeof v !== 'string') throw new ApiError(422, 'invalid_request', `${name} не строка`);
      return v;
    };
    const externalRequestId = str(body.external_request_id, 'external_request_id')!;
    const externalProjectId = str(body.external_project_id, 'external_project_id')!;
    if (!EXTERNAL_ID.test(externalRequestId) || !EXTERNAL_ID.test(externalProjectId)) {
      throw new ApiError(422, 'invalid_request', 'идентификатор не подходит под шаблон');
    }
    const documentType = str(body.document_type, 'document_type')!;
    if (documentType !== 'plain' && documentType !== 'tabular') {
      throw new ApiError(422, 'invalid_request', 'document_type');
    }
    const promptHint = str(body.prompt_hint, 'prompt_hint', true);
    const maxHint = Number(this.caps.max_prompt_hint_chars ?? 2000);
    if (promptHint !== null && promptHint.length > maxHint) {
      throw new ApiError(422, 'invalid_request', 'prompt_hint длиннее допустимого');
    }
    let includeOcr = false;
    if (body.include_ocr_text !== undefined) {
      if (typeof body.include_ocr_text !== 'boolean') {
        throw new ApiError(422, 'invalid_request', 'include_ocr_text не boolean');
      }
      if (!features.includes('include_ocr_text')) {
        throw new ApiError(422, 'invalid_request', 'лишнее поле include_ocr_text');
      }
      includeOcr = body.include_ocr_text;
    }

    const hasSingle = ['file_name', 'mime_type', 'size_bytes', 'sha256'].some(
      (k) => body[k] !== undefined,
    );
    const hasFiles = body.files !== undefined;
    if (hasSingle && hasFiles) {
      throw new ApiError(422, 'invalid_request', 'нужен либо files, либо поля одного файла');
    }
    if (!hasSingle && !hasFiles) throw new ApiError(422, 'invalid_request', 'нет файла');
    const parseFile = (raw: unknown, index: number): FakeFile => {
      if (!isObject(raw)) throw new ApiError(422, 'invalid_request', 'файл не объект');
      for (const key of Object.keys(raw)) {
        if (!FILE_KEYS.has(key)) throw new ApiError(422, 'invalid_request', `лишнее поле ${key}`);
      }
      const size = raw.size_bytes;
      if (typeof size !== 'number' || !Number.isInteger(size) || size < 0) {
        throw new ApiError(422, 'invalid_request', 'size_bytes');
      }
      const sha = str(raw.sha256, 'sha256', true);
      if (sha !== null && !/^[0-9a-f]{64}$/i.test(sha)) {
        throw new ApiError(422, 'invalid_request', 'sha256');
      }
      return {
        fileIndex: index,
        fileName: str(raw.file_name, 'file_name')!,
        mimeType: str(raw.mime_type, 'mime_type')!,
        sizeBytes: size,
        sha256: sha,
      };
    };
    let files: FakeFile[];
    let multi = false;
    if (hasFiles) {
      if (!features.includes('files')) {
        throw new ApiError(422, 'invalid_request', 'лишнее поле files');
      }
      if (!Array.isArray(body.files) || body.files.length === 0) {
        throw new ApiError(422, 'invalid_request', 'files пуст');
      }
      files = body.files.map((f, i) => parseFile(f, i));
      multi = files.length > 1;
      const maxFiles = Number(this.caps.max_files ?? 50);
      if (files.length > maxFiles) {
        throw new ApiError(422, 'invalid_request', 'файлов больше max_files');
      }
    } else {
      const single: Record<string, unknown> = {};
      for (const k of FILE_KEYS) if (body[k] !== undefined) single[k] = body[k];
      files = [parseFile(single, 0)];
    }

    if (this.projectId !== externalProjectId) {
      throw new ApiError(403, 'project_forbidden', 'проект не разрешён токену');
    }
    const allowed = (this.caps.allowed_mime_types as string[] | undefined) ?? [];
    for (const f of files) {
      if (!allowed.includes(f.mimeType)) {
        throw new ApiError(422, 'unsupported_media_type', 'тип файла не принимается', f.fileIndex);
      }
    }
    if (files.reduce((s, f) => s + f.sizeBytes, 0) > Number(this.caps.max_file_bytes)) {
      throw new ApiError(413, 'file_too_large', 'файлы вместе больше max_file_bytes');
    }

    const fingerprint = JSON.stringify({
      files: files.map((f) => [f.mimeType, f.sizeBytes, f.sha256]),
      documentType,
      promptHint,
      includeOcr,
    });
    const key = `${externalProjectId}|${externalRequestId}`;
    let rec = this.byKey.get(key);
    let duplicate = false;
    if (rec) {
      if (rec.fingerprint !== fingerprint) {
        throw new ApiError(409, 'request_conflict', 'ключ заявки занят другим запросом');
      }
      duplicate = true;
    } else {
      this.counter += 1;
      const id = `dex_${sha256Hex(key).slice(0, 24)}`;
      rec = {
        id,
        externalRequestId,
        externalProjectId,
        projectName: str(body.project_name, 'project_name', true),
        documentType,
        promptHint,
        includeOcrText: includeOcr,
        files,
        multi,
        rawBody,
        fingerprint,
        state: 'uploading',
        error: null,
        waitingReason: null,
        runKind: 'ocr',
        deadlineAt: null,
        uploads: new Map(),
        links: new Map(),
        expiredLinks: new Set(),
        cancelRequested: false,
        resultPublished: false,
        resultFixture: null,
        resultMode: 'ok',
        etagMode: null,
        etagStyle: null,
        statusExtra: {},
        createdAt: new Date().toISOString(),
      };
      this.byKey.set(key, rec);
      this.requests.set(id, rec);
    }

    const links = rec.state === 'uploading' ? rec.files.map((f) => this.issueLink(rec!, f)) : [];
    return {
      request_id: rec.id,
      duplicate,
      state: rec.state,
      ...(this.legacyUploadOnly
        ? { upload: links[0] ? { ...links[0], file_index: undefined } : null }
        : {
            upload: !rec.multi && links[0] ? { ...links[0], file_index: undefined } : null,
            uploads: links,
          }),
    };
  }

  private requiredHeaders(rec: FakeRdRequest, fileIndex: number): Record<string, string> {
    return {
      'Content-Type': rec.files[fileIndex]!.mimeType,
      'x-amz-meta-created-by': 'fake-rd',
      'x-amz-meta-request-id': rec.id,
    };
  }

  private issueLink(rec: FakeRdRequest, file: FakeFile) {
    this.sigCounter += 1;
    const sig = `${this.signaturePrefix}${this.sigCounter}${randomBytes(6).toString('hex')}`;
    rec.links.set(sig, file.fileIndex);
    return {
      file_index: file.fileIndex,
      method: 'PUT',
      url: `${this.origin}/upload/${rec.id}/${file.fileIndex}?X-Amz-Signature=${sig}&X-Amz-Expires=900`,
      required_headers: this.requiredHeaders(rec, file.fileIndex),
      expires_in: 900,
    };
  }

  // -------------------------------------------------------------------- загрузка

  private handleUpload(
    route: { id?: string; fileIndex?: number },
    req: http.IncomingMessage,
    url: URL,
    bytes: Buffer,
    reply: (status: number, hdrs: Record<string, string>, body?: string | Buffer) => void,
  ): void {
    const authorization =
      typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const deny = (code: string, message: string) =>
      reply(
        403,
        { 'content-type': 'application/xml' },
        this.s3Xml(code, message, url, authorization),
      );
    // Настоящий S3 отвергает потоковое тело (chunked) без длины: клиент обязан
    // слать Buffer с Content-Length, равным длине тела.
    const refuse = (status: number, code: string, message: string) =>
      reply(
        status,
        { 'content-type': 'application/xml' },
        this.s3Xml(code, message, url, authorization),
      );
    if (req.headers['transfer-encoding'] !== undefined) {
      return refuse(411, 'MissingContentLength', 'chunked transfer encoding is not supported');
    }
    if (req.headers['content-length'] === undefined) {
      return refuse(411, 'MissingContentLength', 'You must provide the Content-Length HTTP header');
    }
    if (Number(req.headers['content-length']) !== bytes.length) {
      return refuse(400, 'IncompleteBody', 'Content-Length does not match the body length');
    }
    const rec = this.requests.get(route.id ?? '');
    const fileIndex = route.fileIndex ?? 0;
    const sig = url.searchParams.get('X-Amz-Signature') ?? '';
    if (!rec || !rec.files[fileIndex] || rec.links.get(sig) !== fileIndex) {
      return deny('SignatureDoesNotMatch', 'The request signature we calculated does not match');
    }
    if (rec.expiredLinks.has(sig)) return deny('ExpiredToken', 'The provided token has expired');

    // Ровно `required_headers`: лишний x-amz-*, Authorization или нехватка — 403.
    const required = Object.entries(this.requiredHeaders(rec, fileIndex));
    const requiredLower = new Set(required.map(([k]) => k.toLowerCase()));
    const received: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      received[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : (v ?? '');
    }
    let problem: string | null = null;
    if (received.authorization !== undefined) problem = 'Authorization';
    for (const name of Object.keys(received)) {
      if (name.startsWith('x-amz-') && !requiredLower.has(name)) problem = `extra ${name}`;
    }
    for (const [name, value] of required) {
      if (received[name.toLowerCase()] !== value) problem = `missing or wrong ${name}`;
    }
    if (problem) {
      return deny(
        'SignatureDoesNotMatch',
        `There were headers present in the request which were not signed (${problem})`,
      );
    }
    const kept: Record<string, string> = {};
    for (const [k, v] of Object.entries(received)) {
      if (!TRANSPORT_HEADERS.has(k)) kept[k] = v;
    }
    rec.uploads.set(fileIndex, { headers: kept, bytes });
    reply(200, { etag: `"${createHash('md5').update(bytes).digest('hex')}"` });
  }

  // ------------------------------------------------------------- complete/status

  private find(id: string): FakeRdRequest {
    const rec = this.requests.get(id);
    if (!rec) throw new ApiError(404, 'request_not_found', 'заявка не найдена');
    return rec;
  }

  private handleComplete(id: string): Record<string, unknown> {
    const rec = this.find(id);
    if (rec.state === 'uploading') {
      for (const f of rec.files) {
        const up = rec.uploads.get(f.fileIndex);
        if (!up) {
          throw new ApiError(
            409,
            'upload_missing',
            `Файл ${f.fileIndex + 1}: Файл ещё не загружен по выданной ссылке`,
            f.fileIndex,
          );
        }
        if (up.bytes.length !== f.sizeBytes) {
          throw new ApiError(
            422,
            'size_mismatch',
            `Файл ${f.fileIndex + 1}: размер не совпал с заявленным`,
            f.fileIndex,
          );
        }
      }
      rec.state = 'uploaded';
    }
    return this.statusBody(rec);
  }

  private handleCancel(id: string): Record<string, unknown> {
    const rec = this.find(id);
    if (!TERMINAL_STATES.includes(rec.state)) {
      rec.cancelRequested = true;
      // До запуска RD закрывает заявку сразу; после — только флагом: `canceled`
      // наступит на следующем шаге (`advance`), а успевшая заявка дойдёт до конца.
      if (!['launching', 'running', 'assembling'].includes(rec.state)) rec.state = 'canceled';
    }
    return this.statusBody(rec);
  }

  private statusBody(rec: FakeRdRequest): Record<string, unknown> {
    const terminal = TERMINAL_STATES.includes(rec.state);
    const received = FAKE_RD_STATE_ORDER.indexOf(rec.state as (typeof FAKE_RD_STATE_ORDER)[number]);
    const rendered = terminal || received >= FAKE_RD_STATE_ORDER.indexOf('ready');
    const fileBody = (f: FakeFile) => ({
      file_index: f.fileIndex,
      file_name: f.fileName,
      mime_type: f.mimeType,
      detected_mime_type: rendered ? f.mimeType : null,
      size_bytes: f.sizeBytes,
      declared_sha256: f.sha256,
      content_sha256: rendered
        ? rec.uploads.get(f.fileIndex)
          ? sha256Hex(rec.uploads.get(f.fileIndex)!.bytes)
          : (f.sha256 ?? sha256Hex(`${rec.id}:${f.fileIndex}`))
        : null,
      page_count: rendered ? 1 : null,
    });
    const features = this.features ?? [];
    return {
      request_id: rec.id,
      state: rec.state,
      terminal,
      result_available: rec.resultPublished,
      document_type: rec.documentType,
      progress: {
        run_kind: ['launching', 'running', 'assembling'].includes(rec.state) ? rec.runKind : null,
      },
      waiting_reason: terminal ? null : rec.waitingReason,
      error: rec.error,
      poll_after_sec: terminal ? 0 : ['running', 'assembling'].includes(rec.state) ? 20 : 10,
      deadline_at: rec.deadlineAt,
      file: rec.multi ? null : fileBody(rec.files[0]!),
      ...(features.includes('files') ? { files: rec.files.map(fileBody) } : {}),
      ...(features.includes('execution') ? { execution: this.executionBody(rec) } : {}),
      ...rec.statusExtra,
    };
  }

  /** `execution`: null до `complete`, этапы появляются по мере закрытия. */
  private executionBody(rec: FakeRdRequest): Record<string, unknown> | null {
    if (rec.state === 'uploading') return null;
    const done = rec.state === 'completed';
    return {
      queued_at: '2026-12-03T10:00:05+00:00',
      started_at:
        FAKE_RD_STATE_ORDER.indexOf(rec.state as (typeof FAKE_RD_STATE_ORDER)[number]) >= 5 || done
          ? '2026-12-03T10:00:12+00:00'
          : null,
      completed_at: done ? '2026-12-03T10:01:40+00:00' : null,
      total_sec: done ? 95.0 : null,
      pool_wait_sec: 0.0,
      queue_wait_sec: done ? 9.0 : null,
      stages: done
        ? [
            { name: 'render', sec: 3.0 },
            { name: 'ocr', sec: 22.0, queue_wait_sec: 2.0 },
            { name: 'extract', sec: 51.0, queue_wait_sec: 7.0 },
          ]
        : [],
      models: done
        ? [
            { stage: 'ocr', name: 'chandra-ocr-2', prompt_version: 'text.document' },
            {
              stage: 'extract',
              name: 'qwen/qwen3.8-27b',
              prompt_version: 'image.docextract.tabular.v2',
            },
          ]
        : [],
    };
  }

  // -------------------------------------------------------------------- результат

  private handleResult(id: string): { body: Buffer; etag: string | null } {
    const rec = this.find(id);
    if (rec.resultMode === 'missing') {
      throw new ApiError(410, 'result_missing', 'байты результата пропали');
    }
    if (rec.resultMode === 'unavailable') {
      throw new ApiError(409, 'result_unavailable', 'у заявки нет результата');
    }
    if (!rec.resultPublished) {
      if (TERMINAL_STATES.includes(rec.state)) {
        throw new ApiError(409, 'result_unavailable', 'у заявки нет результата');
      }
      throw new ApiError(409, 'result_not_ready', 'результат ещё не готов');
    }
    const body = this.resultBytes(rec);
    const sha = sha256Hex(body);
    const mode = rec.etagMode ?? this.etagMode;
    const style = rec.etagStyle ?? this.etagStyle;
    if (mode === 'missing') return { body, etag: null };
    // Чужая метка (MD5 хранилища, не sha256): клиент не должен считать её порчей тела.
    if (mode === 'foreign')
      return { body, etag: `"${createHash('md5').update(body).digest('hex')}"` };
    const value = mode === 'corrupt' ? sha.replace(/^./, (c) => (c === '0' ? '1' : '0')) : sha;
    const etag = style === 'weak' ? `W/"${value}"` : style === 'bare' ? value : `"${value}"`;
    return { body, etag };
  }

  /** Тело результата с отступами и кириллицей — не равно компактной пересборке. */
  private resultBytes(rec: FakeRdRequest): Buffer {
    const fixture = rec.resultFixture ?? this.defaultFixture;
    if (typeof fixture === 'object' && 'bytes' in fixture) return fixture.bytes;
    if (typeof fixture === 'object' && 'text' in fixture) return Buffer.from(fixture.text, 'utf8');
    const json = typeof fixture === 'object' ? fixture.json : this.fixtureJson(rec, fixture);
    return Buffer.from(`${JSON.stringify(json, null, 2)}\n`, 'utf8');
  }

  private fixtureJson(
    rec: FakeRdRequest,
    kind: 'basic' | 'full' | 'partial' | 'notV2',
  ): Record<string, unknown> {
    const base: Record<string, unknown> = {
      schema_version:
        kind === 'notV2' ? 'rdweb.document_extraction.v3' : 'rdweb.document_extraction.v2',
      request_id: rec.id,
      document_type: rec.documentType,
      content_sha256: rec.multi ? null : (rec.files[0]!.sha256 ?? sha256Hex(`${rec.id}:0`)),
      title: 'Универсальный передаточный документ № 123 от 01.11.2026',
      fields: [
        { name: 'Грузоотправитель', content: 'ООО «Акме», ИНН 7701234567', page_index: 0 },
        { name: 'Договор', content: '№ Д-15 от 10.10.2026', page_index: 0 },
      ],
      tables: [
        {
          name: null,
          page_index: 0,
          columns: ['№', 'Наименование', 'Кол-во', 'Сумма'],
          rows: [['1', 'Цемент М500', '40', '12 500,00']],
        },
      ],
      pages: { total: 2, failed: [] as number[] },
    };
    if (kind === 'basic' || kind === 'notV2') return base;
    const items = [
      {
        page_index: 0,
        file_index: 0,
        status: 'ok',
        failure_code: null,
        ocr_status: 'ok',
        image_downscaled: false,
        ocr_text_truncated: false,
        ocr_tokens: 1830,
        extract_prompt_tokens: 9400,
        extract_completion_tokens: 2100,
        attempts: 1,
        ...(rec.includeOcrText ? { ocr_text: 'Шапка | № | Наименование\n1 | Цемент М500' } : {}),
      },
      {
        page_index: 1,
        file_index: 0,
        status: kind === 'partial' ? 'failed' : 'ok',
        failure_code: kind === 'partial' ? 'parse_error' : null,
        ocr_status: kind === 'partial' ? 'blank' : 'ok',
        image_downscaled: kind === 'partial' ? null : true,
        ocr_text_truncated: false,
        ocr_tokens: kind === 'partial' ? null : 900,
        extract_prompt_tokens: kind === 'partial' ? null : 8800,
        extract_completion_tokens: kind === 'partial' ? null : 1200,
        attempts: kind === 'partial' ? 8 : 1,
        ...(rec.includeOcrText
          ? { ocr_text: kind === 'partial' ? null : 'Итого | 12 500,00' }
          : {}),
      },
    ];
    return {
      ...base,
      pages: { total: 2, failed: kind === 'partial' ? [1] : [], items },
      execution: this.executionBody({ ...rec, state: 'completed' }),
      files: rec.files.map((f) => ({
        file_index: f.fileIndex,
        file_name: f.fileName,
        content_sha256: f.sha256 ?? sha256Hex(`${rec.id}:${f.fileIndex}`),
        page_count: 2,
      })),
      // Незнакомое поле «из будущего»: разбор обязан его пережить и сохранить.
      x_future_field: { note: 'не из контракта', values: [1, 2, 3] },
    };
  }
}
