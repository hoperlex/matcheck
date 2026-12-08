/**
 * Подставной RD OCR v1: локальный HTTP-сервер на 127.0.0.1:<случайный порт>, настоящий
 * `fetch` и настоящие заголовки (видно, что именно ушло в `PUT`). Нужен клиенту
 * `domain/rd/client.ts`, прогонам и интеграционным тестам. База — `/api/document-ocr/v1`,
 * одна заявка — один файл (контракт RD OCR v1, `temp/rd-web/rd-api-contract-ocr-v1.md`).
 *
 * Что умеет:
 *  - `capabilities` (`enabled: false`, `modes`), создание: строгое тело (незнакомое поле —
 *    `422 invalid_request`), идемпотентность по (`external_project_id`,
 *    `external_request_id`) с отпечатком `mime_type` + `size_bytes` + `sha256` +
 *    `recognition_mode` (повтор — тот же `request_id`, `duplicate: true` и свежая ссылка,
 *    пока `uploading`; другой отпечаток — `409 request_conflict`), `429 client_backlog_full`
 *    с `Retry-After` при потолке незакрытых заявок (`setMaxOpenRequests`);
 *  - загрузку на свой адрес `/upload/<заявка>?X-Amz-Signature=…`: принимает ровно
 *    `required_headers`; лишний `x-amz-*`, `Authorization` или нехватка — `403` с XML S3
 *    (`StringToSign` и подпись внутри — нарочно, чтобы тест секретов ловил утечку);
 *  - `complete` (`upload_missing`, `upload_empty`, `size_mismatch`, `invalid_state`; с
 *    `strictContent` ещё `content_mismatch` / `unsupported_content`), статус с ходом
 *    состояний «вручную» (`advance`) или по сценарию (`setScenario`), все 12 состояний
 *    контракта: `uploading → uploaded → rendering → ready → launching → queued → running →`
 *    `completed | completed_with_issues | failed`, а также `canceled` и `expired`;
 *  - отмену: до запуска (`launching`) — сразу `canceled`, после — флагом `cancel_requested`,
 *    `canceled` на следующем шаге (`advance`);
 *  - результат `rdweb.document_ocr.result.v1` (фикстуры, свои листы), `ETag`, `409
 *    result_not_ready` / `result_unavailable`; у `failed` и отменённой после запуска заявки
 *    — частичный результат по тем листам, что успели (при `result_available: false`);
 *  - внедрение отказа на любой операции (`inject`): статус, код, `Retry-After`, конверт
 *    `detail` либо верхний уровень, обрыв, задержка, сырое тело;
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

/** Путь «вперёд» до распознавания; дальше — исход (`completed` / `completed_with_issues` / `failed`). */
export const FAKE_RD_STATE_ORDER = [
  'uploading',
  'uploaded',
  'rendering',
  'ready',
  'launching',
  'queued',
  'running',
] as const;

/** Все 12 состояний контракта. */
export const FAKE_RD_ALL_STATES = [
  ...FAKE_RD_STATE_ORDER,
  'completed',
  'completed_with_issues',
  'failed',
  'canceled',
  'expired',
] as const;

const TERMINAL_STATES: readonly string[] = [
  'completed',
  'completed_with_issues',
  'failed',
  'canceled',
  'expired',
];
/** С этого момента заявка «запущена»: отмена — флагом, результат у `failed`/`canceled` частичный. */
const LAUNCHED_STATES: readonly string[] = ['launching', 'queued', 'running'];
/** Страницы построены: есть `pages.total` и `detected_mime_type`. */
const RENDERED_STATES: readonly string[] = [
  'ready',
  'launching',
  'queued',
  'running',
  'completed',
  'completed_with_issues',
];
/** `poll_after_sec`: 10 с до `ready` включительно, 20 с после (контракт §3). */
const FAST_POLL_STATES: readonly string[] = ['uploading', 'uploaded', 'rendering', 'ready'];

const API = '/api/document-ocr/v1';
export const FAKE_RD_RESULT_SCHEMA = 'rdweb.document_ocr.result.v1';
const CREATE_KEYS = new Set([
  'external_request_id',
  'external_project_id',
  'project_name',
  'file_name',
  'display_name',
  'mime_type',
  'size_bytes',
  'sha256',
  'recognition_mode',
]);
const EXTERNAL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+=-]{0,127}$/;
/** Синонимы типов приводятся к каноническому (контракт §7). */
const MIME_SYNONYMS: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/x-png': 'image/png',
  'image/tif': 'image/tiff',
  'image/x-tiff': 'image/tiff',
  'image/x-ms-bmp': 'image/bmp',
  'image/x-bmp': 'image/bmp',
  'application/x-pdf': 'application/pdf',
};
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

