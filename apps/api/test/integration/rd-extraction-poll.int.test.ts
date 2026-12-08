/**
 * Прогоны RD OCR v1, часть 3 — ход заявок по файлам (опрос по сроку каждого файла, захват
 * опроса), все 12 состояний RD, результат и частичный результат, терминалы без результата,
 * досылка, закрытие прогона, отмена. Настоящий PostgreSQL + подставной RD v1
 * (`helpers/fake-rd.ts`) + подмена S3, через `app.inject`. Живых вызовов RD и OpenRouter нет.
 *
 * Запуск: нужен `TEST_DATABASE_URL` (база с миграциями до 0168); без него набор пропускается.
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
import {
  RD_JSON_WORST_CASE_MS,
  RD_POLL_WORST_CASE_MS,
  RD_RESULT_WORST_CASE_MS,
} from '../../src/domain/rd/client.js';
import { rdSlot } from '../../src/domain/rd/limiter.js';
import { rdRunTuning } from '../../src/domain/rd/runs-errors.js';
import { sha256, RdHarness } from './rd-extraction.harness.js';

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;

type Ocr = {
  fileIndex: number;
  phase: string;
  rdState: string | null;
  rdRequestId: string | null;
  nextPollAt: string | null;
  nextSendAt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  hasResult: boolean;
  lastStatus: Record<string, unknown> | null;
  cancelRequestedAt: string | null;
};

suite('прогоны RD OCR v1: ход заявок, результат, отмена (реальный PostgreSQL)', () => {
  const h = new RdHarness(hold);
  const tuningSaved = { ...rdRunTuning };

  beforeAll(() => h.init());
  afterAll(() => h.destroy());
  beforeEach(async () => {
    Object.assign(rdRunTuning, tuningSaved);
    await h.reset();
  });

  /** Отправленный прогон из `files` фото: заявки у RD в `uploaded`, опрос подошёл. */
  async function submitted(files = 1): Promise<{ docId: string; runId: string; rdIds: string[] }> {
    const docId = files === 1 ? (await h.seedSingle()).docId : (await h.seedPhotos(files)).docId;
    const run = await h.mustDraft(docId);
    await h.mustSend(run.id);
    const rows = await h.ocrRows(run.id);
    return { docId, runId: run.id, rdIds: rows.map((r) => r.rd_request_id!) };
  }

  /** Шагами `advance` довести заявку RD до состояния `state` (не «прыжком»). */
  function toState(rdId: string, state: string): void {
    for (let i = 0; i < 12 && h.rd.request(rdId)!.state !== state; i += 1) h.rd.advance(rdId, 1);
    expect(h.rd.request(rdId)!.state).toBe(state);
  }

  const ocrOf = (dto: { ocrRequests: Ocr[] }, i = 0): Ocr => dto.ocrRequests[i]!;

  // ─── Опрос по сроку ───────────────────────────────────────────────────────

  it('два опроса подряд — один запрос статуса на файл; параллельные — тоже один', async () => {
    const { runId } = await submitted();
    expect((await h.getRun(runId)).statusCode).toBe(200);
    expect((await h.getRun(runId)).statusCode).toBe(200);
    expect(h.rd.count('status')).toBe(1);

    await h.makePollDue(runId);
    const parallel = await Promise.all([h.getRun(runId), h.getRun(runId), h.getRun(runId)]);
    expect(parallel.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect(h.rd.count('status')).toBe(2);
  });

  it('у каждого файла свой срок опроса: подошёл срок только одного — спрашиваем только его', async () => {
    const { runId } = await submitted(3);
    await h.getRun(runId); // первый опрос всех трёх (срок «сразу» после отправки)
    expect(h.rd.count('status')).toBe(3);
    await h.sql`UPDATE rd_ocr_requests SET next_poll_at = now() - interval '1 second'
      WHERE run_id = ${runId} AND file_index = 1`;
    await h.getRun(runId);
    expect(h.rd.count('status')).toBe(4);
    const polled = h.rd.calls('status').at(-1)!.path;
    expect(polled).toContain((await h.ocr(runId, 1)).rd_request_id!);
  });

  it('захват опроса файла сдвигает срок на статус + два чтения результата + 10 с, после ответа — на poll_after_sec', async () => {
    const { runId } = await submitted();
    h.rd.inject({ op: 'status', delayMs: 500 });
    const pending = h.getRun(runId);
    await vi.waitFor(() => expect(h.rd.count('status')).toBe(1));
    const claimed = Date.parse((await h.ocr(runId, 0)).next_poll_at!) - Date.now();
    // Захват не истекает раньше самого опроса: статус + два чтения результата (результат читается
    // под своим сроком, с перечитыванием ETag) + 10 с запаса.
    expect(claimed).toBeGreaterThan(RD_POLL_WORST_CASE_MS + RD_RESULT_WORST_CASE_MS);
    expect(claimed).toBeLessThanOrEqual(
      RD_JSON_WORST_CASE_MS + 2 * RD_RESULT_WORST_CASE_MS + 10_000,
    );
    await pending;
    // Ответ RD (`poll_after_sec` 10 с до `ready` включительно) заменил срок захвата.
    const after = Date.parse((await h.ocr(runId, 0)).next_poll_at!) - Date.now();
    expect(after).toBeLessThanOrEqual(10_000);
    expect(after).toBeGreaterThan(5_000);
  });

  it('все 12 состояний проходят через опрос: ход по advance, затем исходы; незнакомое состояние показывается как есть', async () => {
    const { runId, rdIds } = await submitted();
    const rdId = rdIds[0]!;
    const seen: string[] = [];
    const states: string[] = [];

    // uploading (заявка ждёт загрузки) — «парковкой», затем ход вперёд по advance.
    h.rd.setState(rdId, 'uploading');
    for (const step of [
      'uploading',
      'uploaded',
      'rendering',
      'ready',
      'launching',
      'queued',
      'running',
    ]) {
      if (step !== 'uploading') h.rd.advance(rdId, 1);
      const dto = (await h.pollRun(runId)).json();
      expect(dto.phase).toBe('submitted');
      expect(ocrOf(dto).phase).toBe('submitted');
      expect(ocrOf(dto).rdState).toBe(step);
      expect(ocrOf(dto).errorCode).toBeNull();
      // Сырой статус RD — как пришёл (snake_case), с `poll_after_sec` 10 до ready и 20 после.
      expect(ocrOf(dto).lastStatus).toMatchObject({
        state: step,
        terminal: false,
        poll_after_sec: ['uploading', 'uploaded', 'rendering', 'ready'].includes(step) ? 10 : 20,
      });
      seen.push(step);
      states.push(ocrOf(dto).rdState!);
    }
    expect(states).toEqual(seen);

    // Незнакомое состояние «из будущего» не прячем и не закрываем: ждём дальше.
    h.rd.setState(rdId, 'reviewing');
    const odd = (await h.pollRun(runId)).json();
    expect(ocrOf(odd).rdState).toBe('reviewing');
    expect(odd.phase).toBe('submitted');

    // Исходы: completed, completed_with_issues, failed, canceled, expired — по одному прогону.
    const outcomes = [
      { name: 'completed', arrange: (id: string) => toState(id, 'completed') },
      {
        name: 'completed_with_issues',
        arrange: (id: string) => {
          h.rd.configure(id, { outcome: 'completed_with_issues' });
          toState(id, 'completed_with_issues');
        },
      },
      {
        name: 'failed',
        arrange: (id: string) => h.rd.fail(id, 'corrupt_file', 'файл не открылся'),
      },
      { name: 'canceled', arrange: (id: string) => h.rd.setState(id, 'canceled') },
      { name: 'expired', arrange: (id: string) => h.rd.expireRequest(id) },
    ];
    for (const o of outcomes) {
      const one = await submitted();
      o.arrange(one.rdIds[0]!);
      const dto = (await h.pollRun(one.runId)).json();
      expect(dto.phase, o.name).toBe('finished');
      expect(ocrOf(dto).phase, o.name).toBe('finished');
      expect(ocrOf(dto).rdState, o.name).toBe(o.name);
      const withResult = o.name === 'completed' || o.name === 'completed_with_issues';
      expect(ocrOf(dto).hasResult, o.name).toBe(withResult);
      expect(dto.ocrReady, o.name).toBe(withResult);
    }
  });

  it('причина ожидания (waiting_reason) доходит в сыром статусе как есть; незнакомая — тоже', async () => {
    const { runId, rdIds } = await submitted();
    toState(rdIds[0]!, 'queued');
    for (const reason of [
      'inflight_limit',
      'document_job_active',
      'route_unavailable',
      'intake_closed',
      'document_ocr_disabled',
      'новая_причина',
    ]) {
      h.rd.setWaitingReason(rdIds[0]!, reason);
      const dto = (await h.pollRun(runId)).json();
      expect(ocrOf(dto).lastStatus!.waiting_reason, reason).toBe(reason);
      expect(dto.phase).toBe('submitted');
    }
  });

  // ─── Результат ────────────────────────────────────────────────────────────

  it('completed: файл finished с результатом, опрос без тела, GET /result — files как пришло, ETag = sha256', async () => {
    const { runId, rdIds } = await submitted();
    h.rd.setResultFixture('full', rdIds[0]!);
    toState(rdIds[0]!, 'completed');

    const poll = await h.getRun(runId);
    const dto = poll.json();
    expect(dto.phase).toBe('finished');
    expect(dto.rdState).toBe('completed');
    expect(dto.hasResult).toBe(true);
    expect(dto.ocrReady).toBe(true);
    expect(dto.finishedAt).toBeTruthy();
    expect(dto.errorCode).toBeNull();
    expect(ocrOf(dto)).toMatchObject({ phase: 'finished', rdState: 'completed', hasResult: true });
    // Ответ опроса — без тела результата.
    expect(poll.body).not.toContain('x_future_field');
    expect(dto).not.toHaveProperty('resultRaw');

    const res = await h.result(runId);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.files).toHaveLength(1);
    const { fileIndex, resultRaw, resultEtag } = body.files[0];
    expect(fileIndex).toBe(0);
    expect(resultEtag).toBe(sha256(resultRaw));
    expect(body.extractionRaws).toEqual([]);
    // Незнакомые поля фикстуры и кириллица доходят целиком, без пересборки.
    const parsed = JSON.parse(resultRaw);
    expect(parsed.schema_version).toBe('rdweb.document_ocr.result.v1');
    expect(parsed.x_future_field).toEqual({ note: 'не из контракта', values: [1, 2, 3] });
    expect(parsed.pages.length).toBeGreaterThanOrEqual(2);
    expect(resultRaw.endsWith('\n')).toBe(true); // форматирование RD сохранено
    expect((await h.ocr(runId, 0)).result_raw).toBe(resultRaw);

    // Завершённый файл и прогон в RD больше не ходят и не перезаписываются.
    const calls = h.rd.log.length;
    await h.makePollDue(runId);
    expect((await h.getRun(runId)).json().phase).toBe('finished');
    expect(h.rd.log.length).toBe(calls);
  });

  it('completed_with_issues: результат сохраняется (часть листов не распознана), OCR готов к извлечению', async () => {
    const { runId, rdIds } = await submitted();
    h.rd.configure(rdIds[0]!, { outcome: 'completed_with_issues' });
    toState(rdIds[0]!, 'completed_with_issues');

    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.rdState).toBe('completed_with_issues');
    expect(dto.ocrReady).toBe(true);
    expect(ocrOf(dto)).toMatchObject({ rdState: 'completed_with_issues', hasResult: true });
    const raw = JSON.parse((await h.result(runId)).json().files[0].resultRaw);
    expect(raw.pages.some((p: { status: string }) => p.status === 'failed')).toBe(true);
  });

  it('результат: RD не прислал ETag — результат сохраняется, result_etag = null', async () => {
    const { runId, rdIds } = await submitted();
    h.rd.setEtagMode('missing');
    toState(rdIds[0]!, 'completed');
    expect((await h.getRun(runId)).json().phase).toBe('finished');
    const row = await h.ocr(runId, 0);
    expect(row.result_raw).not.toBeNull();
    expect(row.result_etag).toBeNull();
    expect((await h.result(runId)).json().files[0].resultEtag).toBeNull();
  });

  it('ETag не совпал, а при перечитывании сошёлся (порча в пути): один и тот же опрос читает /result дважды, результат сохранён проверенным', async () => {
    const { runId, rdIds } = await submitted();
    h.rd.setEtagMode('corrupt_once');
    toState(rdIds[0]!, 'completed');

    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.hasResult).toBe(true);
    expect(dto.ocrReady).toBe(true);
    expect(ocrOf(dto).errorMessage).toBeNull();
    expect(h.rd.count('result')).toBe(2);
    const row = await h.ocr(runId, 0);
    expect(row.result_fetch_attempts).toBe(0);
    expect(row.result_etag).toBe(sha256(row.result_raw!)); // второе чтение — с верным ETag
  });

  it('ETag всегда не sha256 тела, а тело то же при двух чтениях (ETag RD v1 — не хеш байтов): результат сохраняется без проверки, файл не закрывается неудачей', async () => {
    const { runId, rdIds } = await submitted();
    h.rd.setEtagMode('corrupt');
    toState(rdIds[0]!, 'completed');

    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.hasResult).toBe(true);
    expect(dto.ocrReady).toBe(true);
    expect(dto.errorCode).toBeNull();
    // Ровно два чтения: исходное и одно перечитывание в том же опросе.
    expect(h.rd.count('result')).toBe(2);
    const row = await h.ocr(runId, 0);
    expect(row.result_fetch_attempts).toBe(0);
    expect(row.result_raw).not.toBeNull();
    expect((await h.result(runId)).statusCode).toBe(200);
    // Журнал сервера пометил, что ETag не проверен.
    expect(h.logLines.some((l) => l.includes('ETag результата не равен sha256 тела'))).toBe(true);
  });

  it('ETag не совпал, и тело меняется между чтениями (настоящая порча): неудача забора, попытка засчитана, ничего не сохранено, следующий опрос забирает', async () => {
    const { runId, rdIds } = await submitted();
    h.rd.setEtagMode('garbled');
    toState(rdIds[0]!, 'completed');

    const first = (await h.getRun(runId)).json();
    expect(first.phase).toBe('submitted');
    expect(first.hasResult).toBe(false);
    expect(ocrOf(first).rdState).toBe('completed'); // статус сохранён
    expect(ocrOf(first).errorMessage).toMatch(/ETag/);
    const row = await h.ocr(runId, 0);
    expect(row.result_raw).toBeNull();
    expect(row.result_fetch_attempts).toBe(1);
    expect(h.rd.count('result')).toBe(2);
    expect((await h.result(runId)).statusCode).toBe(404);

    h.rd.setEtagMode('ok');
    await h.makePollDue(runId);
    const second = (await h.getRun(runId)).json();
    expect(second.phase).toBe('finished');
    expect(second.hasResult).toBe(true);
    expect(ocrOf(second).errorMessage).toBeNull();
    expect((await h.result(runId)).statusCode).toBe(200);
  });

  it('пять неудач подряд при заборе результата — файл finished без результата, код result_fetch_failed', async () => {
    const { runId, rdIds } = await submitted();
    h.rd.setEtagMode('garbled'); // тело меняется между чтениями: перечитывание не лечит
    toState(rdIds[0]!, 'completed');
    for (let i = 1; i <= 4; i += 1) {
      await h.makePollDue(runId);
      expect((await h.getRun(runId)).json().phase).toBe('submitted');
      expect((await h.ocr(runId, 0)).result_fetch_attempts).toBe(i);
    }
    await h.makePollDue(runId);
    const last = (await h.getRun(runId)).json();
    expect(last.phase).toBe('finished');
    expect(last.errorCode).toBe('result_fetch_failed');
    expect(last.rdState).toBeNull(); // файл completed без результата — у прогона состояния RD нет
    expect(last.hasResult).toBe(false);
    expect(last.ocrReady).toBe(false);
    const row = await h.ocr(runId, 0);
    expect(row.result_fetch_attempts).toBe(5);
    expect(row.result_raw).toBeNull();
    expect(h.rd.count('result')).toBe(10); // два чтения на каждый из пяти опросов
  });

  it('тела результатов забираются по одному: три /result, задержанных на 300 мс каждый, идут друг за другом (статусы — параллельно)', async () => {
    const { runId, rdIds } = await submitted(3);
    for (const id of rdIds) toState(id, 'completed');
    h.rd.inject({ op: 'result', delayMs: 300, times: 3 });
    const t0 = Date.now();
    const dto = (await h.pollRun(runId)).json();
    // Параллельно три чтения заняли бы ~300 мс; по очереди — не меньше 3 × 300.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(850);
    expect(dto.phase).toBe('finished');
    expect(dto.ocrReady).toBe(true);
    expect(h.rd.count('result')).toBe(3);
  });

  it('медленный /result и параллельный опрос того же файла (захват опроса истёк): ровно один GET /result — второй опрос ждёт очереди и не качает закрытый файл', async () => {
    const { runId, rdIds } = await submitted();
    toState(rdIds[0]!, 'completed');
    h.rd.inject({ op: 'result', delayMs: 700, times: 1 });
    const first = h.getRun(runId);
    await vi.waitFor(() => expect(h.rd.count('result')).toBe(1));
    // Перед чтением захват опроса продлён на забор (а не остался «ближайшими 204 с»).
    const claimed = Date.parse((await h.ocr(runId, 0)).next_poll_at!) - Date.now();
    expect(claimed).toBeGreaterThan(RD_POLL_WORST_CASE_MS);
    // Захват истёк (медленный RD): следующий `GET /runs/:id` захватывает тот же файл заново.
    await h.sql`UPDATE rd_ocr_requests SET next_poll_at = now() - interval '1 second'
      WHERE run_id = ${runId}`;
    const second = h.getRun(runId);
    const [a, b] = await Promise.all([first, second]);

    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(h.rd.count('status')).toBe(2); // оба опроса спросили статус
    expect(h.rd.count('result')).toBe(1); // а результат качали один раз
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.hasResult).toBe(true);
    expect(dto.ocrReady).toBe(true);
  });

  it('захват опроса продлевается прямо перед чтением, внутри очереди: файл, дождавшийся очереди с почти истёкшим захватом, читается под свежим', async () => {
    const a = await submitted();
    const b = await submitted();
    toState(a.rdIds[0]!, 'completed');
    toState(b.rdIds[0]!, 'completed');
    h.rd.inject({ op: 'result', delayMs: 600, times: 2 });
    const pa = h.getRun(a.runId);
    await vi.waitFor(() => expect(h.rd.count('result')).toBe(1), { timeout: 5_000 });
    const pb = h.getRun(b.runId);
    await vi.waitFor(() => expect(h.rd.count('status')).toBe(2), { timeout: 5_000 }); // B стал в очередь
    // Пока B ждал, его захват почти истёк.
    await h.sql`UPDATE rd_ocr_requests SET next_poll_at = now() + interval '1 second'
      WHERE run_id = ${b.runId}`;
    // Очередь дошла до B: он читает результат — под продлённым захватом, не короче срока чтения.
    await vi.waitFor(() => expect(h.rd.count('result')).toBe(2), { timeout: 5_000 });
    const left = Date.parse((await h.ocr(b.runId, 0)).next_poll_at!) - Date.now();
    expect(left).toBeGreaterThan(2 * RD_RESULT_WORST_CASE_MS);
    await Promise.all([pa, pb]);
    expect((await h.getRun(b.runId)).json().phase).toBe('finished');
  });

  it('два параллельных опроса РАЗНЫХ прогонов: тела результатов забираются по одному на процесс', async () => {
    const a = await submitted();
    const b = await submitted();
    toState(a.rdIds[0]!, 'completed');
    toState(b.rdIds[0]!, 'completed');
    h.rd.inject({ op: 'result', delayMs: 300, times: 2 });
    const t0 = Date.now();
    await Promise.all([h.getRun(a.runId), h.getRun(b.runId)]);
    // Параллельно два чтения заняли бы ~300 мс; одна очередь на процесс — не меньше 2 × 300.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(550);
    expect(h.rd.count('result')).toBe(2);
  });

  // ─── 429 / 503 с Retry-After на /result — не неудача забора ───────────────

  it('429 rate_limited на /result шесть раз подряд (Retry-After 60): счётчик попыток не растёт, срок опроса — по Retry-After, затем результат забран', async () => {
    const { runId, rdIds } = await submitted();
    toState(rdIds[0]!, 'completed');
    h.rd.inject({ op: 'result', status: 429, code: 'rate_limited', retryAfter: 60, times: 6 });
    for (let i = 1; i <= 6; i += 1) {
      await h.makePollDue(runId);
      const dto = (await h.getRun(runId)).json();
      expect(dto.phase).toBe('submitted');
      expect(ocrOf(dto)).toMatchObject({
        phase: 'submitted',
        rdState: 'completed',
        errorCode: 'rate_limited', // причина видна в строке файла
        hasResult: false,
      });
      const row = await h.ocr(runId, 0);
      expect(row.result_fetch_attempts).toBe(0);
      const wait = Date.parse(row.next_poll_at!) - Date.now();
      expect(wait).toBeGreaterThan(50_000);
      expect(wait).toBeLessThanOrEqual(62_000);
    }
    await h.makePollDue(runId);
    const done = (await h.getRun(runId)).json();
    expect(done.phase).toBe('finished');
    expect(done.hasResult).toBe(true);
    expect(done.ocrReady).toBe(true);
    expect(ocrOf(done).errorCode).toBeNull();
    expect(h.rd.count('result')).toBe(7);
  });

  it('503 storage_unavailable с Retry-After на /result шесть раз подряд: то же — не неудача, результат всё равно забран', async () => {
    const { runId, rdIds } = await submitted();
    toState(rdIds[0]!, 'completed');
    h.rd.inject({
      op: 'result',
      status: 503,
      code: 'storage_unavailable',
      retryAfter: 40,
      times: 6,
    });
    for (let i = 1; i <= 6; i += 1) {
      await h.makePollDue(runId);
      expect((await h.getRun(runId)).json().phase).toBe('submitted');
      const row = await h.ocr(runId, 0);
      expect(row.result_fetch_attempts).toBe(0);
      expect(row.error_code).toBe('storage_unavailable');
      const wait = Date.parse(row.next_poll_at!) - Date.now();
      expect(wait).toBeGreaterThan(30_000);
      expect(wait).toBeLessThanOrEqual(42_000);
    }
    await h.makePollDue(runId);
    const done = (await h.getRun(runId)).json();
    expect(done.phase).toBe('finished');
    expect(done.hasResult).toBe(true);
  });

  it('503 БЕЗ Retry-After на /result — по-прежнему неудача забора: попытки растут', async () => {
    const { runId, rdIds } = await submitted();
    toState(rdIds[0]!, 'completed');
    h.rd.inject({ op: 'result', status: 503, code: 'storage_unavailable', times: 40 });
    await h.makePollDue(runId);
    expect((await h.getRun(runId)).json().phase).toBe('submitted');
    expect((await h.ocr(runId, 0)).result_fetch_attempts).toBe(1);
  });

  // ─── Разбор результата при заборе: единое правило «файл годен» ────────────

  it('результат другой версии схемы: сырой сохранён (вкладка JSON), файл не годен — ocrReady = false, код result_schema_unsupported у файла и прогона', async () => {
    const { runId, rdIds } = await submitted();
    h.rd.setResultFixture('notV1', rdIds[0]!);
    toState(rdIds[0]!, 'completed');

    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.hasResult).toBe(true);
    expect(dto.ocrReady).toBe(false);
    expect(ocrOf(dto)).toMatchObject({
      phase: 'finished',
      rdState: 'completed',
      hasResult: true,
      errorCode: 'result_schema_unsupported',
    });
    // Годных файлов нет, первый — `completed` с неразобранным результатом: не состояние RD, а наш
    // отказ — как «часть файлов без результата», причина файла — в заявках.
    expect(dto.errorCode).toBe('ocr_incomplete');
    expect(dto.errorMessage).toMatch(/файлы: 1 из 1/);
    expect(dto.rdState).toBeNull();
    const res = await h.result(runId);
    expect(res.statusCode).toBe(200);
    expect(res.json().files[0].resultRaw).toContain('schema_version');
  });

  it('один файл из двух с неразобранным результатом: прогон ocr_incomplete (не completed_with_issues), ocrReady = false', async () => {
    const { runId, rdIds } = await submitted(2);
    h.rd.setResultFixture('notV1', rdIds[1]!);
    toState(rdIds[0]!, 'completed');
    toState(rdIds[1]!, 'completed');
    const dto = (await h.pollRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.errorCode).toBe('ocr_incomplete');
    expect(dto.errorMessage).toMatch(/файлы: 2 из 2/);
    expect(dto.rdState).toBeNull();
    expect(dto.ocrReady).toBe(false);
    expect((dto.ocrRequests as Ocr[]).map((r) => r.hasResult)).toEqual([true, true]);
  });

  // ─── Закрытие прогона без заявок по файлам ────────────────────────────────

  it('отправленный прогон без заявок по файлам: опрос закрывает его кодом no_files, документ свободен', async () => {
    const { docId, runId } = await submitted();
    await h.sql`DELETE FROM rd_ocr_requests WHERE run_id = ${runId}`;
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.errorCode).toBe('no_files');
    expect((await h.draft(docId)).statusCode).toBe(201); // open_run_exists больше не держит документ
  });

  it('отправленный прогон без заявок по файлам: «Отменить» его закрывает (no_files)', async () => {
    const { runId } = await submitted();
    await h.sql`DELETE FROM rd_ocr_requests WHERE run_id = ${runId}`;
    const res = await h.cancel(runId);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ phase: 'finished', errorCode: 'no_files' });
  });

  it('409 result_not_ready, пока RD не считает заявку терминальной, — не сбой: опрос продолжается, попытки не растут', async () => {
    const { runId, rdIds } = await submitted();
    toState(rdIds[0]!, 'completed');
    h.rd.setStatusExtra(rdIds[0]!, { terminal: false }); // разрыв у RD: completed, но terminal=false
    h.rd.inject({ op: 'result', status: 409, code: 'result_not_ready' });
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('submitted');
    expect(ocrOf(dto).errorCode).toBeNull();
    expect((await h.ocr(runId, 0)).result_fetch_attempts).toBe(0);
    await h.makePollDue(runId);
    expect((await h.getRun(runId)).json().phase).toBe('finished');
  });

  it('terminal=true и 409 result_not_ready: попытки растут, после 5 — файл закрыт result_unavailable', async () => {
    const { runId, rdIds } = await submitted();
    toState(rdIds[0]!, 'completed');
    h.rd.setResultMode(rdIds[0]!, 'not_ready');
    for (let i = 1; i <= 4; i += 1) {
      await h.makePollDue(runId);
      expect((await h.getRun(runId)).json().phase).toBe('submitted');
      expect((await h.ocr(runId, 0)).result_fetch_attempts).toBe(i);
    }
    await h.makePollDue(runId);
    const last = (await h.getRun(runId)).json();
    expect(last.phase).toBe('finished');
    expect(last.errorCode).toBe('result_unavailable');
    expect(last.rdState).toBeNull();
    expect(h.rd.count('result')).toBe(5);
  });

  it('completed и 409 result_unavailable — файл закрыт сразу, без повторов', async () => {
    const { runId, rdIds } = await submitted();
    h.rd.setResultMode(rdIds[0]!, 'unavailable');
    toState(rdIds[0]!, 'completed');
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.errorCode).toBe('result_unavailable');
    expect(dto.rdState).toBeNull();
    expect(dto.ocrReady).toBe(false);
    expect(h.rd.count('result')).toBe(1);
  });

  it('completed без result_available: результат всё равно забирается одним вызовом (разрыв флага у RD)', async () => {
    const { runId, rdIds } = await submitted();
    toState(rdIds[0]!, 'completed');
    h.rd.setStatusExtra(rdIds[0]!, { result_available: false });
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.hasResult).toBe(true);
    expect(dto.errorCode).toBeNull();
    expect(h.rd.count('result')).toBe(1);
  });

  it('результат не в UTF-8 — нетранзиентный bad_response: файл закрыт сразу, без повторов', async () => {
    const { runId, rdIds } = await submitted();
    h.rd.setResultFixture({ bytes: Buffer.from([0xff, 0xfe, 0xfa, 0x80]) }, rdIds[0]!);
    toState(rdIds[0]!, 'completed');
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.errorCode).toBe('bad_response');
    expect(dto.rdState).toBeNull();
    expect(dto.hasResult).toBe(false);
    expect(h.rd.count('result')).toBe(1);
  });

  it('результат с нулевым символом сохранить нельзя — файл закрыт bad_response без повторов', async () => {
    const { runId, rdIds } = await submitted();
    h.rd.setResultFixture({ text: '{"a":"x\u0000y"}' }, rdIds[0]!);
    toState(rdIds[0]!, 'completed');
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.errorCode).toBe('bad_response');
    expect(dto.hasResult).toBe(false);
    expect(h.rd.count('result')).toBe(1);
  });

  it('401 при заборе результата — пауза 60 с, попытки не растут, файл остаётся', async () => {
    const { runId, rdIds } = await submitted();
    toState(rdIds[0]!, 'completed');
    h.rd.inject({ op: 'result', status: 401, code: 'invalid_principal' });
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('submitted');
    expect(ocrOf(dto).errorCode).toBe('rd_access_denied');
    const row = await h.ocr(runId, 0);
    expect(row.result_fetch_attempts).toBe(0);
    expect(Date.parse(row.next_poll_at!) - Date.now()).toBeGreaterThan(50_000);
    expect(ocrOf(dto).rdState).toBe('completed'); // статус всё равно сохранён
  });

  it('last_status: текст error.message чистится от ссылок, подписей и токенов; остальное тело — как пришло', async () => {
    const { runId, rdIds } = await submitted();
    const leak =
      `ссылка http://127.0.0.1:1/upload/dococr_abc?${['X-Amz', 'Signature'].join('-')}=MARKERSIG1&a=b ` +
      `и токен rdext_${'MARKER'}_TOKEN_x, Authorization: Bearer ${'MARKER'}BEARER`;
    h.rd.fail(rdIds[0]!, 'recognition_failed', leak);
    h.rd.setStatusExtra(rdIds[0]!, { x_future: { keep: 'как есть' } });

    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    const text = JSON.stringify(ocrOf(dto).lastStatus);
    for (const marker of [
      'MARKERSIG1',
      'MARKER_TOKEN',
      'MARKERBEARER',
      'X-Amz-Signature',
      '127.0.0.1:1',
    ]) {
      expect(text, marker).not.toContain(marker);
    }
    const last = ocrOf(dto).lastStatus as { error: { code: string; message: string } } & Record<
      string,
      unknown
    >;
    expect(last.error.message).toMatch(/\[(ссылка|подпись|токен|скрыто)\]/);
    expect(last.error.code).toBe('recognition_failed');
    expect(last.x_future).toEqual({ keep: 'как есть' }); // остальное тело нетронуто
    expect(JSON.stringify((await h.ocr(runId, 0)).last_status)).not.toContain('MARKERSIG1');
    expect(ocrOf(dto).errorMessage).not.toContain('MARKERSIG1');
  });

  it('GET /result: у прогона без результата и у чужого id — 404', async () => {
    const { runId } = await submitted();
    expect((await h.result(runId)).statusCode).toBe(404);
    expect((await h.result('00000000-0000-4000-8000-0000000000bb')).statusCode).toBe(404);
  });

  it('деталь прогона отдаёт попытки извлечения (extractions), а /result — сырые ответы модели (extractionRaws)', async () => {
    const { runId, rdIds } = await submitted();
    toState(rdIds[0]!, 'completed');
    await h.getRun(runId);
    const [call] = await h.sql<{ id: string }[]>`INSERT INTO llm_calls
      (doc_kind, model, request_messages, response_raw, latency_ms)
      VALUES ('rd_or_upd', 'vendor/model-x', '[]'::jsonb, '{"number":"A-1"}', 900)
      RETURNING id`;
    try {
      await h.sql`INSERT INTO rd_or_extractions
        (run_id, attempt_no, phase, model, prompt_doc_kind, finished_at, latency_ms, prompt_tokens,
         completion_tokens, cost_usd, finish_reason, llm_call_id, result_json)
        VALUES (${runId}, 1, 'finished', 'vendor/model-x', 'upd', now(), 900, 1000, 100, '0.0042',
                'stop', ${call!.id}, '{"number":"A-1","x_extra":true}'::jsonb)`;

      const dto = (await h.getRun(runId)).json();
      expect(dto.ocrReady).toBe(true);
      expect(dto.extractions).toHaveLength(1);
      expect(dto.extractions[0]).toMatchObject({
        attemptNo: 1,
        phase: 'finished',
        model: 'vendor/model-x',
        costUsd: 0.0042,
        finishReason: 'stop',
        llmCallId: call!.id,
        // ответ модели как есть: незнакомое поле не режется схемой ответа
        result: { number: 'A-1', x_extra: true },
      });
      const res = (await h.result(runId)).json();
      expect(res.extractionRaws).toEqual([{ attemptNo: 1, responseRaw: '{"number":"A-1"}' }]);
      expect(res.files).toHaveLength(1);
    } finally {
      await h.sql`DELETE FROM llm_calls WHERE id = ${call!.id}`;
    }
  });

  // ─── Терминалы без результата и частичный результат ───────────────────────

  it('failed до запуска: один вызов /result — 409 result_unavailable, файл закрыт без результата, код RD в error_code', async () => {
    const { runId, rdIds } = await submitted();
    h.rd.fail(rdIds[0]!, 'corrupt_file', 'файл повреждён');
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.rdState).toBe('failed');
    expect(dto.errorCode).toBe('corrupt_file');
    expect(dto.errorMessage).toBe('файл повреждён');
    expect(dto.hasResult).toBe(false);
    expect(dto.ocrReady).toBe(false);
    expect(ocrOf(dto)).toMatchObject({
      phase: 'finished',
      rdState: 'failed',
      errorCode: 'corrupt_file',
    });
    expect((ocrOf(dto).lastStatus as { error: { code: string } }).error.code).toBe('corrupt_file');
    expect(h.rd.count('result')).toBe(1); // ровно один вызов
    expect((await h.result(runId)).statusCode).toBe(404);
  });

  it('failed после запуска: частичный результат сохраняется, но файл «без результата» для извлечения', async () => {
    const { runId, rdIds } = await submitted();
    toState(rdIds[0]!, 'running');
    h.rd.configure(rdIds[0]!, {
      outcome: 'failed',
      failAt: 'running',
      partialResult: true,
      error: { code: 'recognition_failed', message: 'часть листов не прочитана' },
    });
    h.rd.advance(rdIds[0]!, 1);
    expect(h.rd.request(rdIds[0]!)!.state).toBe('failed');

    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.rdState).toBe('failed');
    expect(dto.errorCode).toBe('recognition_failed');
    expect(dto.hasResult).toBe(true); // частичный результат лежит
    expect(dto.ocrReady).toBe(false); // но для извлечения файл «без результата»
    expect(ocrOf(dto)).toMatchObject({
      phase: 'finished',
      rdState: 'failed',
      hasResult: true,
      errorCode: 'recognition_failed',
    });
    expect(h.rd.count('result')).toBe(1);
    // Текст partial-листов доступен вкладке «Текст OCR».
    const raw = (await h.result(runId)).json().files[0].resultRaw as string;
    expect(JSON.parse(raw).schema_version).toBe('rdweb.document_ocr.result.v1');
  });

  it('failed и временный сбой /result: попытки считаются, после 5 файл закрыт без результата с кодом RD', async () => {
    const { runId, rdIds } = await submitted();
    toState(rdIds[0]!, 'running');
    h.rd.configure(rdIds[0]!, { outcome: 'failed', partialResult: true });
    h.rd.advance(rdIds[0]!, 1);
    h.rd.inject({ op: 'result', status: 500, times: 40 });
    for (let i = 1; i <= 4; i += 1) {
      await h.makePollDue(runId);
      expect((await h.getRun(runId)).json().phase).toBe('submitted');
      expect((await h.ocr(runId, 0)).result_fetch_attempts).toBe(i);
    }
    await h.makePollDue(runId);
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.errorCode).toBe('recognition_failed'); // код RD, а не result_fetch_failed
    expect(dto.hasResult).toBe(false);
  });

  it('canceled до запуска: результата нет; canceled после запуска: частичный результат по успевшим листам', async () => {
    const a = await submitted();
    h.rd.setState(a.rdIds[0]!, 'canceled'); // не нами, до запуска
    const early = (await h.getRun(a.runId)).json();
    expect(early.phase).toBe('finished');
    expect(early.errorCode).toBe('job_canceled');
    expect(early.hasResult).toBe(false);
    expect(h.rd.count('result')).toBe(1);

    const b = await submitted();
    toState(b.rdIds[0]!, 'running');
    expect((await h.cancel(b.runId)).statusCode).toBe(200); // флаг cancel_requested
    h.rd.advance(b.rdIds[0]!, 1); // → canceled, листы, что успели, остаются
    expect(h.rd.request(b.rdIds[0]!)!.state).toBe('canceled');
    const late = (await h.getRun(b.runId)).json();
    expect(late.phase).toBe('finished');
    expect(ocrOf(late)).toMatchObject({
      rdState: 'canceled',
      hasResult: true,
      errorCode: 'canceled_by_user',
    });
    expect(late.ocrReady).toBe(false);
    expect(late.errorCode).toBeNull(); // отмена наша — не ошибка
  });

  it('отмена пришла МЕЖДУ захватом опроса и записью canceled: файл закрыт нашей отменой (canceled_by_user), а не «отменено оператором RD»; прогон — без ошибки', async () => {
    const { runId, rdIds } = await submitted();
    h.rd.setState(rdIds[0]!, 'canceled'); // RD уже отменил заявку до запуска
    h.rd.inject({ op: 'status', delayMs: 400 }); // ответ статуса задержан
    const pending = h.getRun(runId);
    await vi.waitFor(() => expect(h.rd.count('status')).toBe(1));
    // Опрос уже захватил файл (`cancel_requested_at` был пуст) — отметка нашей отмены ложится позже.
    await h.sql`UPDATE rd_ocr_requests SET cancel_requested_at = now() WHERE run_id = ${runId}`;
    const dto = (await pending).json();
    expect(dto.phase).toBe('finished');
    expect(ocrOf(dto)).toMatchObject({ rdState: 'canceled', errorCode: 'canceled_by_user' });
    expect(dto.rdState).toBe('canceled');
    expect(dto.errorCode).toBeNull(); // отмена наша — не ошибка
  });

  it('результат у canceled с result_available: true сохраняется (отмена после публикации не отменяет результат)', async () => {
    const { runId, rdIds } = await submitted();
    h.rd.publishResult(rdIds[0]!);
    h.rd.setState(rdIds[0]!, 'canceled');

    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.rdState).toBe('canceled');
    expect(dto.hasResult).toBe(true);
    expect(dto.ocrReady).toBe(false);
    expect((await h.result(runId)).statusCode).toBe(200);
  });

  it('expired: закрыт с upload_expired, результат не запрашивается; terminal не перезаписывается следующим опросом', async () => {
    const a = await submitted();
    h.rd.expireRequest(a.rdIds[0]!);
    const dto = (await h.getRun(a.runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.errorCode).toBe('upload_expired');
    expect(ocrOf(dto)).toMatchObject({ rdState: 'expired', errorCode: 'upload_expired' });
    expect(h.rd.count('result')).toBe(0);
    const calls = h.rd.log.length;
    await h.makePollDue(a.runId);
    await h.getRun(a.runId);
    expect(h.rd.log.length).toBe(calls);
  });

  it('running после записанного canceled не перезаписывает терминал', async () => {
    const { runId, rdIds } = await submitted();
    h.rd.setState(rdIds[0]!, 'running');
    await h.makePollDue(runId);
    // Медленный ответ «running»; пока он в пути, другой опрос закрыл файл как canceled.
    h.rd.inject({ op: 'status', delayMs: 500 });
    const slow = h.getRun(runId);
    await vi.waitFor(() => expect(h.rd.count('status')).toBe(1));
    await h.sql`UPDATE rd_ocr_requests
      SET phase = 'finished', rd_state = 'canceled', finished_at = now(), next_poll_at = NULL,
          last_status = '{"state":"canceled","terminal":true}'::jsonb
      WHERE run_id = ${runId}`;

    await slow;
    const row = await h.ocr(runId, 0);
    expect(row.phase).toBe('finished');
    expect(row.rd_state).toBe('canceled');
    expect(row.last_status).toEqual({ state: 'canceled', terminal: true });
  });

  // ─── Закрытие прогона по файлам ───────────────────────────────────────────

  it('несколько файлов: прогон идёт, пока не завершён последний; ocrReady — когда у всех результат', async () => {
    const { runId, rdIds } = await submitted(3);
    toState(rdIds[0]!, 'completed');
    toState(rdIds[1]!, 'completed');
    const mid = (await h.pollRun(runId)).json();
    expect((mid.ocrRequests as Ocr[]).map((r) => r.phase)).toEqual([
      'finished',
      'finished',
      'submitted',
    ]);
    expect(mid.phase).toBe('submitted');
    expect(mid.ocrReady).toBe(false);
    expect(mid.hasResult).toBe(true);
    expect(mid.finishedAt).toBeNull();

    toState(rdIds[2]!, 'completed');
    const done = (await h.pollRun(runId)).json();
    expect(done.phase).toBe('finished');
    expect(done.ocrReady).toBe(true);
    expect(done.rdState).toBe('completed');
    expect(done.finishedAt).toBeTruthy();
    const res = (await h.result(runId)).json();
    expect(res.files.map((f: { fileIndex: number }) => f.fileIndex)).toEqual([0, 1, 2]);
    expect(res.files.every((f: { resultRaw: string | null }) => f.resultRaw !== null)).toBe(true);
  });

  it('один файл из трёх без результата (failed): прогон закрыт ocr_incomplete, ocrReady = false, результаты остальных на месте', async () => {
    const { runId, rdIds } = await submitted(3);
    toState(rdIds[0]!, 'completed');
    h.rd.fail(rdIds[1]!, 'corrupt_file', 'не открывается');
    toState(rdIds[2]!, 'completed');
    const dto = (await h.pollRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.errorCode).toBe('ocr_incomplete');
    expect(dto.errorMessage).toMatch(/файлы: 2 из 3/);
    // Часть файлов без годного результата — не «completed_with_issues» (это состояние RD про листы
    // одного файла): сводного состояния RD нет, подпись — по коду `ocr_incomplete`.
    expect(dto.rdState).toBeNull();
    expect(dto.ocrReady).toBe(false);
    expect((dto.ocrRequests as Ocr[]).map((r) => r.hasResult)).toEqual([true, false, true]);
    const res = (await h.result(runId)).json();
    expect(res.files.map((f: { resultRaw: string | null }) => f.resultRaw !== null)).toEqual([
      true,
      false,
      true,
    ]);
  });

  // ─── Досылка через опрос ──────────────────────────────────────────────────

  it('досылка не ждёт слот: слот ограничителя занят — опрос отвечает сразу, файл дошлётся при следующем', async () => {
    h.rd.setMaxOpenRequests(1, 30);
    const { docId } = await h.seedPhotos(2);
    const run = await h.mustDraft(docId);
    await h.mustSend(run.id); // файл 0 ушёл, файл 1 ждёт (429)
    const rd0 = await h.rdIdOf(run.id, 0);
    toState(rd0, 'completed');
    await h.makeSendDue(run.id);

    let release!: () => void;
    const occupied = rdSlot(() => new Promise<void>((resolve) => (release = resolve)));
    const t0 = Date.now();
    const busy = await h.pollRun(run.id);
    expect(Date.now() - t0).toBeLessThan(2000); // не ждали слот
    expect(busy.statusCode).toBe(200);
    expect((await h.ocr(run.id, 1)).phase).toBe('pending'); // опрошен файл 0, досылки не было
    expect((await h.ocr(run.id, 0)).phase).toBe('finished');

    release();
    await occupied;
    const ok = (await h.pollRun(run.id)).json();
    expect((ok.ocrRequests as Ocr[])[1]).toMatchObject({ phase: 'submitted', errorCode: null });
  });

  // ─── Отказы при опросе ────────────────────────────────────────────────────

  it('401 при опросе — пауза 60 с на файле, ошибка в строке; наш ответ 200, прогон остаётся', async () => {
    const { runId } = await submitted();
    h.rd.inject({ op: 'status', status: 401, code: 'invalid_principal' });
    const res = await h.getRun(runId);
    expect(res.statusCode).toBe(200);
    const dto = res.json();
    expect(dto.phase).toBe('submitted');
    expect(ocrOf(dto).errorCode).toBe('rd_access_denied');
    expect(ocrOf(dto).errorMessage).toMatch(/доступ/i);
    const pause = Date.parse((await h.ocr(runId, 0)).next_poll_at!) - Date.now();
    expect(pause).toBeGreaterThan(50_000);
    expect(pause).toBeLessThanOrEqual(61_000);
    // Через минуту без доступа повторяем (срок не подошёл — RD не трогаем).
    const calls = h.rd.count('status');
    await h.getRun(runId);
    expect(h.rd.count('status')).toBe(calls);
  });

  it('404 request_not_found на статусе — файл закрыт с кодом, прогон завершён', async () => {
    const { runId } = await submitted();
    h.rd.inject({ op: 'status', status: 404, code: 'request_not_found' });
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.errorCode).toBe('request_not_found');
    expect(ocrOf(dto).phase).toBe('finished');
  });

  it('404 не request_not_found на статусе (прокси, выкат RD) — файл остаётся, ошибка в строке, повтор позже', async () => {
    const { runId } = await submitted();
    h.rd.inject({ op: 'status', status: 404, envelope: 'html', message: 'Not Found' });
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('submitted');
    expect(ocrOf(dto).errorCode).toBe('http_404');
    expect(Date.parse((await h.ocr(runId, 0)).next_poll_at!) - Date.now()).toBeGreaterThan(50_000);

    h.rd.inject({ op: 'status', status: 404, code: 'document_ocr_disabled' });
    await h.makePollDue(runId);
    const disabled = (await h.getRun(runId)).json();
    expect(disabled.phase).toBe('submitted');
    expect(ocrOf(disabled).errorCode).toBe('document_ocr_disabled');
  });

  it('404 не request_not_found на результате — файл не закрывается, попытка считается', async () => {
    const { runId, rdIds } = await submitted();
    toState(rdIds[0]!, 'completed');
    h.rd.inject({ op: 'result', status: 404, envelope: 'html', message: 'Not Found' });
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('submitted');
    expect(ocrOf(dto).errorCode).toBe('http_404');
    expect((await h.ocr(runId, 0)).result_fetch_attempts).toBe(1);

    h.rd.inject({ op: 'result', status: 404, code: 'request_not_found' });
    await h.makePollDue(runId);
    expect((await h.getRun(runId)).json().errorCode).toBe('request_not_found');
  });

  it('нулевой символ в статусе RD вырезается, опрос не ломается; буквальный текст «\\u0000» остаётся как есть', async () => {
    const { runId, rdIds } = await submitted();
    h.rd.setStatusExtra(rdIds[0]!, {
      note: 'a\\u0000b', // обратная косая и текст u0000 — не нулевой символ
      nul: 'x\u0000y', // настоящий нулевой символ
      'k\u0000ey': 1,
    });
    h.rd.advance(rdIds[0]!, 1);
    const dto = (await h.getRun(runId)).json();
    expect(ocrOf(dto).errorCode).toBeNull(); // не poll_internal_error
    expect(ocrOf(dto).rdState).toBe('rendering');
    const last = ocrOf(dto).lastStatus as Record<string, unknown>;
    expect(last.note).toBe('a\\u0000b');
    expect(last.nul).toBe('xy');
    expect(last.key).toBe(1);
  });

  it('ответ статуса не разобрать — файл закрыт bad_response без повторов', async () => {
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

  it('временный сбой RD при опросе — файл остаётся, ошибка в строке, повтор позже; удачный опрос снимает ошибку', async () => {
    const { runId, rdIds } = await submitted();
    h.rd.inject({ op: 'status', status: 503, code: 'storage_unavailable', times: 5 });
    const dto = (await h.getRun(runId)).json();
    expect(dto.phase).toBe('submitted');
    expect(ocrOf(dto).errorCode).toBe('storage_unavailable');
    const backoff = Date.parse((await h.ocr(runId, 0)).next_poll_at!) - Date.now();
    expect(backoff).toBeGreaterThan(20_000);

    // RD ожил — первый же удачный опрос снимает ошибку.
    h.rd.clearFailures();
    h.rd.advance(rdIds[0]!, 1);
    await h.makePollDue(runId);
    const ok = (await h.getRun(runId)).json();
    expect(ocrOf(ok).errorCode).toBeNull();
    expect(ocrOf(ok).errorMessage).toBeNull();
    expect(ocrOf(ok).rdState).toBe('rendering');
  });

  it('RD не настроен — опрос не ходит, чтение прогона работает, отмена закрывает файлы локально', async () => {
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
    expect(ocrOf(dto)).toMatchObject({ phase: 'finished', errorCode: 'abandoned_local' });
    expect(h.rd.log.length).toBe(calls);
  });

  // ─── Отмена отправленного ─────────────────────────────────────────────────

  it('отмена до запуска: POST /cancel каждому отправленному файлу, canceled сразу, закрытие — по опросу', async () => {
    const { runId, rdIds } = await submitted(2);
    const res = await h.cancel(runId);
    expect(res.statusCode).toBe(200);
    const dto = res.json();
    expect(dto.phase).toBe('submitted');
    expect(dto.cancelRequestedAt).toBeTruthy();
    expect(h.rd.count('cancel')).toBe(2);
    for (const id of rdIds) {
      expect(h.rd.calls('cancel').map((c) => c.path)).toContainEqual(
        expect.stringMatching(new RegExp(`/requests/${id}/cancel$`)),
      );
      expect(h.rd.request(id)!.state).toBe('canceled'); // до запуска отмена окончательна
    }
    expect((dto.ocrRequests as Ocr[]).every((r) => r.cancelRequestedAt)).toBe(true);

    const done = (await h.getRun(runId)).json(); // срок опроса — сразу
    expect(done.phase).toBe('finished');
    expect(done.rdState).toBe('canceled');
    expect(done.errorCode).toBeNull(); // отмена наша — не ошибка
    expect(done.hasResult).toBe(false);
  });

  it('отмена после запуска — флагом: пока running, файл идёт; потом canceled', async () => {
    const { runId, rdIds } = await submitted();
    toState(rdIds[0]!, 'running');
    await h.cancel(runId);
    await h.makePollDue(runId);
    const flagged = (await h.getRun(runId)).json();
    expect(ocrOf(flagged).rdState).toBe('running');
    expect((ocrOf(flagged).lastStatus as { cancel_requested: boolean }).cancel_requested).toBe(
      true,
    );
    h.rd.advance(rdIds[0]!, 1);
    await h.makePollDue(runId);
    const done = (await h.getRun(runId)).json();
    expect(done.phase).toBe('finished');
    expect(done.rdState).toBe('canceled');
  });

  it('смешанная отмена: отправленный файл получает cancel, неотправленные закрываются локально (canceled_local)', async () => {
    h.rd.setMaxOpenRequests(1, 30);
    const { docId } = await h.seedPhotos(3);
    const run = await h.mustDraft(docId);
    await h.mustSend(run.id); // файл 0 у RD; 1 и 2 ждут (429)
    const createsBefore = h.rd.count('create');

    const res = await h.cancel(run.id);
    expect(res.statusCode).toBe(200);
    const dto = res.json();
    const ocr = dto.ocrRequests as Ocr[];
    expect(ocr[0]).toMatchObject({ phase: 'submitted' });
    expect(ocr[1]).toMatchObject({
      phase: 'finished',
      errorCode: 'canceled_local',
      rdRequestId: null,
    });
    expect(ocr[2]).toMatchObject({ phase: 'finished', errorCode: 'canceled_local' });
    expect(h.rd.count('cancel')).toBe(1); // только отправленному
    expect(h.rd.count('create')).toBe(createsBefore); // неотправленные в RD так и не ушли
    expect(dto.phase).toBe('submitted');

    const done = (await h.pollRun(run.id)).json();
    expect(done.phase).toBe('finished');
    expect(done.ocrReady).toBe(false);
    // Досылка отменённых файлов не оживает.
    await h.makeSendDue(run.id);
    await h.getRun(run.id);
    expect(h.rd.count('create')).toBe(createsBefore);
  });

  it('отмена прогона, где ничего не отправлено (RD недоступен): все файлы закрыты локально, прогон завершён, в RD ничего не уходит', async () => {
    const { docId } = await h.seedPhotos(2);
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'create', status: 503, code: 'storage_unavailable', times: 10 });
    await h.mustSend(run.id);
    expect((await h.ocrRows(run.id)).map((r) => r.phase)).toEqual(['pending', 'pending']);
    h.rd.clearFailures();
    const calls = h.rd.log.length;

    const dto = (await h.cancel(run.id)).json();
    expect(dto.phase).toBe('finished');
    expect((dto.ocrRequests as Ocr[]).map((r) => r.errorCode)).toEqual([
      'canceled_local',
      'canceled_local',
    ]);
    expect(h.rd.log.length).toBe(calls);
    expect((await h.draft(docId)).statusCode).toBe(201); // документ свободен
  });

  it('отмена, пока файл отправляется (аренда файла жива) — 409 send_in_progress, ничего не закрыто', async () => {
    const { docId } = await h.seedPhotos(2);
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'create', status: 503, code: 'storage_unavailable', times: 10 });
    await h.mustSend(run.id);
    h.rd.clearFailures();
    await h.sql`UPDATE rd_ocr_requests SET send_lease_until = now() + interval '5 minutes'
      WHERE run_id = ${run.id} AND file_index = 1`;
    const res = await h.cancel(run.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('send_in_progress');
    expect((await h.ocrRows(run.id)).map((r) => r.phase)).toEqual(['pending', 'pending']);
  });

  it('отмена после отказа по доступу: RD всё же пробуем; отказал и теперь — закрытие abandoned_local, документ свободен', async () => {
    const { docId, runId } = await submitted();
    h.rd.inject({ op: 'status', status: 403, code: 'scope_forbidden' });
    await h.getRun(runId);
    expect((await h.ocr(runId, 0)).error_code).toBe('rd_access_denied');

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

  it('отмена при 401/403 от RD без предыдущей ошибки — тоже локальное закрытие', async () => {
    const { runId } = await submitted();
    h.rd.inject({ op: 'cancel', status: 401, code: 'invalid_principal' });
    const dto = (await h.cancel(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.errorCode).toBe('abandoned_local');
  });

  it('отмена после отказа по доступу, а RD уже ответил (доступ вернули) — обычная отмена, файл жив', async () => {
    const { runId } = await submitted();
    h.rd.inject({ op: 'status', status: 401, code: 'invalid_principal' });
    await h.getRun(runId);
    expect((await h.ocr(runId, 0)).error_code).toBe('rd_access_denied');

    const dto = (await h.cancel(runId)).json();
    expect(dto.phase).toBe('submitted');
    expect(dto.cancelRequestedAt).toBeTruthy();
    expect(ocrOf(dto).errorCode).toBeNull();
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

  it('отмена: RD не принял вызов (5xx) — 409 rd_cancel_failed, отметки отмены нет', async () => {
    const { runId } = await submitted();
    h.rd.inject({ op: 'cancel', status: 500, times: 5 });
    const res = await h.cancel(runId);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('rd_cancel_failed');
    const row = (await h.row(runId))!;
    expect(row.phase).toBe('submitted');
    expect(row.cancel_requested_at).toBeNull();
    expect((await h.ocr(runId, 0)).cancel_requested_at).toBeNull();
  });

  it('предел ожидания 6 ч на файл: RD не принимает отмену (5xx) — до предела 409 rd_cancel_failed, после — abandoned_local', async () => {
    const { docId, runId } = await submitted();
    await h.sql`UPDATE rd_ocr_requests SET submitted_at = now() - interval '359 minutes'
      WHERE run_id = ${runId}`;
    h.rd.inject({ op: 'cancel', status: 500, times: 20 });
    const young = await h.cancel(runId);
    expect(young.statusCode).toBe(409);
    expect(young.json().error).toBe('rd_cancel_failed');
    expect((await h.row(runId))!.phase).toBe('submitted');

    await h.sql`UPDATE rd_ocr_requests SET submitted_at = now() - interval '361 minutes'
      WHERE run_id = ${runId}`;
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

  it('предел 6 ч считается на каждый файл отдельно: у «старого» файла закрытие, у «молодого» — отказ', async () => {
    const { runId } = await submitted(2);
    await h.sql`UPDATE rd_ocr_requests SET submitted_at = now() - interval '361 minutes'
      WHERE run_id = ${runId} AND file_index = 0`;
    h.rd.inject({ op: 'cancel', status: 500, times: 40 });
    const res = await h.cancel(runId);
    expect(res.statusCode).toBe(409); // файл 1 моложе предела
    const rows = await h.ocrRows(runId);
    expect(rows[0]).toMatchObject({ phase: 'finished', error_code: 'abandoned_local' });
    expect(rows[1]!.phase).toBe('submitted');
    expect((await h.row(runId))!.phase).toBe('submitted');
  });

  it('отмена: RD не знает заявки (404 request_not_found) — файл и прогон закрыты', async () => {
    const { runId } = await submitted();
    h.rd.inject({ op: 'cancel', status: 404, code: 'request_not_found' });
    const dto = (await h.cancel(runId)).json();
    expect(dto.phase).toBe('finished');
    expect(dto.errorCode).toBe('request_not_found');
  });

  it('отмена завершённого прогона — 409 run_finished', async () => {
    const { runId, rdIds } = await submitted();
    h.rd.fail(rdIds[0]!, 'recognition_failed');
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

  // ─── Секреты в ветках опроса и отмены ─────────────────────────────────────

  it('маркеры секретов не просачиваются в ветках опроса и отмены (статус, результат, cancel)', async () => {
    const TOKEN = 'rdext_MARKER_TOKEN_a1b2c3d4e5f6';
    const SIG = 'MARKERSIG';
    const leaky = () =>
      `токен ${TOKEN}; Authorization: Bearer ${TOKEN}; ` +
      `ссылка http://127.0.0.1:1/upload/dococr_abc?X-Amz-Signature=${SIG}abc&X-Amz-Expires=900`;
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
    await h.reset({ token: TOKEN, signaturePrefix: SIG });
    const bodies: string[] = [];
    const keep = <T extends { body: string }>(res: T): T => {
      bodies.push(res.body);
      return res;
    };
    type Case = { act: 'poll' | 'cancel'; terminal?: true; arm: () => void };
    const inj = (spec: Parameters<typeof h.rd.inject>[0]) => () => void h.rd.inject(spec);
    const cases: Case[] = [
      {
        act: 'poll',
        arm: inj({ op: 'status', status: 403, code: 'scope_forbidden', message: leaky() }),
      },
      { act: 'poll', arm: inj({ op: 'status', status: 500, message: leaky(), times: 4 }) },
      { act: 'poll', arm: inj({ op: 'status', status: 404, envelope: 'html', message: leaky() }) },
      {
        act: 'poll',
        arm: inj({ op: 'status', status: 404, code: 'request_not_found', message: leaky() }),
      },
      {
        act: 'poll',
        terminal: true,
        arm: inj({ op: 'result', status: 409, code: 'result_not_ready', message: leaky() }),
      },
      {
        act: 'poll',
        terminal: true,
        arm: inj({ op: 'result', status: 409, code: 'result_unavailable', message: leaky() }),
      },
      {
        act: 'poll',
        terminal: true,
        arm: inj({ op: 'result', status: 500, message: leaky(), times: 4 }),
      },
      {
        act: 'poll',
        terminal: true,
        arm: inj({ op: 'result', status: 401, code: 'invalid_principal', message: leaky() }),
      },
      { act: 'cancel', arm: inj({ op: 'cancel', status: 500, message: leaky(), times: 4 }) },
      {
        act: 'cancel',
        arm: inj({ op: 'cancel', status: 403, code: 'project_forbidden', message: leaky() }),
      },
      {
        act: 'cancel',
        arm: inj({ op: 'cancel', status: 404, code: 'request_not_found', message: leaky() }),
      },
    ];
    const runIds: string[] = [];
    for (const c of cases) {
      h.rd.clearFailures();
      const { docId } = await h.seedSingle();
      const run = await h.mustDraft(docId);
      await h.mustSend(run.id);
      runIds.push(run.id);
      const rdId = await h.rdIdOf(run.id, 0);
      if (c.terminal) h.rd.advance(rdId, 10);
      c.arm();
      if (c.act === 'poll') {
        keep(await h.getRun(run.id));
        h.rd.clearFailures();
        await h.makePollDue(run.id);
        keep(await h.getRun(run.id)); // и последующий удачный опрос
      } else {
        keep(await h.cancel(run.id));
      }
      keep(await h.runs(docId));
    }

    const rows = await h.sql<{ j: string }[]>`
      SELECT (to_jsonb(r) - 'result_raw')::text AS j FROM rd_extraction_requests r
      WHERE id = ANY(${runIds}::uuid[])
      UNION ALL
      SELECT (to_jsonb(o) - 'result_raw')::text AS j FROM rd_ocr_requests o
      WHERE run_id = ANY(${runIds}::uuid[])`;
    const everything = [...bodies, ...rows.map((r) => r.j), h.logLines.join('\n')].join('\n');
    for (const marker of FORBIDDEN) {
      expect(everything, `маркер «${marker}» просочился`).not.toContain(marker);
    }
    expect(everything).toMatch(/\[(ссылка|скрыто|токен|подпись)\]/);
    // Ветки действительно отработали: отказы RD дошли до строк.
    expect(rows.some((r) => /"error_code":\s*"abandoned_local"/.test(r.j))).toBe(true);
    expect(rows.some((r) => /"error_code":\s*"result_unavailable"/.test(r.j))).toBe(true);
    expect(rows.some((r) => /"error_code":\s*"request_not_found"/.test(r.j))).toBe(true);
  });
});
