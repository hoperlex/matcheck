/**
 * Клиент RD на подставном RD (настоящий HTTP на 127.0.0.1): таблица отказов
 * контракта v2 с поправками итогового отчёта RD (ошибки в конверте `detail` и
 * без него), загрузка ровно с `required_headers` и без `Authorization`, терпимый
 * разбор, `etag_mismatch`. Утечки секретов — в rd-secrets.test.ts.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readRdConfig } from '../src/domain/rd/config.js';
import {
  createRdClient,
  parseRetryAfterSec,
  RD_MAX_ATTEMPTS,
  RD_RESULT_BODY_MAX_BYTES,
  RD_JSON_TIMEOUT_MS,
  RD_JSON_WORST_CASE_MS,
  RD_POLL_WORST_CASE_MS,
  RD_RESULT_TIMEOUT_MS,
  RD_RESULT_WORST_CASE_MS,
  rdUploadWorstCaseMs,
  rdWorstCaseMs,
  RD_FAST_RETRY_DELAYS_MS,
  uploadTimeoutMs,
  type RdClient,
  type RdClientConfig,
  type RdClientOptions,
} from '../src/domain/rd/client.js';
import { RdError } from '../src/domain/rd/errors.js';
import type { RdCreateResponse, RdUploadTarget } from '../src/domain/rd/parse.js';
import { FakeRd, type FakeRdFailure, type FakeRdOp } from './helpers/fake-rd.js';

const BYTES = Buffer.from('%PDF-1.4\n% fake pdf bytes for rd client tests\n', 'utf8');
const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

let seq = 0;
function createBody(over: Record<string, unknown> = {}, bytes: Buffer = BYTES): string {
  seq += 1;
  return JSON.stringify({
    external_request_id: `matcheck:sd:test:${seq}`,
    external_project_id: 'matcheck',
    project_name: 'MatCheck',
    document_type: 'tabular',
    file_name: 'накладная.pdf',
    mime_type: 'application/pdf',
    size_bytes: bytes.length,
    sha256: sha(bytes),
    ...over,
  });
}

let fake: FakeRd;
beforeEach(async () => {
  fake = await FakeRd.start();
});
afterEach(async () => {
  await fake.close();
});

function setup(options: RdClientOptions = {}): { client: RdClient; sleeps: number[] } {
  const sleeps: number[] = [];
  const client = createRdClient(fake.clientConfig(), {
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...options,
  });
  return { client, sleeps };
}

/** Создаёт заявку и (по умолчанию) грузит файл. */
async function prepare(client: RdClient, upload = true): Promise<RdCreateResponse> {
  const { request } = await client.createRequest(createBody());
  if (upload) await client.uploadFile(request.uploads[0]!, BYTES);
  return request;
}

async function rejection(promise: Promise<unknown>): Promise<RdError> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(RdError);
  return err as RdError;
}

describe('RD-клиент: capabilities', () => {
  it('разбирает потолки и features; X-Request-ID возвращается', async () => {
    const { client } = setup();
    const { capabilities, xRequestId } = await client.getCapabilities();
    expect(capabilities).toMatchObject({
      enabled: true,
      maxFileBytes: 67_108_864,
      maxPages: 50,
      maxFiles: 50,
      maxPromptHintChars: 2000,
      resultSchemaVersion: 'rdweb.document_extraction.v2',
      features: ['execution', 'page_items', 'files', 'include_ocr_text'],
    });
    expect(capabilities.allowedMimeTypes).toContain('application/pdf');
    expect(capabilities.documentTypes).toEqual(['plain', 'tabular']);
    expect(xRequestId).toMatch(/^fake-\d+$/);
  });

  it('признака features нет (RD до выпуска) — features: [], maxFiles: 1', async () => {
    fake.setFeatures(null);
    const { capabilities } = await setup().client.getCapabilities();
    expect(capabilities.features).toEqual([]);
    expect(capabilities.maxFiles).toBe(1);
  });

  it('незнакомые поля игнорируются, но остаются в raw', async () => {
    fake.setCapabilities({ brand_new_limit: 7, features: undefined });
    fake.setFeatures(['execution', 'нечто_новое']);
    const { capabilities } = await setup().client.getCapabilities();
    expect(capabilities.features).toEqual(['execution', 'нечто_новое']);
    expect((capabilities.raw as Record<string, unknown>).brand_new_limit).toBe(7);
  });

  it('enabled: false разбирается как есть', async () => {
    fake.setCapabilities({ enabled: false });
    const { capabilities } = await setup().client.getCapabilities();
    expect(capabilities.enabled).toBe(false);
  });

  it('нет обязательного поля — bad_response без значений, без повторов', async () => {
    fake.inject({
      op: 'capabilities',
      status: 200,
      body: JSON.stringify({ enabled: true, max_pages: 'пятьдесят' }),
      contentType: 'application/json',
    });
    const err = await rejection(setup().client.getCapabilities());
    expect(err.code).toBe('bad_response');
    expect(err.transient).toBe(false);
    expect(err.message).toContain('max_file_bytes');
    expect(err.message).not.toContain('пятьдесят');
    expect(fake.count('capabilities')).toBe(1);
  });

  it('200 не JSON — bad_response', async () => {
    fake.inject({ op: 'capabilities', status: 200, body: '<html>login</html>' });
    const err = await rejection(setup().client.getCapabilities());
    expect(err.code).toBe('bad_response');
    expect(fake.count('capabilities')).toBe(1);
  });
});

describe('RD-клиент: создание заявки', () => {
  it('тело уходит байт в байт, Authorization есть, ответ с uploads[]', async () => {
    const body =
      '{ "external_request_id" : "matcheck:sd:raw:1",\n  "external_project_id":"matcheck",' +
      ' "project_name":"\\u041c\\u0430\\u0442\\u0427\\u0435\\u043a", "document_type":"tabular",' +
      `"file_name":"счёт №1.pdf","mime_type":"application/pdf","size_bytes":${BYTES.length}}   `;
    const { client } = setup();
    const { request, xRequestId } = await client.createRequest(body);
    expect(fake.lastRequest()!.rawBody).toBe(body);
    expect(fake.calls('create')[0]!.hasAuthorization).toBe(true);
    expect(fake.calls('create')[0]!.headers['content-type']).toBe('application/json');
    expect(request.duplicate).toBe(false);
    expect(request.state).toBe('uploading');
    expect(request.uploads).toHaveLength(1);
    expect(request.uploads[0]).toMatchObject({ fileIndex: 0, method: 'PUT', expiresIn: 900 });
    expect(request.uploads[0]!.requiredHeaders['x-amz-meta-request-id']).toBe(request.requestId);
    expect(xRequestId).toMatch(/^fake-\d+$/);
  });

  it('запасной путь: только одиночный upload без uploads[] — элемент с file_index 0', async () => {
    fake.setLegacyUploadOnly(true);
    const { client } = setup();
    const { request } = await client.createRequest(createBody());
    expect(request.uploads).toHaveLength(1);
    expect(request.uploads[0]!.fileIndex).toBe(0);
    await client.uploadFile(request.uploads[0]!, BYTES);
    expect(fake.uploaded(request.requestId)!.bytes.equals(BYTES)).toBe(true);
  });

  it('повтор с тем же ключом — duplicate: true и свежая ссылка', async () => {
    const { client } = setup();
    const body = createBody();
    const first = (await client.createRequest(body)).request;
    const second = (await client.createRequest(body)).request;
    expect(second.duplicate).toBe(true);
    expect(second.requestId).toBe(first.requestId);
    expect(second.uploads[0]!.url).not.toBe(first.uploads[0]!.url);
    // Свежая ссылка рабочая.
    await client.uploadFile(second.uploads[0]!, BYTES);
    expect(fake.uploaded(first.requestId)).toBeDefined();
  });

  it('несколько файлов: files[] и uploads[] по file_index', async () => {
    const { client } = setup();
    const a = Buffer.from('%PDF-1.4 first', 'utf8');
    const b = Buffer.from('%PDF-1.4 second file', 'utf8');
    const body = createBody({
      file_name: undefined,
      mime_type: undefined,
      size_bytes: undefined,
      sha256: undefined,
      files: [
        { file_name: 'a.pdf', mime_type: 'application/pdf', size_bytes: a.length, sha256: sha(a) },
        { file_name: 'b.pdf', mime_type: 'application/pdf', size_bytes: b.length, sha256: sha(b) },
      ],
    });
    const { request } = await client.createRequest(body);
    expect(request.uploads.map((u) => u.fileIndex)).toEqual([0, 1]);
    // Грузим в обратном порядке: сопоставление по file_index, не по позиции.
    await client.uploadFile(request.uploads[1]!, b);
    await client.uploadFile(request.uploads[0]!, a);
    expect(fake.uploaded(request.requestId, 0)!.bytes.equals(a)).toBe(true);
    expect(fake.uploaded(request.requestId, 1)!.bytes.equals(b)).toBe(true);
    const { status } = await client.completeRequest(request.requestId);
    expect(status!.state).toBe('uploaded');
  });

  it('строгое тело: незнакомое поле, files без features.files, оба варианта — 422 invalid_request', async () => {
    const { client } = setup();
    const unknownField = await rejection(client.createRequest(createBody({ model: 'x' })));
    expect(unknownField).toMatchObject({ httpStatus: 422, code: 'invalid_request' });

    fake.setFeatures(['execution']);
    const noFilesFeature = await rejection(
      client.createRequest(
        createBody({
          file_name: undefined,
          mime_type: undefined,
          size_bytes: undefined,
          sha256: undefined,
          files: [{ file_name: 'a.pdf', mime_type: 'application/pdf', size_bytes: 1 }],
        }),
      ),
    );
    expect(noFilesFeature).toMatchObject({ httpStatus: 422, code: 'invalid_request' });

    fake.setFeatures(['files']);
    const both = await rejection(
      client.createRequest(
        createBody({
          files: [{ file_name: 'a.pdf', mime_type: 'application/pdf', size_bytes: 1 }],
        }),
      ),
    );
    expect(both).toMatchObject({ httpStatus: 422, code: 'invalid_request' });
    // Ни один из отказов не повторялся.
    expect(fake.count('create')).toBe(3);
  });

  it('409 request_conflict: тот же ключ, другая подсказка', async () => {
    const { client } = setup();
    const key = { external_request_id: 'matcheck:sd:conflict:1' };
    await client.createRequest(createBody({ ...key, prompt_hint: 'одна' }));
    const err = await rejection(
      client.createRequest(createBody({ ...key, prompt_hint: 'другая' })),
    );
    expect(err).toMatchObject({ httpStatus: 409, code: 'request_conflict', transient: false });
  });

  it('uploads/ссылка не попадают в JSON.stringify ответа (неперечисляемые свойства)', async () => {
    const { request } = await setup().client.createRequest(createBody());
    const text = JSON.stringify(request);
    expect(text).not.toContain('X-Amz-Signature');
    expect(text).not.toContain('/upload/');
    expect(text).not.toContain('x-amz-meta');
    // Но явное чтение работает.
    expect(request.uploads[0]!.url).toContain('X-Amz-Signature=');
  });

  it('ссылка не для PUT или неверная — bad_response', async () => {
    const { client } = setup();
    fake.inject({
      op: 'create',
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        request_id: 'dex_x',
        duplicate: false,
        state: 'uploading',
        uploads: [{ file_index: 0, method: 'GET', url: 'http://x/y', required_headers: {} }],
      }),
    });
    const err = await rejection(client.createRequest(createBody()));
    expect(err.code).toBe('bad_response');
  });
});