/**
 * Режим ETag результата: `ok` — sha256 тела; `corrupt` — всегда испорчен при том же теле (ETag RD
 * не sha256 тела); `corrupt_once` — испорчен только при первом чтении (порча в пути, повтор
 * чист); `garbled` — ETag от чистого тела, а само тело каждый раз другое (порча, не лечится
 * перечитыванием); `missing` — ETag нет; `foreign` — чужая метка (MD5).
 */
export type FakeEtagMode = 'ok' | 'corrupt' | 'corrupt_once' | 'garbled' | 'missing' | 'foreign';

/** Описание листа результата для `{ pages: [...] }`; пропущенное — по умолчанию. */
export type FakeRdPageSpec = {
  /** По умолчанию `recognized`. */
  status?: 'recognized' | 'failed' | 'non_retriable' | 'missing' | (string & {});
  markdown?: string | null;
  text?: string | null;
  blank?: boolean;
  reason?: string | null;
  layout?: unknown;
  executors?: unknown;
  /** Незнакомые поля листа — проверка «сохраняются как есть». */
  extra?: Record<string, unknown>;
};

export type FakeRdResultFixture =
  /** Все листы распознаны (по умолчанию 2). */
  | 'basic'
  /** Все поля: пустой лист (`blank`), `layout`, `executors`, `refinement`, незнакомые поля. */
  | 'full'
  /** Последний лист не распознан (`failed`, `output_truncated`) — содержимое `completed_with_issues`. */
  | 'partial'
  /** Другая версия схемы результата. */
  | 'notV1'
  /** Свои листы. */
  | { pages: FakeRdPageSpec[] }
  | { json: unknown }
  | { text: string }
  /** Сырые байты (в том числе не UTF-8); ETag считается по ним. */
  | { bytes: Buffer };

/**
 * Сценарий заявки: как она пойдёт, когда тест вызывает `advance`. Задаётся до создания
 * (`setScenario` по `external_request_id`, `setDefaultScenario`) либо после (`configure`).
 */
export type FakeRdScenario = {
  /** Чем закончится ход: `completed` (по умолчанию), `completed_with_issues` или `failed`. */
  outcome?: 'completed' | 'completed_with_issues' | 'failed';
  /** Из какого состояния заявка уходит в `failed` (по умолчанию `running`). */
  failAt?: 'uploaded' | 'rendering' | 'ready' | 'launching' | 'queued' | 'running';
  /** `error` у `failed` (по умолчанию `recognition_failed`). */
  error?: { code: string; message?: string };
  /** `failed` после запуска: `/result` отдаёт листы, что успели, при `result_available: false`. */
  partialResult?: boolean;
  /** Листов в файле (по умолчанию 2). */
  pageCount?: number;
  /** Фикстура результата этой заявки. */
  result?: FakeRdResultFixture;
  /** `waiting_reason` в нетерминальных состояниях. */
  waitingReason?: string | null;
};

