/**
 * Прогоны RD OCR v1, часть 2 — отправка: заявка на каждый файл, аренда прогона и файла,
 * «превью = отправленному», 429 `client_backlog_full` → пауза и досылка, повтор после
 * обрыва тем же телом и ключом, ветки отказов, сверка файлов, секреты. Настоящий PostgreSQL +
 * подставной RD v1 (`helpers/fake-rd.ts`) + подмена S3, `app.inject`. Живых вызовов RD и
 * OpenRouter нет.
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
    /** Чтений ключа с начала теста и подмена содержимого на N-м чтении. */
    reads: new Map<string, number>(),
    swap: null as { key: string; onRead: number; bytes: Buffer } | null,
  };
});

vi.mock('../../src/domain/storage/s3.signer.js', () => ({
  getObject: async (key: string) => {
    if (hold.s3Fail.has(key)) throw new Error(`S3 GET ${key} failed: HTTP 503 SlowDown`);
    const n = (hold.reads.get(key) ?? 0) + 1;
    hold.reads.set(key, n);
    if (hold.swap && hold.swap.key === key && hold.swap.onRead === n) return hold.swap.bytes;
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
import { rdSlot } from '../../src/domain/rd/limiter.js';
import { rdRunTuning } from '../../src/domain/rd/runs-errors.js';
import * as fx from '../fixtures/rd/files.js';
import { RdHarness, sha256 } from './rd-extraction.harness.js';

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;

const TOKEN = 'rdext_MARKER_TOKEN_a1b2c3d4e5f6';
const SIG = 'MARKERSIG';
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
/** Текст RD, в котором лежит всё, что нельзя показывать. */
const leaky = () =>
  `токен ${TOKEN}; Authorization: Bearer ${TOKEN}; ` +
  `ссылка http://127.0.0.1:1/upload/dococr_abc?X-Amz-Signature=${SIG}abc&X-Amz-Expires=900`;

type Ocr = {
  fileIndex: number;
  phase: string;
  rdState: string | null;
  rdRequestId: string | null;
  nextSendAt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  requestBody: string;
};

suite('прогоны RD OCR v1: отправка (реальный PostgreSQL)', () => {
  const h = new RdHarness(hold);
  const tuningSaved = { ...rdRunTuning };

  beforeAll(() => h.init());
  afterAll(() => h.destroy());
  beforeEach(async () => {
    Object.assign(rdRunTuning, tuningSaved);
    hold.reads.clear();
    hold.swap = null;
    await h.reset();
  });

  // ─── Успех ────────────────────────────────────────────────────────────────

  it('отправка: sha256(байты PUT) == sha256 в теле == превью, заголовки PUT ровно required_headers, тело POST == request_body', async () => {
    const { docId, bytes } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    const previewSha = run.files[0]!.sha256;
    const previewBody = run.ocrRequests![0]!.requestBody;

    const sent = await h.mustSend(run.id);

    expect(sent.phase).toBe('submitted');
    expect(sent.errorMessage).toBeNull();
    expect(sent.errorCode).toBeNull();
    expect(sent.canSend).toBe(false);
    expect(sent.sendInProgress).toBe(false);
    expect(sent.hasResult).toBe(false);
    expect(sent.ocrReady).toBe(false);
    expect(sent.ocrRequests).toHaveLength(1);
    expect(sent.ocrRequests![0]).toMatchObject({
      fileIndex: 0,
      phase: 'submitted',
      rdState: 'uploaded',
      rdRequestId: h.rd.lastRequest()!.id,
      errorCode: null,
      nextSendAt: null,
    });

    expect(h.rd.count('create')).toBe(1);
    expect(h.rd.count('upload')).toBe(1);
    expect(h.rd.count('complete')).toBe(1);
    const req = h.rd.lastRequest()!;
    // Тело POST ушло в RD байт в байт: то же, что в превью и в строке заявки файла.
    expect(req.rawBody).toBe(previewBody);
    expect(req.rawBody).toBe((await h.ocr(run.id, 0)).request_body);
    const up = h.rd.uploaded(req.id)!;
    expect(sha256(up.bytes)).toBe(previewSha);
    expect(sha256(up.bytes)).toBe(JSON.parse(req.rawBody).sha256);
    expect(sha256(up.bytes)).toBe(sha256(bytes));
    // Заголовки PUT — ровно те, что выдал RD (без Authorization и чужих x-amz-*).
    expect(Object.keys(up.headers).sort()).toEqual([
      'content-type',
      'x-amz-meta-created-by',
      'x-amz-meta-request-id',
    ]);
    expect(up.headers['content-type']).toBe('image/jpeg');
    expect(h.rd.calls('upload')[0]!.hasAuthorization).toBe(false);

    const row = (await h.row(run.id))!;
    expect(row.phase).toBe('submitted');
    expect(row.send_lease_until).toBeNull();
    expect(row.submitted_at).not.toBeNull();
    const ocr = await h.ocr(run.id, 0);
    expect(ocr.phase).toBe('submitted');
    expect(ocr.rd_request_id).toBe(req.id);
    expect(ocr.send_lease_until).toBeNull();
    expect(ocr.submitted_at).not.toBeNull();
    expect(Date.parse(ocr.next_poll_at!)).toBeLessThanOrEqual(Date.now() + 2000);
    expect(ocr.last_status).toMatchObject({ state: 'uploaded' });
  });

  it('вырезка: уходят именно сохранённые байты; строки rd_extraction_files остаются (нужны извлечению)', async () => {
    const { docId } = await h.seedCutSegment([2, 3]);
    const run = await h.mustDraft(docId);
    const stored = await h.sql<{ bytes: Buffer }[]>`
      SELECT bytes FROM rd_extraction_files WHERE request_id = ${run.id}`;

    await h.mustSend(run.id);

    const up = h.rd.uploaded(h.rd.lastRequest()!.id)!;
    expect(up.bytes.equals(stored[0]!.bytes)).toBe(true);
    expect(sha256(up.bytes)).toBe(run.files[0]!.sha256);
    expect(fx.pdfPageTexts(up.bytes)).toEqual(['LIST-2', 'LIST-3']);
    // OCR v1: модель извлечения читает те же байты, что ушли в RD, — вырезка не удаляется.
    expect(await h.fileRows(run.id)).toEqual([{ file_index: 0, len: stored[0]!.bytes.length }]);
  });

  it('накладная из 3 фото: три заявки по порядку, у каждой своё тело, свой request_id и свои байты', async () => {
    const { docId, bytes } = await h.seedPhotos(3);
    const run = await h.mustDraft(docId);
    expect(run.canSend).toBe(true);

    const sent = await h.mustSend(run.id);

    expect(h.rd.count('create')).toBe(3);
    expect(h.rd.count('upload')).toBe(3);
    expect(h.rd.count('complete')).toBe(3);
    const ocr = sent.ocrRequests as Ocr[];
    expect(ocr.map((r) => r.phase)).toEqual(['submitted', 'submitted', 'submitted']);
    expect(new Set(ocr.map((r) => r.rdRequestId)).size).toBe(3);
    // По порядку файлов: ключи …:f0, :f1, :f2 в порядке вызовов `POST`.
    const creates = h.rd.calls('create').map((c) => JSON.parse(c.bodyText!).external_request_id);
    expect(creates).toEqual([0, 1, 2].map((i) => `${run.externalRequestId}:f${i}`));
    for (let i = 0; i < 3; i += 1) {
      const req = h.rd.request(ocr[i]!.rdRequestId!)!;
      expect(req.rawBody, `тело файла ${i}`).toBe(run.ocrRequests![i]!.requestBody);
      expect(sha256(h.rd.uploaded(req.id)!.bytes), `байты файла ${i}`).toBe(sha256(bytes[i]!));
    }
    // Прогон один и ждёт RD.
    expect((await h.row(run.id))!.phase).toBe('submitted');
  });

  // ─── Аренда и двойная отправка ────────────────────────────────────────────

  it('двойная отправка — один POST на файл: вторая получает 409', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    const [a, b] = await Promise.all([h.send(run.id), h.send(run.id)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    expect(h.rd.count('create')).toBe(1);
    expect(h.rd.count('upload')).toBe(1);
    expect(h.rd.count('complete')).toBe(1);
    expect((await h.row(run.id))?.phase).toBe('submitted');
  });

  it('повторная отправка уже отправленного — 409 already_sent, в RD ничего не уходит', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    await h.mustSend(run.id);
    const res = await h.send(run.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('already_sent');
    expect(h.rd.count('create')).toBe(1);
  });

  it('живая аренда прогона — 409 без вызова RD; истёкшая — отправка идёт', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    await h.sql`UPDATE rd_extraction_requests
      SET send_lease_until = now() + interval '5 minutes' WHERE id = ${run.id}`;
    const busy = await h.send(run.id);
    expect(busy.statusCode).toBe(409);
    expect(busy.json().error).toBe('send_in_progress');
    expect(h.rd.count('create')).toBe(0);

    await h.sql`UPDATE rd_extraction_requests
      SET send_lease_until = now() - interval '1 minute' WHERE id = ${run.id}`;
    const ok = await h.send(run.id);
    expect(ok.statusCode).toBe(200);
    expect(h.rd.count('create')).toBe(1);
  });

  it('аренду заняли после быстрой проверки, пока отправка ждала очередь, — UPDATE её не берёт: 409, чужая аренда цела', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    // Слот процесса занят: отправка пройдёт быструю проверку и встанет в очередь.
    let release!: () => void;
    const occupied = rdSlot(() => new Promise<void>((resolve) => (release = resolve)));
    const pending = h.send(run.id);
    await new Promise((r) => setTimeout(r, 150));
    await h.sql`UPDATE rd_extraction_requests
      SET send_lease_until = now() + interval '5 minutes' WHERE id = ${run.id}`;
    release();
    await occupied;

    const res = await pending;
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('send_in_progress');
    expect(h.rd.count('create')).toBe(0);
    const lease = Date.parse((await h.row(run.id))!.send_lease_until!);
    expect(lease).toBeGreaterThan(Date.now() + 60_000); // чужая аренда не снята
  });

  it('очередь ограничителя переполнена — 503 rd_busy с понятным текстом, строки прогонов не тронуты', async () => {
    const docs = [
      await h.seedSingle(),
      await h.seedSingle(),
      await h.seedSingle(),
      await h.seedSingle(),
    ];
    const runs = [];
    for (const d of docs) runs.push(await h.mustDraft(d.docId));
    let release!: () => void;
    const occupied = rdSlot(() => new Promise<void>((resolve) => (release = resolve)));
    // Две отправки ждут в очереди (maxQueue 2), третья и сборка черновика — сверх.
    const queued = [h.send(runs[0]!.id), h.send(runs[1]!.id)];
    await new Promise((r) => setTimeout(r, 150));
    const over = await h.send(runs[2]!.id);
    expect(over.statusCode).toBe(503);
    expect(over.json().error).toBe('rd_busy');
    expect(over.json().message).toMatch(/занят/);
    const overDraft = await h.draft(docs[3]!.docId);
    expect(overDraft.statusCode).toBe(503);
    expect((await h.row(runs[2]!.id))!.send_lease_until).toBeNull();
    expect((await h.row(runs[2]!.id))!.phase).toBe('draft');

    release();
    await occupied;
    expect((await Promise.all(queued)).map((r) => r.statusCode)).toEqual([200, 200]);
  });

  it('во время отправки файл под арендой: DTO sendInProgress, canSend: false; по итогу аренда снята', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'upload', delayMs: 600 });
    const pending = h.send(run.id);
    await vi.waitFor(() => expect(h.rd.count('upload')).toBe(1));
    const mid = (await h.getRun(run.id)).json();
    expect(mid.phase).toBe('submitted');
    expect(mid.sendInProgress).toBe(true);
    expect(mid.canSend).toBe(false);
    expect(mid.ocrRequests[0].phase).toBe('pending');
    expect(Date.parse((await h.ocr(run.id, 0)).send_lease_until!)).toBeGreaterThan(Date.now());
    expect((await pending).statusCode).toBe(200);
    expect((await h.ocr(run.id, 0)).send_lease_until).toBeNull();
    expect((await h.getRun(run.id)).json().sendInProgress).toBe(false);
  });

  it('файл под живой арендой не отправляется второй раз: остальные файлы уходят, этот ждёт', async () => {
    const { docId } = await h.seedPhotos(3);
    const run = await h.mustDraft(docId);
    // Чужой отправитель держит файл 1 (аренда в будущем).
    await h.sql`UPDATE rd_ocr_requests SET send_lease_until = now() + interval '5 minutes'
      WHERE run_id = ${run.id} AND file_index = 1`;

    const sent = await h.mustSend(run.id);

    expect((sent.ocrRequests as Ocr[]).map((r) => r.phase)).toEqual([
      'submitted',
      'pending',
      'submitted',
    ]);
    expect(h.rd.count('create')).toBe(2);
    expect(sent.sendInProgress).toBe(true); // файл 1 отправляет кто-то другой
  });

  // ─── 429 client_backlog_full: пауза и досылка ─────────────────────────────

  it('429 client_backlog_full на втором файле: он и третий ждут next_send_at = now + Retry-After, прогон submitted, третий даже не пробуется', async () => {
    h.rd.setMaxOpenRequests(1, 30);
    const { docId } = await h.seedPhotos(3);
    const run = await h.mustDraft(docId);

    const res = await h.send(run.id);
    expect(res.statusCode).toBe(200);
    const sent = res.json();
    expect(sent.phase).toBe('submitted');
    const ocr = sent.ocrRequests as Ocr[];
    expect(ocr.map((r) => r.phase)).toEqual(['submitted', 'pending', 'pending']);
    // Первый ушёл; второй упёрся в потолок; третий не пробовался (RD не молотим).
    expect(h.rd.count('create')).toBe(2);
    expect(ocr[1]!.errorCode).toBe('client_backlog_full');
    expect(ocr[1]!.errorMessage).toMatch(/через 30 с/);
    const wait1 = Date.parse(ocr[1]!.nextSendAt!) - Date.now();
    expect(wait1).toBeGreaterThan(20_000);
    expect(wait1).toBeLessThan(35_000);
    expect(Date.parse(ocr[2]!.nextSendAt!)).toBeGreaterThanOrEqual(
      Date.parse(ocr[1]!.nextSendAt!) - 1000,
    );
    expect(ocr[2]!.errorCode).toBeNull(); // ждёт молча, ошибка — только у файла, получившего 429
    expect(sent.canSend).toBe(false);

    // Пока пауза не вышла, опрос не досылает.
    await h.getRun(run.id);
    expect(h.rd.count('create')).toBe(2);
  });

  it('потолок maxOpenRequests = 1: накладная из 3 фото доходит до конца, досылка идёт по мере освобождения места', async () => {
    h.rd.setMaxOpenRequests(1, 30);
    const { docId, bytes } = await h.seedPhotos(3);
    const run = await h.mustDraft(docId);
    await h.mustSend(run.id);

    let detail = (await h.getRun(run.id)).json();
    for (let round = 0; round < 8 && detail.phase !== 'finished'; round += 1) {
      await h.finishAtRd(run.id); // RD закончил то, что у него открыто
      detail = (await h.pollRun(run.id)).json(); // срок опроса и паузы вышли
    }

    expect(detail.phase).toBe('finished');
    expect(detail.errorCode).toBeNull();
    expect(detail.ocrReady).toBe(true);
    expect(detail.rdState).toBe('completed');
    const ocr = detail.ocrRequests as Ocr[];
    expect(ocr.map((r) => r.phase)).toEqual(['finished', 'finished', 'finished']);
    expect(ocr.map((r) => r.rdState)).toEqual(['completed', 'completed', 'completed']);
    for (let i = 0; i < 3; i += 1) {
      const req = h.rd.requestByExternalId(`${run.externalRequestId}:f${i}`)!;
      // Каждая заявка заведена один раз; тело — то же, что в превью; байты — свои.
      expect(req.rawBody).toBe(run.ocrRequests![i]!.requestBody);
      expect(sha256(h.rd.uploaded(req.id)!.bytes)).toBe(sha256(bytes[i]!));
    }
    expect(h.rd.requests.size).toBe(3);
  });

  it('429 rate_limited — то же ожидание по Retry-After, попытка не тратится', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'create', status: 429, code: 'rate_limited', retryAfter: 40 });

    const sent = await h.mustSend(run.id);
    const ocr = sent.ocrRequests as Ocr[];
    expect(sent.phase).toBe('submitted');
    expect(ocr[0]).toMatchObject({ phase: 'pending', errorCode: 'rate_limited' });
    const wait = Date.parse(ocr[0]!.nextSendAt!) - Date.now();
    expect(wait).toBeGreaterThan(30_000);
    expect(wait).toBeLessThan(45_000);

    // Пауза вышла — досылка тем же телом, ошибка обнуляется.
    h.rd.clearFailures();
    await h.makeSendDue(run.id);
    const after = (await h.getRun(run.id)).json();
    expect(after.ocrRequests[0]).toMatchObject({ phase: 'submitted', errorCode: null });
    expect(h.rd.count('create')).toBe(2);
    expect(h.rd.calls('create')[1]!.bodyText).toBe(run.ocrRequests![0]!.requestBody);
  });

  it('429 с большим Retry-After на complete (заявка в RD уже заведена): пауза не больше 300 с; на create (заявки ещё нет) потолок прежний — час', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'complete', status: 429, code: 'rate_limited', retryAfter: 3000 });
    const sent = await h.mustSend(run.id);
    const ocr = sent.ocrRequests as Ocr[];
    expect(ocr[0]).toMatchObject({ phase: 'pending', errorCode: 'rate_limited' });
    expect((await h.ocr(run.id, 0)).rd_request_id).not.toBeNull();
    const wait = Date.parse(ocr[0]!.nextSendAt!) - Date.now();
    expect(wait).toBeGreaterThan(250_000);
    expect(wait).toBeLessThanOrEqual(302_000);

    const other = await h.seedSingle();
    const run2 = await h.mustDraft(other.docId);
    h.rd.inject({ op: 'create', status: 429, code: 'rate_limited', retryAfter: 3000 });
    const sent2 = await h.mustSend(run2.id);
    const wait2 = Date.parse((sent2.ocrRequests as Ocr[])[0]!.nextSendAt!) - Date.now();
    expect(wait2).toBeGreaterThan(2_900_000);
  });

  // ─── Сбои, обрыв и повтор ─────────────────────────────────────────────────

  it('сбой загрузки (S3 5xx): файл pending с паузой, rd_request_id записан; досылка — тем же телом и request_id', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'upload', status: 400, s3Code: 'EntityTooSmall' });

    const failed = await h.send(run.id);
    expect(failed.statusCode).toBe(200); // прогон принят; ход файла — в ocrRequests
    const ocr = (await h.ocr(run.id, 0))!;
    expect(ocr.phase).toBe('pending');
    expect(ocr.send_lease_until).toBeNull();
    expect(ocr.rd_request_id).toBe(h.rd.lastRequest()!.id);
    expect(ocr.error_code).toBe('EntityTooSmall');
    expect(ocr.error_message).toMatch(/EntityTooSmall/);
    expect(Date.parse(ocr.next_send_at!)).toBeGreaterThan(Date.now());
    expect((await h.row(run.id))!.phase).toBe('submitted');

    // Пока пауза не вышла — ничего не уходит; вышла — досылка.
    await h.getRun(run.id);
    expect(h.rd.count('create')).toBe(1);
    await h.makeSendDue(run.id);
    const ok = (await h.getRun(run.id)).json();
    expect(ok.ocrRequests[0]).toMatchObject({ phase: 'submitted', errorCode: null });
    // Заявка в RD одна (duplicate), тело обоих POST одно и то же, байты загружены повторно.
    expect(h.rd.requests.size).toBe(1);
    const creates = h.rd.calls('create');
    expect(creates).toHaveLength(2);
    expect(creates[0]!.bodyText).toBe(run.ocrRequests![0]!.requestBody);
    expect(creates[1]!.bodyText).toBe(run.ocrRequests![0]!.requestBody);
    expect((await h.ocr(run.id, 0)).rd_request_id).toBe(ocr.rd_request_id);
  });

  it('обрыв посреди отправки (аренда файла осталась и истекла): повтор тем же телом, тот же request_id, свежая ссылка', async () => {
    const { docId, bytes } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    // «Процесс умер» после POST и до PUT: заявка у RD заведена, у файла — живая аренда.
    h.rd.inject({ op: 'upload', drop: true, times: 10 });
    await h.mustSend(run.id);
    h.rd.clearFailures();
    const first = await h.ocr(run.id, 0);
    expect(first.phase).toBe('pending');
    const rdId = first.rd_request_id!;
    expect(h.rd.request(rdId)!.state).toBe('uploading');
    await h.sql`UPDATE rd_ocr_requests
      SET send_lease_until = now() + interval '5 minutes', next_send_at = NULL
      WHERE run_id = ${run.id}`;
    const createsBefore = h.rd.count('create');

    // Пока аренда жива, файл никто не трогает.
    await h.getRun(run.id);
    expect(h.rd.count('create')).toBe(createsBefore);

    // Аренда истекла (рестарт API): опрос досылает тем же телом.
    await h.sql`UPDATE rd_ocr_requests SET send_lease_until = now() - interval '1 second'
      WHERE run_id = ${run.id}`;
    const res = (await h.getRun(run.id)).json();
    expect(res.ocrRequests[0]).toMatchObject({ phase: 'submitted', rdRequestId: rdId });
    expect(h.rd.count('create')).toBe(createsBefore + 1);
    expect(h.rd.calls('create').at(-1)!.bodyText).toBe(run.ocrRequests![0]!.requestBody);
    expect(h.rd.requests.size).toBe(1); // тот же request_id, не вторая заявка
    expect(sha256(h.rd.uploaded(rdId)!.bytes)).toBe(sha256(bytes));
  });

  it('прошлый complete прошёл, ответ потерялся: повторный POST вернул «после uploading» — сразу submitted без загрузки', async () => {
    const { docId, bytes } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'upload', status: 400, s3Code: 'EntityTooSmall' });
    await h.mustSend(run.id);
    const rdId = (await h.ocr(run.id, 0)).rd_request_id!;

    // «Прошлая попытка» дошла до конца у RD, а мы об этом не узнали.
    const { createRdClient } = await import('../../src/domain/rd/client.js');
    const client = createRdClient(h.rd.clientConfig());
    const again = await client.createRequest(run.ocrRequests![0]!.requestBody);
    await client.uploadFile(again.request.upload!, bytes);
    await client.completeRequest(again.request.requestId);
    const uploadsBefore = h.rd.count('upload');
    const completesBefore = h.rd.count('complete');

    await h.makeSendDue(run.id);
    const ok = (await h.getRun(run.id)).json();
    expect(ok.ocrRequests[0]).toMatchObject({ phase: 'submitted', rdRequestId: rdId });
    expect(h.rd.count('upload')).toBe(uploadsBefore);
    expect(h.rd.count('complete')).toBe(completesBefore);
  });

  it('повторный POST вернул expired — файл закрыт с upload_expired, прогон завершён, документ свободен', async () => {
    const { docId } = await h.seedCutSegment([1, 2]);
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'upload', status: 400, s3Code: 'EntityTooSmall' });
    await h.mustSend(run.id);
    h.rd.setState(h.rd.lastRequest()!.id, 'expired');

    await h.makeSendDue(run.id);
    const res = (await h.getRun(run.id)).json();
    expect(res.ocrRequests[0]).toMatchObject({
      phase: 'finished',
      rdState: 'expired',
      errorCode: 'upload_expired',
    });
    expect(res.phase).toBe('finished');
    expect(res.errorCode).toBe('upload_expired');
    expect(res.finishedAt).not.toBeNull();
    // Журнал: одна запись о закрытии файла.
    expect(h.logLines.join('\n').match(/файл закрыт с ошибкой при отправке/g)).toHaveLength(1);
    expect((await h.draft(docId)).statusCode).toBe(201);
  });

  it('повторный POST вернул failed — не закрываем локально: файл submitted, опрос заберёт error.code RD', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'upload', status: 400, s3Code: 'EntityTooSmall' });
    await h.mustSend(run.id);
    // Прошлый complete прошёл, а RD разобрал файл и закрыл заявку ошибкой.
    h.rd.fail(h.rd.lastRequest()!.id, 'corrupt_file', 'файл повреждён');

    await h.makeSendDue(run.id);
    const sent = (await h.getRun(run.id)).json(); // досылка → submitted; тот же GET уже не опрашивает
    expect(sent.ocrRequests[0]).toMatchObject({ phase: 'submitted' });
    expect(h.rd.count('upload')).toBe(1); // ссылок не разбирали, ничего не загружали

    const polled = (await h.pollRun(run.id)).json();
    expect(polled.phase).toBe('finished');
    expect(polled.errorCode).toBe('corrupt_file'); // код RD, а не наш общий rd_failed
    expect(polled.ocrRequests[0]).toMatchObject({ rdState: 'failed', errorCode: 'corrupt_file' });
  });

  it('RD отверг тело заявки (422/413/409 на create) — файл закрыт с кодом, прогон завершён; 5xx и 429 — ждут', async () => {
    for (const [status, code] of [
      [422, 'invalid_request'],
      [413, 'file_too_large'],
      [409, 'request_conflict'],
    ] as const) {
      await h.reset();
      const { docId } = await h.seedSingle();
      const run = await h.mustDraft(docId);
      h.rd.inject({ op: 'create', status, code });
      const res = await h.send(run.id);
      expect(res.statusCode).toBe(200);
      const dto = res.json();
      expect(dto.ocrRequests[0], `${status} ${code}`).toMatchObject({
        phase: 'finished',
        errorCode: code,
      });
      expect(dto.ocrRequests[0].errorMessage).toMatch(/нужен новый прогон/);
      expect(dto.phase).toBe('finished');
      expect(dto.errorCode).toBe(code);
      expect(h.rd.count('create')).toBe(1); // без повторов
    }
    for (const spec of [
      { status: 503, code: 'storage_unavailable', times: 5 },
      { status: 429, code: 'rate_limited', retryAfter: 30 },
    ]) {
      await h.reset();
      const { docId } = await h.seedSingle();
      const run = await h.mustDraft(docId);
      h.rd.inject({ op: 'create', ...spec });
      const dto = (await h.send(run.id)).json();
      expect(dto.phase).toBe('submitted');
      expect(dto.ocrRequests[0]).toMatchObject({ phase: 'pending', errorCode: spec.code });
      expect(Date.parse(dto.ocrRequests[0].nextSendAt)).toBeGreaterThan(Date.now());
    }
  });

  it('404 document_ocr_disabled: файл ждёт (приём выключен), потом отправка проходит', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'create', status: 404, code: 'document_ocr_disabled' });

    const dto = (await h.send(run.id)).json();
    expect(dto.phase).toBe('submitted');
    expect(dto.ocrRequests[0]).toMatchObject({
      phase: 'pending',
      errorCode: 'document_ocr_disabled',
    });
    expect(Date.parse(dto.ocrRequests[0].nextSendAt)).toBeGreaterThan(Date.now() + 30_000);

    await h.makeSendDue(run.id);
    const ok = (await h.getRun(run.id)).json();
    expect(ok.ocrRequests[0]).toMatchObject({ phase: 'submitted', errorCode: null });
  });

  it('5xx на create после быстрых повторов — файл ждёт с паузой, прогон submitted', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'create', status: 503, code: 'database_unavailable', times: 10 });
    const dto = (await h.send(run.id)).json();
    expect(dto.phase).toBe('submitted');
    expect(dto.ocrRequests[0]).toMatchObject({
      phase: 'pending',
      errorCode: 'database_unavailable',
    });
    expect(h.rd.count('create')).toBeLessThanOrEqual(4); // начальный + быстрые повторы клиента
  });

  it('401/403 от RD — файл ждёт RD_ACCESS_DENIED_PAUSE_SEC с кодом rd_access_denied, повторов нет, остальные файлы не пробуются', async () => {
    for (const [status, code] of [
      [401, 'invalid_principal'],
      [403, 'project_forbidden'],
    ] as const) {
      await h.reset();
      const { docId } = await h.seedPhotos(2);
      const run = await h.mustDraft(docId);
      h.rd.inject({ op: 'create', status, code });
      const res = await h.send(run.id);
      expect(res.statusCode).toBe(200); // наш ответ — не 401/403: веб не разлогинит админа
      const dto = res.json();
      expect(h.rd.count('create')).toBe(1); // без повторов, второй файл не пробовался
      expect(dto.ocrRequests[0]).toMatchObject({ phase: 'pending', errorCode: 'rd_access_denied' });
      expect(dto.ocrRequests[0].errorMessage).toMatch(/ошибка доступа к RD/i);
      const wait = Date.parse(dto.ocrRequests[0].nextSendAt) - Date.now();
      expect(wait).toBeGreaterThan(50_000);
      expect(wait).toBeLessThan(65_000);
      expect(dto.ocrRequests[1].phase).toBe('pending');
      expect(dto.ocrRequests[1].nextSendAt).not.toBeNull();
    }
  });

  it('один файл из трёх отвергнут (422): остальные уходят, прогон закрывается ocr_incomplete без ocrReady', async () => {
    const { docId } = await h.seedPhotos(3);
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'create', skip: 1, status: 422, code: 'invalid_request' });

    const sent = (await h.send(run.id)).json();
    const ocr = sent.ocrRequests as Ocr[];
    expect(ocr.map((r) => r.phase)).toEqual(['submitted', 'finished', 'submitted']);
    expect(ocr[1]).toMatchObject({ errorCode: 'invalid_request' });
    expect(sent.phase).toBe('submitted');

    await h.finishAtRd(run.id);
    const done = (await h.pollRun(run.id)).json();
    expect(done.phase).toBe('finished');
    expect(done.errorCode).toBe('ocr_incomplete');
    expect(done.errorMessage).toMatch(/файлы: 2 из 3/);
    expect(done.rdState).toBeNull(); // не «completed_with_issues»: подпись — по коду ocr_incomplete
    expect(done.ocrReady).toBe(false);
    expect(done.hasResult).toBe(true);
  });

  it('422 на complete (size_mismatch): один повтор за свежей ссылкой; второй отказ — файл закрыт, заявка в RD отменена', async () => {
    const { docId } = await h.seedCutSegment([1, 2]);
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'complete', status: 422, code: 'size_mismatch' });
    const ok = (await h.send(run.id)).json();
    expect(ok.ocrRequests[0].phase).toBe('submitted');
    expect(h.rd.count('create')).toBe(2);
    expect(h.rd.count('upload')).toBe(2);

    const second = await h.seedCutSegment([1, 2]);
    const run2 = await h.mustDraft(second.docId);
    h.rd.inject({ op: 'complete', status: 422, code: 'size_mismatch', times: 2 });
    const res = (await h.send(run2.id)).json();
    expect(res.ocrRequests[0]).toMatchObject({ phase: 'finished', errorCode: 'size_mismatch' });
    expect(res.phase).toBe('finished');
    expect(h.rd.count('cancel')).toBe(1);
    expect((await h.draft(second.docId)).statusCode).toBe(201);
  });

  it('422 content_mismatch на complete — ключ сгорел: файл закрыт сразу, заявка в RD отменена', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'complete', status: 422, code: 'content_mismatch' });
    const res = (await h.send(run.id)).json();
    expect(res.ocrRequests[0]).toMatchObject({ phase: 'finished', errorCode: 'content_mismatch' });
    expect(res.ocrRequests[0].rdRequestId).toBe(h.rd.lastRequest()!.id);
    expect(h.rd.count('upload')).toBe(1);
    expect(h.rd.count('cancel')).toBe(1);
  });

  it('409 upload_missing на complete: один повторный POST за ссылкой, дозагрузка файла и complete ещё раз', async () => {
    const { docId } = await h.seedPhotos(2);
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'complete', status: 409, code: 'upload_missing', skip: 1 });

    const ok = await h.send(run.id);
    expect(ok.statusCode).toBe(200);
    // Файл 0: create, upload, complete. Файл 1: create, upload, complete (upload_missing),
    // create, upload, complete.
    expect(h.rd.count('create')).toBe(3);
    expect(h.rd.count('upload')).toBe(3);
    expect(h.rd.count('complete')).toBe(3);
    expect((ok.json().ocrRequests as Ocr[]).map((r) => r.phase)).toEqual([
      'submitted',
      'submitted',
    ]);
  });

  it('второй upload_missing подряд — файл ждёт (повтор позже), в тексте номер файла; повторных POST больше одного нет', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'complete', status: 409, code: 'upload_missing', times: 2 });

    const res = (await h.send(run.id)).json();
    expect(res.ocrRequests[0]).toMatchObject({ phase: 'pending', errorCode: 'upload_missing' });
    expect(res.ocrRequests[0].errorMessage).toContain('файл 1');
    expect(h.rd.count('create')).toBe(2);
    expect((await h.ocr(run.id, 0)).send_lease_until).toBeNull();
  });

  it('истёкшая ссылка загрузки: один повторный POST и дозагрузка; второй отказ — файл ждёт, не «ошибка доступа»', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'upload', status: 403, s3Code: 'ExpiredToken' });
    const ok = (await h.send(run.id)).json();
    expect(ok.ocrRequests[0].phase).toBe('submitted');
    expect(h.rd.count('create')).toBe(2);
    expect(h.rd.count('upload')).toBe(2);

    const second = await h.seedSingle();
    const run2 = await h.mustDraft(second.docId);
    h.rd.inject({ op: 'upload', status: 403, s3Code: 'ExpiredToken', times: 2 });
    const before = h.rd.count('create');
    const res = (await h.send(run2.id)).json();
    expect(h.rd.count('create') - before).toBe(2); // начальный + один повторный
    expect(res.ocrRequests[0]).toMatchObject({ phase: 'pending', errorCode: 'ExpiredToken' });
  });

  it('бюджет отправки: RD не успел — файл pending, досылка продолжится; ответ 200, аренда снята', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    rdRunTuning.sendBudgetMs = 400;
    h.rd.inject({ op: 'upload', delayMs: 1500 });

    const res = await h.send(run.id);
    expect(res.statusCode).toBe(200);
    const ocr = await h.ocr(run.id, 0);
    expect(ocr.phase).toBe('pending');
    expect(ocr.send_lease_until).toBeNull();
    expect(ocr.error_code).toBe('send_timeout');

    // Следующий опрос досылает (пауза нулевая), заявка у RD та же.
    rdRunTuning.sendBudgetMs = tuningSaved.sendBudgetMs;
    await new Promise((r) => setTimeout(r, 1700)); // задержанный PUT у подставного RD дошёл
    const after = (await h.getRun(run.id)).json();
    expect(after.ocrRequests[0]).toMatchObject({ phase: 'submitted', errorCode: null });
    expect(h.rd.requests.size).toBe(1);
  });

  // ─── Файлы изменились ─────────────────────────────────────────────────────

  it('sha256 файла «как есть» не совпал — 409 file_changed, прогон остаётся черновиком, заявка в RD не заводится', async () => {
    const { docId, key, bytes } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    // Тот же размер, другое содержимое: размер сверку бы пропустил.
    const changed = Buffer.from(bytes);
    changed[changed.length - 1] = changed[changed.length - 1]! ^ 0xff;
    hold.objects.set(key, changed);

    const res = await h.send(run.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('file_changed');
    expect(res.json().message).toMatch(/изменился/);
    expect(h.rd.count('create')).toBe(0);
    const row = (await h.row(run.id))!;
    expect(row.phase).toBe('draft');
    expect(row.send_lease_until).toBeNull();
    expect(row.error_code).toBe('file_changed');
    expect((await h.ocr(run.id, 0)).phase).toBe('pending');
  });

  it('несколько файлов: изменился один — не уходит ни один (сверка до отправки)', async () => {
    const { docId, keys, bytes } = await h.seedPhotos(3);
    const run = await h.mustDraft(docId);
    const changed = Buffer.from(bytes[2]!);
    changed[changed.length - 1] = changed[changed.length - 1]! ^ 0xff;
    hold.objects.set(keys[2]!, changed);

    const res = await h.send(run.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('file_changed');
    expect(h.rd.count('create')).toBe(0);
    expect((await h.row(run.id))!.phase).toBe('draft');
  });

  it('вложение исчезло из хранилища — 409 file_changed без S3-ключа; вернули — отправка проходит', async () => {
    const { docId, key, bytes } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    hold.objects.delete(key);
    const gone = await h.send(run.id);
    expect(gone.statusCode).toBe(409);
    expect(gone.json().error).toBe('file_changed');
    expect(gone.body).not.toContain(key);

    hold.objects.set(key, bytes);
    expect((await h.send(run.id)).statusCode).toBe(200);
  });

  it('неожиданный сбой после захвата аренды снимает её (не держит 6 минут): 500 rd_internal_error, в строке причина', async () => {
    const { docId } = await h.seedCutSegment([1, 2]);
    const run = await h.mustDraft(docId);
    // Сверка вырезок идёт SQL-запросом `execute`: он падает чужой ошибкой драйвера.
    const spy = vi.spyOn(h.app.db, 'execute').mockRejectedValueOnce(
      Object.assign(new Error('Failed query: select ... params: SECRET-PD'), {
        cause: { code: '08006' },
      }),
    );
    try {
      const res = await h.send(run.id);
      expect(res.statusCode).toBe(500);
      expect(res.json().error).toBe('rd_internal_error');
      expect(res.body).not.toContain('SECRET-PD');
    } finally {
      spy.mockRestore();
    }
    const row = (await h.row(run.id))!;
    expect(row.phase).toBe('draft');
    expect(row.send_lease_until).toBeNull();
    expect(row.error_code).toBe('send_internal_error');
    expect(h.rd.count('create')).toBe(0);
    expect(h.logLines.join('\n')).not.toContain('SECRET-PD');
  });

  it('сбой хранилища (S3 503) при сверке — 409 storage_failed без S3-ключа, заявка в RD не заводится; потом отправка проходит', async () => {
    const { docId, key } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    hold.s3Fail.add(key);

    const res = await h.send(run.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('storage_failed');
    expect(res.body).not.toContain(key);
    expect(h.rd.count('create')).toBe(0);
    const row = (await h.row(run.id))!;
    expect(row.phase).toBe('draft');
    expect(row.send_lease_until).toBeNull();
    expect(row.error_code).toBe('storage_failed');
    expect(row.error_message).not.toContain(key);
    expect(h.logLines.join('\n')).not.toContain(key);

    hold.s3Fail.clear();
    expect((await h.send(run.id)).statusCode).toBe(200);
  });

  it('файл изменился между сверкой и отправкой файла — файл закрыт file_changed, заявка в RD не заводится', async () => {
    const { docId, key, bytes } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    // Чтения после сборки превью: 1-е — сверка до перехода, 2-е — чтение файла для отправки.
    hold.reads.clear();
    const changed = Buffer.from(bytes);
    changed[0] = 0x00;
    hold.swap = { key, onRead: 2, bytes: changed };

    const res = await h.send(run.id);
    expect(res.statusCode).toBe(200);
    const dto = res.json();
    expect(dto.ocrRequests[0]).toMatchObject({ phase: 'finished', errorCode: 'file_changed' });
    expect(dto.ocrRequests[0].errorMessage).toMatch(/изменился/);
    expect(dto.phase).toBe('finished');
    expect(dto.errorCode).toBe('file_changed');
    expect(h.rd.count('create')).toBe(0);
  });

  // ─── Прогон исчез посреди отправки ────────────────────────────────────────

  it('документ удалили посреди отправки — запись файла пуста: best-effort cancel, 404, ничего не сохранено', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'complete', delayMs: 500 });
    const pending = h.send(run.id);
    await vi.waitFor(() => expect(h.rd.count('complete')).toBe(1));
    await h.sql`DELETE FROM source_documents WHERE id = ${docId}`;

    const res = await pending;
    expect(res.statusCode).toBe(404);
    expect(await h.row(run.id)).toBeNull();
    expect(await h.ocrRows(run.id)).toEqual([]);
    expect(h.rd.count('cancel')).toBe(1);
  });

  it('запись файла пуста, но заявка уже submitted с тем же rd_request_id — cancel НЕ шлём', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'complete', delayMs: 500 });
    const pending = h.send(run.id);
    await vi.waitFor(() => expect(h.rd.count('complete')).toBe(1));
    // «Другой отправитель после истёкшей аренды» успел раньше.
    await h.sql`UPDATE rd_ocr_requests
      SET phase = 'submitted', submitted_at = now(), send_lease_until = NULL, next_poll_at = now(),
          rd_state = 'uploaded'
      WHERE run_id = ${run.id}`;

    const res = await pending;
    expect(res.statusCode).toBe(200);
    expect(res.json().phase).toBe('submitted');
    expect(h.rd.count('cancel')).toBe(0);
  });

  // ─── Секреты ──────────────────────────────────────────────────────────────

  it('маркеры токена и ссылки не попадают в ответы маршрутов, error_message, строки прогона и заявок файлов и вывод логгера', async () => {
    await h.reset({ token: TOKEN, signaturePrefix: SIG });
    const bodies: string[] = [];
    const keep = <T extends { body: string }>(res: T): T => {
      bodies.push(res.body);
      return res;
    };

    const branches: Array<() => void> = [
      () =>
        h.rd.inject({
          op: 'create',
          status: 429,
          code: 'client_backlog_full',
          message: leaky(),
          retryAfter: 9,
        }),
      () => h.rd.inject({ op: 'create', status: 403, code: 'scope_forbidden', message: leaky() }),
      () => h.rd.inject({ op: 'create', status: 500, message: leaky(), times: 4 }),
      () => h.rd.inject({ op: 'create', status: 422, code: 'invalid_request', message: leaky() }),
      () => h.rd.inject({ op: 'upload', status: 400, s3Code: 'EntityTooSmall' }),
      () => h.rd.inject({ op: 'upload', status: 403, s3Code: 'ExpiredToken', times: 2 }),
      () =>
        h.rd.inject({ op: 'complete', status: 422, code: 'content_mismatch', message: leaky() }),
      () =>
        h.rd.inject({
          op: 'complete',
          status: 409,
          code: 'upload_missing',
          message: leaky(),
          times: 2,
        }),
      () =>
        h.rd.inject({ op: 'create', envelope: 'html', status: 502, message: leaky(), times: 4 }),
    ];
    const runIds: string[] = [];
    for (const arm of branches) {
      h.rd.clearFailures();
      const { docId } = await h.seedSingle();
      const run = keep(await h.draft(docId)).json() as { id: string };
      runIds.push(run.id);
      arm();
      keep(await h.send(run.id));
      keep(await h.getRun(run.id));
      keep(await h.runs(docId));
      // и удачная досылка после паузы
      h.rd.clearFailures();
      await h.makeSendDue(run.id);
      keep(await h.getRun(run.id));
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
    // Тексты RD с ссылками и токеном действительно прошли через ветки — и были вычищены.
    expect(everything).toMatch(/\[(ссылка|скрыто|токен|подпись)\]/);
    expect(bodies.length).toBeGreaterThan(20);
    expect(h.logLines.length).toBeGreaterThan(0);
  });
});
