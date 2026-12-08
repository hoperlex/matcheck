/**
 * Подставной RD OCR v1 (`test/helpers/fake-rd.ts`): сам стенд соответствует контракту, чтобы
 * интеграционные тесты прогонов ему доверяли. Ход всех 12 состояний, исходы
 * (`completed`, `completed_with_issues`, `failed` с частичным результатом и без, отмена до
 * и после запуска, `expired`), сценарии заявок, потолок незакрытых заявок
 * (`429 client_backlog_full` + `Retry-After`), идемпотентность `POST /requests`,
 * `409 result_not_ready` / `result_unavailable`, ETag, строгая проверка байтов.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRdClient, type RdClient } from '../src/domain/rd/client.js';
import { buildRdOcrRequestBody } from '../src/domain/rd/request-body.js';
import { RdError } from '../src/domain/rd/errors.js';
import { parseOcrResult, RD_OCR_STATES, type RdCreateResponse } from '../src/domain/rd/parse.js';
import { FAKE_RD_ALL_STATES, FakeRd, type FakeRdOptions } from './helpers/fake-rd.js';

const PDF = Buffer.from('%PDF-1.4\n% fake pdf for fake-rd tests\n', 'utf8');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

let fake: FakeRd;
let client: RdClient;

async function start(options: FakeRdOptions = {}): Promise<void> {
  fake = await FakeRd.start(options);
  client = createRdClient(fake.clientConfig(), { sleep: async () => undefined });
}
beforeEach(async () => {
  await start();
});
afterEach(async () => {
  await fake.close();
});

let seq = 0;
/** Тело POST, собранное тем же кодом, что и боевой: заодно проверяет строгое тело стенда. */
function body(over: { key?: string; bytes?: Buffer; mime?: string; sha256?: string | null } = {}) {
  seq += 1;
  const bytes = over.bytes ?? PDF;
  return buildRdOcrRequestBody({
    externalRequestId: over.key ?? `matcheck:sd:fake:${seq}:f0`,
    externalProjectId: 'matcheck',
    projectName: 'MatCheck',
    file: {
      name: 'файл.pdf',
      displayName: 'Файл',
      mime: over.mime ?? 'application/pdf',
      size: bytes.length,
      sha256: over.sha256 === undefined ? sha(bytes) : over.sha256,
    },
  });
}

async function create(over: Parameters<typeof body>[0] = {}): Promise<RdCreateResponse> {
  return (await client.createRequest(body(over))).request;
}

/** Создать, загрузить и подтвердить: состояние `uploaded`. */
async function submit(over: Parameters<typeof body>[0] = {}): Promise<string> {
  const request = await create(over);
  await client.uploadFile(request.upload!, over.bytes ?? PDF);
  await client.completeRequest(request.requestId);
  return request.requestId;
}

async function state(id: string): Promise<string> {
  return (await client.getStatus(id)).status.state;
}

async function failure(promise: Promise<unknown>): Promise<RdError> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(RdError);
  return err as RdError;
}