describe('RD-клиент: разбор ответа создания строгий там, где это важно', () => {
  it.each([
    ['ссылка без url', { uploads: [{ file_index: 0, method: 'PUT' }] }],
    [
      'file_index не числом',
      { uploads: [{ file_index: 'один', method: 'PUT', url: 'http://x/y' }] },
    ],
    ['uploading без ссылок', { uploads: [] }],
    ['uploading без ссылок и без upload', {}],
  ])('%s — bad_response, без повторов', async (_name, extra) => {
    fake.inject({
      op: 'create',
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ request_id: 'dex_x', duplicate: false, state: 'uploading', ...extra }),
      times: Infinity,
    });
    const err = await rejection(setup().client.createRequest(createBody()));
    expect(err).toMatchObject({ code: 'bad_response', transient: false });
    expect(fake.count('create')).toBe(1);
  });

  it('повтор после стадии uploading: ссылок нет, state передаётся как есть', async () => {
    const { client } = setup();
    const body = createBody();
    const first = (await client.createRequest(body)).request;
    await client.uploadFile(first.uploads[0]!, BYTES);
    await client.completeRequest(first.requestId);
    const again = (await client.createRequest(body)).request;
    expect(again).toMatchObject({ duplicate: true, state: 'uploaded', uploads: [] });
  });
});

describe('RD-клиент: загрузка', () => {
  it('PUT уходит ровно с required_headers и без Authorization; байты и тело целы', async () => {
    const { client } = setup();
    const request = await prepare(client, false);
    const target = request.uploads[0]!;
    const result = await client.uploadFile(target, BYTES);
    expect(result.httpStatus).toBe(200);

    const put = fake.calls('upload')[0]!;
    expect(put.method).toBe('PUT');
    expect(put.hasAuthorization).toBe(false);
    expect(put.status).toBe(200);
    const saved = fake.uploaded(request.requestId)!;
    // Принятые заголовки (без транспортных) = required_headers один в один.
    const expected = Object.fromEntries(
      Object.entries(target.requiredHeaders).map(([k, v]) => [k.toLowerCase(), v]),
    );
    expect(saved.headers).toEqual(expected);
    expect(saved.bytes.equals(BYTES)).toBe(true);
    expect(sha(saved.bytes)).toBe(fake.request(request.requestId)!.files[0]!.sha256);
  });

  it('подставной RD строг: лишний x-amz-*, Authorization и нехватка — 403 (проверка самого стенда)', async () => {
    const { client } = setup();
    const request = await prepare(client, false);
    const target = request.uploads[0]!;
    const put = (headers: Record<string, string>) =>
      fetch(target.url, { method: 'PUT', headers, body: BYTES });
    const required = { ...target.requiredHeaders };

    expect((await put({ ...required, 'x-amz-acl': 'private' })).status).toBe(403);
    expect((await put({ ...required, Authorization: 'Bearer foreign' })).status).toBe(403);
    const { 'x-amz-meta-created-by': _omit, ...lacking } = required;
    expect((await put(lacking)).status).toBe(403);
    const refused = await put({ ...required, 'x-amz-acl': 'private' });
    expect(await refused.text()).toContain('<Code>SignatureDoesNotMatch</Code>');
    expect(fake.uploaded(request.requestId)).toBeUndefined();
    expect((await put(required)).status).toBe(200);
  });

  it('403 S3 с XML: RdError с кодом из <Code>, статусом и file_index, без повторов', async () => {
    const { client, sleeps } = setup();
    const request = await prepare(client, false);
    fake.expireLinks(request.requestId);
    const err = await rejection(client.uploadFile(request.uploads[0]!, BYTES));
    expect(err).toMatchObject({
      op: 'upload',
      httpStatus: 403,
      code: 'ExpiredToken',
      fileIndex: 0,
      transient: false,
    });
    expect(fake.count('upload')).toBe(1);
    expect(sleeps).toEqual([]);

    // Протухла ссылка — повторный POST выдаёт свежую, и загрузка проходит.
    const again = (await client.createRequest(fake.request(request.requestId)!.rawBody)).request;
    expect(again.duplicate).toBe(true);
    await client.uploadFile(again.uploads[0]!, BYTES);
    expect(fake.uploaded(request.requestId)).toBeDefined();
  });

  it('5xx S3: быстрые повторы, затем успех', async () => {
    const { client, sleeps } = setup();
    const request = await prepare(client, false);
    fake.inject({ op: 'upload', status: 503, s3Code: 'SlowDown', times: 2 });
    await client.uploadFile(request.uploads[0]!, BYTES);
    expect(fake.count('upload')).toBe(3);
    expect(sleeps).toEqual([...RD_FAST_RETRY_DELAYS_MS]);
    expect(fake.uploaded(request.requestId)!.bytes.equals(BYTES)).toBe(true);
  });

  it('5xx S3 без конца: transient, код из XML, 3 попытки', async () => {
    const { client } = setup();
    const request = await prepare(client, false);
    fake.inject({ op: 'upload', status: 500, s3Code: 'InternalError', times: Infinity });
    const err = await rejection(client.uploadFile(request.uploads[0]!, BYTES));
    expect(err).toMatchObject({ httpStatus: 500, code: 'InternalError', transient: true });
    expect(fake.count('upload')).toBe(3);
  });

  it('сроки: загрузка — max(60 с, размер / 1 МБ/с)', () => {
    expect(uploadTimeoutMs(0)).toBe(60_000);
    expect(uploadTimeoutMs(10 * 1_048_576)).toBe(60_000);
    expect(uploadTimeoutMs(100 * 1_048_576)).toBe(100_000);
    expect(uploadTimeoutMs(64 * 1_048_576)).toBe(64_000);
  });
});

