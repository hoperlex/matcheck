/**
 * Прогоны RD (Б3), часть 3 — ход заявки (опрос по сроку, захват опроса), результат,
 * терминальные исходы, отмена отправленного прогона. Настоящий PostgreSQL +
 * подставной RD (`helpers/fake-rd.ts`) + подмена S3, через `app.inject`.
 *
 * Запуск: нужен `TEST_DATABASE_URL` (база `matcheck_rdweb`); без него набор пропускается.
 */
import { vi } from 'vitest';
import type * as RdClientModule from '../../src/domain/rd/client.js';

const hold = vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  return {
    fake: null as { config(): unknown } | null,
    objects: new Map<string, Buffer>(),
    s3Fail: new Set<string>(),
    clientTimeouts: undefined as { jsonMs?: number; resultMs?: number } | undefined,
  };
});

vi.mock('../../src/domain/storage/s3.signer.js', () => ({
  getObject: async (key: string) => {
    if (hold.s3Fail.has(key)) throw new Error(`S3 GET ${key} failed: HTTP 503 SlowDown`);
    const b = hold.objects.get(key);
    if (!b) throw new Error(`S3 GET ${key} failed: HTTP 404`);
    return b;
  },
}));
vi.mock('../../src/domain/rd/config.js', async (importOriginal) => {
  const { fakeRdConfigMock } = await import('../helpers/fake-rd-config.js');
  return fakeRdConfigMock(hold, importOriginal);
});
vi.mock('../../src/domain/rd/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof RdClientModule>();
  return {
    ...actual,
    createRdClient: (cfg: never, opts: object = {}) =>
      actual.createRdClient(cfg, {
        sleep: async () => undefined,
        ...(hold.clientTimeouts ? { timeouts: hold.clientTimeouts } : {}),
        ...opts,
      }),
  };
});

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RD_POLL_WORST_CASE_MS } from '../../src/domain/rd/client.js';
import { sha256, RdHarness } from './rd-extraction.harness.js';

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;