describe('FakeRd v1: ход состояний', () => {
  it('12 состояний контракта, префикс v1', async () => {
    expect([...FAKE_RD_ALL_STATES]).toEqual([...RD_OCR_STATES]);
    const id = await submit();
    expect(fake.calls('create')[0]!.path).toBe('/api/document-ocr/v1/requests');
    expect(id).toMatch(/^dococr_/);
    // Старый префикс v2 не отвечает.
    const old = await fetch(`${fake.origin}/api/document-extraction/v1/capabilities`, {
      headers: { Authorization: `Bearer ${fake.token}` },
    });
    expect(old.status).toBe(404);
  });

  it('счастливый путь: uploaded → rendering → ready → launching → queued → running → completed', async () => {
    const id = await submit();
    const seen = [await state(id)];
    for (let i = 0; i < 6; i++) {
      fake.advance(id);
      seen.push(await state(id));
    }
    expect(seen).toEqual([
      'uploaded',
      'rendering',
      'ready',
      'launching',
      'queued',
      'running',
      'completed',
    ]);
    const { status } = await client.getStatus(id);
    expect(status).toMatchObject({
      terminal: true,
      resultAvailable: true,
      pages: { total: 2, recognized: 2, failed: 0 },
      error: null,
    });
    expect(status.completedAt).toMatch(/^\d{4}-/);
    // Дальше терминала не идёт.
    expect(fake.advance(id, 5)).toBe('completed');
  });

  it('poll_after_sec: 10 с до ready включительно, 20 с после', async () => {
    const id = await submit();
    const polls: Array<[string, number | null]> = [];
    for (let i = 0; i < 7; i++) {
      const { status } = await client.getStatus(id);
      polls.push([status.state, status.pollAfterSec]);
      fake.advance(id);
    }
    expect(polls).toEqual([
      ['uploaded', 10],
      ['rendering', 10],
      ['ready', 10],
      ['launching', 20],
      ['queued', 20],
      ['running', 20],
      ['completed', 20],
    ]);
  });

  it('advanceUntilTerminal доводит до исхода по сценарию', async () => {
    fake.setDefaultScenario({ outcome: 'completed_with_issues' });
    const id = await submit();
    expect(fake.advanceUntilTerminal(id)).toBe('completed_with_issues');
    const { status } = await client.getStatus(id);
    expect(status).toMatchObject({
      terminal: true,
      resultAvailable: true,
      pages: { total: 2, recognized: 1, failed: 1 },
    });
  });

  it('completed_with_issues: по умолчанию содержимое «последний лист не распознан»', async () => {
    fake.setScenario(/:issues$/, { outcome: 'completed_with_issues', pageCount: 3 });
    const id = await submit({ key: 'a:b:issues' });
    fake.advanceUntilTerminal(id);
    const result = parseOcrResult((await client.getResult(id)).raw);
    expect(result.pages.map((p) => [p.pageIndex, p.status, p.reason])).toEqual([
      [0, 'recognized', null],
      [1, 'recognized', null],
      [2, 'failed', 'output_truncated'],
    ]);
    expect(result.state).toBe('completed_with_issues');
  });

  it('failed на нужном состоянии со своим кодом: до рендера листов нет (pages.total: null)', async () => {
    fake.setDefaultScenario({
      outcome: 'failed',
      failAt: 'rendering',
      error: { code: 'corrupt_file', message: 'не открывается' },
    });
    const id = await submit();
    fake.advance(id); // rendering
    expect(await state(id)).toBe('rendering');
    fake.advance(id);
    const { status } = await client.getStatus(id);
    expect(status).toMatchObject({
      state: 'failed',
      terminal: true,
      resultAvailable: false,
      error: { code: 'corrupt_file', message: 'не открывается' },
      pages: { total: null },
    });
    expect((await failure(client.getResult(id))).code).toBe('result_unavailable');
  });

  it('failed по умолчанию — recognition_failed на running; без частичного результата: ни одного листа', async () => {
    fake.setDefaultScenario({ outcome: 'failed' });
    const id = await submit();
    fake.advanceUntilTerminal(id);
    const { status } = await client.getStatus(id);
    expect(status).toMatchObject({
      state: 'failed',
      error: { code: 'recognition_failed' },
      resultAvailable: false,
      pages: { total: 2, recognized: 0, failed: 2 },
    });
    expect((await failure(client.getResult(id))).code).toBe('result_unavailable');
  });

  it('failed с частичным результатом: result_available false, /result отдаёт успевшие листы', async () => {
    fake.setDefaultScenario({ outcome: 'failed', partialResult: true, pageCount: 3 });
    const id = await submit();
    fake.advanceUntilTerminal(id);
    expect((await client.getStatus(id)).status).toMatchObject({
      state: 'failed',
      resultAvailable: false,
      pages: { total: 3, recognized: 1, failed: 2 },
    });
    const result = parseOcrResult((await client.getResult(id)).raw);
    expect(result.pages.map((p) => p.status)).toEqual(['recognized', 'missing', 'missing']);
    expect(result.pages[2]!.reason).toBe('not_recognized');
  });

  it('fail() вручную: код, сообщение и partial', async () => {
    const id = await submit();
    fake.advance(id, 5);
    fake.fail(id, 'job_missing', 'запуск удалён', { partial: true });
    expect((await client.getStatus(id)).status).toMatchObject({
      state: 'failed',
      error: { code: 'job_missing', message: 'запуск удалён' },
    });
    expect(parseOcrResult((await client.getResult(id)).raw).state).toBe('failed');
  });

  it('sha256 не совпал с загруженными байтами: complete проходит, на приёме failed content_mismatch', async () => {
    const id = await submit({ sha256: sha(Buffer.from('другие байты')) });
    fake.advance(id);
    expect((await client.getStatus(id)).status).toMatchObject({
      state: 'failed',
      terminal: true,
      error: { code: 'content_mismatch' },
    });
  });

  it('сценарий: waitingReason отдаётся в нетерминальных состояниях и пропадает в терминальных', async () => {
    fake.setDefaultScenario({ waitingReason: 'intake_closed' });
    const id = await submit();
    expect((await client.getStatus(id)).status.waitingReason).toBe('intake_closed');
    fake.setWaitingReason(id, null);
    expect((await client.getStatus(id)).status.waitingReason).toBeNull();
    fake.setWaitingReason(id, 'route_unavailable');
    fake.advanceUntilTerminal(id);
    expect((await client.getStatus(id)).status.waitingReason).toBeNull();
  });
});