describe('RD-клиент: подтверждение, статус, отмена', () => {
  it('complete → uploaded; статус идёт по состояниям с poll_after_sec и причиной ожидания', async () => {
    const { client } = setup();
    const request = await prepare(client);
    const done = await client.completeRequest(request.requestId);
    expect(done.status).toMatchObject({ state: 'uploaded', terminal: false });

    fake.advance(request.requestId, 2); // rendering → ready
    let { status } = await client.getStatus(request.requestId);
    expect(status).toMatchObject({ state: 'ready', pollAfterSec: 10, terminal: false });

    fake.advance(request.requestId, 2); // launching → running
    fake.setWaitingReason(request.requestId, 'inflight_limit');
    ({ status } = await client.getStatus(request.requestId));
    expect(status).toMatchObject({
      state: 'running',
      pollAfterSec: 20,
      waitingReason: 'inflight_limit',
      runKind: 'ocr',
      resultAvailable: false,
    });
    expect(status.deadlineAt).toMatch(/^\d{4}-/);
    // Сырой JSON статуса возвращается целиком, с незнакомыми полями.
    const raw = status.raw as Record<string, unknown>;
    expect(raw.execution).toBeTruthy();
    expect(raw.files).toBeTruthy();
  });

  it('execution в статусе — null до complete', async () => {
    const { client } = setup();
    const request = await prepare(client, false);
    const { status } = await client.getStatus(request.requestId);
    expect(status.state).toBe('uploading');
    expect((status.raw as { execution: unknown }).execution).toBeNull();
  });

  it('failed с error: код и текст; терминал; незнакомое состояние не прячется', async () => {
    const { client } = setup();
    const request = await prepare(client);
    await client.completeRequest(request.requestId);
    fake.fail(request.requestId, 'corrupt_file', 'файл 1 (a.pdf): не открывается');
    const { status } = await client.getStatus(request.requestId);
    expect(status).toMatchObject({
      state: 'failed',
      terminal: true,
      error: { code: 'corrupt_file', message: 'файл 1 (a.pdf): не открывается' },
    });

    fake.setState(request.requestId, 'парковка');
    const odd = (await client.getStatus(request.requestId)).status;
    expect(odd).toMatchObject({ state: 'парковка', terminal: false });
  });

  it('cancel идемпотентна; после публикации результата состояние не меняется', async () => {
    const { client } = setup();
    const a = await prepare(client);
    await client.completeRequest(a.requestId);
    expect((await client.cancelRequest(a.requestId)).status!.state).toBe('canceled');
    expect((await client.cancelRequest(a.requestId)).status!.state).toBe('canceled');
    expect(fake.count('cancel')).toBe(2);

    const b = await prepare(client);
    await client.completeRequest(b.requestId);
    fake.advance(b.requestId, 7);
    expect((await client.cancelRequest(b.requestId)).status!.state).toBe('completed');
  });
});

describe('RD-клиент: результат', () => {
  async function completed(client: RdClient): Promise<string> {
    const request = await prepare(client);
    await client.completeRequest(request.requestId);
    fake.advance(request.requestId, 7);
    return request.requestId;
  }

  it('тело — текстом как пришло (отступы, кириллица), ETag сверен с sha256 тела', async () => {
    const text = ' {"schema_version":"rdweb.document_extraction.v2",\n  "title":"Счёт №5"  }\n\n';
    fake.setResultFixture({ text });
    const { client } = setup();
    const id = await completed(client);
    const result = await client.getResult(id);
    expect(result.raw).toBe(text);
    expect(result.etag).toBe(sha(Buffer.from(text, 'utf8')));
    expect(result.xRequestId).toMatch(/^fake-\d+$/);
  });

  it.each(['quoted', 'weak', 'bare'] as const)('ETag в виде %s принимается', async (style) => {
    fake.setEtagMode('ok', style);
    const { client } = setup();
    const id = await completed(client);
    const result = await client.getResult(id);
    expect(result.etag).toBe(sha(Buffer.from(result.raw, 'utf8')));
  });

  it('терпимый разбор: v2 с execution, pages.items, files[], ocr_text и незнакомым полем', async () => {
    fake.setResultFixture('full');
    const { client } = setup();
    const request = await prepare(client);
    await client.completeRequest(request.requestId);
    fake.advance(request.requestId, 7);
    const { raw } = await client.getResult(request.requestId);
    const json = JSON.parse(raw) as {
      pages: { items: Array<Record<string, unknown>> };
      execution: { stages: unknown[] };
      files: unknown[];
      x_future_field: unknown;
    };
    expect(json.pages.items).toHaveLength(2);
    expect(json.execution.stages).toHaveLength(3);
    expect(json.files).toHaveLength(1);
    expect(json.x_future_field).toEqual({ note: 'не из контракта', values: [1, 2, 3] });
  });

  it('частичный и не-v2 результаты возвращаются как есть (решает вызывающий)', async () => {
    const { client } = setup();
    fake.setResultFixture('partial');
    const a = await completed(client);
    expect(JSON.parse((await client.getResult(a)).raw).pages.failed).toEqual([1]);
    fake.setResultFixture('notV2');
    const b = await completed(client);
    expect(JSON.parse((await client.getResult(b)).raw).schema_version).toBe(
      'rdweb.document_extraction.v3',
    );
  });

  it('результат не в UTF-8 — bad_response (ETag верный, но строкой тело не сохранить)', async () => {
    fake.setResultFixture({ bytes: Buffer.from([0x7b, 0xff, 0xfe, 0x7d]) });
    const { client } = setup();
    const id = await completed(client);
    const err = await rejection(client.getResult(id));
    expect(err).toMatchObject({ code: 'bad_response', transient: false });
  });

  it('испорченный ETag — etag_mismatch, transient, тело не возвращается', async () => {
    fake.setEtagMode('corrupt');
    const { client } = setup();
    const id = await completed(client);
    const err = await rejection(client.getResult(id));
    expect(err).toMatchObject({ code: 'etag_mismatch', transient: true, httpStatus: 200 });
    expect(fake.count('result')).toBe(1);
  });

  it('ETag не прислан — не ошибка: тело отдаётся с etag: null, etagVerified: false и нашим sha256', async () => {
    const text = '{"schema_version":"rdweb.document_extraction.v2"}\n';
    fake.setResultFixture({ text });
    fake.setEtagMode('missing');
    const { client } = setup();
    const id = await completed(client);
    const result = await client.getResult(id);
    expect(result).toMatchObject({ raw: text, etag: null, etagVerified: false });
    expect(result.sha256).toBe(sha(Buffer.from(text, 'utf8')));
    expect(fake.count('result')).toBe(1);
  });

  it('чужая метка ETag (не sha256: MD5 хранилища, слабая «W/…») — не порча: тело отдаётся, etagVerified: false', async () => {
    const { client } = setup();
    const id = await completed(client);
    fake.setEtagMode('foreign', 'quoted', id);
    const foreign = await client.getResult(id);
    expect(foreign.etagVerified).toBe(false);
    expect(foreign.etag).toMatch(/^[0-9a-f]{32}$/);
    expect(foreign.sha256).toBe(sha(Buffer.from(foreign.raw, 'utf8')));
    expect(fake.count('result')).toBe(1);

    // Не-hex метка любого вида — тоже непроверяемая, а не несовпадение.
    const weird = await completed(client);
    for (const etag of ['W/"abc"', '"not-a-hash"', `"${'g'.repeat(64)}"`]) {
      const stub = createRdClient(fake.clientConfig(), {
        fetchImpl: async (input, init) => {
          const res = await fetch(input, init);
          return new Response(await res.arrayBuffer(), {
            status: res.status,
            headers: { ...Object.fromEntries(res.headers), etag },
          });
        },
      });
      expect((await stub.getResult(weird)).etagVerified).toBe(false);
    }
    // А настоящий sha256, который не совпал, остаётся etag_mismatch.
    fake.setEtagMode('corrupt', 'quoted', weird);
    expect(await rejection(client.getResult(weird))).toMatchObject({ code: 'etag_mismatch' });
  });

  it('ETag есть и совпал — etagVerified: true, sha256 равен etag', async () => {
    const { client } = setup();
    const id = await completed(client);
    const result = await client.getResult(id);
    expect(result.etagVerified).toBe(true);
    expect(result.etag).toBe(result.sha256);
  });

  it('режим ETag на заявку: у одной испорчен, у другой нет', async () => {
    const { client } = setup();
    const bad = await completed(client);
    const good = await completed(client);
    fake.setEtagMode('corrupt', 'quoted', bad);
    expect(await rejection(client.getResult(bad))).toMatchObject({ code: 'etag_mismatch' });
    expect((await client.getResult(good)).etagVerified).toBe(true);
  });

  it('до готовности — 409 result_not_ready; у терминала без результата — result_unavailable', async () => {
    const { client } = setup();
    const request = await prepare(client);
    await client.completeRequest(request.requestId);
    fake.advance(request.requestId, 3);
    const notReady = await rejection(client.getResult(request.requestId));
    expect(notReady).toMatchObject({ httpStatus: 409, code: 'result_not_ready', transient: false });

    // Заявка уже запущена (launching): отмена — флагом, `canceled` на следующем шаге.
    await client.cancelRequest(request.requestId);
    expect((await client.getStatus(request.requestId)).status.state).toBe('launching');
    fake.advance(request.requestId);
    const unavailable = await rejection(client.getResult(request.requestId));
    expect(unavailable).toMatchObject({ httpStatus: 409, code: 'result_unavailable' });
  });

  it('результат у canceled, но опубликованный — отдаётся', async () => {
    const { client } = setup();
    const request = await prepare(client);
    await client.completeRequest(request.requestId);
    fake.advance(request.requestId, 5);
    await client.cancelRequest(request.requestId);
    fake.advance(request.requestId);
    fake.publishResult(request.requestId);
    const { status } = await client.getStatus(request.requestId);
    expect(status).toMatchObject({ state: 'canceled', resultAvailable: true });
    const result = await client.getResult(request.requestId);
    expect(JSON.parse(result.raw).schema_version).toBe('rdweb.document_extraction.v2');
  });

  it('410 result_missing — без повторов', async () => {
    const { client } = setup();
    const id = await completed(client);
    fake.setResultMode(id, 'missing');
    const err = await rejection(client.getResult(id));
    expect(err).toMatchObject({ httpStatus: 410, code: 'result_missing', transient: false });
    expect(fake.count('result')).toBe(1);
  });
});

