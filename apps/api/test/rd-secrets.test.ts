/**
 * Секреты не утекают из клиента RD. Подставной RD отвечает так, чтобы утечка
 * была как можно вероятнее: токен-маркер и ссылка-маркер (`X-Amz-Signature=
 * MARKERSIG…`) лежат в `message` ошибок RD, в `detail` строкой и массивом, в
 * HTML от прокси, в XML S3 (`StringToSign`, `SignatureProvided`), в теле
 * результата с испорченным ETag. Каждая ветка отказов клиента проходит через
 * все каналы, куда исключение может попасть: `err.message`, `String(err)`,
 * `JSON.stringify(err)`, `util.inspect`, стек и вывод pino (настоящий логгер
 * проекта, поток подменён на память).
 */
import { inspect } from 'node:util';
import { symbols } from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRdClient, type RdClient, type RdClientOptions } from '../src/domain/rd/client.js';
import { readRdConfig } from '../src/domain/rd/config.js';
import { RdError } from '../src/domain/rd/errors.js';
import { parseOcrResult, type RdCreateResponse } from '../src/domain/rd/parse.js';
import { logger } from '../src/lib/logger.js';
import { FakeRd, type FakeRdFailure, type FakeRdOp } from './helpers/fake-rd.js';

const TOKEN = 'rdext_MARKER_TOKEN_a1b2c3d4e5f6';
const SIG = 'MARKERSIG';
const AMZ_SIGNATURE = ['X-Amz', 'Signature'].join('-');
/** Что не должно встретиться нигде в ошибках и логах. */
const FORBIDDEN = [
  'MARKER_TOKEN',
  'MARKERSIG',
  'X-Amz-Signature',
  'X-Amz-Expires',
  '/upload/dococr_',
  'Bearer rdext',
  'StringToSign',
  'SignatureProvided',
  'x-amz-meta',
];

const FILE = Buffer.from('%PDF-1.4 secrets test file\n');
let seq = 0;
function createBody(): string {
  seq += 1;
  return JSON.stringify({
    external_request_id: `matcheck:sd:secrets:${seq}:f0`,
    external_project_id: 'matcheck',
    project_name: 'MatCheck',
    file_name: 'a.pdf',
    display_name: 'Секреты',
    mime_type: 'application/pdf',
    size_bytes: FILE.length,
    sha256: null,
  });
}

// --- перехват вывода настоящего логгера проекта -------------------------------
const logLines: string[] = [];
type LoggerWithStream = { [symbols.streamSym]: unknown };
const loggerInternals = logger as unknown as LoggerWithStream;
let originalStream: unknown;

beforeAll(() => {
  originalStream = loggerInternals[symbols.streamSym];
  loggerInternals[symbols.streamSym] = {
    write(line: string) {
      logLines.push(line);
    },
  };
});
afterAll(() => {
  loggerInternals[symbols.streamSym] = originalStream;
});

let fake: FakeRd;
beforeEach(async () => {
  logLines.length = 0;
  fake = await FakeRd.start({ token: TOKEN, signaturePrefix: SIG });
});
afterEach(async () => {
  await fake.close();
});

function setup(options: RdClientOptions = {}, token = TOKEN): RdClient {
  return createRdClient(
    { baseUrl: fake.origin, token },
    { sleep: async () => undefined, ...options },
  );
}

async function prepare(client: RdClient): Promise<RdCreateResponse> {
  const { request } = await client.createRequest(createBody());
  await client.uploadFile(request.upload!, FILE);
  return request;
}

/** Текст RD, в котором лежит всё, что нельзя показывать. */
function leaky(): string {
  return (
    `токен ${TOKEN}; Authorization: Bearer ${TOKEN}; ` +
    `ссылка http://127.0.0.1:1/upload/dococr_abc?X-Amz-Signature=${SIG}abc&X-Amz-Expires=900; ` +
    `подпись X-Amz-Signature=${SIG}zzz`
  );
}

/** Все каналы, куда ошибка может уйти. */
function channels(err: RdError): Record<string, string> {
  logLines.length = 0;
  logger.error({ err });
  logger.error({ error: err }, 'сбой RD');
  logger.error(err);
  return {
    message: err.message,
    string: String(err),
    json: JSON.stringify(err),
    toJSON: JSON.stringify(err.toJSON()),
    inspect: inspect(err, { depth: 6 }),
    stack: err.stack ?? '',
    keys: JSON.stringify(Object.entries(err)),
    pino: logLines.join('\n'),
  };
}