describe('FakeRd v1: сценарии заявок', () => {
  it('строка, RegExp, функция и умолчание накладываются по порядку регистрации', async () => {
    fake.setDefaultScenario({ pageCount: 5 });
    fake.setScenario('exact:key', { pageCount: 1, outcome: 'failed' });
    fake.setScenario(/^re:/, { pageCount: 2, outcome: 'completed_with_issues' });
    fake.setScenario((k) => k.endsWith(':fn'), { error: { code: 'job_canceled' } });
    const check = async (key: string) => {
      const id = await submit({ key });
      fake.advanceUntilTerminal(id);
      return (await client.getStatus(id)).status;
    };
    expect(await check('plain:1')).toMatchObject({ state: 'completed', pages: { total: 5 } });
    expect(await check('exact:key')).toMatchObject({
      state: 'failed',
      pages: { total: 1 },
      error: { code: 'recognition_failed' },
    });
    expect(await check('re:1')).toMatchObject({
      state: 'completed_with_issues',
      pages: { total: 2 },
    });
    // Предикат сам по себе исход не меняет: добавляет код ошибки, но outcome — умолчание.
    expect(await check('x:fn')).toMatchObject({ state: 'completed', pages: { total: 5 } });
  });

  it('configure(): сценарий уже созданной заявки меняется до следующего шага', async () => {
    const id = await submit();
    fake.advance(id, 2);
    fake.configure(id, { outcome: 'failed', error: { code: 'intake_failed' } });
    fake.advanceUntilTerminal(id);
    expect((await client.getStatus(id)).status).toMatchObject({
      state: 'failed',
      error: { code: 'intake_failed' },
    });
  });

  it('свои листы: статусы, причины, пустой лист и незнакомые поля', async () => {
    fake.setResultFixture({
      pages: [
        { markdown: 'Первый' },
        { blank: true },
        { status: 'failed', reason: 'output_truncated' },
        { status: 'non_retriable', reason: 'x' },
        { status: 'missing', reason: 'page_render_failed' },
        { extra: { x_flag: true } },
      ],
    });
    const id = await submit();
    fake.advanceUntilTerminal(id);
    expect((await client.getStatus(id)).status.pages).toEqual({
      total: 6,
      recognized: 3,
      failed: 3,
    });
    const r = parseOcrResult((await client.getResult(id)).raw);
    expect(r.pages.map((p) => [p.status, p.markdown, p.blank, p.reason])).toEqual([
      ['recognized', 'Первый', false, null],
      ['recognized', '', true, null],
      ['failed', null, false, 'output_truncated'],
      ['non_retriable', null, false, 'x'],
      ['missing', null, false, 'page_render_failed'],
      ['recognized', expect.stringContaining('Лист 6'), false, null],
    ]);
    expect(r.pages[5]!.raw.x_flag).toBe(true);
    // Склейка — только распознанные непустые листы.
    expect(r.markdown).toBe(['Первый', r.pages[5]!.markdown].join('\n\n'));
  });

  it('фикстура full: пустой лист, layout, executors, refinement и незнакомое поле', async () => {
    fake.setResultFixture('full');
    const id = await submit();
    fake.advanceUntilTerminal(id);
    const r = parseOcrResult((await client.getResult(id)).raw);
    expect(r.pages[1]).toMatchObject({ blank: true, markdown: '' });
    expect(r.pages[0]!.layout).toBeTruthy();
    expect(r.pages[0]!.executors).toEqual([
      { phase: 'ocr', endpoint_id: 'ep_fake', kind: 'chandra' },
    ]);
    expect(r.recognition).toMatchObject({ modelId: 'chandra-fake', refinement: false });
    expect((r.raw as Record<string, unknown>).x_future_field).toBeTruthy();
  });

  it('чужая версия схемы результата (notV1): разбор отказывает с result_schema_unsupported', async () => {
    fake.setResultFixture('notV1');
    const id = await submit();
    fake.advanceUntilTerminal(id);
    const { raw } = await client.getResult(id);
    expect(JSON.parse(raw).schema_version).toBe('rdweb.document_ocr.result.v2');
    let caught: unknown;
    try {
      parseOcrResult(raw);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RdError);
    expect((caught as RdError).code).toBe('result_schema_unsupported');
  });

  it('requestByExternalId находит заявку по ключу', async () => {
    const id = await submit({ key: 'find:me:f0' });
    expect(fake.requestByExternalId('find:me:f0')?.id).toBe(id);
    expect(fake.requestByExternalId('нет такого')).toBeUndefined();
  });
});