// ------------------------------------------------------------------------------
// Таблица отказов контракта v2 («Отказы и повторы») с учётом итогового отчёта RD.

type Row = {
  name: string;
  op: FakeRdOp;
  fail: FakeRdFailure;
  /** Ожидаемые поля RdError. */
  error: Partial<
    Pick<RdError, 'httpStatus' | 'code' | 'transient' | 'retryAfterSec' | 'fileIndex'>
  >;
  /** Сколько HTTP-вызовов этой операции (попытки с повторами). */
  attempts: number;
  sleeps?: number[];
  timeouts?: RdClientOptions['timeouts'];
};

const FAST = [...RD_FAST_RETRY_DELAYS_MS];
const always = { times: Infinity };

const NETWORK_ROWS: Row[] = [
  {
    name: 'сеть: обрыв соединения — 2 повтора, затем transient',
    op: 'create',
    fail: { op: 'create', drop: true, ...always },
    error: { httpStatus: null, code: 'network_error', transient: true },
    attempts: 3,
    sleeps: FAST,
  },
  {
    name: 'таймаут — 2 повтора, затем transient',
    op: 'status',
    fail: { op: 'status', delayMs: 400, ...always },
    error: { httpStatus: null, code: 'timeout', transient: true },
    attempts: 3,
    sleeps: FAST,
    timeouts: { jsonMs: 60 },
  },
  {
    name: '500 с конвертом — повторы, затем transient',
    op: 'create',
    fail: { op: 'create', status: 500, code: 'internal_error', ...always },
    error: { httpStatus: 500, code: 'internal_error', transient: true },
    attempts: 3,
    sleeps: FAST,
  },
  {
    name: '503 без Retry-After — быстрые повторы, затем transient',
    op: 'status',
    fail: { op: 'status', status: 503, code: 'service_unavailable', ...always },
    error: { httpStatus: 503, code: 'service_unavailable', transient: true, retryAfterSec: null },
    attempts: 3,
    sleeps: FAST,
  },
  {
    name: '503 с Retry-After 30 — как 429: без быстрых повторов, retryAfterSec 30',
    op: 'status',
    fail: { op: 'status', status: 503, code: 'service_unavailable', retryAfter: 30, ...always },
    error: { httpStatus: 503, code: 'service_unavailable', transient: true, retryAfterSec: 30 },
    attempts: 1,
    sleeps: [],
  },
  {
    name: '503 с Retry-After 2 — одна пауза 2 с, один повтор, затем ошибка без быстрых повторов',
    op: 'status',
    fail: { op: 'status', status: 503, code: 'service_unavailable', retryAfter: 2, ...always },
    error: { httpStatus: 503, code: 'service_unavailable', transient: true, retryAfterSec: 2 },
    attempts: 2,
    sleeps: [2000],
  },
  {
    name: '502 с HTML от прокси (кода нет) — http_502, повторы',
    op: 'capabilities',
    fail: { op: 'capabilities', status: 502, envelope: 'html', ...always },
    error: { httpStatus: 502, code: 'http_502', transient: true },
    attempts: 3,
    sleeps: FAST,
  },
  {
    name: '429 client_backlog_full, Retry-After 60 — без ожидания, retryAfterSec 60',
    op: 'create',
    fail: { op: 'create', status: 429, code: 'client_backlog_full', retryAfter: 60, ...always },
    error: { httpStatus: 429, code: 'client_backlog_full', transient: true, retryAfterSec: 60 },
    attempts: 1,
    sleeps: [],
  },
  {
    name: '429 rate_limited, Retry-After 2 — одна пауза, один повтор, затем ошибка',
    op: 'create',
    fail: { op: 'create', status: 429, code: 'rate_limited', retryAfter: 2, ...always },
    error: { httpStatus: 429, code: 'rate_limited', transient: true, retryAfterSec: 2 },
    attempts: 2,
    sleeps: [2000],
  },
  {
    name: '429 без Retry-After — не ждём, retryAfterSec null',
    op: 'create',
    fail: { op: 'create', status: 429, code: 'rate_limited', ...always },
    error: { httpStatus: 429, code: 'rate_limited', transient: true, retryAfterSec: null },
    attempts: 1,
    sleeps: [],
  },
  {
    name: '3xx — redirect_not_followed, без повторов',
    op: 'capabilities',
    fail: { op: 'capabilities', status: 301, code: 'moved', ...always },
    error: { httpStatus: 301, code: 'redirect_not_followed', transient: false },
    attempts: 1,
    sleeps: [],
  },
];

