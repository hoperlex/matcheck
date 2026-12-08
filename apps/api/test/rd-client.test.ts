/**
 * Клиент RD OCR v1 на подставном RD (настоящий HTTP на 127.0.0.1): таблица отказов
 * контракта (POST /requests, complete, result, транспорт) с классификацией «повтор
 * поможет / нет», загрузка ровно с `required_headers` и без `Authorization`, статус и
 * результат в терпимом разборе, `etag_mismatch`. Утечки секретов — в rd-secrets.test.ts,
 * разбор результата — в rd-v1-parse.test.ts, сам подставной RD — в rd-v1-fake.test.ts.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readRdConfig } from '../src/domain/rd/config.js';
import {
  createRdClient,
  parseRetryAfterSec,
  RD_API_PREFIX,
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
import { classifyRdError, RdError, type RdCallErrorKind } from '../src/domain/rd/errors.js';
import {
  RD_OCR_STATES,
  type RdCreateResponse,
  type RdUploadTarget,
} from '../src/domain/rd/parse.js';
import { FakeRd, type FakeRdFailure, type FakeRdOp } from './helpers/fake-rd.js';

const BYTES = Buffer.from('%PDF-1.4\n% fake pdf bytes for rd client tests\n', 'utf8');
const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

let seq = 0;
function createBody(over: Record<string, unknown> = {}, bytes: Buffer = BYTES): string {
  seq += 1;
  return JSON.stringify({
    external_request_id: `matcheck:sd:test:${seq}:f0`,
    external_project_id: 'matcheck',
    project_name: 'MatCheck',
    file_name: 'накладная.pdf',
    display_name: 'Накладная 123',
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
  if (upload) await client.uploadFile(request.upload!, BYTES);
  return request;
}

/** Заявка с загруженным и подтверждённым файлом. */
async function submitted(client: RdClient): Promise<string> {
  const request = await prepare(client);
  await client.completeRequest(request.requestId);
  return request.requestId;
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
  it('база — /api/document-ocr/v1; разбирает потолки на файл и modes; X-Request-ID возвращается', async () => {
    expect(RD_API_PREFIX).toBe('/api/document-ocr/v1');
    const { client } = setup();
    const { capabilities, xRequestId } = await client.getCapabilities();
    expect(capabilities).toMatchObject({
      schemaVersion: 'rdweb.document_ocr.capabilities.v1',
      enabled: true,
      maxFileBytes: 67_108_864,
      maxPages: 50,
      modes: [],
    });
    expect(capabilities.allowedMimeTypes).toEqual([
      'application/pdf',
      'image/jpeg',
      'image/png',
      'image/tiff',
      'image/webp',
      'image/bmp',
    ]);
    expect(xRequestId).toMatch(/^fake-\d+$/);
    expect(fake.calls('capabilities')[0]!.path).toBe('/api/document-ocr/v1/capabilities');
  });

  it('незнакомые поля игнорируются, но остаются в raw; modes с новым режимом', async () => {
    fake.setCapabilities({ brand_new_limit: 7, modes: ['careful', 'нечто_новое'] });
    const { capabilities } = await setup().client.getCapabilities();
    expect(capabilities.modes).toEqual(['careful', 'нечто_новое']);
    expect((capabilities.raw as Record<string, unknown>).brand_new_limit).toBe(7);
  });

  it('нет необязательных полей (modes, allowed_mime_types, schema_version) — пустые списки и null', async () => {
    fake.inject({
      op: 'capabilities',
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ enabled: true, max_file_bytes: 100, max_pages: 3 }),
    });
    const { capabilities } = await setup().client.getCapabilities();
    expect(capabilities).toMatchObject({
      schemaVersion: null,
      enabled: true,
      maxFileBytes: 100,
      maxPages: 3,
      allowedMimeTypes: [],
      modes: [],
    });
  });

  it('поля v2 (document_types, features, max_files…) не нужны и не мешают', async () => {
    fake.setCapabilities({
      document_types: ['plain', 'tabular'],
      features: ['files'],
      max_files: 50,
      max_prompt_hint_chars: 2000,
      result_schema_version: 'rdweb.document_extraction.v2',
    });
    const { capabilities } = await setup().client.getCapabilities();
    expect(capabilities.enabled).toBe(true);
    expect(Object.keys(capabilities).sort()).toEqual(
      [
        'allowedMimeTypes',
        'enabled',
        'maxFileBytes',
        'maxPages',
        'modes',
        'raw',
        'schemaVersion',
      ].sort(),
    );
  });

  it('enabled: false разбирается как есть (ответ 200)', async () => {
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

describe('RD-клиент: создание заявки (один файл)', () => {
  it('тело уходит байт в байт, Authorization есть, ответ с одиночным upload', async () => {
    const body =
      '{ "external_request_id" : "matcheck:sd:raw:1:f0",\n  "external_project_id":"matcheck",' +
      ' "project_name":"\\u041c\\u0430\\u0442\\u0427\\u0435\\u043a", "display_name":"Счёт",' +
      `"file_name":"счёт №1.pdf","mime_type":"application/pdf","size_bytes":${BYTES.length},"sha256":null}   `;
    const { client } = setup();
    const { request, xRequestId } = await client.createRequest(body);
    expect(fake.lastRequest()!.rawBody).toBe(body);
    expect(fake.calls('create')[0]!.hasAuthorization).toBe(true);
    expect(fake.calls('create')[0]!.headers['content-type']).toBe('application/json');
    expect(fake.calls('create')[0]!.path).toBe('/api/document-ocr/v1/requests');
    expect(request.duplicate).toBe(false);
    expect(request.state).toBe('uploading');
    expect(request.upload).toMatchObject({ method: 'PUT', expiresIn: 900 });
    expect(request.upload!.requiredHeaders['x-amz-meta-request-id']).toBe(request.requestId);
    expect(request.upload!.requiredHeaders['Content-Type']).toBe('application/pdf');
    expect(xRequestId).toMatch(/^fake-\d+$/);
    // sha256: null — допустимо (контракт: «64 hex или null»).
    expect(fake.lastRequest()!.file.sha256).toBeNull();
    expect(fake.lastRequest()!.displayName).toBe('Счёт');
  });

  it('повтор с тем же ключом — тот же request_id, duplicate: true и свежая ссылка', async () => {
    const { client } = setup();
    const body = createBody();
    const first = (await client.createRequest(body)).request;
    const second = (await client.createRequest(body)).request;
    expect(second.duplicate).toBe(true);
    expect(second.requestId).toBe(first.requestId);
    expect(second.upload!.url).not.toBe(first.upload!.url);
    // Свежая ссылка рабочая.
    await client.uploadFile(second.upload!, BYTES);
    expect(fake.uploaded(first.requestId)).toBeDefined();
  });

  it('отпечаток: mime_type, size_bytes, sha256 — другое содержимое под тем же ключом — 409 request_conflict', async () => {
    const { client } = setup();
    const key = { external_request_id: 'matcheck:sd:conflict:1:f0' };
    await client.createRequest(createBody(key));
    for (const over of [
      { size_bytes: BYTES.length + 1 },
      { sha256: sha('другое') },
      { mime_type: 'image/png' },
    ]) {
      const err = await rejection(client.createRequest(createBody({ ...key, ...over })));
      expect(err).toMatchObject({ httpStatus: 409, code: 'request_conflict', transient: false });
    }
  });

  it('file_name, display_name, project_name в отпечаток не входят — повтор проходит как duplicate', async () => {
    const { client } = setup();
    const key = { external_request_id: 'matcheck:sd:fingerprint:1:f0' };
    const first = (await client.createRequest(createBody(key))).request;
    const again = (
      await client.createRequest(
        createBody({ ...key, file_name: 'другое.pdf', display_name: 'Другое', project_name: 'X' }),
      )
    ).request;
    expect(again).toMatchObject({ duplicate: true, requestId: first.requestId });
  });

  it('новый ключ (`:r2`) для другого содержимого — новая заявка', async () => {
    const { client } = setup();
    const a = (
      await client.createRequest(createBody({ external_request_id: 'matcheck:sd:r:1:f0' }))
    ).request;
    const b = (
      await client.createRequest(
        createBody({ external_request_id: 'matcheck:sd:r:1:f0:r2', size_bytes: 1 }),
      )
    ).request;
    expect(b.requestId).not.toBe(a.requestId);
    expect(b.duplicate).toBe(false);
  });

  it('строгое тело: полей v2 (files, prompt_hint, document_type, include_ocr_text) и незнакомых нет — 422 invalid_request', async () => {
    const { client } = setup();
    for (const extra of [
      { model: 'x' },
      { prompt_hint: 'подсказка' },
      { document_type: 'tabular' },
      { include_ocr_text: true },
      { files: [{ file_name: 'a.pdf', mime_type: 'application/pdf', size_bytes: 1 }] },
    ]) {
      const err = await rejection(client.createRequest(createBody(extra)));
      expect(err).toMatchObject({ httpStatus: 422, code: 'invalid_request' });
    }
    // Ни один из отказов не повторялся.
    expect(fake.count('create')).toBe(5);
  });

  it('recognition_mode: нет режима в modes — 404 recognition_mode_disabled; чужое значение — 422', async () => {
    const { client } = setup();
    expect(
      await rejection(client.createRequest(createBody({ recognition_mode: 'careful' }))),
    ).toMatchObject({
      httpStatus: 404,
      code: 'recognition_mode_disabled',
    });
    expect(
      await rejection(client.createRequest(createBody({ recognition_mode: 'turbo' }))),
    ).toMatchObject({
      httpStatus: 422,
      code: 'invalid_request',
    });
    // null — то же, что отсутствие поля.
    const ok = await client.createRequest(createBody({ recognition_mode: null }));
    expect(ok.request.state).toBe('uploading');
  });

  it('синоним типа приводится к каноническому, в required_headers — канонический', async () => {
    const { client } = setup();
    const { request } = await client.createRequest(createBody({ mime_type: 'image/jpg' }));
    expect(request.upload!.requiredHeaders['Content-Type']).toBe('image/jpeg');
    await client.uploadFile(request.upload!, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    expect(fake.uploaded(request.requestId)!.headers['content-type']).toBe('image/jpeg');
  });

  it('ссылка не попадает в JSON.stringify ответа (неперечисляемые свойства)', async () => {
    const { request } = await setup().client.createRequest(createBody());
    const text = JSON.stringify(request);
    expect(text).not.toContain('X-Amz-Signature');
    expect(text).not.toContain('/upload/');
    expect(text).not.toContain('x-amz-meta');
    // Но явное чтение работает.
    expect(request.upload!.url).toContain('X-Amz-Signature=');
  });

  it('ссылка не для PUT или неверная — bad_response', async () => {
    const { client } = setup();
    fake.inject({
      op: 'create',
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        request_id: 'dococr_x',
        duplicate: false,
        state: 'uploading',
        upload: { method: 'GET', url: 'http://x/y', required_headers: {} },
      }),
    });
    const err = await rejection(client.createRequest(createBody()));
    expect(err.code).toBe('bad_response');
  });
});

describe('RD-клиент: разбор ответа создания строгий там, где это важно', () => {
  it.each([
    ['ссылка без url', { upload: { method: 'PUT' } }],
    ['ссылка — не объект', { upload: 'мусор' }],
    ['заголовки не строками', { upload: { url: 'http://x/y', required_headers: { a: 1 } } }],
    ['uploading с upload: null', { upload: null }],
    ['uploading без upload', {}],
  ])('%s — bad_response, без повторов', async (_name, extra) => {
    fake.inject({
      op: 'create',
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        request_id: 'dococr_x',
        duplicate: false,
        state: 'uploading',
        ...extra,
      }),
      times: Infinity,
    });
    const err = await rejection(setup().client.createRequest(createBody()));
    expect(err).toMatchObject({ code: 'bad_response', transient: false });
    expect(fake.count('create')).toBe(1);
  });

  it('нет request_id или state — bad_response', async () => {
    for (const body of [{ state: 'uploading' }, { request_id: 'dococr_x' }]) {
      fake.inject({
        op: 'create',
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
      expect(await rejection(setup().client.createRequest(createBody()))).toMatchObject({
        code: 'bad_response',
      });
    }
  });

  it('повтор после стадии uploading: upload: null, state передаётся как есть', async () => {
    const { client } = setup();
    const body = createBody();
    const first = (await client.createRequest(body)).request;
    await client.uploadFile(first.upload!, BYTES);
    await client.completeRequest(first.requestId);
    const again = (await client.createRequest(body)).request;
    expect(again).toMatchObject({ duplicate: true, state: 'uploaded', upload: null });
  });

  it('повтор по отменённому/просроченному запросу: upload: null, ключ занят — нужен `:r2`', async () => {
    const { client } = setup();
    const body = createBody();
    const first = (await client.createRequest(body)).request;
    await client.cancelRequest(first.requestId);
    expect((await client.createRequest(body)).request).toMatchObject({
      duplicate: true,
      state: 'canceled',
      upload: null,
    });
    const body2 = createBody();
    const second = (await client.createRequest(body2)).request;
    fake.expireRequest(second.requestId);
    expect((await client.createRequest(body2)).request).toMatchObject({
      duplicate: true,
      state: 'expired',
      upload: null,
    });
  });
});

describe('RD-клиент: загрузка', () => {
  it('PUT уходит ровно с required_headers и без Authorization; байты и тело целы', async () => {
    const { client } = setup();
    const request = await prepare(client, false);
    const target = request.upload!;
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
    expect(sha(saved.bytes)).toBe(fake.request(request.requestId)!.file.sha256);
  });

  it('подставной RD строг: лишний x-amz-*, Authorization и нехватка — 403 (проверка самого стенда)', async () => {
    const { client } = setup();
    const request = await prepare(client, false);
    const target = request.upload!;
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

  it('403 S3 с XML: RdError с кодом из <Code>, статусом и меткой файла, без повторов', async () => {
    const { client, sleeps } = setup();
    const request = await prepare(client, false);
    fake.expireLinks(request.requestId);
    const err = await rejection(client.uploadFile(request.upload!, BYTES, { fileIndex: 2 }));
    expect(err).toMatchObject({
      op: 'upload',
      httpStatus: 403,
      code: 'ExpiredToken',
      fileIndex: 2,
      transient: false,
    });
    expect(err.message).toContain('файл 3');
    expect(fake.count('upload')).toBe(1);
    expect(sleeps).toEqual([]);

    // Протухла ссылка — повторный POST выдаёт свежую, и загрузка проходит.
    const again = (await client.createRequest(fake.request(request.requestId)!.rawBody)).request;
    expect(again.duplicate).toBe(true);
    await client.uploadFile(again.upload!, BYTES);
    expect(fake.uploaded(request.requestId)).toBeDefined();
  });

  it('5xx S3: быстрые повторы, затем успех', async () => {
    const { client, sleeps } = setup();
    const request = await prepare(client, false);
    fake.inject({ op: 'upload', status: 503, s3Code: 'SlowDown', times: 2 });
    await client.uploadFile(request.upload!, BYTES);
    expect(fake.count('upload')).toBe(3);
    expect(sleeps).toEqual([...RD_FAST_RETRY_DELAYS_MS]);
    expect(fake.uploaded(request.requestId)!.bytes.equals(BYTES)).toBe(true);
  });

  it('5xx S3 без конца: transient, код из XML, 3 попытки', async () => {
    const { client } = setup();
    const request = await prepare(client, false);
    fake.inject({ op: 'upload', status: 500, s3Code: 'InternalError', times: Infinity });
    const err = await rejection(client.uploadFile(request.upload!, BYTES));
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
  it('complete → uploaded; статус v1: pages, file, cancel_requested, poll_after_sec', async () => {
    const { client } = setup();
    const request = await prepare(client, false);
    const before = (await client.getStatus(request.requestId)).status;
    expect(before).toMatchObject({
      requestId: request.requestId,
      state: 'uploading',
      terminal: false,
      resultAvailable: false,
      cancelRequested: false,
      pollAfterSec: 10,
      pages: { total: null, recognized: 0, failed: 0 },
      file: { fileName: 'накладная.pdf', mimeType: 'application/pdf', detectedMimeType: null },
      error: null,
      completedAt: null,
    });
    expect(before.externalRequestId).toMatch(/^matcheck:sd:test:\d+:f0$/);
    expect(before.createdAt).toMatch(/^\d{4}-/);

    await client.uploadFile(request.upload!, BYTES);
    const done = await client.completeRequest(request.requestId);
    expect(done.status).toMatchObject({ state: 'uploaded', terminal: false });

    fake.advance(request.requestId, 2); // rendering → ready
    let { status } = await client.getStatus(request.requestId);
    expect(status).toMatchObject({
      state: 'ready',
      pollAfterSec: 10,
      terminal: false,
      file: { detectedMimeType: 'application/pdf', sizeBytes: BYTES.length },
      pages: { total: 2, recognized: 0, failed: 0 },
    });

    fake.advance(request.requestId, 3); // launching → queued → running
    fake.setWaitingReason(request.requestId, 'inflight_limit');
    ({ status } = await client.getStatus(request.requestId));
    expect(status).toMatchObject({
      state: 'running',
      pollAfterSec: 20,
      waitingReason: 'inflight_limit',
      resultAvailable: false,
      pages: { total: 2, recognized: 1, failed: 0 },
    });
    // Сырой JSON статуса возвращается целиком.
    expect((status.raw as Record<string, unknown>).state).toBe('running');
  });

  it('все 12 состояний разбираются: терминальность и result_available по контракту', async () => {
    const { client } = setup();
    const id = await prepare(client);
    const terminal = ['completed', 'completed_with_issues', 'failed', 'canceled', 'expired'];
    expect(RD_OCR_STATES).toHaveLength(12);
    for (const state of RD_OCR_STATES) {
      fake.setState(id.requestId, state);
      const { status } = await client.getStatus(id.requestId);
      expect(status.state, state).toBe(state);
      expect(status.terminal, state).toBe(terminal.includes(state));
      // `result_available` ровно в completed и completed_with_issues.
      expect(status.resultAvailable, state).toBe(
        state === 'completed' || state === 'completed_with_issues',
      );
      expect(status.pollAfterSec, state).toBe(
        ['uploading', 'uploaded', 'rendering', 'ready'].includes(state) ? 10 : 20,
      );
    }
  });

  it('terminal и result_available не присланы — выводятся из состояния; pages разбираются терпимо', async () => {
    const stub = (body: unknown) => {
      fake.inject({
        op: 'status',
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
      return setup().client.getStatus('dococr_x');
    };
    expect((await stub({ state: 'completed_with_issues' })).status).toMatchObject({
      terminal: true,
      resultAvailable: true,
      pages: null,
      file: null,
      cancelRequested: false,
      waitingReason: null,
      pollAfterSec: null,
    });
    expect((await stub({ state: 'queued' })).status).toMatchObject({
      terminal: false,
      resultAvailable: false,
    });
    // Мусор в необязательных полях — null, а не ошибка.
    const odd = (
      await stub({
        state: 'running',
        pages: 'три',
        file: 7,
        poll_after_sec: 'скоро',
        cancel_requested: 'да',
        error: 'сломалось',
        x_future: { a: 1 },
      })
    ).status;
    expect(odd).toMatchObject({
      pages: null,
      file: null,
      pollAfterSec: null,
      cancelRequested: false,
      error: null,
    });
    expect((odd.raw as Record<string, unknown>).x_future).toEqual({ a: 1 });
    // pages с частью полей.
    expect((await stub({ state: 'running', pages: { total: 3 } })).status.pages).toEqual({
      total: 3,
      recognized: null,
      failed: null,
    });
  });

  it('нет state — bad_response', async () => {
    fake.inject({
      op: 'status',
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ terminal: false }),
    });
    expect(await rejection(setup().client.getStatus('dococr_x'))).toMatchObject({
      code: 'bad_response',
    });
  });

  it('failed с error: код и текст; терминал; незнакомые состояние и причина ожидания не прячутся', async () => {
    const { client } = setup();
    const id = await submitted(client);
    fake.fail(id, 'corrupt_file', 'файл (a.pdf): не открывается');
    const { status } = await client.getStatus(id);
    expect(status).toMatchObject({
      state: 'failed',
      terminal: true,
      error: { code: 'corrupt_file', message: 'файл (a.pdf): не открывается' },
    });

    fake.setState(id, 'парковка');
    fake.setWaitingReason(id, 'новая_причина');
    const odd = (await client.getStatus(id)).status;
    expect(odd).toMatchObject({
      state: 'парковка',
      terminal: false,
      waitingReason: 'новая_причина',
    });
  });

  it('cancel до запуска окончательна и идемпотентна; после публикации результата состояние не меняется', async () => {
    const { client } = setup();
    const a = await submitted(client);
    expect((await client.cancelRequest(a)).status).toMatchObject({
      state: 'canceled',
      cancelRequested: false,
      terminal: true,
    });
    expect((await client.cancelRequest(a)).status!.state).toBe('canceled');
    expect(fake.count('cancel')).toBe(2);

    const b = await submitted(client);
    fake.advanceUntilTerminal(b);
    expect((await client.cancelRequest(b)).status!.state).toBe('completed');
  });

  it('cancel после запуска — флаг cancel_requested, canceled через опрос; повтор безопасен', async () => {
    const { client } = setup();
    const id = await submitted(client);
    fake.advance(id, 5); // running
    const first = (await client.cancelRequest(id)).status!;
    expect(first).toMatchObject({ state: 'running', cancelRequested: true, terminal: false });
    expect((await client.cancelRequest(id)).status).toMatchObject({
      state: 'running',
      cancelRequested: true,
    });
    expect((await client.getStatus(id)).status).toMatchObject({
      state: 'running',
      cancelRequested: true,
    });
    fake.advance(id);
    expect((await client.getStatus(id)).status).toMatchObject({
      state: 'canceled',
      terminal: true,
      resultAvailable: false,
    });
  });

  it('complete: повтор после успеха — 200 без побочных эффектов; после cancel — 409 invalid_state', async () => {
    const { client } = setup();
    const id = await submitted(client);
    expect((await client.completeRequest(id)).status!.state).toBe('uploaded');
    fake.advance(id);
    expect((await client.completeRequest(id)).status!.state).toBe('rendering');

    const request = await prepare(client);
    await client.cancelRequest(request.requestId);
    const err = await rejection(client.completeRequest(request.requestId));
    expect(err).toMatchObject({ httpStatus: 409, code: 'invalid_state', transient: false });
  });

  it('complete: upload_missing → загрузили → проходит; пустой и не того размера объект — 422', async () => {
    const { client } = setup();
    const { request } = await client.createRequest(createBody());
    expect(await rejection(client.completeRequest(request.requestId))).toMatchObject({
      httpStatus: 409,
      code: 'upload_missing',
    });
    await client.uploadFile(request.upload!, Buffer.alloc(0));
    expect(await rejection(client.completeRequest(request.requestId))).toMatchObject({
      httpStatus: 422,
      code: 'upload_empty',
    });
    await client.uploadFile(request.upload!, Buffer.concat([BYTES, Buffer.from('лишнее')]));
    expect(await rejection(client.completeRequest(request.requestId))).toMatchObject({
      httpStatus: 422,
      code: 'size_mismatch',
    });
    // После отказа запрос остаётся uploading: перезалили — complete проходит.
    await client.uploadFile(request.upload!, BYTES);
    expect((await client.completeRequest(request.requestId)).status!.state).toBe('uploaded');
  });
});

describe('RD-клиент: результат', () => {
  async function completed(client: RdClient): Promise<string> {
    const id = await submitted(client);
    fake.advanceUntilTerminal(id);
    return id;
  }

  it('тело — текстом как пришло (отступы, кириллица), ETag сверен с sha256 тела', async () => {
    const text = ' {"schema_version":"rdweb.document_ocr.result.v1",\n  "pages":[]  }\n\n';
    fake.setResultFixture({ text });
    const { client } = setup();
    const id = await completed(client);
    const result = await client.getResult(id);
    expect(result.raw).toBe(text);
    expect(result.etag).toBe(sha(Buffer.from(text, 'utf8')));
    expect(result.xRequestId).toMatch(/^fake-\d+$/);
    expect(fake.calls('result')[0]!.path).toBe(`/api/document-ocr/v1/requests/${id}/result`);
  });

  it.each(['quoted', 'weak', 'bare'] as const)('ETag в виде %s принимается', async (style) => {
    fake.setEtagMode('ok', style);
    const { client } = setup();
    const id = await completed(client);
    const result = await client.getResult(id);
    expect(result.etag).toBe(sha(Buffer.from(result.raw, 'utf8')));
  });

  it('результат v1 приходит как есть: листы, склеенные markdown/text, recognition, незнакомое поле', async () => {
    fake.setResultFixture('full');
    const { client } = setup();
    const id = await completed(client);
    const { raw } = await client.getResult(id);
    const json = JSON.parse(raw) as {
      schema_version: string;
      page_count: number;
      pages: Array<Record<string, unknown>>;
      recognition: Record<string, unknown>;
      x_future_field: unknown;
    };
    expect(json.schema_version).toBe('rdweb.document_ocr.result.v1');
    expect(json.page_count).toBe(2);
    expect(json.pages[1]).toMatchObject({ blank: true, markdown: '', status: 'recognized' });
    expect(json.pages[0]!.layout).toBeTruthy();
    expect(json.recognition).toMatchObject({ model_id: 'chandra-fake', refinement: false });
    expect(json.x_future_field).toEqual({ note: 'не из контракта', values: [1, 2, 3] });
  });

  it('частичный результат completed_with_issues и чужая версия схемы возвращаются как есть (решает вызывающий)', async () => {
    const { client } = setup();
    fake.setScenario(/:issues$/, { outcome: 'completed_with_issues' });
    const issues = (await client.createRequest(createBody({ external_request_id: 'x:issues' })))
      .request;
    await client.uploadFile(issues.upload!, BYTES);
    await client.completeRequest(issues.requestId);
    fake.advanceUntilTerminal(issues.requestId);
    const status = (await client.getStatus(issues.requestId)).status;
    expect(status).toMatchObject({
      state: 'completed_with_issues',
      terminal: true,
      resultAvailable: true,
      pages: { total: 2, recognized: 1, failed: 1 },
    });
    const pages = JSON.parse((await client.getResult(issues.requestId)).raw).pages as Array<{
      status: string;
      reason: string | null;
    }>;
    expect(pages.map((p) => p.status)).toEqual(['recognized', 'failed']);
    expect(pages[1]!.reason).toBe('output_truncated');

    fake.setResultFixture('notV1');
    const b = await completed(client);
    expect(JSON.parse((await client.getResult(b)).raw).schema_version).toBe(
      'rdweb.document_ocr.result.v2',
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

  it('tolerateEtagMismatch: настоящий sha256, не совпавший с телом, не бросает — тело отдаётся с etagMismatch: true и etagVerified: false', async () => {
    fake.setEtagMode('corrupt');
    const { client } = setup();
    const id = await completed(client);
    const result = await client.getResult(id, { tolerateEtagMismatch: true });
    expect(result).toMatchObject({ etagMismatch: true, etagVerified: false });
    expect(result.etag).not.toBe(result.sha256);
    expect(result.sha256).toBe(sha(Buffer.from(result.raw, 'utf8')));
    // Без флага поведение прежнее — etag_mismatch.
    expect(await rejection(client.getResult(id))).toMatchObject({ code: 'etag_mismatch' });
  });

  it('etagMismatch: false у проверенного, отсутствующего и чужого ETag', async () => {
    const { client } = setup();
    const id = await completed(client);
    expect(await client.getResult(id)).toMatchObject({ etagMismatch: false, etagVerified: true });
    fake.setEtagMode('missing', 'quoted', id);
    expect(await client.getResult(id)).toMatchObject({ etagMismatch: false, etagVerified: false });
    fake.setEtagMode('foreign', 'quoted', id);
    expect(await client.getResult(id)).toMatchObject({ etagMismatch: false, etagVerified: false });
  });

  it('ETag не прислан — не ошибка: тело отдаётся с etag: null, etagVerified: false и нашим sha256', async () => {
    const text = '{"schema_version":"rdweb.document_ocr.result.v1","pages":[]}\n';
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

  it('до готовности — 409 result_not_ready; терминал без распознавания — 409 result_unavailable', async () => {
    const { client } = setup();
    const id = await submitted(client);
    fake.advance(id, 3); // launching
    const notReady = await rejection(client.getResult(id));
    expect(notReady).toMatchObject({ httpStatus: 409, code: 'result_not_ready', transient: false });
    expect(classifyRdError(notReady)).toEqual({ kind: 'result_not_ready', retrySame: true });

    // Отмена до запуска (на `rendering`): распознавания не было — результата не будет.
    const early = await submitted(client);
    fake.advance(early, 1);
    await client.cancelRequest(early);
    const unavailable = await rejection(client.getResult(early));
    expect(unavailable).toMatchObject({ httpStatus: 409, code: 'result_unavailable' });
    expect(classifyRdError(unavailable)).toEqual({ kind: 'result_unavailable', retrySame: false });

    // `expired`: тоже без результата.
    const expired = await prepare(client, false);
    fake.expireRequest(expired.requestId);
    expect(await rejection(client.getResult(expired.requestId))).toMatchObject({
      httpStatus: 409,
      code: 'result_unavailable',
    });
  });

  it('failed по распознаванию: частичный результат отдаётся, result_available при этом false', async () => {
    const { client } = setup();
    fake.setScenario(/:partial$/, {
      outcome: 'failed',
      error: { code: 'recognition_failed' },
      partialResult: true,
      pageCount: 4,
    });
    const request = (await client.createRequest(createBody({ external_request_id: 'x:partial' })))
      .request;
    await client.uploadFile(request.upload!, BYTES);
    await client.completeRequest(request.requestId);
    fake.advanceUntilTerminal(request.requestId);
    const { status } = await client.getStatus(request.requestId);
    expect(status).toMatchObject({
      state: 'failed',
      resultAvailable: false,
      error: { code: 'recognition_failed' },
      pages: { total: 4, recognized: 2, failed: 2 },
    });
    const pages = JSON.parse((await client.getResult(request.requestId)).raw).pages as Array<{
      status: string;
      reason: string | null;
    }>;
    expect(pages.map((p) => p.status)).toEqual(['recognized', 'recognized', 'missing', 'missing']);
    expect(pages[3]!.reason).toBe('not_recognized');
  });

  it('failed без частичного результата и отмена после запуска', async () => {
    const { client } = setup();
    const failed = await submitted(client);
    fake.fail(failed, 'recognition_failed');
    expect(await rejection(client.getResult(failed))).toMatchObject({ code: 'result_unavailable' });

    // Отмена после запуска: результат — по листам, что успели.
    const id = await submitted(client);
    fake.advance(id, 5);
    await client.cancelRequest(id);
    fake.advance(id);
    const { status } = await client.getStatus(id);
    expect(status).toMatchObject({ state: 'canceled', resultAvailable: false });
    const result = JSON.parse((await client.getResult(id)).raw);
    expect(result.schema_version).toBe('rdweb.document_ocr.result.v1');
    expect(result.state).toBe('canceled');
  });

  it('результат у canceled, опубликованный принудительно, — result_available: true', async () => {
    const { client } = setup();
    const id = await submitted(client);
    fake.advance(id, 5);
    await client.cancelRequest(id);
    fake.advance(id);
    fake.publishResult(id);
    const { status } = await client.getStatus(id);
    expect(status).toMatchObject({ state: 'canceled', resultAvailable: true });
    expect(JSON.parse((await client.getResult(id)).raw).schema_version).toBe(
      'rdweb.document_ocr.result.v1',
    );
  });
});

// ------------------------------------------------------------------------------
// Таблица отказов контракта OCR v1 (POST /requests, complete, result) + транспорт.
// Каждая строка проверяет и разбор (`RdError`), и классификацию «повтор поможет / нет».

type Row = {
  name: string;
  op: FakeRdOp;
  fail: FakeRdFailure;
  /** Ожидаемые поля RdError. */
  error: Partial<Pick<RdError, 'httpStatus' | 'code' | 'transient' | 'retryAfterSec'>>;
  /** Сколько HTTP-вызовов этой операции (попытки с повторами). */
  attempts: number;
  sleeps?: number[];
  timeouts?: RdClientOptions['timeouts'];
  /** Ожидаемая классификация. */
  kind: RdCallErrorKind;
  retrySame: boolean;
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
    kind: 'unavailable',
    retrySame: true,
  },
  {
    name: 'таймаут — 2 повтора, затем transient',
    op: 'status',
    fail: { op: 'status', delayMs: 400, ...always },
    error: { httpStatus: null, code: 'timeout', transient: true },
    attempts: 3,
    sleeps: FAST,
    timeouts: { jsonMs: 60 },
    kind: 'unavailable',
    retrySame: true,
  },
  {
    name: '500 с конвертом — повторы, затем transient',
    op: 'create',
    fail: { op: 'create', status: 500, code: 'internal_error', ...always },
    error: { httpStatus: 500, code: 'internal_error', transient: true },
    attempts: 3,
    sleeps: FAST,
    kind: 'unavailable',
    retrySame: true,
  },
  {
    name: '503 storage_unavailable без Retry-After — быстрые повторы, затем transient',
    op: 'create',
    fail: { op: 'create', status: 503, code: 'storage_unavailable', ...always },
    error: { httpStatus: 503, code: 'storage_unavailable', transient: true, retryAfterSec: null },
    attempts: 3,
    sleeps: FAST,
    kind: 'unavailable',
    retrySame: true,
  },
  {
    name: '503 database_unavailable с Retry-After 30 — без быстрых повторов, retryAfterSec 30',
    op: 'create',
    fail: { op: 'create', status: 503, code: 'database_unavailable', retryAfter: 30, ...always },
    error: { httpStatus: 503, code: 'database_unavailable', transient: true, retryAfterSec: 30 },
    attempts: 1,
    sleeps: [],
    kind: 'unavailable',
    retrySame: true,
  },
  {
    name: '503 с Retry-After 2 — одна пауза 2 с, один повтор, затем ошибка без быстрых повторов',
    op: 'status',
    fail: { op: 'status', status: 503, code: 'service_unavailable', retryAfter: 2, ...always },
    error: { httpStatus: 503, code: 'service_unavailable', transient: true, retryAfterSec: 2 },
    attempts: 2,
    sleeps: [2000],
    kind: 'unavailable',
    retrySame: true,
  },
  {
    name: '502 с HTML от прокси (кода нет) — http_502, повторы',
    op: 'capabilities',
    fail: { op: 'capabilities', status: 502, envelope: 'html', ...always },
    error: { httpStatus: 502, code: 'http_502', transient: true },
    attempts: 3,
    sleeps: FAST,
    kind: 'unavailable',
    retrySame: true,
  },
  {
    name: '429 client_backlog_full, Retry-After 60 — без ожидания, retryAfterSec 60',
    op: 'create',
    fail: { op: 'create', status: 429, code: 'client_backlog_full', retryAfter: 60, ...always },
    error: { httpStatus: 429, code: 'client_backlog_full', transient: true, retryAfterSec: 60 },
    attempts: 1,
    sleeps: [],
    kind: 'backlog',
    retrySame: true,
  },
  {
    name: '429 client_backlog_full, Retry-After 2 — одна пауза, один повтор, затем ошибка',
    op: 'create',
    fail: { op: 'create', status: 429, code: 'client_backlog_full', retryAfter: 2, ...always },
    error: { httpStatus: 429, code: 'client_backlog_full', transient: true, retryAfterSec: 2 },
    attempts: 2,
    sleeps: [2000],
    kind: 'backlog',
    retrySame: true,
  },
  {
    name: '429 rate_limited, Retry-After 2 — одна пауза, один повтор, затем ошибка',
    op: 'create',
    fail: { op: 'create', status: 429, code: 'rate_limited', retryAfter: 2, ...always },
    error: { httpStatus: 429, code: 'rate_limited', transient: true, retryAfterSec: 2 },
    attempts: 2,
    sleeps: [2000],
    kind: 'backlog',
    retrySame: true,
  },
  {
    name: '429 без Retry-After — не ждём, retryAfterSec null',
    op: 'create',
    fail: { op: 'create', status: 429, code: 'rate_limited', ...always },
    error: { httpStatus: 429, code: 'rate_limited', transient: true, retryAfterSec: null },
    attempts: 1,
    sleeps: [],
    kind: 'backlog',
    retrySame: true,
  },
  {
    name: '3xx — redirect_not_followed, без повторов',
    op: 'capabilities',
    fail: { op: 'capabilities', status: 301, code: 'moved', ...always },
    error: { httpStatus: 301, code: 'redirect_not_followed', transient: false },
    attempts: 1,
    sleeps: [],
    kind: 'local',
    retrySame: false,
  },
];

type NoRetryRow = {
  name: string;
  op: FakeRdOp;
  fail: FakeRdFailure;
  error: Partial<Pick<RdError, 'httpStatus' | 'code' | 'transient'>>;
  kind: RdCallErrorKind;
  retrySame: boolean;
};

/** Строки, которые одинаково выглядят в конверте `detail` и в запасном верхнего уровня. */
const NO_RETRY_ROWS: NoRetryRow[] = [
  // POST /requests
  ...(
    [
      [401, 'invalid_principal', 'access', false],
      [403, 'scope_forbidden', 'access', false],
      [403, 'project_forbidden', 'access', false],
      [404, 'document_ocr_disabled', 'disabled', true],
      [404, 'recognition_mode_disabled', 'disabled', true],
      [409, 'request_conflict', 'rejected', false],
      [413, 'file_too_large', 'rejected', false],
      [422, 'recognition_mode_not_allowed', 'rejected', false],
      [422, 'unsupported_media_type', 'rejected', false],
      [422, 'invalid_request', 'rejected', false],
    ] as const
  ).map(
    ([status, code, kind, retrySame]): NoRetryRow => ({
      name: `POST /requests: ${status} ${code}`,
      op: 'create',
      fail: { op: 'create', status, code },
      error: { httpStatus: status, code, transient: false },
      kind,
      retrySame,
    }),
  ),
  // POST /requests/{id}/complete
  ...(
    [
      [409, 'upload_missing', 'upload_pending', true],
      [422, 'upload_empty', 'reupload', false],
      [422, 'size_mismatch', 'reupload', false],
      [413, 'file_too_large', 'rejected', false],
      [422, 'content_mismatch', 'rejected', false],
      [422, 'unsupported_content', 'rejected', false],
      [409, 'invalid_state', 'invalid_state', false],
      [404, 'request_not_found', 'not_found', false],
    ] as const
  ).map(
    ([status, code, kind, retrySame]): NoRetryRow => ({
      name: `complete: ${status} ${code}`,
      op: 'complete',
      fail: { op: 'complete', status, code },
      error: { httpStatus: status, code, transient: false },
      kind,
      retrySame,
    }),
  ),
  // GET status / result / cancel
  {
    name: 'status: 404 request_not_found',
    op: 'status',
    fail: { op: 'status', status: 404, code: 'request_not_found' },
    error: { httpStatus: 404, code: 'request_not_found', transient: false },
    kind: 'not_found',
    retrySame: false,
  },
  {
    name: 'result: 409 result_not_ready',
    op: 'result',
    fail: { op: 'result', status: 409, code: 'result_not_ready' },
    error: { httpStatus: 409, code: 'result_not_ready', transient: false },
    kind: 'result_not_ready',
    retrySame: true,
  },
  {
    name: 'result: 409 result_unavailable',
    op: 'result',
    fail: { op: 'result', status: 409, code: 'result_unavailable' },
    error: { httpStatus: 409, code: 'result_unavailable', transient: false },
    kind: 'result_unavailable',
    retrySame: false,
  },
  {
    name: 'cancel: 404 request_not_found',
    op: 'cancel',
    fail: { op: 'cancel', status: 404, code: 'request_not_found' },
    error: { httpStatus: 404, code: 'request_not_found', transient: false },
    kind: 'not_found',
    retrySame: false,
  },
];

async function invoke(op: FakeRdOp, client: RdClient, request: RdCreateResponse): Promise<unknown> {
  switch (op) {
    case 'capabilities':
      return client.getCapabilities();
    case 'create':
      return client.createRequest(createBody());
    case 'upload':
      return client.uploadFile(request.upload!, BYTES);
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

describe('RD-клиент: таблица отказов контракта OCR v1', () => {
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
    expect(classifyRdError(err)).toEqual({ kind: row.kind, retrySame: row.retrySame });
  });

  describe.each(['detail', 'top'] as const)('ошибка в конверте «%s»', (envelope) => {
    it.each(NO_RETRY_ROWS)('$name — ветвление по code, без повторов', async (row) => {
      const { err, sleeps, attempts } = await run({
        op: row.op,
        fail: { ...row.fail, envelope, message: 'Сообщение для людей' },
      });
      expect(err).toMatchObject(row.error);
      expect(err.message).toContain('Сообщение для людей');
      expect(err.xRequestId).toMatch(/^fake-\d+$/);
      expect(attempts).toBe(1);
      expect(sleeps).toEqual([]);
      expect(classifyRdError(err)).toEqual({ kind: row.kind, retrySame: row.retrySame });
    });
  });

  it('ошибка без JSON (plain-текст) — код по статусу: http_<статус>, класс unknown', async () => {
    const { err } = await run({
      op: 'create',
      fail: { op: 'create', status: 400, envelope: 'text', message: 'bad request' },
    });
    expect(err).toMatchObject({ httpStatus: 400, code: 'http_400', transient: false });
    expect(classifyRdError(err)).toEqual({ kind: 'unknown', retrySame: false });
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

  it('file_index из ответа RD игнорируется (у v1 его нет); метку файла ставит вызывающий', async () => {
    const request = await prepare(setup().client);
    fake.inject({
      op: 'complete',
      status: 409,
      body: JSON.stringify({ detail: { code: 'upload_missing', message: 'нет', file_index: 7 } }),
      contentType: 'application/json',
    });
    const { client } = setup();
    const err = await rejection(client.completeRequest(request.requestId, { fileIndex: 1 }));
    expect(err).toMatchObject({ code: 'upload_missing', fileIndex: 1 });
    expect(err.message).toContain('файл 2');
    fake.inject({ op: 'status', status: 404, code: 'request_not_found' });
    expect((await rejection(client.getStatus(request.requestId))).fileIndex).toBeNull();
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

    it('429 client_backlog_full с Retry-After 1 — ждём 1 с и повторяем один раз', async () => {
      const { client, sleeps } = setup();
      fake.inject({
        op: 'create',
        status: 429,
        code: 'client_backlog_full',
        retryAfter: 1,
      });
      const { request } = await client.createRequest(createBody());
      expect(request.state).toBe('uploading');
      expect(fake.count('create')).toBe(2);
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

    it('404 document_ocr_disabled при enabled: false', async () => {
      fake.setCapabilities({ enabled: false });
      const err = await rejection(setup().client.createRequest(createBody()));
      expect(err).toMatchObject({ httpStatus: 404, code: 'document_ocr_disabled' });
      expect(classifyRdError(err)).toEqual({ kind: 'disabled', retrySame: true });
    });

    it('422 unsupported_media_type и 413 file_too_large', async () => {
      const { client } = setup();
      expect(
        await rejection(client.createRequest(createBody({ mime_type: 'application/zip' }))),
      ).toMatchObject({ httpStatus: 422, code: 'unsupported_media_type' });
      fake.setCapabilities({ max_file_bytes: 10 });
      expect(await rejection(client.createRequest(createBody()))).toMatchObject({
        httpStatus: 413,
        code: 'file_too_large',
      });
    });

    it('429 client_backlog_full с Retry-After при потолке незакрытых заявок; повтор идемпотентного тела проходит', async () => {
      fake.setMaxOpenRequests(1, 45);
      const { client, sleeps } = setup();
      const body = createBody();
      const first = (await client.createRequest(body)).request;
      const err = await rejection(client.createRequest(createBody()));
      expect(err).toMatchObject({
        httpStatus: 429,
        code: 'client_backlog_full',
        retryAfterSec: 45,
        transient: true,
      });
      expect(sleeps).toEqual([]);
      expect(classifyRdError(err)).toEqual({ kind: 'backlog', retrySame: true });
      // Тот же ключ — не новая заявка: проходит и отдаёт тот же request_id.
      expect((await client.createRequest(body)).request).toMatchObject({
        duplicate: true,
        requestId: first.requestId,
      });
      // Освободили место (терминал) — новая заявка принимается.
      await client.cancelRequest(first.requestId);
      expect((await client.createRequest(createBody())).request.state).toBe('uploading');
    });

    it('404 request_not_found: чужой или несуществующий request_id', async () => {
      const { client } = setup();
      for (const call of [
        () => client.getStatus('dococr_несуществующая'),
        () => client.getResult('dococr_несуществующая'),
        () => client.completeRequest('dococr_несуществующая'),
        () => client.cancelRequest('dococr_несуществующая'),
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
    expect(classifyRdError(err)).toEqual({ kind: 'local', retrySame: false });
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
      client.uploadFile({ ...request.upload! } as unknown as RdUploadTarget, BYTES, {
        fileIndex: 0,
      }),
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
    expect(await timeoutOf(() => client.uploadFile(request.upload!, BYTES))).toBe(60_000);
    expect(await timeoutOf(() => client.completeRequest(request.requestId))).toBe(15_000);
    expect(await timeoutOf(() => client.getStatus(request.requestId))).toBe(15_000);
    fake.advanceUntilTerminal(request.requestId);
    expect(await timeoutOf(() => client.getResult(request.requestId))).toBe(30_000);
    expect(await timeoutOf(() => client.cancelRequest(request.requestId))).toBe(15_000);
  });

  it('getResult берёт срок результата, а не JSON-вызова (упадёт, если перепутать)', async () => {
    const prep = setup().client;
    const request = await prepare(prep);
    await prep.completeRequest(request.requestId);
    fake.advanceUntilTerminal(request.requestId);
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
    const err = await rejection(client.uploadFile(request.upload!, BYTES));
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
      () => client.uploadFile(request.upload!, BYTES, { signal }),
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
      client.uploadFile(request.upload!, BYTES, { signal: ac.signal, fileIndex: 0 }),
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
    const upload = await rejection(client.uploadFile(request.upload!, BYTES));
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
    const target = request.upload!;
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
    await client.uploadFile(request.upload!, BYTES);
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

describe('RD-клиент: ссылка загрузки читается только пока заявка ждёт загрузки', () => {
  const link = { method: 'PUT', url: 'http://127.0.0.1:1/k', required_headers: {} };

  it.each([
    ['uploaded', { upload: 'мусор' }],
    ['uploaded', { upload: link }],
    ['running', { upload: { method: 'GET', url: 'ftp://x/y' } }],
    ['canceled', {}],
    ['canceled', { upload: null }],
    ['expired', { upload: { url: 5 } }],
  ])(
    'состояние %s: кривая, лишняя и пустая ссылка — upload: null без ошибки',
    async (state, extra) => {
      fake.inject({
        op: 'create',
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ request_id: 'dococr_x', duplicate: true, state, ...extra }),
      });
      const { request } = await setup().client.createRequest(createBody());
      expect(request).toMatchObject({
        requestId: 'dococr_x',
        duplicate: true,
        state,
        upload: null,
      });
    },
  );

  it('состояние uploading: тот же мусор — bad_response (ссылка читается и проверяется)', async () => {
    for (const extra of [{ upload: { url: 5 } }, { upload: 'мусор' }, { upload: null }, {}]) {
      fake.inject({
        op: 'create',
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          request_id: 'dococr_x',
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
      request_id: 'dococr_x',
      duplicate: false,
      state: 'uploading',
      upload: { method: 'PUT', url, required_headers: {}, expires_in: 900 },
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
    expect(request.requestId).toBe('dococr_x');
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const err = await rejection(client.uploadFile(request.upload!, BYTES, { fileIndex: 0 }));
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
    expect(request.upload!.url).toBe('https://storage.example.test/k?sig=1');
  });

  it('uploadFile с http-целью при https-адресе — bad_response, PUT не уходит', async () => {
    // Цель получена от подставного RD (http), а клиент работает с https-адресом.
    const { request } = await setup().client.createRequest(createBody());
    const fetchImpl = vi.fn();
    const client = createRdClient(httpsConfig, { fetchImpl: fetchImpl as unknown as typeof fetch });
    const err = await rejection(client.uploadFile(request.upload!, BYTES, { fileIndex: 0 }));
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
    expect(request.upload!.url.startsWith('http://')).toBe(true);
    await client.uploadFile(request.upload!, BYTES);
    expect(fake.uploaded(request.requestId)).toBeDefined();
  });
});

describe('RD-клиент: потолок тела результата — 16 МБ', () => {
  async function completedWith(client: RdClient, bytes: Buffer): Promise<string> {
    fake.setResultFixture({ bytes });
    const request = await prepare(client);
    await client.completeRequest(request.requestId);
    fake.advanceUntilTerminal(request.requestId);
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