function expectClean(err: unknown, label: string): void {
  expect(err, `${label}: ожидали RdError`).toBeInstanceOf(RdError);
  const e = err as RdError;
  expect((e as { cause?: unknown }).cause, `${label}: cause`).toBeUndefined();
  for (const [channel, text] of Object.entries(channels(e))) {
    for (const marker of FORBIDDEN) {
      expect(text, `${label}: «${marker}» в канале ${channel}`).not.toContain(marker);
    }
  }
  // Лог не пустой: логгер действительно перехвачен (иначе проверка бессмысленна).
  expect(logLines.length, `${label}: логгер не перехвачен`).toBeGreaterThanOrEqual(3);
}

async function reject(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => new Error('вызов не упал'),
    (e: unknown) => e,
  );
}

type Scenario = {
  name: string;
  op: FakeRdOp;
  fail: FakeRdFailure;
  timeouts?: RdClientOptions['timeouts'];
};

function scenarios(): Scenario[] {
  const list: Scenario[] = [];
  const jsonOps: FakeRdOp[] = ['capabilities', 'create', 'complete', 'status', 'result', 'cancel'];
  const statuses: Array<[number, string]> = [
    [500, 'internal_error'],
    [503, 'service_unavailable'],
    [429, 'rate_limited'],
    [401, 'invalid_principal'],
    [403, 'scope_forbidden'],
    [404, 'request_not_found'],
    [404, 'document_ocr_disabled'],
    [409, 'result_not_ready'],
    [409, 'result_unavailable'],
    [422, 'size_mismatch'],
    [429, 'client_backlog_full'],
    [503, 'storage_unavailable'],
  ];
  for (const op of jsonOps) {
    for (const [status, code] of statuses) {
      for (const envelope of ['detail', 'top'] as const) {
        list.push({
          name: `${op} ${status} ${code} (${envelope})`,
          op,
          fail: {
            op,
            status,
            code,
            message: leaky(),
            envelope,
            retryAfter: status === 429 ? 60 : undefined,
            times: Infinity,
          },
        });
      }
    }
    list.push(
      {
        name: `${op}: detail строкой`,
        op,
        fail: {
          op,
          status: 400,
          body: JSON.stringify({ detail: leaky() }),
          contentType: 'application/json',
          times: Infinity,
        },
      },
      {
        name: `${op}: detail массивом (ошибка проверки тела)`,
        op,
        fail: {
          op,
          status: 422,
          body: JSON.stringify({ detail: [{ loc: ['body'], msg: leaky(), input: leaky() }] }),
          contentType: 'application/json',
          times: Infinity,
        },
      },
      {
        name: `${op}: HTML от прокси`,
        op,
        fail: { op, status: 502, envelope: 'html', message: leaky(), times: Infinity },
      },
      {
        name: `${op}: plain-текст`,
        op,
        fail: { op, status: 500, envelope: 'text', message: leaky(), times: Infinity },
      },
      {
        name: `${op}: редирект на ссылку`,
        op,
        fail: { op, status: 302, message: leaky(), times: Infinity },
      },
      {
        name: `${op}: обрыв`,
        op,
        fail: { op, drop: true, times: Infinity },
      },
      {
        name: `${op}: таймаут`,
        op,
        fail: { op, delayMs: 400, times: Infinity },
        timeouts: { jsonMs: 100, resultMs: 100 },
      },
    );
  }
  for (const [status, s3Code] of [
    [403, 'SignatureDoesNotMatch'],
    [403, 'AccessDenied'],
    [400, 'RequestTimeout'],
    [500, 'InternalError'],
    [503, 'SlowDown'],
  ] as const) {
    list.push({
      name: `upload ${status} ${s3Code} (XML S3 со StringToSign)`,
      op: 'upload',
      fail: { op: 'upload', status, s3Code, times: Infinity },
    });
  }
  list.push(
    {
      name: 'upload: обрыв',
      op: 'upload',
      fail: { op: 'upload', drop: true, times: Infinity },
    },
    {
      name: 'upload: таймаут',
      op: 'upload',
      fail: { op: 'upload', delayMs: 400, times: Infinity },
      timeouts: { uploadMs: () => 100 },
    },
  );
  return list;
}

async function invoke(op: FakeRdOp, client: RdClient, request: RdCreateResponse): Promise<unknown> {
  switch (op) {
    case 'capabilities':
      return client.getCapabilities();
    case 'create':
      return client.createRequest(createBody());
    case 'upload':
      return client.uploadFile(request.upload!, FILE);
    case 'complete':
      return client.completeRequest(request.requestId);
    case 'status':
      return client.getStatus(request.requestId);
    case 'result':
      return client.getResult(request.requestId);
    case 'cancel':
      return client.cancelRequest(request.requestId);
  }
}