/** Строки, которые одинаково выглядят в конверте `detail` и в запасном верхнего уровня. */
const NO_RETRY_ROWS: Array<Omit<Row, 'fail' | 'attempts' | 'sleeps'> & { fail: FakeRdFailure }> = [
  {
    name: '404 document_extraction_disabled',
    op: 'create',
    fail: { op: 'create', status: 404, code: 'document_extraction_disabled' },
    error: { httpStatus: 404, code: 'document_extraction_disabled', transient: false },
  },
  {
    name: '401 invalid_principal',
    op: 'capabilities',
    fail: { op: 'capabilities', status: 401, code: 'invalid_principal' },
    error: { httpStatus: 401, code: 'invalid_principal', transient: false },
  },
  {
    name: '403 scope_forbidden',
    op: 'create',
    fail: { op: 'create', status: 403, code: 'scope_forbidden' },
    error: { httpStatus: 403, code: 'scope_forbidden', transient: false },
  },
  {
    name: '403 project_forbidden',
    op: 'create',
    fail: { op: 'create', status: 403, code: 'project_forbidden' },
    error: { httpStatus: 403, code: 'project_forbidden', transient: false },
  },
  {
    name: '403 client_not_configured',
    op: 'create',
    fail: { op: 'create', status: 403, code: 'client_not_configured' },
    error: { httpStatus: 403, code: 'client_not_configured', transient: false },
  },
  {
    name: '413 file_too_large',
    op: 'create',
    fail: { op: 'create', status: 413, code: 'file_too_large' },
    error: { httpStatus: 413, code: 'file_too_large', transient: false },
  },
  {
    name: '422 unsupported_media_type',
    op: 'create',
    fail: { op: 'create', status: 422, code: 'unsupported_media_type' },
    error: { httpStatus: 422, code: 'unsupported_media_type', transient: false },
  },
  {
    name: '422 invalid_request',
    op: 'create',
    fail: { op: 'create', status: 422, code: 'invalid_request' },
    error: { httpStatus: 422, code: 'invalid_request', transient: false },
  },
  {
    name: '409 request_conflict',
    op: 'create',
    fail: { op: 'create', status: 409, code: 'request_conflict' },
    error: { httpStatus: 409, code: 'request_conflict', transient: false },
  },
  {
    name: '404 request_not_found',
    op: 'status',
    fail: { op: 'status', status: 404, code: 'request_not_found' },
    error: { httpStatus: 404, code: 'request_not_found', transient: false },
  },
  {
    name: '409 upload_missing с file_index',
    op: 'complete',
    fail: { op: 'complete', status: 409, code: 'upload_missing', fileIndex: 1 },
    error: { httpStatus: 409, code: 'upload_missing', transient: false, fileIndex: 1 },
  },
  {
    name: '422 size_mismatch',
    op: 'complete',
    fail: { op: 'complete', status: 422, code: 'size_mismatch', fileIndex: 0 },
    error: { httpStatus: 422, code: 'size_mismatch', transient: false, fileIndex: 0 },
  },
  {
    name: '422 content_mismatch',
    op: 'complete',
    fail: { op: 'complete', status: 422, code: 'content_mismatch' },
    error: { httpStatus: 422, code: 'content_mismatch', transient: false },
  },
  {
    name: '422 unsupported_content',
    op: 'complete',
    fail: { op: 'complete', status: 422, code: 'unsupported_content' },
    error: { httpStatus: 422, code: 'unsupported_content', transient: false },
  },
  {
    name: '409 result_not_ready',
    op: 'result',
    fail: { op: 'result', status: 409, code: 'result_not_ready' },
    error: { httpStatus: 409, code: 'result_not_ready', transient: false },
  },
  {
    name: '409 result_unavailable',
    op: 'result',
    fail: { op: 'result', status: 409, code: 'result_unavailable' },
    error: { httpStatus: 409, code: 'result_unavailable', transient: false },
  },
  {
    name: '410 result_missing',
    op: 'result',
    fail: { op: 'result', status: 410, code: 'result_missing' },
    error: { httpStatus: 410, code: 'result_missing', transient: false },
  },
  {
    name: '404 request_not_found при отмене',
    op: 'cancel',
    fail: { op: 'cancel', status: 404, code: 'request_not_found' },
    error: { httpStatus: 404, code: 'request_not_found', transient: false },
  },
];