describe('FakeRd v1: отмена', () => {
  it('до запуска (uploading … ready) — сразу canceled, окончательно, результата нет', async () => {
    for (const steps of [0, 1, 2]) {
      const id = await submit();
      fake.advance(id, steps);
      const { status } = (await client.cancelRequest(id)) as {
        status: { state: string; cancelRequested: boolean };
      };
      expect(status).toMatchObject({ state: 'canceled', cancelRequested: false });
      fake.advance(id, 3);
      expect(await state(id)).toBe('canceled');
      expect((await failure(client.getResult(id))).code).toBe('result_unavailable');
    }
    // Даже до complete (uploading).
    const early = await create();
    expect((await client.cancelRequest(early.requestId)).status!.state).toBe('canceled');
  });

  it('после запуска (launching / queued / running) — cancel_requested, canceled через опрос; результат — что успели', async () => {
    for (const steps of [3, 4, 5]) {
      const id = await submit();
      fake.advance(id, steps);
      const launched = await state(id);
      expect(['launching', 'queued', 'running']).toContain(launched);
      const first = (await client.cancelRequest(id)).status!;
      expect(first).toMatchObject({ state: launched, cancelRequested: true, terminal: false });
      expect((await client.getStatus(id)).status.cancelRequested).toBe(true);
      // Повторная отмена безопасна.
      expect((await client.cancelRequest(id)).status!.cancelRequested).toBe(true);
      fake.advance(id);
      expect((await client.getStatus(id)).status).toMatchObject({
        state: 'canceled',
        terminal: true,
        resultAvailable: false,
        cancelRequested: true,
      });
      expect(parseOcrResult((await client.getResult(id)).raw).state).toBe('canceled');
    }
  });

  it('после терминала отмена ничего не меняет', async () => {
    const id = await submit();
    fake.advanceUntilTerminal(id);
    expect((await client.cancelRequest(id)).status).toMatchObject({
      state: 'completed',
      cancelRequested: false,
    });
  });

  it('complete после отмены и после expired — 409 invalid_state', async () => {
    const a = await create();
    await client.cancelRequest(a.requestId);
    expect(await failure(client.completeRequest(a.requestId))).toMatchObject({
      httpStatus: 409,
      code: 'invalid_state',
    });
    const b = await create();
    fake.expireRequest(b.requestId);
    expect(await failure(client.completeRequest(b.requestId))).toMatchObject({
      httpStatus: 409,
      code: 'invalid_state',
    });
  });
});