describe('RD: секреты не попадают в ошибки и логи', () => {
  it('контроль: подставной RD действительно присылает маркеры (проверка не вхолостую)', async () => {
    fake.inject({ op: 'capabilities', status: 403, code: 'x', message: leaky() });
    const res = await fetch(`${fake.origin}/api/document-ocr/v1/capabilities`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    const text = await res.text();
    expect(text).toContain('MARKER_TOKEN');
    expect(text).toContain('MARKERSIG');

    const client = setup();
    const request = await prepare(client);
    fake.inject({ op: 'upload', status: 403, s3Code: 'SignatureDoesNotMatch' });
    const xml = await fetch(request.upload!.url, {
      method: 'PUT',
      headers: { ...request.upload!.requiredHeaders },
      body: FILE,
    }).then((r) => r.text());
    expect(xml).toContain('<StringToSign>');
    expect(xml).toContain('MARKERSIG');
  });

  it.each(scenarios())('$name', async (scenario) => {
    // Подготовка — клиентом со сроками по умолчанию: короткий срок только у проверяемого вызова.
    const request = await prepare(setup());
    const client = setup(scenario.timeouts ? { timeouts: scenario.timeouts } : {});
    fake.inject(scenario.fail);
    const err = await reject(invoke(scenario.op, client, request));
    expectClean(err, scenario.name);
  });

  it('upload: протухшая ссылка — XML S3 с URL и подписью внутри', async () => {
    const client = setup();
    const { request } = await client.createRequest(createBody());
    fake.expireLinks(request.requestId);
    expectClean(await reject(client.uploadFile(request.upload!, FILE)), 'ExpiredToken');
  });

  it('result: испорченный ETag при теле с маркерами — etag_mismatch без маркеров', async () => {
    fake.setResultFixture({ text: JSON.stringify({ x: leaky(), schema_version: 'v1' }) });
    fake.setEtagMode('corrupt');
    const client = setup();
    const request = await prepare(client);
    await client.completeRequest(request.requestId);
    fake.advanceUntilTerminal(request.requestId);
    const err = await reject(client.getResult(request.requestId));
    expect(err).toMatchObject({ code: 'etag_mismatch' });
    expectClean(err, 'etag_mismatch');

    // ETag не прислан — не ошибка: тело отдаётся как данные, но без отметки проверки.
    fake.setEtagMode('missing');
    const unverified = await client.getResult(request.requestId);
    expect(unverified).toMatchObject({ etag: null, etagVerified: false });
  });

  it('result: тело не UTF-8 — bad_response без маркеров', async () => {
    const client = setup();
    const request = await prepare(client);
    await client.completeRequest(request.requestId);
    fake.advanceUntilTerminal(request.requestId);
    fake.setResultFixture({
      bytes: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(leaky())]),
    });
    const err = await reject(client.getResult(request.requestId));
    expect(err).toMatchObject({ code: 'bad_response', transient: false });
    expectClean(err, 'не UTF-8');
  });

  it('разбор ответа: неверные ссылки, заголовки, поля — bad_response без значений', async () => {
    const bodies: Array<[FakeRdOp, unknown]> = [
      ['capabilities', { enabled: leaky(), max_file_bytes: leaky() }],
      [
        'create',
        {
          request_id: 'dococr_x',
          state: 'uploading',
          upload: {
            method: 'PUT',
            url: `http://127.0.0.1/${SIG}`,
            required_headers: { 'x-amz-meta-created-by': 5, secret: TOKEN },
          },
        },
      ],
      [
        'create',
        {
          request_id: 'dococr_x',
          state: 'uploading',
          upload: { method: 'POST', url: `http://127.0.0.1/${SIG}`, required_headers: {} },
        },
      ],
      [
        'create',
        {
          request_id: 'dococr_x',
          state: 'uploading',
          upload: { method: 'PUT', url: 5, required_headers: { note: `${SIG}${TOKEN}` } },
        },
      ],
      ['status', { note: leaky() }],
    ];
    const client = setup();
    const request = await prepare(client);
    for (const [op, body] of bodies) {
      fake.inject({
        op,
        status: 200,
        body: JSON.stringify(body),
        contentType: 'application/json',
        times: Infinity,
      });
      expectClean(await reject(invoke(op, client, request)), `bad_response ${op}`);
      fake.clearFailures();
    }
    // Не JSON вовсе.
    fake.inject({ op: 'status', status: 200, body: `<html>${leaky()}</html>`, times: Infinity });
    expectClean(await reject(client.getStatus(request.requestId)), 'не JSON');
  });

  it('небезопасная ссылка загрузки: создание проходит, отказ — только на uploadFile, и он чистый', async () => {
    const client = setup();
    for (const url of [
      `ftp://${SIG}${TOKEN}`,
      `file:///etc/${SIG}?${AMZ_SIGNATURE}=${SIG}`,
      'не адрес',
    ]) {
      fake.inject({
        op: 'create',
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          request_id: 'dococr_x',
          duplicate: false,
          state: 'uploading',
          upload: { method: 'PUT', url, required_headers: {} },
        }),
      });
      const { request } = await client.createRequest(createBody());
      expectClean(
        await reject(client.uploadFile(request.upload!, FILE)),
        `ссылка ${url.slice(0, 6)}`,
      );
    }
    // https-адрес RD + http-ссылка с подписью: отказ без значения ссылки.
    const https = createRdClient({ baseUrl: 'https://rd.example.test', token: TOKEN });
    const { request } = await client.createRequest(createBody());
    const err = await reject(https.uploadFile(request.upload!, FILE));
    expect(err).toMatchObject({ code: 'bad_response' });
    expectClean(err, 'http-ссылка при https-адресе');
  });

  it('отмена и потерянные конфигурация/ссылка: ошибки тоже чистые', async () => {
    const client = setup();
    const { request } = await client.createRequest(createBody());
    const ac = new AbortController();
    ac.abort(new Error(leaky()));
    expectClean(
      await reject(client.uploadFile(request.upload!, FILE, { signal: ac.signal })),
      'aborted',
    );
    expectClean(
      await reject(client.uploadFile({ ...request.upload! } as never, FILE)),
      'потерянная ссылка',
    );
    let lost: unknown;
    try {
      createRdClient({ ...fake.config() } as never);
    } catch (e) {
      lost = e;
    }
    expectClean(lost, 'потерянная конфигурация');
  });

  it('негодный токен (перевод строки) — request_invalid без значения токена', async () => {
    const client = setup({}, `${TOKEN}\nX-Injected: 1`);
    const err = await reject(client.getCapabilities());
    expect(err).toMatchObject({ code: 'request_invalid', transient: false });
    expectClean(err, 'request_invalid');
  });

  it('успешные ответы тоже безопасны для логов: ссылка, заголовки и токен конфигурации не выводятся', async () => {
    const client = setup();
    const { request } = await client.createRequest(createBody());
    const config = readRdConfig({
      RD_BASE_URL: fake.origin,
      RD_OCR_TOKEN: TOKEN,
      RD_EXTERNAL_PROJECT_ID: 'matcheck',
      RD_PROJECT_NAME: 'MatCheck',
    });
    expect(config.configured).toBe(true);
    logLines.length = 0;
    logger.info({ request });
    logger.info({ upload: request.upload });
    logger.info({ config });
    logger.info(JSON.stringify({ request, config }));
    const out = logLines.join('\n');
    expect(logLines).toHaveLength(4);
    for (const marker of FORBIDDEN) expect(out).not.toContain(marker);
    // Но явное чтение работает: загрузка использует ссылку и токен.
    expect(request.upload!.url).toContain(SIG);
    expect(config.token).toBe(TOKEN);
  });

  it('parseOcrResult: чужая версия схемы и кривая структура — без значений полей и без маркеров', async () => {
    const bad: unknown[] = [
      { schema_version: leaky() },
      {
        schema_version: 'rdweb.document_ocr.result.v1',
        pages: [{ page_index: leaky(), status: 5 }],
      },
      {
        schema_version: 'rdweb.document_ocr.result.v1',
        pages: [
          { page_index: 0, status: 'recognized', markdown: leaky() },
          { page_index: 0, status: 'recognized', markdown: leaky() },
        ],
      },
      { schema_version: 'rdweb.document_ocr.result.v1', pages: leaky() },
    ];
    for (const body of bad) {
      const err = await reject(Promise.resolve().then(() => parseOcrResult(JSON.stringify(body))));
      expect(err).toBeInstanceOf(RdError);
      expectClean(err, 'parseOcrResult');
    }
    // Не JSON вовсе — тело (с данными документа) в ошибку не попадает.
    const notJson = await reject(
      Promise.resolve().then(() => parseOcrResult(`<html>${leaky()}</html>`)),
    );
    expectClean(notJson, 'parseOcrResult: не JSON');
    // Хороший результат с маркерами в тексте листа разбирается, текст остаётся данными.
    const ok = parseOcrResult(
      JSON.stringify({
        schema_version: 'rdweb.document_ocr.result.v1',
        pages: [{ page_index: 0, status: 'recognized', markdown: leaky() }],
      }),
    );
    expect(ok.pages[0]!.markdown).toContain('MARKER_TOKEN');
  });

  it('токен уходит только в Authorization вызовов к RD и никогда на загрузку', async () => {
    const client = setup();
    const request = await prepare(client);
    await client.completeRequest(request.requestId);
    await client.getStatus(request.requestId);
    for (const entry of fake.log) {
      expect(entry.hasAuthorization, `${entry.op} ${entry.method}`).toBe(entry.op !== 'upload');
      // Журнал стенда не хранит значения токена (только факт наличия).
      expect(JSON.stringify(entry)).not.toContain('MARKER_TOKEN');
    }
  });
});