async function invoke(op: FakeRdOp, client: RdClient, request: RdCreateResponse): Promise<unknown> {
  switch (op) {
    case 'capabilities':
      return client.getCapabilities();
    case 'create':
      return client.createRequest(createBody());
    case 'upload':
      return client.uploadFile(request.uploads[0]!, BYTES);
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

describe('RD-клиент: таблица отказов контракта v2', () => {
  async function run(row: {
    op: FakeRdOp;
    fail: FakeRdFailure;
    timeouts?: RdClientOptions['timeouts'];
  }) {
    // Подготовка — клиентом со сроками по умолчанию: короткий срок только у
    // проверяемого вызова, иначе остановка цикла событий уронит подготовку.
    const request = await prepare(setup().client);
    const { client, sleeps } = setup(row.timeouts ? { timeouts: row.timeouts } : {});
    const before = fake.count(row.op);
    fake.inject(row.fail);
    const err = await rejection(invoke(row.op, client, request));
    return { err, sleeps, attempts: fake.count(row.op) - before };
  }

  it.each(NETWORK_ROWS)('$name', async (row) => {
    const { err, sleeps, attempts } = await run(row);
    expect(err).toMatchObject(row.error);
    expect(attempts).toBe(row.attempts);
    expect(sleeps).toEqual(row.sleeps);
    expect(err.op).toBe(row.op);
  });

  describe.each(['detail', 'top'] as const)('ошибка в конверте «%s»', (envelope) => {
    it.each(NO_RETRY_ROWS)('$name — ветвление по code, без повторов', async (row) => {
      const { err, sleeps, attempts } = await run({
        op: row.op,
        fail: { ...row.fail, envelope, message: 'Файл 2: сообщение для людей' },
      });
      expect(err).toMatchObject(row.error);
      expect(err.message).toContain('сообщение для людей');
      expect(err.xRequestId).toMatch(/^fake-\d+$/);
      expect(attempts).toBe(1);
      expect(sleeps).toEqual([]);
    });
  });

  it('ошибка без JSON (plain-текст) — код по статусу: http_<статус>', async () => {
    const { err } = await run({
      op: 'create',
      fail: { op: 'create', status: 400, envelope: 'text', message: 'bad request' },
    });
    expect(err).toMatchObject({ httpStatus: 400, code: 'http_400', transient: false });
  });

  it('detail строкой (FastAPI по умолчанию) — только текст, код по статусу', async () => {
    const { err } = await run({
      op: 'create',
      fail: {
        op: 'create',
        status: 400,
        body: JSON.stringify({ detail: 'Bad request body' }),
        contentType: 'application/json',
      },
    });
    expect(err).toMatchObject({ httpStatus: 400, code: 'http_400' });
    expect(err.message).toContain('Bad request body');
  });

  it('длинное сообщение RD обрезается до 300 символов', async () => {
    const { err } = await run({
      op: 'create',
      fail: { op: 'create', status: 422, code: 'invalid_request', message: 'ы'.repeat(1000) },
    });
    const note = /— (ы+…?)/.exec(err.message)![1]!;
    expect(note.length).toBeLessThanOrEqual(300);
    expect(err.message).toContain('…');
  });

  it('небезопасный код из ответа не принимается — код по статусу', async () => {
    const { err } = await run({
      op: 'create',
      fail: { op: 'create', status: 422, code: 'плохой код <script>' },
    });
    expect(err.code).toBe('http_422');
  });

  describe('успех после повторов', () => {
    it('обрыв один раз — повтор через 0,5 с и успех', async () => {
      const { client, sleeps } = setup();
      fake.inject({ op: 'capabilities', drop: true });
      const { capabilities } = await client.getCapabilities();
      expect(capabilities.enabled).toBe(true);
      expect(fake.count('capabilities')).toBe(2);
      expect(sleeps).toEqual([500]);
    });

    it('два 503 подряд, третий успешный — паузы 0,5 и 1,5 с', async () => {
      const { client, sleeps } = setup();
      fake.inject({ op: 'capabilities', status: 503, code: 'unavailable', times: 2 });
      await client.getCapabilities();
      expect(fake.count('capabilities')).toBe(3);
      expect(sleeps).toEqual([500, 1500]);
    });

    it('429 с Retry-After 1 — ждём 1 с и повторяем один раз', async () => {
      const { client, sleeps } = setup();
      fake.inject({ op: 'capabilities', status: 429, code: 'rate_limited', retryAfter: 1 });
      await client.getCapabilities();
      expect(fake.count('capabilities')).toBe(2);
      expect(sleeps).toEqual([1000]);
    });

    it('Retry-After в виде HTTP-даты в прошлом — повтор без ожидания', async () => {
      const { client, sleeps } = setup();
      fake.inject({
        op: 'capabilities',
        status: 429,
        code: 'rate_limited',
        retryAfter: new Date(Date.now() - 60_000).toUTCString(),
      });
      await client.getCapabilities();
      expect(sleeps).toEqual([0]);
    });
  });

  describe('те же отказы, но порождённые самим стендом (не внедрением)', () => {
    it('401 invalid_principal: токен не тот; 403 project_forbidden: проект чужой', async () => {
      const wrong = createRdClient({ baseUrl: fake.origin, token: 'rdext_WRONG' });
      expect(await rejection(wrong.getCapabilities())).toMatchObject({
        httpStatus: 401,
        code: 'invalid_principal',
      });
      const { client } = setup();
      const err = await rejection(
        client.createRequest(createBody({ external_project_id: 'someone-else' })),
      );
      expect(err).toMatchObject({ httpStatus: 403, code: 'project_forbidden' });
    });

    it('404 document_extraction_disabled при enabled: false', async () => {
      fake.setCapabilities({ enabled: false });
      const err = await rejection(setup().client.createRequest(createBody()));
      expect(err).toMatchObject({ httpStatus: 404, code: 'document_extraction_disabled' });
    });

    it('422 unsupported_media_type и 413 file_too_large', async () => {
      const { client } = setup();
      expect(
        await rejection(client.createRequest(createBody({ mime_type: 'application/zip' }))),
      ).toMatchObject({ httpStatus: 422, code: 'unsupported_media_type', fileIndex: 0 });
      fake.setCapabilities({ max_file_bytes: 10 });
      expect(await rejection(client.createRequest(createBody()))).toMatchObject({
        httpStatus: 413,
        code: 'file_too_large',
      });
    });

    it('409 upload_missing с file_index: загружен только один из двух файлов', async () => {
      const { client } = setup();
      const body = createBody({
        file_name: undefined,
        mime_type: undefined,
        size_bytes: undefined,
        sha256: undefined,
        files: [
          { file_name: 'a.pdf', mime_type: 'application/pdf', size_bytes: BYTES.length },
          { file_name: 'b.pdf', mime_type: 'application/pdf', size_bytes: BYTES.length },
        ],
      });
      const { request } = await client.createRequest(body);
      await client.uploadFile(request.uploads[0]!, BYTES);
      const err = await rejection(client.completeRequest(request.requestId));
      expect(err).toMatchObject({ httpStatus: 409, code: 'upload_missing', fileIndex: 1 });
      expect(err.message).toContain('Файл 2');
      // Дозагрузили недостающий — complete проходит.
      await client.uploadFile(request.uploads[1]!, BYTES);
      expect((await client.completeRequest(request.requestId)).status!.state).toBe('uploaded');
    });

    it('422 size_mismatch: загружено не столько, сколько заявлено', async () => {
      const { client } = setup();
      const { request } = await client.createRequest(createBody());
      await client.uploadFile(request.uploads[0]!, Buffer.concat([BYTES, Buffer.from('лишнее')]));
      const err = await rejection(client.completeRequest(request.requestId));
      expect(err).toMatchObject({ httpStatus: 422, code: 'size_mismatch', fileIndex: 0 });
    });

    it('404 request_not_found: чужой или несуществующий request_id', async () => {
      const { client } = setup();
      for (const call of [
        () => client.getStatus('dex_несуществующая'),
        () => client.getResult('dex_несуществующая'),
        () => client.completeRequest('dex_несуществующая'),
        () => client.cancelRequest('dex_несуществующая'),
      ]) {
        expect(await rejection(call())).toMatchObject({
          httpStatus: 404,
          code: 'request_not_found',
        });
      }
    });
  });

  it('пустой request_id — request_invalid без обращения к RD', async () => {
    const { client } = setup();
    const err = await rejection(client.getStatus(''));
    expect(err.code).toBe('request_invalid');
    expect(fake.log).toHaveLength(0);
  });

  it('RdError: toJSON — ровно белый список полей', async () => {
    const { err } = await run({
      op: 'create',
      fail: { op: 'create', status: 409, code: 'request_conflict', message: 'занят' },
    });
    expect(Object.keys(err.toJSON()).sort()).toEqual(
      [
        'code',
        'fileIndex',
        'httpStatus',
        'message',
        'op',
        'retryAfterSec',
        'transient',
        'xRequestId',
      ].sort(),
    );
    expect(Object.keys(err).sort()).toEqual(
      ['code', 'fileIndex', 'httpStatus', 'op', 'retryAfterSec', 'transient', 'xRequestId'].sort(),
    );
    expect((err as { cause?: unknown }).cause).toBeUndefined();
  });
});

describe('RD-клиент: конфигурация и цель загрузки не копируются spread-ом', () => {
  it('createRdClient({ ...config }) — config_invalid, RD не тронут', () => {
    const cfg = fake.config();
    let thrown: unknown;
    try {
      createRdClient({ ...cfg } as unknown as RdClientConfig);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(RdError);
    expect(thrown).toMatchObject({ op: 'client', code: 'config_invalid', transient: false });
    expect(fake.log).toHaveLength(0);
  });

  it.each([
    ['пустой токен', { baseUrl: 'http://127.0.0.1:1', token: '' }],
    ['нет токена', { baseUrl: 'http://127.0.0.1:1' }],
    ['пустой адрес', { baseUrl: '', token: 'rdext_X_TOKEN' }],
    ['нет конфигурации', undefined],
  ])('%s — config_invalid', (_name, cfg) => {
    expect(() => createRdClient(cfg as unknown as RdClientConfig)).toThrow(RdError);
  });

  it('сама конфигурация и явная пересборка работают', async () => {
    const cfg = fake.config();
    expect((await createRdClient(cfg).getCapabilities()).capabilities.enabled).toBe(true);
    const rebuilt = createRdClient({ baseUrl: cfg.baseUrl, token: cfg.token });
    expect((await rebuilt.getCapabilities()).capabilities.enabled).toBe(true);
    expect(fake.calls('capabilities').every((c) => c.hasAuthorization)).toBe(true);
  });

  it('uploadFile({ ...target }) — bad_response без обращения к хранилищу и без повторов', async () => {
    const { client, sleeps } = setup();
    const { request } = await client.createRequest(createBody());
    const err = await rejection(
      client.uploadFile({ ...request.uploads[0]! } as unknown as RdUploadTarget, BYTES),
    );
    expect(err).toMatchObject({
      op: 'upload',
      code: 'bad_response',
      transient: false,
      fileIndex: 0,
    });
    expect(err.message).toContain('ссылка загрузки потеряна');
    expect(fake.count('upload')).toBe(0);
    expect(sleeps).toEqual([]);
  });
});

describe('RD-клиент: сроки', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('константы: JSON — 15 с, результат — 30 с, загрузка — от 60 с', () => {
    expect(RD_JSON_TIMEOUT_MS).toBe(15_000);
    expect(RD_RESULT_TIMEOUT_MS).toBe(30_000);
    expect(uploadTimeoutMs(1)).toBe(60_000);
    expect(uploadTimeoutMs(200 * 1_048_576)).toBe(200_000);
  });

  it('по умолчанию в AbortSignal.timeout уходят 15 с / 30 с / срок загрузки по размеру', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout');
    const client = createRdClient(fake.clientConfig());
    const timeoutOf = async (call: () => Promise<unknown>) => {
      spy.mockClear();
      await call();
      expect(spy).toHaveBeenCalledTimes(1);
      return spy.mock.calls[0]![0];
    };
    expect(await timeoutOf(() => client.getCapabilities())).toBe(15_000);
    const { request } = await client.createRequest(createBody());
    spy.mockClear();
    expect(await timeoutOf(() => client.uploadFile(request.uploads[0]!, BYTES))).toBe(60_000);
    expect(await timeoutOf(() => client.completeRequest(request.requestId))).toBe(15_000);
    expect(await timeoutOf(() => client.getStatus(request.requestId))).toBe(15_000);
    fake.advance(request.requestId, 7);
    expect(await timeoutOf(() => client.getResult(request.requestId))).toBe(30_000);
    expect(await timeoutOf(() => client.cancelRequest(request.requestId))).toBe(15_000);
  });

  it('getResult берёт срок результата, а не JSON-вызова (упадёт, если перепутать)', async () => {
    const prep = setup().client;
    const request = await prepare(prep);
    await prep.completeRequest(request.requestId);
    fake.advance(request.requestId, 7);
    // Короткий срок JSON-вызова — только у проверяемого клиента.
    const { client } = setup({ timeouts: { jsonMs: 100, resultMs: 3000 } });
    fake.inject({ op: 'result', delayMs: 600, times: Infinity });
    expect((await client.getResult(request.requestId)).etagVerified).toBe(true);

    fake.inject({ op: 'status', delayMs: 600, times: Infinity });
    const err = await rejection(client.getStatus(request.requestId));
    expect(err.code).toBe('timeout');
  });

  it('uploadMs получает длину тела и определяет срок загрузки', async () => {
    const uploadMs = vi.fn(() => 100);
    const { client } = setup({ timeouts: { uploadMs } });
    const { request } = await client.createRequest(createBody());
    fake.inject({ op: 'upload', delayMs: 400, times: Infinity });
    const err = await rejection(client.uploadFile(request.uploads[0]!, BYTES));
    expect(err).toMatchObject({ code: 'timeout', op: 'upload' });
    expect(uploadMs).toHaveBeenCalledWith(BYTES.length);
  });
});

describe('RD-клиент: внешняя отмена и худший срок вызова', () => {
  it('константы худшего срока: 4 попытки на полный срок + паузы 0,5 + 1,5 + 5 с', () => {
    expect(rdWorstCaseMs(1000)).toBe(4 * 1000 + 500 + 1500 + 5000);
    expect(RD_JSON_WORST_CASE_MS).toBe(67_000);
    expect(RD_RESULT_WORST_CASE_MS).toBe(127_000);
    expect(RD_POLL_WORST_CASE_MS).toBe(194_000);
    expect(rdUploadWorstCaseMs(0)).toBe(4 * 60_000 + 7000);
    expect(rdUploadWorstCaseMs(100 * 1_048_576)).toBe(4 * 100_000 + 7000);
  });

  it.each([
    {
      name: 'таймаут, таймаут, 429 с Retry-After 5, таймаут',
      injections: [
        { op: 'status', delayMs: 400, times: 2 },
        { op: 'status', status: 429, code: 'rate_limited', retryAfter: 5 },
        { op: 'status', delayMs: 400, times: Infinity },
      ] as FakeRdFailure[],
      pauses: [500, 1500, 5000],
    },
    {
      name: '429 с Retry-After 5, затем три таймаута',
      injections: [
        { op: 'status', status: 429, code: 'rate_limited', retryAfter: 5 },
        { op: 'status', delayMs: 400, times: Infinity },
      ] as FakeRdFailure[],
      pauses: [5000, 500, 1500],
    },
  ])(
    'граница «не больше RD_MAX_ATTEMPTS попыток» закреплена прогоном: $name',
    async ({ injections, pauses }) => {
      const request = await prepare(setup().client);
      const { client, sleeps } = setup({ timeouts: { jsonMs: 100 } });
      const before = fake.count('status');
      for (const failure of injections) fake.inject(failure);
      const err = await rejection(client.getStatus(request.requestId));
      expect(err).toMatchObject({ code: 'timeout', transient: true });
      // Пятой попытки нет, хотя внедрение продолжало бы отвечать задержкой.
      expect(fake.count('status') - before).toBe(RD_MAX_ATTEMPTS);
      expect(sleeps).toEqual(pauses);
      // Константы худшего срока согласованы с этим прогоном: попытки × срок + паузы.
      const pausesTotal = sleeps.reduce((sum, ms) => sum + ms, 0);
      expect(rdWorstCaseMs(0)).toBe(pausesTotal);
      expect(rdWorstCaseMs(1000)).toBe(RD_MAX_ATTEMPTS * 1000 + pausesTotal);
      expect(RD_JSON_WORST_CASE_MS).toBe(RD_MAX_ATTEMPTS * RD_JSON_TIMEOUT_MS + pausesTotal);
      expect(RD_RESULT_WORST_CASE_MS).toBe(RD_MAX_ATTEMPTS * RD_RESULT_TIMEOUT_MS + pausesTotal);
    },
  );

  it('отмена до вызова — aborted для каждого метода, RD не тронут', async () => {
    const { client } = setup();
    const request = await prepare(client);
    const before = fake.log.length;
    const ac = new AbortController();
    ac.abort();
    const signal = ac.signal;
    for (const call of [
      () => client.getCapabilities({ signal }),
      () => client.createRequest(createBody(), { signal }),
      () => client.uploadFile(request.uploads[0]!, BYTES, { signal }),
      () => client.completeRequest(request.requestId, { signal }),
      () => client.getStatus(request.requestId, { signal }),
      () => client.getResult(request.requestId, { signal }),
      () => client.cancelRequest(request.requestId, { signal }),
    ]) {
      expect(await rejection(call())).toMatchObject({ code: 'aborted', transient: false });
    }
    expect(fake.log).toHaveLength(before);
  });

  it('отмена посреди повторов: больше попыток нет (пауза отдаёт управление и проверяется отмена)', async () => {
    const ac = new AbortController();
    const sleeps: number[] = [];
    const { client } = setup({
      sleep: async (ms) => {
        sleeps.push(ms);
        ac.abort();
      },
    });
    fake.inject({ op: 'status', drop: true, times: Infinity });
    const err = await rejection(client.getStatus('dex_any', { signal: ac.signal }));
    expect(err).toMatchObject({ op: 'status', code: 'aborted', transient: false });
    expect(fake.count('status')).toBe(1);
    expect(sleeps).toEqual([500]);
  });

  it('настоящая пауза прерывается сигналом, не досиживая 0,5 с', async () => {
    const ac = new AbortController();
    const client = createRdClient(fake.clientConfig());
    fake.inject({ op: 'capabilities', status: 503, code: 'unavailable', times: Infinity });
    setTimeout(() => ac.abort(), 100);
    const started = Date.now();
    const err = await rejection(client.getCapabilities({ signal: ac.signal }));
    expect(err.code).toBe('aborted');
    expect(Date.now() - started).toBeLessThan(450);
    expect(fake.count('capabilities')).toBe(1);
  });

  it('отмена посреди загрузки: идущий PUT рвётся, повторов нет', async () => {
    const { client, sleeps } = setup();
    const { request } = await client.createRequest(createBody());
    fake.inject({ op: 'upload', delayMs: 1500, times: Infinity });
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('срок отправки вышел')), 100);
    const started = Date.now();
    const err = await rejection(
      client.uploadFile(request.uploads[0]!, BYTES, { signal: ac.signal }),
    );
    expect(err).toMatchObject({ op: 'upload', code: 'aborted', transient: false, fileIndex: 0 });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(fake.count('upload')).toBe(1);
    expect(sleeps).toEqual([]);
    expect(err.message).not.toContain('срок отправки');
  });

  it('неотменённый сигнал не мешает: собственный срок вызова остаётся timeout', async () => {
    const ac = new AbortController();
    const { client } = setup({ timeouts: { jsonMs: 60 } });
    fake.inject({ op: 'capabilities', delayMs: 400, times: Infinity });
    const err = await rejection(client.getCapabilities({ signal: ac.signal }));
    expect(err).toMatchObject({ code: 'timeout', transient: true });
  });
});