type FakeFile = {
  fileName: string;
  /** Канонический тип (синоним из запроса уже приведён). */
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
  displayName: string | null;
  file: FakeFile;
  recognitionMode: string | null;
  /** Тело `POST` как пришло — для проверки «байт в байт». */
  rawBody: string;
  fingerprint: string;
  state: string;
  error: { code: string; message: string } | null;
  waitingReason: string | null;
  upload: FakeUpload | null;
  /** Выданные подписи ссылок. */
  links: Set<string>;
  expiredLinks: Set<string>;
  cancelRequested: boolean;
  /** Заявка дошла до `launching`: от этого зависят отмена и частичный результат. */
  launched: boolean;
  /** Страницы построены (`ready` и дальше). */
  rendered: boolean;
  /** `result_available: true` и `/result` отдаёт результат. */
  resultPublished: boolean;
  /** Результат опубликован принудительно (`publishResult`) и не снимается сменой состояния. */
  forcedPublished: boolean;
  /** `failed` / `canceled` после запуска: `/result` отдаёт листы, что успели. */
  partialResult: boolean;
  scenario: FakeRdScenario;
  resultFixture: FakeRdResultFixture | null;
  resultMode: 'ok' | 'not_ready' | 'unavailable';
  /** Режим ETag этой заявки (null — общий режим стенда). */
  etagMode: FakeEtagMode | null;
  etagStyle: 'quoted' | 'weak' | 'bare' | null;
  /** Незнакомые поля, подмешанные в статус (`setStatusExtra`). */
  statusExtra: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export type FakeRdOptions = {
  /** Ожидаемый токен (по умолчанию `rdext_FAKE_TOKEN`). */
  token?: string;
  projectId?: string;
  /** `project_name` для `config()` (по умолчанию MatCheck). */
  projectName?: string;
  /** Начало подписи ссылок загрузки: тест секретов ставит маркер. */
  signaturePrefix?: string;
  capabilities?: Record<string, unknown>;
  /**
   * Потолок незакрытых (нетерминальных) заявок проекта: новая заявка сверх него —
   * `429 client_backlog_full` с `Retry-After`. По умолчанию без потолка.
   */
  maxOpenRequests?: number;
  /** `Retry-After` у `client_backlog_full`, секунды (по умолчанию 30). */
  backlogRetryAfterSec?: number;
  /**
   * Проверять байты на `complete` как настоящий RD: сигнатура не опознана —
   * `422 unsupported_content`, не того семейства (PDF/изображение) — `422 content_mismatch`.
   * По умолчанию выключено: тесты кладут в файлы произвольные байты.
   */
  strictContent?: boolean;
};

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Семейство по сигнатуре байтов: `pdf`, `image` или null (не опознано). */
function sniffFamily(bytes: Buffer): 'pdf' | 'image' | null {
  const head = bytes.subarray(0, 12);
  if (head.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image'; // JPEG
  if (head.subarray(1, 4).toString('latin1') === 'PNG') return 'image';
  const tiff = head.subarray(0, 4).toString('latin1');
  if (tiff === 'II*\0' || tiff === 'MM\0*') return 'image';
  if (
    head.subarray(0, 4).toString('latin1') === 'RIFF' &&
    head.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image';
  }
  if (head.subarray(0, 2).toString('latin1') === 'BM') return 'image';
  return null;
}

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

type ScenarioMatch = string | RegExp | ((externalRequestId: string) => boolean);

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
  private readonly strictContent: boolean;
  private caps: Record<string, unknown>;
  private maxOpenRequests: number | null;
  private backlogRetryAfterSec: number;
  private failures: Array<{ spec: FakeRdFailure; matched: number; remaining: number }> = [];
  private byKey = new Map<string, FakeRdRequest>();
  private scenarios: Array<{ match: ScenarioMatch; scenario: FakeRdScenario }> = [];
  private defaultScenario: FakeRdScenario = {};
  private counter = 0;
  private sigCounter = 0;
  private defaultFixture: FakeRdResultFixture = 'basic';
  private etagMode: FakeEtagMode = 'ok';
  /** Сколько раз заявку уже читали через `GET /result` (режимы ETag `corrupt_once` и `garbled`). */
  private resultReads = new Map<string, number>();
  private etagStyle: 'quoted' | 'weak' | 'bare' = 'quoted';

  private constructor(options: FakeRdOptions) {
    this.token = options.token ?? 'rdext_FAKE_TOKEN';
    this.projectId = options.projectId ?? 'matcheck';
    this.projectName = options.projectName ?? 'MatCheck';
    this.signaturePrefix = options.signaturePrefix ?? 'FAKESIG';
    this.strictContent = options.strictContent ?? false;
    this.maxOpenRequests = options.maxOpenRequests ?? null;
    this.backlogRetryAfterSec = options.backlogRetryAfterSec ?? 30;
    this.caps = {
      schema_version: 'rdweb.document_ocr.capabilities.v1',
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
      modes: [],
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
      RD_OCR_TOKEN: this.token,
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

  /** Подмешать поля в `capabilities`; значение `undefined` удаляет ключ. */
  setCapabilities(patch: Record<string, unknown>): void {
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete this.caps[k];
      else this.caps[k] = v;
    }
  }

  /**
   * Потолок незакрытых заявок проекта (`null` — без потолка). Новая заявка сверх него —
   * `429 client_backlog_full` с `Retry-After`; повтор того же тела (идемпотентный) проходит.
   */
  setMaxOpenRequests(max: number | null, retryAfterSec = 30): void {
    this.maxOpenRequests = max;
    this.backlogRetryAfterSec = retryAfterSec;
  }

  /** Фикстура результата для новых заявок (и для заданной — по `requestId`). */
  setResultFixture(fixture: FakeRdResultFixture, requestId?: string): void {
    if (requestId) this.mustGet(requestId).resultFixture = fixture;
    else this.defaultFixture = fixture;
  }

  /** Режим ETag результата: на весь стенд, а с `requestId` — только на одну заявку. */
  setEtagMode(
    mode: FakeEtagMode,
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

  /** `/result`: `unavailable` (409 result_unavailable), `not_ready` (409 result_not_ready) вместо результата. */
  setResultMode(requestId: string, mode: 'ok' | 'not_ready' | 'unavailable'): void {
    this.mustGet(requestId).resultMode = mode;
  }

  setWaitingReason(requestId: string, reason: string | null): void {
    this.mustGet(requestId).waitingReason = reason;
  }

  /**
   * Сценарий для заявок, созданных ПОСЛЕ вызова, чей `external_request_id` подходит:
   * строка — точное совпадение, `RegExp` — `test`, функция — предикат. Несколько сценариев
   * накладываются по порядку регистрации (позже — сильнее), поверх `setDefaultScenario`.
   */
  setScenario(match: ScenarioMatch, scenario: FakeRdScenario): void {
    this.scenarios.push({ match, scenario });
  }

  /** Сценарий по умолчанию для всех новых заявок. */
  setDefaultScenario(scenario: FakeRdScenario): void {
    this.defaultScenario = scenario;
  }

  /** Поменять сценарий уже созданной заявки (поля сливаются с прежними). */
  configure(requestId: string, scenario: FakeRdScenario): void {
    const rec = this.mustGet(requestId);
    rec.scenario = { ...rec.scenario, ...scenario };
    if (scenario.waitingReason !== undefined) rec.waitingReason = scenario.waitingReason;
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

  // ---------------------------------------------------------------- ход заявки

  /**
   * Состояние заявки шагом вперёд: `uploaded → rendering → ready → launching → queued →
   * running → исход` (исход — по сценарию: `completed`, `completed_with_issues` или
   * `failed`). Заказанная после запуска отмена исполняется на ближайшем шаге
   * (`canceled`). Возвращает состояние после шагов.
   */
  advance(requestId: string, steps = 1): string {
    const rec = this.mustGet(requestId);
    for (let i = 0; i < steps; i++) {
      if (TERMINAL_STATES.includes(rec.state)) break;
      if (rec.cancelRequested) {
        // Отмена после запуска: листы, что успели, остаются в результате.
        rec.partialResult = rec.launched;
        this.setState(requestId, 'canceled');
        break;
      }
      // Приём движком: полная сверка sha256 загруженных байтов с заявленным.
      if (rec.state === 'uploaded' && !this.intake(rec)) break;
      const sc = rec.scenario;
      if (sc.outcome === 'failed' && rec.state === (sc.failAt ?? 'running')) {
        this.fail(requestId, sc.error?.code ?? 'recognition_failed', sc.error?.message, {
          partial: sc.partialResult ?? false,
        });
        break;
      }
      if (rec.state === 'running') {
        this.setState(
          requestId,
          sc.outcome === 'completed_with_issues' ? 'completed_with_issues' : 'completed',
        );
        break;
      }
      const idx = (FAKE_RD_STATE_ORDER as readonly string[]).indexOf(rec.state);
      const next = FAKE_RD_STATE_ORDER[idx + 1];
      if (idx === -1 || next === undefined) break;
      this.setState(requestId, next);
    }
    return rec.state;
  }

  /** Шагать до терминального состояния (не больше `maxSteps`); возвращает итоговое состояние. */
  advanceUntilTerminal(requestId: string, maxSteps = 20): string {
    return this.advance(requestId, maxSteps);
  }

  /** Приём файла движком RD: sha256 байтов не совпал с заявленным — `failed`, `content_mismatch`. */
  private intake(rec: FakeRdRequest): boolean {
    const f = rec.file;
    if (f.sha256 !== null && rec.upload && sha256Hex(rec.upload.bytes) !== f.sha256.toLowerCase()) {
      this.fail(rec.id, 'content_mismatch', `${f.fileName}: sha256 не совпал с заявленным`);
      return false;
    }
    return true;
  }

  /** Принудительно задать состояние (в том числе незнакомое — «парковка»). */
  setState(requestId: string, state: string): void {
    const rec = this.mustGet(requestId);
    rec.state = state;
    rec.updatedAt = new Date().toISOString();
    if (LAUNCHED_STATES.includes(state)) rec.launched = true;
    if (RENDERED_STATES.includes(state)) rec.rendered = true;
    // `result_available` — ровно в `completed` и `completed_with_issues` (если не форсирован).
    rec.resultPublished =
      rec.forcedPublished || state === 'completed' || state === 'completed_with_issues';
    if (TERMINAL_STATES.includes(state)) rec.completedAt = rec.updatedAt;
  }

  /**
   * Заявка закрылась `failed` с `error`. `partial: true` — после запуска результат
   * отдаётся по листам, что успели (при `result_available: false`).
   */
  fail(
    requestId: string,
    code: string,
    message = 'fake failure',
    opts: { partial?: boolean } = {},
  ): void {
    const rec = this.mustGet(requestId);
    this.setState(requestId, 'failed');
    rec.error = { code, message };
    rec.partialResult = opts.partial ?? false;
  }

  /** Загрузка не подтверждена вовремя: `expired` с `error.code = upload_expired`. */
  expireRequest(requestId: string): void {
    const rec = this.mustGet(requestId);
    this.setState(requestId, 'expired');
    rec.error = { code: 'upload_expired', message: 'загрузка не подтверждена за отведённый срок' };
  }

  /** Опубликовать результат независимо от состояния (отмена после публикации). */
  publishResult(requestId: string): void {
    const rec = this.mustGet(requestId);
    rec.forcedPublished = true;
    rec.resultPublished = true;
  }

  /** Ссылки заявки «протухли»: загрузка по ним — `403 ExpiredToken`. */
  expireLinks(requestId: string): void {
    const rec = this.mustGet(requestId);
    for (const sig of rec.links) rec.expiredLinks.add(sig);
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

  /** Заявка по `external_request_id` проекта стенда. */
  requestByExternalId(externalRequestId: string): FakeRdRequest | undefined {
    return this.byKey.get(`${this.projectId}|${externalRequestId}`);
  }

  lastRequest(): FakeRdRequest | undefined {
    return [...this.requests.values()].at(-1);
  }

  /** Принятая загрузка: заголовки как пришли и байты. */
  uploaded(requestId: string): FakeUpload | undefined {
    return this.requests.get(requestId)?.upload ?? undefined;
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
    // RD возвращает присланный `X-Request-ID` (если он допустимый), иначе выдаёт свой.
    const sentRequestId = req.headers['x-request-id'];
    const xRequestId =
      typeof sentRequestId === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(sentRequestId)
        ? sentRequestId
        : `fake-${entry.n}`;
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
      json(e.status, { detail: { code: e.code, message: e.message } }, e.headers);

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
          return json(200, { ...this.caps });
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

  private route(method: string, pathname: string): { op: FakeRdOp; id?: string } | null {
    if (method === 'PUT') {
      const m = /^\/upload\/([^/]+)$/.exec(pathname);
      return m ? { op: 'upload', id: decodeURIComponent(m[1]!) } : null;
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
    switch (f.envelope ?? 'detail') {
      case 'top':
        reply(
          status,
          { 'content-type': 'application/json', ...hdrs },
          JSON.stringify({ code, message }),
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
          JSON.stringify({ detail: { code, message } }),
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

  // --------------------------------------------------------------------- создание

  private scenarioFor(externalRequestId: string): FakeRdScenario {
    let merged: FakeRdScenario = { ...this.defaultScenario };
    for (const { match, scenario } of this.scenarios) {
      const hit =
        typeof match === 'string'
          ? match === externalRequestId
          : match instanceof RegExp
            ? match.test(externalRequestId)
            : match(externalRequestId);
      if (hit) merged = { ...merged, ...scenario };
    }
    return merged;
  }

  private handleCreate(rawBody: string): Record<string, unknown> {
    if (this.caps.enabled === false) {
      throw new ApiError(404, 'document_ocr_disabled', 'распознавание документов выключено');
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
    const fileName = str(body.file_name, 'file_name')!;
    if (fileName.length < 1 || fileName.length > 1024) {
      throw new ApiError(422, 'invalid_request', 'file_name: от 1 до 1024 символов');
    }
    const declaredMime = str(body.mime_type, 'mime_type')!;
    const size = body.size_bytes;
    if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0) {
      throw new ApiError(422, 'invalid_request', 'size_bytes');
    }
    const sha = str(body.sha256, 'sha256', true);
    if (sha !== null && !/^[0-9a-f]{64}$/i.test(sha)) {
      throw new ApiError(422, 'invalid_request', 'sha256');
    }
    const displayName = str(body.display_name, 'display_name', true);
    const projectName = str(body.project_name, 'project_name', true);

    // `recognition_mode`: null/нет — штатный; `careful` — только если RD его принимает.
    const modeRaw = body.recognition_mode;
    let recognitionMode: string | null = null;
    if (modeRaw !== undefined && modeRaw !== null) {
      if (modeRaw !== 'careful') {
        throw new ApiError(422, 'invalid_request', 'recognition_mode: допустимо только careful');
      }
      const modes = (this.caps.modes as unknown[] | undefined) ?? [];
      if (!modes.includes('careful')) {
        throw new ApiError(404, 'recognition_mode_disabled', 'режим выключен в RD');
      }
      recognitionMode = 'careful';
    }

    if (this.projectId !== externalProjectId) {
      throw new ApiError(403, 'project_forbidden', 'проект не разрешён токену');
    }
    const mimeType = MIME_SYNONYMS[declaredMime] ?? declaredMime;
    const allowed = (this.caps.allowed_mime_types as string[] | undefined) ?? [];
    if (!allowed.includes(mimeType)) {
      throw new ApiError(422, 'unsupported_media_type', 'тип файла не принимается');
    }
    if (size > Number(this.caps.max_file_bytes)) {
      throw new ApiError(413, 'file_too_large', 'файл больше max_file_bytes');
    }

    const fingerprint = JSON.stringify([
      mimeType,
      size,
      sha?.toLowerCase() ?? null,
      recognitionMode,
    ]);
    const key = `${externalProjectId}|${externalRequestId}`;
    let rec = this.byKey.get(key);
    let duplicate = false;
    if (rec) {
      if (rec.fingerprint !== fingerprint) {
        throw new ApiError(409, 'request_conflict', 'ключ заявки занят другим содержимым');
      }
      duplicate = true;
    } else {
      // Потолок незакрытых заявок проекта; повтор идемпотентного запроса его не затрагивает.
      if (this.maxOpenRequests !== null) {
        const open = [...this.requests.values()].filter(
          (r) => r.externalProjectId === externalProjectId && !TERMINAL_STATES.includes(r.state),
        ).length;
        if (open >= this.maxOpenRequests) {
          throw new ApiError(
            429,
            'client_backlog_full',
            'у проекта уже максимум незакрытых запросов',
            { 'retry-after': String(this.backlogRetryAfterSec) },
          );
        }
      }
      this.counter += 1;
      const id = `dococr_${sha256Hex(key).slice(0, 24)}`;
      const scenario = this.scenarioFor(externalRequestId);
      const now = new Date().toISOString();
      rec = {
        id,
        externalRequestId,
        externalProjectId,
        projectName,
        displayName,
        file: { fileName, mimeType, sizeBytes: size, sha256: sha },
        recognitionMode,
        rawBody,
        fingerprint,
        state: 'uploading',
        error: null,
        waitingReason: scenario.waitingReason ?? null,
        upload: null,
        links: new Set(),
        expiredLinks: new Set(),
        cancelRequested: false,
        launched: false,
        rendered: false,
        resultPublished: false,
        forcedPublished: false,
        partialResult: false,
        scenario,
        resultFixture: null,
        resultMode: 'ok',
        etagMode: null,
        etagStyle: null,
        statusExtra: {},
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      };
      this.byKey.set(key, rec);
      this.requests.set(id, rec);
    }

    return {
      request_id: rec.id,
      duplicate,
      state: rec.state,
      // Свежая ссылка — пока `uploading`; иначе `upload: null`.
      upload: rec.state === 'uploading' ? this.issueLink(rec) : null,
    };
  }

  private requiredHeaders(rec: FakeRdRequest): Record<string, string> {
    return {
      'Content-Type': rec.file.mimeType,
      'x-amz-meta-created-by': 'fake-rd',
      'x-amz-meta-request-id': rec.id,
    };
  }

  private issueLink(rec: FakeRdRequest) {
    this.sigCounter += 1;
    const sig = `${this.signaturePrefix}${this.sigCounter}${randomBytes(6).toString('hex')}`;
    rec.links.add(sig);
    return {
      method: 'PUT',
      url: `${this.origin}/upload/${rec.id}?X-Amz-Signature=${sig}&X-Amz-Expires=900`,
      required_headers: this.requiredHeaders(rec),
      expires_in: 900,
    };
  }

  // -------------------------------------------------------------------- загрузка

  private handleUpload(
    route: { id?: string },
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
    const sig = url.searchParams.get('X-Amz-Signature') ?? '';
    if (!rec || !rec.links.has(sig)) {
      return deny('SignatureDoesNotMatch', 'The request signature we calculated does not match');
    }
    if (rec.expiredLinks.has(sig)) return deny('ExpiredToken', 'The provided token has expired');

    // Ровно `required_headers`: лишний x-amz-*, Authorization или нехватка — 403.
    const required = Object.entries(this.requiredHeaders(rec));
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
    rec.upload = { headers: kept, bytes };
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
    if (rec.state === 'canceled' || rec.state === 'expired') {
      throw new ApiError(409, 'invalid_state', `запрос уже ${rec.state}`);
    }
    if (rec.state === 'uploading') {
      const up = rec.upload;
      if (!up) {
        throw new ApiError(409, 'upload_missing', 'Файл ещё не загружен по выданной ссылке');
      }
      if (up.bytes.length === 0) throw new ApiError(422, 'upload_empty', 'загружен пустой файл');
      if (up.bytes.length > Number(this.caps.max_file_bytes)) {
        throw new ApiError(413, 'file_too_large', 'объект больше лимита');
      }
      if (up.bytes.length !== rec.file.sizeBytes) {
        throw new ApiError(422, 'size_mismatch', 'размер объекта не равен size_bytes');
      }
      if (this.strictContent) {
        const family = sniffFamily(up.bytes);
        if (family === null) {
          throw new ApiError(422, 'unsupported_content', 'сигнатура не опознана');
        }
        const declared = rec.file.mimeType === 'application/pdf' ? 'pdf' : 'image';
        if (family !== declared) {
          throw new ApiError(422, 'content_mismatch', 'байты не того семейства');
        }
      }
      this.setState(rec.id, 'uploaded');
    }
    return this.statusBody(rec);
  }

  private handleCancel(id: string): Record<string, unknown> {
    const rec = this.find(id);
    if (!TERMINAL_STATES.includes(rec.state)) {
      if (LAUNCHED_STATES.includes(rec.state)) {
        // После запуска — только флагом: `canceled` наступит на следующем шаге (`advance`).
        rec.cancelRequested = true;
        rec.updatedAt = new Date().toISOString();
      } else {
        // До запуска отмена окончательна.
        this.setState(rec.id, 'canceled');
      }
    }
    return this.statusBody(rec);
  }

  private statusBody(rec: FakeRdRequest): Record<string, unknown> {
    const terminal = TERMINAL_STATES.includes(rec.state);
    const pages = this.statusPages(rec);
    const content = rec.upload ? sha256Hex(rec.upload.bytes) : rec.file.sha256;
    return {
      request_id: rec.id,
      external_project_id: rec.externalProjectId,
      external_request_id: rec.externalRequestId,
      state: rec.state,
      terminal,
      result_available: rec.resultPublished,
      file: {
        file_name: rec.file.fileName,
        mime_type: rec.file.mimeType,
        detected_mime_type: rec.rendered ? rec.file.mimeType : null,
        size_bytes: rec.file.sizeBytes,
        sha256: content,
      },
      pages,
      waiting_reason: terminal ? null : rec.waitingReason,
      error: rec.error,
      cancel_requested: rec.cancelRequested,
      poll_after_sec: FAST_POLL_STATES.includes(rec.state) ? 10 : 20,
      created_at: rec.createdAt,
      updated_at: rec.updatedAt,
      completed_at: rec.completedAt,
      ...rec.statusExtra,
    };
  }

  /** `pages {total, recognized, failed}`: счётчики по листам результата (в пути — условный прогресс). */
  private statusPages(rec: FakeRdRequest): {
    total: number | null;
    recognized: number;
    failed: number;
  } {
    const n = this.pageCount(rec);
    if (!rec.rendered) return { total: null, recognized: 0, failed: 0 };
    if (rec.resultPublished || (TERMINAL_STATES.includes(rec.state) && rec.partialResult)) {
      const pages = this.resultPages(rec);
      const failed = pages.filter((p) => p.status !== 'recognized').length;
      return { total: pages.length, recognized: pages.length - failed, failed };
    }
    // Закрыта после запуска без результата (`recognition_failed`): ни один лист не распознан.
    if (TERMINAL_STATES.includes(rec.state) && rec.launched) {
      return { total: n, recognized: 0, failed: n };
    }
    return { total: n, recognized: rec.state === 'running' && n > 1 ? 1 : 0, failed: 0 };
  }

  // -------------------------------------------------------------------- результат

  private handleResult(id: string): { body: Buffer; etag: string | null } {
    const rec = this.find(id);
    if (rec.resultMode === 'unavailable') {
      throw new ApiError(409, 'result_unavailable', 'у запроса нет результата');
    }
    if (rec.resultMode === 'not_ready') {
      throw new ApiError(409, 'result_not_ready', 'результат ещё не готов');
    }
    const terminal = TERMINAL_STATES.includes(rec.state);
    // `failed` по распознаванию и отмена после запуска отдают листы, что успели.
    const serve = rec.resultPublished || (terminal && rec.partialResult && rec.launched);
    if (!serve) {
      if (terminal) throw new ApiError(409, 'result_unavailable', 'у запроса нет результата');
      throw new ApiError(409, 'result_not_ready', 'результат ещё не готов');
    }
    const clean = this.resultBytes(rec);
    const sha = sha256Hex(clean);
    const mode = rec.etagMode ?? this.etagMode;
    const style = rec.etagStyle ?? this.etagStyle;
    const reads = (this.resultReads.get(id) ?? 0) + 1;
    this.resultReads.set(id, reads);
    // `garbled`: ETag считан с чистого тела, а отдано тело с хвостовыми пробелами, разными при
    // каждом чтении (порча в пути, которую перечитывание не лечит).
    const body =
      mode === 'garbled' ? Buffer.concat([clean, Buffer.from(' '.repeat(reads))]) : clean;
    if (mode === 'missing') return { body, etag: null };
    // Чужая метка (MD5 хранилища, не sha256): клиент не должен считать её порчей тела.
    if (mode === 'foreign')
      return { body, etag: `"${createHash('md5').update(body).digest('hex')}"` };
    const corrupt = mode === 'corrupt' || (mode === 'corrupt_once' && reads === 1);
    const value = corrupt ? sha.replace(/^./, (c) => (c === '0' ? '1' : '0')) : sha;
    const etag = style === 'weak' ? `W/"${value}"` : style === 'bare' ? value : `"${value}"`;
    return { body, etag };
  }

  private fixtureOf(rec: FakeRdRequest): FakeRdResultFixture {
    return (
      rec.scenario.result ??
      rec.resultFixture ??
      (rec.scenario.outcome === 'completed_with_issues' ? 'partial' : this.defaultFixture)
    );
  }

  private pageCount(rec: FakeRdRequest): number {
    const fixture = this.fixtureOf(rec);
    if (typeof fixture === 'object' && 'pages' in fixture) return fixture.pages.length;
    return Math.max(1, rec.scenario.pageCount ?? 2);
  }

  /** Тело результата с отступами и кириллицей — не равно компактной пересборке. */
  private resultBytes(rec: FakeRdRequest): Buffer {
    const fixture = this.fixtureOf(rec);
    if (typeof fixture === 'object' && 'bytes' in fixture) return fixture.bytes;
    if (typeof fixture === 'object' && 'text' in fixture) return Buffer.from(fixture.text, 'utf8');
    const json =
      typeof fixture === 'object' && 'json' in fixture ? fixture.json : this.resultJson(rec);
    return Buffer.from(`${JSON.stringify(json, null, 2)}\n`, 'utf8');
  }

  /** Листы результата (готовые объекты `pages[]`) по фикстуре; у `failed`/`canceled` — что успели. */
  private resultPages(rec: FakeRdRequest): Array<Record<string, unknown> & { status: string }> {
    const fixture = this.fixtureOf(rec);
    const n = this.pageCount(rec);
    const text = (i: number) => `# Лист ${i + 1}\nТекст листа ${i + 1}, файл ${rec.file.fileName}`;
    const recognized = (i: number, extra: Record<string, unknown> = {}) => ({
      page_index: i,
      status: 'recognized',
      markdown: text(i),
      text: text(i).replace(/^# /, ''),
      blank: false,
      reason: null,
      layout: null,
      executors: [],
      ...extra,
    });
    if (typeof fixture === 'object' && 'pages' in fixture) {
      return fixture.pages.map((p, i) => {
        const status = p.status ?? 'recognized';
        const ok = status === 'recognized';
        return {
          page_index: i,
          status,
          markdown: p.markdown !== undefined ? p.markdown : ok ? (p.blank ? '' : text(i)) : null,
          text: p.text !== undefined ? p.text : ok ? (p.blank ? '' : text(i)) : null,
          blank: p.blank ?? false,
          reason: p.reason ?? null,
          layout: p.layout ?? null,
          executors: p.executors ?? [],
          ...p.extra,
        };
      });
    }
    // Не дошли до результата (`failed`/`canceled` после запуска): успели только первые листы.
    if (!rec.resultPublished && rec.partialResult) {
      const done = Math.floor(n / 2);
      return Array.from({ length: n }, (_, i) =>
        i < done
          ? recognized(i)
          : {
              page_index: i,
              status: 'missing',
              markdown: null,
              text: null,
              blank: false,
              reason: 'not_recognized',
              layout: null,
              executors: [],
            },
      );
    }
    const kind = typeof fixture === 'string' ? fixture : 'basic';
    return Array.from({ length: n }, (_, i) => {
      if (kind === 'partial' && i === n - 1) {
        return {
          page_index: i,
          status: 'failed',
          markdown: null,
          text: null,
          blank: false,
          reason: 'output_truncated',
          layout: null,
          executors: [],
        };
      }
      if (kind === 'full') {
        if (i === 1) return recognized(i, { markdown: '', text: '', blank: true });
        return recognized(i, {
          layout: [
            { bbox: [0, 0, 1000, 120], label: 'Section-Header', text: `Лист ${i + 1}` },
            { bbox: null, label: 'Text', text: 'Текст вне размеченных фрагментов' },
          ],
          executors: [{ phase: 'ocr', endpoint_id: 'ep_fake', kind: 'chandra' }],
        });
      }
      return recognized(i);
    });
  }

  private resultJson(rec: FakeRdRequest): Record<string, unknown> {
    const fixture = this.fixtureOf(rec);
    const pages = this.resultPages(rec);
    const joined = (key: 'markdown' | 'text') =>
      pages
        .filter((p) => p.status === 'recognized' && typeof p[key] === 'string' && p[key] !== '')
        .map((p) => p[key] as string)
        .join('\n\n');
    return {
      schema_version: fixture === 'notV1' ? 'rdweb.document_ocr.result.v2' : FAKE_RD_RESULT_SCHEMA,
      request_id: rec.id,
      state: rec.state,
      page_count: pages.length,
      pages,
      markdown: joined('markdown'),
      text: joined('text'),
      recognition: {
        job_id: `job_${sha256Hex(rec.id).slice(0, 12)}`,
        model_id: 'chandra-fake',
        prompt_profile_id: 'text.document',
        refinement: false,
      },
      // Фиксируется при завершении заявки: тело `/result` не должно меняться от чтения к чтению
      // (иначе повторное чтение — другое тело, а ETag считался бы по каждому заново).
      generated_at: rec.completedAt ?? rec.updatedAt,
      // Незнакомое поле «из будущего»: разбор обязан его пережить и сохранить.
      ...(fixture === 'full'
        ? { x_future_field: { note: 'не из контракта', values: [1, 2, 3] } }
        : {}),
    };
  }
}