suite('прогоны RD: ход заявки, результат, отмена (реальный PostgreSQL)', () => {
  const h = new RdHarness(hold);

  beforeAll(() => h.init());
  afterAll(() => h.destroy());
  beforeEach(() => h.reset());

  /** Отправленный прогон: заявка у RD в `uploaded`, опрос подошёл. */
  async function submitted(): Promise<{ docId: string; runId: string; rdId: string }> {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    const sent = await h.mustSend(run.id);
    return { docId, runId: run.id, rdId: sent.rdRequestId as string };
  }

  /** Заявка у RD дошла до `completed` с опубликованным результатом. */
  function complete(rdId: string): void {
    h.rd.advance(rdId, 10);
    expect(h.rd.request(rdId)!.state).toBe('completed');
  }

  // ─── Опрос по сроку ───────────────────────────────────────────────────────

  it('два опроса подряд — один запрос статуса в RD; параллельные — тоже один', async () => {
    const { runId } = await submitted();
    expect((await h.getRun(runId)).statusCode).toBe(200);
    expect((await h.getRun(runId)).statusCode).toBe(200);
    expect(h.rd.count('status')).toBe(1);

    await h.makePollDue(runId);
    const parallel = await Promise.all([h.getRun(runId), h.getRun(runId), h.getRun(runId)]);
    expect(parallel.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect(h.rd.count('status')).toBe(2);
  });

  it('захват опроса сдвигает срок на RD_POLL_WORST_CASE_MS + 10 с, после ответа — на poll_after_sec', async () => {
    const { runId } = await submitted();
    h.rd.inject({ op: 'status', delayMs: 500 });
    const pending = h.getRun(runId);
    await vi.waitFor(() => expect(h.rd.count('status')).toBe(1));
    const claimed = Date.parse((await h.row(runId))!.next_poll_at!) - Date.now();
    // Захват не истекает раньше самого опроса: срок вызова + 10 с запаса.
    expect(claimed).toBeGreaterThan(RD_POLL_WORST_CASE_MS);
    expect(claimed).toBeLessThanOrEqual(RD_POLL_WORST_CASE_MS + 10_000);
    await pending;
    // Ответ RD (`poll_after_sec` 10 с до запуска) заменил срок захвата.
    const after = Date.parse((await h.row(runId))!.next_poll_at!) - Date.now();
    expect(after).toBeLessThanOrEqual(10_000);
    expect(after).toBeGreaterThan(5_000);
  });

  it('lastStatus — сырое тело статуса RD, незнакомое поле доходит до ответа; ход меняется по срокам', async () => {
    const { runId, rdId } = await submitted();
    h.rd.setStatusExtra(rdId, { x_future_status: { note: 'не из контракта', n: [1, 2] } });
    h.rd.advance(rdId, 1); // uploaded → rendering

    const res = await h.getRun(runId);
    const dto = res.json();
    expect(dto.phase).toBe('submitted');
    expect(dto.rdState).toBe('rendering');
    // snake_case как у RD, без нашей переупаковки.
    expect(dto.lastStatus).toMatchObject({
      state: 'rendering',
      terminal: false,
      result_available: false,
      poll_after_sec: 10,
    });
    expect(dto.lastStatus.x_future_status).toEqual({ note: 'не из контракта', n: [1, 2] });
    expect(dto.lastStatus.execution).toBeDefined();
    expect(dto.lastXRequestId).toMatch(/^fake-/);
    expect(dto.errorCode).toBeNull();

    h.rd.advance(rdId, 3); // → launching … running
    h.rd.setRunKind(rdId, 'extract');
    h.rd.setWaitingReason(rdId, 'inflight_limit');
    await h.makePollDue(runId);
    const next = (await h.getRun(runId)).json();
    expect(next.rdState).toBe('running');
    expect(next.lastStatus.progress.run_kind).toBe('extract');
    expect(next.lastStatus.waiting_reason).toBe('inflight_limit');
    expect(next.lastStatus.deadline_at).toBeTruthy();
    expect(next.lastStatus.poll_after_sec).toBe(20);
  });

  // ─── Результат ────────────────────────────────────────────────────────────

  it('результат: один UPDATE finished, ответ опроса без результата, GET /result — как пришло, ETag = sha256', async () => {
    const { runId, rdId } = await submitted();
    h.rd.setResultFixture('full', rdId);
    complete(rdId);

    const poll = await h.getRun(runId);
    const dto = poll.json();
    expect(dto.phase).toBe('finished');
    expect(dto.rdState).toBe('completed');
    expect(dto.hasResult).toBe(true);
    expect(dto.finishedAt).toBeTruthy();
    expect(dto.errorCode).toBeNull();
    // Ответ опроса — без тела результата.
    expect(poll.body).not.toContain('x_future_field');
    expect(dto).not.toHaveProperty('resultRaw');

    const res = await h.result(runId);
    expect(res.statusCode).toBe(200);
    const { resultRaw, resultEtag } = res.json();
    expect(typeof resultRaw).toBe('string');
    expect(resultEtag).toBe(sha256(resultRaw));
    // Незнакомые поля фикстуры и кириллица доходят целиком, без пересборки.
    const parsed = JSON.parse(resultRaw);
    expect(parsed.x_future_field).toEqual({ note: 'не из контракта', values: [1, 2, 3] });
    expect(parsed.pages.items).toHaveLength(2);
    expect(parsed.title).toContain('Универсальный передаточный документ');
    expect(resultRaw.endsWith('\n')).toBe(true); // форматирование RD сохранено

    // Завершённый прогон в RD больше не ходит и не перезаписывается.
    const calls = h.rd.log.length;
    await h.makePollDue(runId);
    expect((await h.getRun(runId)).json().phase).toBe('finished');
    expect(h.rd.log.length).toBe(calls);
    expect((await h.row(runId))!.result_raw).toBe(resultRaw);
  });

  it('результат: RD не прислал ETag — результат сохраняется, result_etag = null', async () => {
    const { runId, rdId } = await submitted();
    h.rd.setEtagMode('missing');
    complete(rdId);
    expect((await h.getRun(runId)).json().phase).toBe('finished');
    const row = (await h.row(runId))!;
    expect(row.result_raw).not.toBeNull();
    expect(row.result_etag).toBeNull();
    expect((await h.result(runId)).json().resultEtag).toBeNull();
  });

  it('GET /result упал (ETag не совпал) — ничего не сохранено, следующий опрос забирает', async () => {
    const { runId, rdId } = await submitted();
    h.rd.setEtagMode('corrupt');
    complete(rdId);

    const first = (await h.getRun(runId)).json();
    expect(first.phase).toBe('submitted');
    expect(first.hasResult).toBe(false);
    expect(first.rdState).toBe('completed'); // статус сохранён
    expect(first.errorMessage).toMatch(/ETag/);
    const row = (await h.row(runId))!;
    expect(row.result_raw).toBeNull();
    expect(row.result_fetch_attempts).toBe(1);
    expect((await h.result(runId)).statusCode).toBe(404);

    h.rd.setEtagMode('ok');
    await h.makePollDue(runId);
    const second = (await h.getRun(runId)).json();
    expect(second.phase).toBe('finished');
    expect(second.hasResult).toBe(true);
    expect(second.errorMessage).toBeNull();
    expect((await h.result(runId)).statusCode).toBe(200);
    expect(h.rd.count('result')).toBe(2);
  });

  it('пять неудач подряд при заборе результата — finished с result_fetch_failed', async () => {
    const { runId, rdId } = await submitted();
    h.rd.setEtagMode('corrupt');
    complete(rdId);
    for (let i = 1; i <= 4; i += 1) {
      await h.makePollDue(runId);
      expect((await h.getRun(runId)).json().phase).toBe('submitted');
      expect((await h.row(runId))!.result_fetch_attempts).toBe(i);
    }
    await h.makePollDue(runId);
    const last = (await h.getRun(runId)).json();
    expect(last.phase).toBe('finished');
    expect(last.errorCode).toBe('result_fetch_failed');
    expect(last.hasResult).toBe(false);
    const row = (await h.row(runId))!;
    expect(row.result_fetch_attempts).toBe(5);
    expect(row.result_raw).toBeNull();
    expect(h.rd.count('result')).toBe(5);
  });

  it('409 result_not_ready, пока заявка ещё идёт, — не сбой: опрос продолжается, счётчик попыток не растёт', async () => {
    const { runId, rdId } = await submitted();
    h.rd.setState(rdId, 'running');
    h.rd.publishResult(rdId); // флаг result_available уже есть, а сам результат ещё собирается
    h.rd.inject({ op: 'result', status: 409, code: 'result_not_ready' });
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('submitted');
    expect(dto.errorCode).toBeNull();
    expect((await h.row(runId))!.result_fetch_attempts).toBe(0);
    await h.makePollDue(runId);
    expect((await h.getRun(runId)).json().phase).toBe('finished');
  });

  it('completed без result_available: результат всё равно забирается одним вызовом (разрыв флага у RD)', async () => {
    const { runId, rdId } = await submitted();
    complete(rdId);
    h.rd.setStatusExtra(rdId, { result_available: false });
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.hasResult).toBe(true);
    expect(dto.errorCode).toBeNull();
    expect(h.rd.count('result')).toBe(1);
  });

  it('completed без флага и 409 result_not_ready: попытки растут, после 5 — finished result_unavailable', async () => {
    const { runId, rdId } = await submitted();
    complete(rdId);
    h.rd.setStatusExtra(rdId, { result_available: false });
    h.rd.inject({ op: 'result', status: 409, code: 'result_not_ready', times: 20 });
    for (let i = 1; i <= 4; i += 1) {
      await h.makePollDue(runId);
      const dto = (await h.getRun(runId)).json();
      expect(dto.phase).toBe('submitted');
      expect((await h.row(runId))!.result_fetch_attempts).toBe(i);
    }
    await h.makePollDue(runId);
    const last = (await h.getRun(runId)).json();
    expect(last.phase).toBe('finished');
    expect(last.errorCode).toBe('result_unavailable');
    expect(last.hasResult).toBe(false);
    expect(h.rd.count('result')).toBe(5);
  });

  it('completed без флага и 409 result_unavailable — сразу finished', async () => {
    const { runId, rdId } = await submitted();
    h.rd.setResultMode(rdId, 'unavailable');
    complete(rdId);
    h.rd.setStatusExtra(rdId, { result_available: false });
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.errorCode).toBe('result_unavailable');
    expect(h.rd.count('result')).toBe(1);
  });

  it('410 result_missing — терминал без повторов; 409 result_unavailable — тоже', async () => {
    const a = await submitted();
    h.rd.setResultMode(a.rdId, 'missing');
    complete(a.rdId);
    const gone = (await h.getRun(a.runId)).json();
    expect(gone.phase).toBe('finished');
    expect(gone.errorCode).toBe('result_missing');
    expect(gone.hasResult).toBe(false);
    const calls = h.rd.log.length;
    await h.makePollDue(a.runId);
    await h.getRun(a.runId);
    expect(h.rd.log.length).toBe(calls); // повторов нет

    const b = await submitted();
    h.rd.setResultMode(b.rdId, 'unavailable');
    complete(b.rdId);
    const none = (await h.getRun(b.runId)).json();
    expect(none.phase).toBe('finished');
    expect(none.errorCode).toBe('result_unavailable');
  });

  it('результат у canceled с result_available: true сохраняется (отмена после публикации не отменяет результат)', async () => {
    const { runId, rdId } = await submitted();
    h.rd.publishResult(rdId);
    h.rd.setState(rdId, 'canceled');
    h.rd.publishResult(rdId); // setState('canceled') публикацию не сбрасывает; явно для ясности

    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.rdState).toBe('canceled');
    expect(dto.hasResult).toBe(true);
    expect(dto.errorCode).toBeNull();
    expect((await h.result(runId)).statusCode).toBe(200);
  });

  it('результат не в UTF-8 — нетранзиентный bad_response: finished сразу, без повторов', async () => {
    const { runId, rdId } = await submitted();
    h.rd.setResultFixture({ bytes: Buffer.from([0xff, 0xfe, 0xfa, 0x80]) }, rdId);
    complete(rdId);
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.errorCode).toBe('bad_response');
    expect(dto.hasResult).toBe(false);
    expect(h.rd.count('result')).toBe(1);
  });

  it('401 при заборе результата — пауза 60 с, попытки не растут, прогон остаётся', async () => {
    const { runId, rdId } = await submitted();
    complete(rdId);
    h.rd.inject({ op: 'result', status: 401, code: 'invalid_principal' });
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('submitted');
    expect(dto.errorCode).toBe('rd_access_denied');
    const row = (await h.row(runId))!;
    expect(row.result_fetch_attempts).toBe(0);
    expect(Date.parse(row.next_poll_at!) - Date.now()).toBeGreaterThan(50_000);
    expect(dto.rdState).toBe('completed'); // статус всё равно сохранён
  });

  it('last_status: текст error.message чистится от ссылок, подписей и токенов; остальное тело — как пришло', async () => {
    const { runId, rdId } = await submitted();
    const leak =
      `ссылка http://127.0.0.1:1/upload/dex_abc/0?${['X-Amz', 'Signature'].join('-')}=MARKERSIG1&a=b ` +
      `и токен rdext_${'MARKER'}_TOKEN_x, Authorization: Bearer ${'MARKER'}BEARER`;
    h.rd.fail(rdId, 'recognition_failed', leak);
    h.rd.setStatusExtra(rdId, { x_future: { keep: 'как есть' } });

    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    const text = JSON.stringify(dto.lastStatus);
    for (const marker of [
      'MARKERSIG1',
      'MARKER_TOKEN',
      'MARKERBEARER',
      'X-Amz-Signature',
      '127.0.0.1:1',
    ]) {
      expect(text, marker).not.toContain(marker);
    }
    expect(dto.lastStatus.error.message).toMatch(/\[(ссылка|подпись|токен|скрыто)\]/);
    expect(dto.lastStatus.error.code).toBe('recognition_failed');
    expect(dto.lastStatus.x_future).toEqual({ keep: 'как есть' }); // остальное тело нетронуто
    expect(JSON.stringify((await h.row(runId))!.last_status)).not.toContain('MARKERSIG1');
  });

  it('GET /result: у прогона без результата и у чужого id — 404', async () => {
    const { runId } = await submitted();
    expect((await h.result(runId)).statusCode).toBe(404);
    expect((await h.result('00000000-0000-4000-8000-0000000000bb')).statusCode).toBe(404);
  });

  // ─── Терминалы без результата ─────────────────────────────────────────────

  it('failed: finished с error.code и текстом из статуса RD', async () => {
    const { runId, rdId } = await submitted();
    h.rd.fail(rdId, 'recognition_failed', 'модель не ответила');
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.rdState).toBe('failed');
    expect(dto.errorCode).toBe('recognition_failed');
    expect(dto.errorMessage).toBe('модель не ответила');
    expect(dto.hasResult).toBe(false);
    expect(dto.lastStatus.error.code).toBe('recognition_failed');
  });

  it('expired и отмена не нами — finished с кодом; terminal не перезаписывается следующим опросом', async () => {
    const a = await submitted();
    h.rd.setState(a.rdId, 'expired');
    expect((await h.getRun(a.runId)).json().errorCode).toBe('upload_expired');

    const b = await submitted();
    h.rd.setState(b.rdId, 'canceled');
    const dto = (await h.getRun(b.runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.errorCode).toBe('job_canceled');
  });

  it('running после записанного canceled не перезаписывает терминал', async () => {
    const { runId, rdId } = await submitted();
    h.rd.setState(rdId, 'running');
    await h.makePollDue(runId);
    // Медленный ответ «running»; пока он в пути, другой опрос закрыл прогон как canceled.
    h.rd.inject({ op: 'status', delayMs: 500 });
    const slow = h.getRun(runId);
    await vi.waitFor(() => expect(h.rd.count('status')).toBe(1));
    await h.sql`UPDATE rd_extraction_requests
      SET phase = 'finished', rd_state = 'canceled', finished_at = now(), next_poll_at = NULL,
          last_status = '{"state":"canceled","terminal":true}'::jsonb
      WHERE id = ${runId}`;

    const dto = (await slow).json();
    expect(dto.phase).toBe('finished');
    expect(dto.rdState).toBe('canceled');
    const row = (await h.row(runId))!;
    expect(row.phase).toBe('finished');
    expect(row.rd_state).toBe('canceled');
    expect(row.last_status).toEqual({ state: 'canceled', terminal: true });
  });

  // ─── Отказы при опросе ────────────────────────────────────────────────────

  it('401 при опросе — пауза 60 с, ошибка в строке; наш ответ 200, прогон остаётся', async () => {
    const { runId } = await submitted();
    h.rd.inject({ op: 'status', status: 401, code: 'invalid_principal' });
    const res = await h.getRun(runId);
    expect(res.statusCode).toBe(200);
    const dto = res.json();
    expect(dto.phase).toBe('submitted');
    expect(dto.errorCode).toBe('rd_access_denied');
    expect(dto.errorMessage).toMatch(/доступ/i);
    const pause = Date.parse((await h.row(runId))!.next_poll_at!) - Date.now();
    expect(pause).toBeGreaterThan(50_000);
    expect(pause).toBeLessThanOrEqual(61_000);
    // Через минуту без доступа повторяем (срок не подошёл — RD не трогаем).
    const calls = h.rd.count('status');
    await h.getRun(runId);
    expect(h.rd.count('status')).toBe(calls);
  });

  it('отмена после отказа по доступу: RD всё же пробуем; отказал и теперь — закрытие abandoned_local, документ свободен', async () => {
    const { docId, runId } = await submitted();
    h.rd.inject({ op: 'status', status: 403, code: 'scope_forbidden' });
    await h.getRun(runId);
    expect((await h.row(runId))!.error_code).toBe('rd_access_denied');

    h.rd.inject({ op: 'cancel', status: 403, code: 'scope_forbidden' });
    const res = await h.cancel(runId);
    expect(res.statusCode).toBe(200);
    const dto = res.json();
    expect(dto.phase).toBe('finished');
    expect(dto.errorCode).toBe('abandoned_local');
    expect(h.rd.count('cancel')).toBe(1); // попытка была
    expect((await h.cancel(runId)).statusCode).toBe(409);
    expect((await h.draft(docId)).statusCode).toBe(201);
  });

  it('отмена после отказа по доступу, а RD уже ответил (доступ вернули) — обычная отмена, прогон жив', async () => {
    const { runId } = await submitted();
    h.rd.inject({ op: 'status', status: 401, code: 'invalid_principal' });
    await h.getRun(runId);
    expect((await h.row(runId))!.error_code).toBe('rd_access_denied');

    const dto = (await h.cancel(runId)).json();
    expect(dto.phase).toBe('submitted');
    expect(dto.cancelRequestedAt).toBeTruthy();
    expect(dto.errorCode).toBeNull();
    expect(h.rd.count('cancel')).toBe(1);
  });

  it('отмена после отказа по доступу, RD не отвечает (5xx) — закрытие abandoned_local после короткой попытки', async () => {
    const { runId } = await submitted();
    h.rd.inject({ op: 'status', status: 403, code: 'scope_forbidden' });
    await h.getRun(runId);
    h.rd.inject({ op: 'cancel', status: 500, times: 5 });
    const dto = (await h.cancel(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.errorCode).toBe('abandoned_local');
  });

  it('404 request_not_found на статусе — finished с кодом', async () => {
    const { runId } = await submitted();
    h.rd.inject({ op: 'status', status: 404, code: 'request_not_found' });
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.errorCode).toBe('request_not_found');
  });

  it('404 не request_not_found на статусе (прокси, выкат RD) — прогон остаётся, ошибка в строке, повтор позже', async () => {
    const { runId } = await submitted();
    h.rd.inject({ op: 'status', status: 404, envelope: 'html', message: 'Not Found' });
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('submitted');
    expect(dto.errorCode).toBe('http_404');
    expect(Date.parse((await h.row(runId))!.next_poll_at!) - Date.now()).toBeGreaterThan(50_000);

    h.rd.inject({ op: 'status', status: 404, code: 'document_extraction_disabled' });
    await h.makePollDue(runId);
    const disabled = (await h.getRun(runId)).json();
    expect(disabled.phase).toBe('submitted');
    expect(disabled.errorCode).toBe('document_extraction_disabled');
  });

  it('404 не request_not_found на результате — прогон не закрывается, попытка считается', async () => {
    const { runId, rdId } = await submitted();
    complete(rdId);
    h.rd.inject({ op: 'result', status: 404, envelope: 'html', message: 'Not Found' });
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('submitted');
    expect(dto.errorCode).toBe('http_404');
    expect((await h.row(runId))!.result_fetch_attempts).toBe(1);

    h.rd.inject({ op: 'result', status: 404, code: 'request_not_found' });
    await h.makePollDue(runId);
    expect((await h.getRun(runId)).json().errorCode).toBe('request_not_found');
  });

  it('нулевой символ в статусе RD вырезается, опрос не ломается; буквальный текст «\\u0000» остаётся как есть', async () => {
    const { runId, rdId } = await submitted();
    h.rd.setStatusExtra(rdId, {
      note: 'a\\u0000b', // обратная косая и текст u0000 — не нулевой символ
      nul: 'x\u0000y', // настоящий нулевой символ
      'k\u0000ey': 1,
    });
    h.rd.advance(rdId, 1);
    const dto = (await h.getRun(runId)).json();
    expect(dto.errorCode).toBeNull(); // не poll_internal_error
    expect(dto.rdState).toBe('rendering');
    expect(dto.lastStatus.note).toBe('a\\u0000b');
    expect(dto.lastStatus.nul).toBe('xy');
    expect(dto.lastStatus.key).toBe(1);
  });

  it('результат с нулевым символом сохранить нельзя — finished bad_response без повторов', async () => {
    const { runId, rdId } = await submitted();
    h.rd.setResultFixture({ text: '{"a":"x\u0000y"}' }, rdId);
    complete(rdId);
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.errorCode).toBe('bad_response');
    expect(dto.hasResult).toBe(false);
    expect(h.rd.count('result')).toBe(1);
  });

  it('ответ статуса не разобрать — finished с bad_response без повторов', async () => {
    const { runId } = await submitted();
    h.rd.inject({
      op: 'status',
      status: 200,
      body: '{"unexpected": true}',
      contentType: 'application/json',
    });
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.errorCode).toBe('bad_response');
  });

  it('временный сбой RD при опросе — прогон остаётся, ошибка в строке, повтор позже', async () => {
    const { runId, rdId } = await submitted();
    h.rd.inject({ op: 'status', status: 503, code: 'unavailable', times: 5 });
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('submitted');
    expect(dto.errorCode).toBe('unavailable');
    const backoff = Date.parse((await h.row(runId))!.next_poll_at!) - Date.now();
    expect(backoff).toBeGreaterThan(20_000);

    // RD ожил — первый же удачный опрос снимает ошибку.
    h.rd.clearFailures();
    h.rd.advance(rdId, 1);
    await h.makePollDue(runId);
    const ok = (await h.getRun(runId)).json();
    expect(ok.errorCode).toBeNull();
    expect(ok.errorMessage).toBeNull();
    expect(ok.rdState).toBe('rendering');
  });

  it('RD не настроен — опрос не ходит, чтение прогона работает, отмена закрывает прогон локально', async () => {
    const { runId } = await submitted();
    const calls = h.rd.log.length;
    hold.fake = null; // getRdConfig() → «RD не настроен»
    await h.makePollDue(runId);

    const res = await h.getRun(runId);
    expect(res.statusCode).toBe(200);
    expect(res.json().phase).toBe('submitted');
    expect(res.json().rdHost).toBeNull();
    expect(h.rd.log.length).toBe(calls);

    const dto = (await h.cancel(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.errorCode).toBe('abandoned_local');
    expect(h.rd.log.length).toBe(calls);
  });

  // ─── Отмена отправленного ─────────────────────────────────────────────────

  it('отмена отправленного: cancel в RD + cancel_requested_at; состояние ведёт опрос (canceled)', async () => {
    const { runId, rdId } = await submitted();
    const res = await h.cancel(runId);
    expect(res.statusCode).toBe(200);
    const dto = res.json();
    expect(dto.phase).toBe('submitted');
    expect(dto.cancelRequestedAt).toBeTruthy();
    expect(h.rd.count('cancel')).toBe(1);
    expect(h.rd.calls('cancel')[0]!.path).toMatch(new RegExp(`/requests/${rdId}/cancel$`));

    const done = (await h.getRun(runId)).json(); // срок опроса — сразу
    expect(done.phase).toBe('finished');
    expect(done.rdState).toBe('canceled');
    expect(done.errorCode).toBeNull(); // отмена наша — не ошибка
    expect(done.hasResult).toBe(false);
  });

  it('отмена после запуска — флагом: пока running, прогон идёт; потом canceled', async () => {
    const { runId, rdId } = await submitted();
    h.rd.setState(rdId, 'running');
    await h.cancel(runId);
    await h.makePollDue(runId);
    expect((await h.getRun(runId)).json().rdState).toBe('running');
    h.rd.advance(rdId, 1);
    await h.makePollDue(runId);
    const done = (await h.getRun(runId)).json();
    expect(done.phase).toBe('finished');
    expect(done.rdState).toBe('canceled');
  });

  it('отмена: RD не принял вызов (5xx) — 409 rd_cancel_failed, отметки отмены нет', async () => {
    const { runId } = await submitted();
    h.rd.inject({ op: 'cancel', status: 500, times: 5 });
    const res = await h.cancel(runId);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('rd_cancel_failed');
    const row = (await h.row(runId))!;
    expect(row.phase).toBe('submitted');
    expect(row.cancel_requested_at).toBeNull();
  });

  it('RD не принимает отмену (5xx) и срок RD вышел (> 2 ч 30 мин) — abandoned_local; моложе — 409 rd_cancel_failed', async () => {
    const { docId, runId } = await submitted();
    await h.sql`UPDATE rd_extraction_requests SET submitted_at = now() - interval '149 minutes'
      WHERE id = ${runId}`;
    h.rd.inject({ op: 'cancel', status: 500, times: 20 });
    const young = await h.cancel(runId);
    expect(young.statusCode).toBe(409);
    expect(young.json().error).toBe('rd_cancel_failed');
    expect((await h.row(runId))!.phase).toBe('submitted');

    await h.sql`UPDATE rd_extraction_requests SET submitted_at = now() - interval '151 minutes'
      WHERE id = ${runId}`;
    // 429 — RD жив и просит подождать: закрытием это не решаем
    h.rd.clearFailures();
    h.rd.inject({ op: 'cancel', status: 429, code: 'rate_limited', retryAfter: 30 });
    expect((await h.cancel(runId)).statusCode).toBe(409);

    h.rd.clearFailures();
    h.rd.inject({ op: 'cancel', status: 500, times: 20 });
    const old = await h.cancel(runId);
    expect(old.statusCode).toBe(200);
    expect(old.json().phase).toBe('finished');
    expect(old.json().errorCode).toBe('abandoned_local');
    expect((await h.draft(docId)).statusCode).toBe(201); // документ свободен
  });

  it('отмена: RD не знает заявки (404 request_not_found) — прогон закрыт', async () => {
    const { runId } = await submitted();
    h.rd.inject({ op: 'cancel', status: 404, code: 'request_not_found' });
    const dto = (await h.cancel(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.errorCode).toBe('request_not_found');
  });

  it('отмена завершённого прогона — 409 run_finished', async () => {
    const { runId, rdId } = await submitted();
    h.rd.fail(rdId, 'recognition_failed');
    await h.getRun(runId);
    const res = await h.cancel(runId);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('run_finished');
  });

  it('ошибки окна: тела 409 не содержат serverVersion и кода «conflict»', async () => {
    const { runId } = await submitted();
    const refused = await h.send(runId);
    expect(refused.statusCode).toBe(409);
    const body = refused.json();
    expect(body.error).not.toBe('conflict');
    expect(body).not.toHaveProperty('serverVersion');
    expect(typeof body.message).toBe('string');
    expect(body.message.length).toBeGreaterThan(5);
  });
});