describe('RD-клиент: Retry-After и редирект', () => {
  it('parseRetryAfterSec: целые и дробные секунды, дата — только со словами', () => {
    const now = Date.parse('2026-12-01T10:00:00Z');
    expect(parseRetryAfterSec('60')).toBe(60);
    expect(parseRetryAfterSec('0')).toBe(0);
    expect(parseRetryAfterSec(' 2 ')).toBe(2);
    expect(parseRetryAfterSec('1.5')).toBe(2);
    expect(parseRetryAfterSec('0.2')).toBe(1);
    expect(parseRetryAfterSec('Tue, 01 Dec 2026 10:00:30 GMT', now)).toBe(30);
    expect(parseRetryAfterSec('Tue, 01 Dec 2026 09:00:00 GMT', now)).toBe(0);
    expect(parseRetryAfterSec('1e3')).toBeNull();
    expect(parseRetryAfterSec('-5')).toBeNull();
    expect(parseRetryAfterSec('скоро')).toBeNull();
    expect(parseRetryAfterSec('')).toBeNull();
    expect(parseRetryAfterSec(null)).toBeNull();
  });

  it('429 с Retry-After 1.5 — секунды (пауза 2 с), а не «дата 2001 года» и мгновенный повтор', async () => {
    const { client, sleeps } = setup();
    fake.inject({ op: 'capabilities', status: 429, code: 'rate_limited', retryAfter: '1.5' });
    await client.getCapabilities();
    expect(sleeps).toEqual([2000]);
  });

  it('редирект на загрузке: текст про хранилище RD, без RD_BASE_URL; у JSON-вызова — с ним', async () => {
    const { client } = setup();
    const { request } = await client.createRequest(createBody());
    fake.inject({ op: 'upload', status: 307, times: Infinity });
    const upload = await rejection(client.uploadFile(request.uploads[0]!, BYTES));
    expect(upload.code).toBe('redirect_not_followed');
    expect(upload.message).toContain('хранилище RD');
    expect(upload.message).not.toContain('RD_BASE_URL');

    fake.inject({ op: 'capabilities', status: 301, code: 'moved', times: Infinity });
    const json = await rejection(client.getCapabilities());
    expect(json.message).toContain('RD_BASE_URL');
  });
});