describe('FakeRd v1: идемпотентность и потолок заявок', () => {
  it('повтор с тем же телом — тот же request_id, duplicate и свежая ссылка (пока uploading)', async () => {
    const b = body();
    const first = (await client.createRequest(b)).request;
    const again = (await client.createRequest(b)).request;
    expect(again).toMatchObject({
      requestId: first.requestId,
      duplicate: true,
      state: 'uploading',
    });
    expect(again.upload!.url).not.toBe(first.upload!.url);
    // Обе ссылки живые; байты уходят по свежей.
    await client.uploadFile(again.upload!, PDF);
    expect(fake.uploaded(first.requestId)!.bytes.equals(PDF)).toBe(true);
    await client.completeRequest(first.requestId);
    // После uploading — без ссылки.
    const later = (await client.createRequest(b)).request;
    expect(later).toMatchObject({ duplicate: true, state: 'uploaded', upload: null });
  });

  it('то же тело, но другие file_name/display_name — не конфликт', async () => {
    const b = JSON.parse(body({ key: 'k:name:f0' })) as Record<string, unknown>;
    await client.createRequest(JSON.stringify(b));
    const r = await client.createRequest(
      JSON.stringify({ ...b, file_name: 'другое.pdf', display_name: 'Другое', project_name: 'Y' }),
    );
    expect(r.request.duplicate).toBe(true);
  });

  it('другое содержимое под тем же ключом — 409 request_conflict (размер, sha256, тип, режим)', async () => {
    const key = 'k:conflict:f0';
    await create({ key });
    expect(await failure(create({ key, bytes: Buffer.concat([PDF, PDF]) }))).toMatchObject({
      httpStatus: 409,
      code: 'request_conflict',
    });
    expect(await failure(create({ key, sha256: sha(Buffer.from('иное')) }))).toMatchObject({
      code: 'request_conflict',
    });
    expect(await failure(create({ key, mime: 'image/png' }))).toMatchObject({
      code: 'request_conflict',
    });
    // Новый ключ (`:r2`) — новая заявка.
    const r2 = await create({ key: `${key}:r2`, bytes: Buffer.concat([PDF, PDF]) });
    expect(r2.duplicate).toBe(false);
  });

  it('потолок незакрытых заявок: 429 client_backlog_full с Retry-After; терминал освобождает место', async () => {
    await fake.close();
    await start({ maxOpenRequests: 2, backlogRetryAfterSec: 17 });
    const a = await create();
    await create();
    const err = await failure(create());
    expect(err).toMatchObject({
      httpStatus: 429,
      code: 'client_backlog_full',
      retryAfterSec: 17,
      transient: true,
    });
    expect(fake.calls('create').at(-1)!.status).toBe(429);
    await client.cancelRequest(a.requestId);
    expect((await create()).state).toBe('uploading');
    // Потолок снимается и меняется на лету.
    fake.setMaxOpenRequests(null);
    expect((await create()).state).toBe('uploading');
    fake.setMaxOpenRequests(0, 5);
    expect(await failure(create())).toMatchObject({
      code: 'client_backlog_full',
      retryAfterSec: 5,
    });
  });

  it('внедрённый 429 client_backlog_full с Retry-After на POST', async () => {
    fake.inject({ op: 'create', status: 429, code: 'client_backlog_full', retryAfter: 120 });
    const err = await failure(create());
    expect(err).toMatchObject({ httpStatus: 429, retryAfterSec: 120 });
    // Следующий вызов проходит: внедрение было одноразовым.
    expect((await create()).state).toBe('uploading');
  });

  it('document_ocr_disabled при enabled: false; capabilities всё равно 200', async () => {
    fake.setCapabilities({ enabled: false });
    expect((await client.getCapabilities()).capabilities.enabled).toBe(false);
    expect(await failure(create())).toMatchObject({
      httpStatus: 404,
      code: 'document_ocr_disabled',
    });
  });

  it('401 при чужом токене, 403 project_forbidden, 404 на незнакомый путь', async () => {
    const wrong = createRdClient({ baseUrl: fake.origin, token: 'rdext_WRONG' });
    expect(await failure(wrong.getCapabilities())).toMatchObject({ code: 'invalid_principal' });
    const foreign = buildRdOcrRequestBody({
      externalRequestId: 'k:foreign:f0',
      externalProjectId: 'someone-else',
      projectName: 'X',
      file: { name: 'a.pdf', displayName: 'a', mime: 'application/pdf', size: 5, sha256: null },
    });
    expect(await failure(client.createRequest(foreign))).toMatchObject({
      code: 'project_forbidden',
    });
    const res = await fetch(`${fake.origin}/api/document-ocr/v1/nothing`, {
      headers: { Authorization: `Bearer ${fake.token}` },
    });
    expect(res.status).toBe(404);
  });

  it('X-Request-ID клиента возвращается, иначе RD выдаёт свой', async () => {
    const withId = await fetch(`${fake.origin}/api/document-ocr/v1/capabilities`, {
      headers: { Authorization: `Bearer ${fake.token}`, 'X-Request-ID': 'client-att-0042' },
    });
    expect(withId.headers.get('x-request-id')).toBe('client-att-0042');
    const without = await fetch(`${fake.origin}/api/document-ocr/v1/capabilities`, {
      headers: { Authorization: `Bearer ${fake.token}` },
    });
    expect(without.headers.get('x-request-id')).toMatch(/^fake-\d+$/);
  });
});

describe('FakeRd v1: загрузка и complete', () => {
  it('expired: загрузка не подтверждена вовремя — терминал с upload_expired, результата нет', async () => {
    const request = await create();
    fake.expireRequest(request.requestId);
    expect((await client.getStatus(request.requestId)).status).toMatchObject({
      state: 'expired',
      terminal: true,
      resultAvailable: false,
      error: { code: 'upload_expired' },
    });
    expect((await failure(client.getResult(request.requestId))).code).toBe('result_unavailable');
    // Повтор того же тела: тот же запрос, ссылки нет — перепоставить нужно под `:r2`.
    expect(fake.lastRequest()!.state).toBe('expired');
  });

  it('протухшая ссылка — 403 ExpiredToken; свежая из повторного POST работает', async () => {
    const request = await create();
    fake.expireLinks(request.requestId);
    expect(await failure(client.uploadFile(request.upload!, PDF))).toMatchObject({
      httpStatus: 403,
      code: 'ExpiredToken',
    });
    const fresh = (await client.createRequest(fake.request(request.requestId)!.rawBody)).request;
    await client.uploadFile(fresh.upload!, PDF);
    expect(fake.uploaded(request.requestId)).toBeDefined();
  });

  it('complete: upload_missing, upload_empty, size_mismatch, file_too_large', async () => {
    const request = await create();
    expect(await failure(client.completeRequest(request.requestId))).toMatchObject({
      httpStatus: 409,
      code: 'upload_missing',
    });
    await client.uploadFile(request.upload!, Buffer.alloc(0));
    expect(await failure(client.completeRequest(request.requestId))).toMatchObject({
      httpStatus: 422,
      code: 'upload_empty',
    });
    await client.uploadFile(request.upload!, Buffer.concat([PDF, PDF]));
    expect(await failure(client.completeRequest(request.requestId))).toMatchObject({
      httpStatus: 422,
      code: 'size_mismatch',
    });
    fake.setCapabilities({ max_file_bytes: 5 });
    expect(await failure(client.completeRequest(request.requestId))).toMatchObject({
      httpStatus: 413,
      code: 'file_too_large',
    });
    // После отказов запрос остаётся uploading.
    expect(await state(request.requestId)).toBe('uploading');
  });

  it('по умолчанию содержимое байтов не проверяется; strictContent включает content_mismatch и unsupported_content', async () => {
    // Выключено: JPEG-тип с «PDF»-байтами проходит.
    const lax = await create({ mime: 'image/jpeg', bytes: PDF });
    await client.uploadFile(lax.upload!, PDF);
    expect((await client.completeRequest(lax.requestId)).status!.state).toBe('uploaded');

    await fake.close();
    await start({ strictContent: true });
    const mismatch = await create({ mime: 'image/jpeg', bytes: PDF });
    await client.uploadFile(mismatch.upload!, PDF);
    expect(await failure(client.completeRequest(mismatch.requestId))).toMatchObject({
      httpStatus: 422,
      code: 'content_mismatch',
    });
    const unknown = Buffer.from('просто текст, не PDF и не картинка');
    const bad = await create({ bytes: unknown });
    await client.uploadFile(bad.upload!, unknown);
    expect(await failure(client.completeRequest(bad.requestId))).toMatchObject({
      code: 'unsupported_content',
    });
    const good = await create({ mime: 'image/jpeg', bytes: JPEG });
    await client.uploadFile(good.upload!, JPEG);
    expect((await client.completeRequest(good.requestId)).status!.state).toBe('uploaded');
  });
});