describe('Подставной RD: проверки загрузки и удобства для прогонов', () => {
  it('PUT: Content-Length равен длине тела, потоковой передачи нет, Accept — */*', async () => {
    const { client } = setup();
    const request = await prepare(client);
    const put = fake.calls('upload')[0]!;
    expect(put.headers['content-length']).toBe(String(BYTES.length));
    expect(put.headers['transfer-encoding']).toBeUndefined();
    expect(put.headers.accept).toBe('*/*');
    expect(fake.uploaded(request.requestId)!.bytes.equals(BYTES)).toBe(true);
  });

  it('стенд отвергает chunked на PUT (411 MissingContentLength), как настоящий S3', async () => {
    const { client } = setup();
    const { request } = await client.createRequest(createBody());
    const target = request.uploads[0]!;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(BYTES));
        controller.close();
      },
    });
    const res = await fetch(target.url, {
      method: 'PUT',
      headers: { ...target.requiredHeaders },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    expect(res.status).toBe(411);
    expect(await res.text()).toContain('<Code>MissingContentLength</Code>');
    expect(fake.uploaded(request.requestId)).toBeUndefined();
  });

  it('setStatusExtra: незнакомое поле доходит до raw статуса', async () => {
    const { client } = setup();
    const request = await prepare(client);
    fake.setStatusExtra(request.requestId, { x_future_status: { a: [1, 2] } });
    const { status } = await client.getStatus(request.requestId);
    expect((status.raw as Record<string, unknown>).x_future_status).toEqual({ a: [1, 2] });
  });

  it('приём сверяет sha256 загруженных байтов: подмена → complete проходит, на приёме failed content_mismatch', async () => {
    const { client } = setup();
    const { request } = await client.createRequest(createBody({ sha256: sha('другие байты') }));
    await client.uploadFile(request.uploads[0]!, BYTES);
    expect((await client.completeRequest(request.requestId)).status!.state).toBe('uploaded');
    fake.advance(request.requestId);
    const { status } = await client.getStatus(request.requestId);
    expect(status).toMatchObject({
      state: 'failed',
      terminal: true,
      error: { code: 'content_mismatch' },
    });
  });

  it('внедрение со skip не заслоняет следующие внедрения той же операции', async () => {
    const { client } = setup();
    const request = await prepare(client);
    fake.inject({ op: 'status', skip: 1, status: 418, code: 'a_code' });
    fake.inject({ op: 'status', status: 409, code: 'b_code' });
    expect(await rejection(client.getStatus(request.requestId))).toMatchObject({ code: 'b_code' });
    expect(await rejection(client.getStatus(request.requestId))).toMatchObject({ code: 'a_code' });
    expect((await client.getStatus(request.requestId)).status.state).toBe('uploading');
  });

  it('cancel до запуска закрывает сразу, после запуска — флагом: canceled на следующем шаге', async () => {
    const { client } = setup();
    const before = await prepare(client);
    await client.completeRequest(before.requestId);
    expect((await client.cancelRequest(before.requestId)).status!.state).toBe('canceled');

    const after = await prepare(client);
    await client.completeRequest(after.requestId);
    fake.advance(after.requestId, 4); // running
    expect((await client.cancelRequest(after.requestId)).status!.state).toBe('running');
    expect((await client.getStatus(after.requestId)).status.state).toBe('running');
    fake.advance(after.requestId);
    expect((await client.getStatus(after.requestId)).status.state).toBe('canceled');
  });

  it('config() и env() направлены на стенд', () => {
    const env = fake.env();
    expect(env.RD_BASE_URL).toBe(fake.origin);
    const cfg = readRdConfig(env);
    expect(cfg).toMatchObject({
      configured: true,
      baseUrl: fake.origin,
      host: new URL(fake.origin).host,
    });
    expect(fake.config().token).toBe(fake.token);
  });
});

describe('RD-клиент: ссылки загрузки читаются только пока заявка ждёт загрузки', () => {
  const link = { file_index: 0, method: 'PUT', url: 'http://127.0.0.1:1/k', required_headers: {} };

  it.each([
    ['uploaded', { uploads: [{ file_index: 'один' }, { url: 5 }], upload: 'мусор' }],
    ['uploaded', { uploads: [link], upload: link }],
    ['running', { uploads: [{ method: 'GET', url: 'ftp://x/y' }] }],
    ['canceled', {}],
    ['expired', { uploads: [link, link] }],
  ])(
    'состояние %s: кривые, лишние и пустые ссылки — uploads: [] без ошибки',
    async (state, extra) => {
      fake.inject({
        op: 'create',
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ request_id: 'dex_x', duplicate: true, state, ...extra }),
      });
      const { request } = await setup().client.createRequest(createBody());
      expect(request).toMatchObject({ requestId: 'dex_x', duplicate: true, state, uploads: [] });
    },
  );

  it('состояние uploading: тот же мусор — bad_response (ссылки читаются и проверяются)', async () => {
    for (const extra of [
      { uploads: [{ file_index: 'один', url: 'http://x/y' }] },
      { uploads: [link, link] },
      { uploads: [] },
    ]) {
      fake.inject({
        op: 'create',
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          request_id: 'dex_x',
          duplicate: false,
          state: 'uploading',
          ...extra,
        }),
      });
      expect(await rejection(setup().client.createRequest(createBody()))).toMatchObject({
        code: 'bad_response',
      });
    }
  });
});

describe('RD-клиент: ссылка загрузки — только https (кроме RD_BASE_URL на http)', () => {
  const httpsConfig = { baseUrl: 'https://rd.example.test', token: 'rdext_HTTPS_TEST_TOKEN' };
  const createJson = (url: string) =>
    JSON.stringify({
      request_id: 'dex_x',
      duplicate: false,
      state: 'uploading',
      uploads: [{ file_index: 0, method: 'PUT', url, required_headers: {}, expires_in: 900 }],
    });
  const jsonResponse = (body: string) =>
    new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });

  it('RD по https выдал http-ссылку: создание проходит (request_id можно записать), отказ — на uploadFile до PUT', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(createJson('http://storage.example.test/k?sig=1')),
    );
    const client = createRdClient(httpsConfig, { fetchImpl: fetchImpl as unknown as typeof fetch });
    // Заявка у RD уже создана: вызывающий обязан успеть записать request_id (иначе её нечем отменить).
    const { request } = await client.createRequest(createBody());
    expect(request.requestId).toBe('dex_x');
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const err = await rejection(client.uploadFile(request.uploads[0]!, BYTES));
    expect(err).toMatchObject({
      op: 'upload',
      code: 'bad_response',
      transient: false,
      fileIndex: 0,
    });
    expect(err.message).toContain('https');
    expect(err.message).not.toContain('storage.example.test');
    // Байты не ушли: единственный вызов fetch — создание.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('https-ссылка при https-адресе принимается', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(createJson('https://storage.example.test/k?sig=1')),
    );
    const client = createRdClient(httpsConfig, { fetchImpl: fetchImpl as unknown as typeof fetch });
    const { request } = await client.createRequest(createBody());
    expect(request.uploads[0]!.url).toBe('https://storage.example.test/k?sig=1');
  });

  it('uploadFile с http-целью при https-адресе — bad_response, PUT не уходит', async () => {
    // Цель получена от подставного RD (http), а клиент работает с https-адресом.
    const { request } = await setup().client.createRequest(createBody());
    const fetchImpl = vi.fn();
    const client = createRdClient(httpsConfig, { fetchImpl: fetchImpl as unknown as typeof fetch });
    const err = await rejection(client.uploadFile(request.uploads[0]!, BYTES));
    expect(err).toMatchObject({
      op: 'upload',
      code: 'bad_response',
      transient: false,
      fileIndex: 0,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(fake.count('upload')).toBe(0);
  });

  it('при RD_BASE_URL на http (подставной RD) http-ссылка допустима', async () => {
    const { client } = setup();
    const { request } = await client.createRequest(createBody());
    expect(request.uploads[0]!.url.startsWith('http://')).toBe(true);
    await client.uploadFile(request.uploads[0]!, BYTES);
    expect(fake.uploaded(request.requestId)).toBeDefined();
  });
});

describe('RD-клиент: потолок тела результата — 16 МБ', () => {
  async function completedWith(client: RdClient, bytes: Buffer): Promise<string> {
    fake.setResultFixture({ bytes });
    const request = await prepare(client);
    await client.completeRequest(request.requestId);
    fake.advance(request.requestId, 7);
    return request.requestId;
  }

  it('константа 16 МБ', () => {
    expect(RD_RESULT_BODY_MAX_BYTES).toBe(16 * 1024 * 1024);
  });

  it('ровно 16 МБ проходит, ETag сверен', async () => {
    const { client } = setup();
    const id = await completedWith(client, Buffer.alloc(RD_RESULT_BODY_MAX_BYTES, 0x61));
    const result = await client.getResult(id);
    expect(result.raw.length).toBe(RD_RESULT_BODY_MAX_BYTES);
    expect(result.etagVerified).toBe(true);
  });

  it('на байт больше — response_too_large: не transient, без повторов', async () => {
    const { client, sleeps } = setup();
    const id = await completedWith(client, Buffer.alloc(RD_RESULT_BODY_MAX_BYTES + 1, 0x61));
    const err = await rejection(client.getResult(id));
    expect(err).toMatchObject({ op: 'result', code: 'response_too_large', transient: false });
    expect(fake.count('result')).toBe(1);
    expect(sleeps).toEqual([]);
  });
});