describe('FakeRd v1: результат', () => {
  it('result_not_ready, пока запрос не терминален; result_unavailable после отказа приёма', async () => {
    const id = await submit();
    for (let i = 0; i < 6; i++) {
      expect((await failure(client.getResult(id))).code).toBe('result_not_ready');
      fake.advance(id);
    }
    expect((await client.getResult(id)).etagVerified).toBe(true);

    // Отказ приёма: failed до запуска.
    const bad = await submit();
    fake.fail(bad, 'pdf_encrypted');
    const err = await failure(client.getResult(bad));
    expect(err).toMatchObject({ httpStatus: 409, code: 'result_unavailable' });
  });

  it('setResultMode переопределяет ответ /result', async () => {
    const id = await submit();
    fake.advanceUntilTerminal(id);
    fake.setResultMode(id, 'unavailable');
    expect((await failure(client.getResult(id))).code).toBe('result_unavailable');
    fake.setResultMode(id, 'not_ready');
    expect((await failure(client.getResult(id))).code).toBe('result_not_ready');
    fake.setResultMode(id, 'ok');
    expect((await client.getResult(id)).raw).toContain('rdweb.document_ocr.result.v1');
  });

  it('ETag: sha256 тела; режимы corrupt / missing / foreign', async () => {
    const id = await submit();
    fake.advanceUntilTerminal(id);
    const ok = await client.getResult(id);
    expect(ok).toMatchObject({ etagVerified: true });
    expect(ok.etag).toBe(sha(Buffer.from(ok.raw, 'utf8')));
    fake.setEtagMode('missing');
    expect(await client.getResult(id)).toMatchObject({ etag: null, etagVerified: false });
    fake.setEtagMode('foreign');
    expect((await client.getResult(id)).etagVerified).toBe(false);
    fake.setEtagMode('corrupt');
    expect((await failure(client.getResult(id))).code).toBe('etag_mismatch');
  });

  it('publishResult форсирует result_available независимо от состояния', async () => {
    const id = await submit();
    fake.publishResult(id);
    expect((await client.getStatus(id)).status.resultAvailable).toBe(true);
    expect((await client.getResult(id)).raw).toContain('pages');
    // Смена состояния форсированную публикацию не снимает.
    fake.setState(id, 'running');
    expect((await client.getStatus(id)).status.resultAvailable).toBe(true);
  });

  it('result_available — ровно в completed и completed_with_issues (без форсирования)', async () => {
    const id = await submit();
    for (const s of FAKE_RD_ALL_STATES) {
      fake.setState(id, s);
      const available = (await client.getStatus(id)).status.resultAvailable;
      expect(available, s).toBe(s === 'completed' || s === 'completed_with_issues');
    }
  });

  it('setStatusExtra: незнакомое поле доходит до raw статуса', async () => {
    const id = await submit();
    fake.setStatusExtra(id, { x_future_status: { a: [1, 2] } });
    const { status } = await client.getStatus(id);
    expect((status.raw as Record<string, unknown>).x_future_status).toEqual({ a: [1, 2] });
  });
});

describe('FakeRd v1: журнал и внедрение отказов', () => {
  it('журнал не хранит значение токена, у PUT нет Authorization, у остальных вызовов есть', async () => {
    const id = await submit();
    fake.advanceUntilTerminal(id);
    await client.getStatus(id);
    await client.getResult(id);
    for (const e of fake.log) {
      expect(e.hasAuthorization, e.op).toBe(e.op !== 'upload');
      expect(JSON.stringify(e)).not.toContain(fake.token);
    }
    expect(fake.count('upload')).toBe(1);
    expect(fake.calls('create')[0]!.bodyText).toContain('"external_project_id":"matcheck"');
  });

  it('внедрение со skip не заслоняет следующие внедрения той же операции', async () => {
    const id = await submit();
    fake.inject({ op: 'status', skip: 1, status: 418, code: 'a_code' });
    fake.inject({ op: 'status', status: 409, code: 'b_code' });
    expect(await failure(client.getStatus(id))).toMatchObject({ code: 'b_code' });
    expect(await failure(client.getStatus(id))).toMatchObject({ code: 'a_code' });
    expect(await state(id)).toBe('uploaded');
  });

  it('env(), config() направлены на стенд и называют токен RD_OCR_TOKEN', () => {
    const env = fake.env();
    expect(Object.keys(env).sort()).toEqual(
      ['RD_BASE_URL', 'RD_EXTERNAL_PROJECT_ID', 'RD_OCR_TOKEN', 'RD_PROJECT_NAME'].sort(),
    );
    expect(env.RD_BASE_URL).toBe(fake.origin);
    expect(fake.config()).toMatchObject({ configured: true, baseUrl: fake.origin });
    expect(fake.config().token).toBe(fake.token);
  });
});
