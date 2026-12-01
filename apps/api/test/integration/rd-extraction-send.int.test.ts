/**
 * Прогоны RD (Б3), часть 2 — отправка черновика: аренда, одна заявка в RD при
 * двойной отправке, повтор тем же ключом, ветки отказов (план, п. 1.5), сверка
 * файлов, несколько файлов по `file_index`, утечки секретов. Настоящий
 * PostgreSQL + подставной RD (`helpers/fake-rd.ts`) + подмена S3, `app.inject`.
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
    /** RD выдаёт ссылки в обратном порядке: сопоставлять по позиции нельзя, только по file_index. */
    reverseUploads: false,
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
    createRdClient: (cfg: never, opts: object = {}) => {
      const client = actual.createRdClient(cfg, {
        sleep: async () => undefined,
        ...(hold.clientTimeouts ? { timeouts: hold.clientTimeouts } : {}),
        ...opts,
      });
      if (!hold.reverseUploads) return client;
      return {
        ...client,
        createRequest: async (...args: Parameters<typeof client.createRequest>) => {
          const res = await client.createRequest(...args);
          return {
            ...res,
            request: { ...res.request, uploads: [...res.request.uploads].reverse() },
          };
        },
      };
    },
  };
});

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRdClient } from '../../src/domain/rd/client.js';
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
  '/upload/dex_',
  'Bearer rdext',
  'StringToSign',
  'SignatureProvided',
  'x-amz-meta',
];
/** Текст RD, в котором лежит всё, что нельзя показывать. */
const leaky = () =>
  `токен ${TOKEN}; Authorization: Bearer ${TOKEN}; ` +
  `ссылка http://127.0.0.1:1/upload/dex_abc/0?X-Amz-Signature=${SIG}abc&X-Amz-Expires=900`;

suite('прогоны RD: отправка (реальный PostgreSQL)', () => {
  const h = new RdHarness(hold);
  const tuningSaved = { ...rdRunTuning };

  beforeAll(() => h.init());
  afterAll(() => h.destroy());
  beforeEach(async () => {
    Object.assign(rdRunTuning, tuningSaved);
    hold.reverseUploads = false;
    await h.reset();
  });

  // ─── Успех ────────────────────────────────────────────────────────────────

  it('отправка: sha256(байты PUT) == sha256 в теле == превью, заголовки PUT ровно required_headers', async () => {
    const { docId, bytes } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    const previewSha = run.files[0]!.sha256;

    const sent = await h.mustSend(run.id);

    expect(sent.phase).toBe('submitted');
    expect(sent.rdState).toBe('uploaded');
    expect(sent.errorMessage).toBeNull();
    expect(sent.errorCode).toBeNull();
    expect(sent.canSend).toBe(false);
    expect(sent.sendInProgress).toBe(false);
    expect(sent.hasResult).toBe(false);
    expect(sent.rdRequestId).toBe(h.rd.lastRequest()!.id);

    expect(h.rd.count('create')).toBe(1);
    expect(h.rd.count('upload')).toBe(1);
    expect(h.rd.count('complete')).toBe(1);
    const req = h.rd.lastRequest()!;
    // Тело POST ушло в RD байт в байт.
    expect(req.rawBody).toBe(run.requestBody);
    const up = h.rd.uploaded(req.id, 0)!;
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
    expect(row.rd_request_id).toBe(req.id);
    expect(row.send_lease_until).toBeNull();
    expect(row.submitted_at).not.toBeNull();
    expect(Date.parse(row.next_poll_at!)).toBeLessThanOrEqual(Date.now() + 2000);
    expect(row.last_status).toMatchObject({ state: 'uploaded' });
  });

  it('вырезка: уходят именно сохранённые байты, после отправки строки rd_extraction_files удалены', async () => {
    const { docId } = await h.seedCutSegment([2, 3]);
    const run = await h.mustDraft(docId);
    const stored = await h.sql<{ bytes: Buffer }[]>`
      SELECT bytes FROM rd_extraction_files WHERE request_id = ${run.id}`;

    await h.mustSend(run.id);

    const up = h.rd.uploaded(h.rd.lastRequest()!.id, 0)!;
    expect(up.bytes.equals(stored[0]!.bytes)).toBe(true);
    expect(sha256(up.bytes)).toBe(run.files[0]!.sha256);
    expect(fx.pdfPageTexts(up.bytes)).toEqual(['LIST-2', 'LIST-3']);
    expect(await h.fileRows(run.id)).toEqual([]);
  });

  it('несколько файлов с features.files: уходит files[], загружаются все файлы по file_index', async () => {
    const { docId, bytes } = await h.seedPhotos(3);
    const run = await h.mustDraft(docId);
    expect(run.canSend).toBe(true);

    await h.mustSend(run.id);

    const req = h.rd.lastRequest()!;
    const body = JSON.parse(req.rawBody);
    expect(body.files).toHaveLength(3);
    expect(body).not.toHaveProperty('file_name');
    expect(h.rd.count('upload')).toBe(3);
    expect(h.rd.count('complete')).toBe(1);
    for (let i = 0; i < 3; i += 1) {
      expect(sha256(h.rd.uploaded(req.id, i)!.bytes)).toBe(sha256(bytes[i]!));
      expect(body.files[i].sha256).toBe(sha256(bytes[i]!));
    }
    expect(h.rd.calls('upload').map((c) => c.path.split('/').pop())).toEqual(['0', '1', '2']);
  });

  it('ссылки загрузки сопоставляются с файлами по file_index, а не по позиции (RD выдал их в обратном порядке)', async () => {
    const { docId, bytes } = await h.seedPhotos(3);
    const run = await h.mustDraft(docId);
    hold.reverseUploads = true;

    await h.mustSend(run.id);

    const req = h.rd.lastRequest()!;
    for (let i = 0; i < 3; i += 1) {
      expect(sha256(h.rd.uploaded(req.id, i)!.bytes), `файл ${i}`).toBe(sha256(bytes[i]!));
    }
  });

  it('подсказку сменили после черновика — в RD уходит подсказка черновика', async () => {
    const { docId } = await h.seedSingle();
    await h.setHint('Подсказка 1');
    const run = await h.mustDraft(docId);
    await h.setHint('Подсказка 2');
    expect((await h.getRun(run.id)).json().promptHintChanged).toBe(true);

    await h.mustSend(run.id);

    const req = h.rd.lastRequest()!;
    expect(req.promptHint).toBe('Подсказка 1');
    expect(req.rawBody).toBe(run.requestBody);
    expect(req.rawBody).not.toContain('Подсказка 2');
  });

  // ─── Аренда и двойная отправка ────────────────────────────────────────────

  it('двойная отправка — один POST в RD: вторая получает 409', async () => {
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

  it('живая аренда — 409 без вызова RD; истёкшая — отправка идёт', async () => {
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

    release();
    await occupied;
    expect((await Promise.all(queued)).map((r) => r.statusCode)).toEqual([200, 200]);
  });

  it('ошибка, записанная посреди отправки, при переходе в submitted обнуляется (окно хода не покажет старую)', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'complete', delayMs: 500 });
    const pending = h.send(run.id);
    await vi.waitFor(() => expect(h.rd.count('complete')).toBe(1));
    await h.sql`UPDATE rd_extraction_requests
      SET error_code = 'old_error', error_message = 'прошлая отправка не удалась' WHERE id = ${run.id}`;
    const res = await pending;
    expect(res.statusCode).toBe(200);
    expect(res.json().errorCode).toBeNull();
    expect(res.json().errorMessage).toBeNull();
    const row = (await h.row(run.id))!;
    expect(row.error_code).toBeNull();
    expect(row.error_message).toBeNull();
  });

  it('во время отправки аренда занята: DTO sendInProgress, canSend: false, снимается по итогу', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'upload', delayMs: 600 });
    const pending = h.send(run.id);
    await vi.waitFor(() => expect(h.rd.count('upload')).toBe(1));
    const mid = (await h.getRun(run.id)).json();
    expect(mid.sendInProgress).toBe(true);
    expect(mid.canSend).toBe(false);
    expect(Date.parse((await h.row(run.id))!.send_lease_until!)).toBeGreaterThan(Date.now());
    expect((await pending).statusCode).toBe(200);
    expect((await h.row(run.id))!.send_lease_until).toBeNull();
  });

  // ─── Сбои и повтор ────────────────────────────────────────────────────────

  it('сбой после POST: строка draft, аренда снята, rd_request_id записан; повтор — тем же телом и ключом', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'upload', status: 400, s3Code: 'EntityTooSmall' });

    const failed = await h.send(run.id);
    expect(failed.statusCode).toBe(409);
    expect(failed.json().error).toBe('rd_send_failed');
    const row = (await h.row(run.id))!;
    expect(row.phase).toBe('draft');
    expect(row.send_lease_until).toBeNull();
    expect(row.rd_request_id).toBe(h.rd.lastRequest()!.id);
    expect(row.error_code).toBe('EntityTooSmall');
    expect(row.error_message).toMatch(/EntityTooSmall/);
    // Причина видна в DTO, отправить снова можно.
    const dto = (await h.getRun(run.id)).json();
    expect(dto.errorMessage).toBe(row.error_message);
    expect(dto.canSend).toBe(true);

    const ok = await h.send(run.id);
    expect(ok.statusCode).toBe(200);
    // Заявка в RD одна (duplicate), тело обоих POST одно и то же.
    expect(h.rd.requests.size).toBe(1);
    const creates = h.rd.calls('create');
    expect(creates).toHaveLength(2);
    expect(creates[0]!.bodyText).toBe(run.requestBody);
    expect(creates[1]!.bodyText).toBe(run.requestBody);
    // Успех обнуляет ошибку прошлой отправки (окно хода не должно её показывать).
    const done = (await h.row(run.id))!;
    expect(done.phase).toBe('submitted');
    expect(done.error_code).toBeNull();
    expect(done.error_message).toBeNull();
    expect(ok.json().errorMessage).toBeNull();
  });

  it('прошлый complete прошёл, ответ потерялся: повторный POST вернул «после uploading» — сразу submitted без загрузки', async () => {
    const { docId, bytes } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'upload', status: 400, s3Code: 'EntityTooSmall' });
    expect((await h.send(run.id)).statusCode).toBe(409);

    // «Прошлая попытка» дошла до конца у RD, а мы об этом не узнали.
    const client = createRdClient(h.rd.clientConfig());
    const again = await client.createRequest(run.requestBody);
    await client.uploadFile(again.request.uploads[0]!, bytes);
    await client.completeRequest(again.request.requestId);
    expect(h.rd.count('upload')).toBe(1 + 1); // неудачная + ручная
    const uploadsBefore = h.rd.count('upload');
    const completesBefore = h.rd.count('complete');

    const ok = await h.mustSend(run.id);
    expect(ok.phase).toBe('submitted');
    expect(ok.rdState).toBe('uploaded');
    expect(h.rd.count('upload')).toBe(uploadsBefore);
    expect(h.rd.count('complete')).toBe(completesBefore);
  });

  it('повторный POST вернул терминальное (expired) — прогон завершён с ошибкой, 422', async () => {
    const { docId } = await h.seedCutSegment([1, 2]);
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'upload', status: 400, s3Code: 'EntityTooSmall' });
    expect((await h.send(run.id)).statusCode).toBe(409);
    h.rd.setState(h.rd.lastRequest()!.id, 'expired');

    const res = await h.send(run.id);
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe('rd_rejected');
    const row = (await h.row(run.id))!;
    expect(row.phase).toBe('finished');
    expect(row.rd_state).toBe('expired');
    expect(row.error_code).toBe('upload_expired');
    expect(row.finished_at).not.toBeNull();
    expect(await h.fileRows(run.id)).toEqual([]); // байты вырезки больше не нужны
    // Журнал: одна запись о закрытии, без второй «отправка отклонена» от общего разбора сбоев.
    const logs = h.logLines.join('\n');
    expect(logs.match(/заявка закрыта у RD до отправки/g)).toHaveLength(1);
    expect(logs).not.toContain('отправка отклонена');
    // Документ свободен: новый прогон собирается.
    expect((await h.draft(docId)).statusCode).toBe(201);
  });

  it('повторный POST вернул failed — не закрываем локально: submitted, опрос заберёт error.code RD', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'upload', status: 400, s3Code: 'EntityTooSmall' });
    expect((await h.send(run.id)).statusCode).toBe(409);
    // Прошлый complete прошёл, а RD разобрал файл и закрыл заявку ошибкой.
    h.rd.fail(h.rd.lastRequest()!.id, 'corrupt_file', 'файл 1: не открывается');

    const sent = await h.send(run.id);
    expect(sent.statusCode).toBe(200);
    expect(sent.json().phase).toBe('submitted');
    expect(sent.json().rdState).toBe('failed');
    expect(h.rd.count('upload')).toBe(1); // ссылок не разбирали, ничего не загружали

    const polled = (await h.getRun(run.id)).json();
    expect(polled.phase).toBe('finished');
    expect(polled.errorCode).toBe('corrupt_file'); // код RD, а не наш общий rd_failed
    expect(polled.errorMessage).toBe('файл 1: не открывается');
  });

  it('повторный POST вернул canceled с опубликованным результатом — submitted, результат сохраняется', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'upload', status: 400, s3Code: 'EntityTooSmall' });
    expect((await h.send(run.id)).statusCode).toBe(409);
    const rdId = h.rd.lastRequest()!.id;
    h.rd.publishResult(rdId);
    h.rd.setState(rdId, 'canceled');

    expect((await h.mustSend(run.id)).phase).toBe('submitted');
    const polled = (await h.getRun(run.id)).json();
    expect(polled.phase).toBe('finished');
    expect(polled.rdState).toBe('canceled');
    expect(polled.hasResult).toBe(true);
    expect(polled.errorCode).toBeNull();
  });

  it('RD отверг тело заявки (422/413/409 на create) — текст «пересоберите превью»; 429 и 5xx — нет', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    for (const [status, code] of [
      [422, 'invalid_request'],
      [413, 'file_too_large'],
      [409, 'request_conflict'],
    ] as const) {
      h.rd.clearFailures();
      h.rd.inject({ op: 'create', status, code });
      const res = await h.send(run.id);
      expect(res.statusCode).toBe(409);
      // Суть, затем совет, затем служебное X-Request-ID — не наоборот.
      const order = new RegExp(`${code} — .*?— пересоберите превью; X-Request-ID \\S+$`);
      expect(res.json().message, `${status} ${code}`).toMatch(order);
      expect((await h.row(run.id))!.error_message).toMatch(order);
      expect(res.json().message).not.toMatch(/X-Request-ID[^]*пересоберите превью/);
    }
    h.rd.clearFailures();
    h.rd.inject({ op: 'create', status: 429, code: 'rate_limited', retryAfter: 30 });
    expect((await h.send(run.id)).json().message).not.toMatch(/пересоберите превью/);
    h.rd.clearFailures();
    h.rd.inject({ op: 'create', status: 503, code: 'unavailable', times: 5 });
    expect((await h.send(run.id)).json().message).not.toMatch(/пересоберите превью/);
  });

  it('429 с Retry-After: черновик с текстом «через N с», retryAfterSec в details', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'create', status: 429, code: 'rate_limited', retryAfter: 30 });

    const res = await h.send(run.id);
    expect(res.statusCode).toBe(409);
    const body = res.json();
    expect(body.error).toBe('rd_send_failed');
    expect(body.message).toMatch(/через 30 с/);
    expect(body.message.match(/через 30 с/g)).toHaveLength(1); // не дважды (префикс + хвост RdError)
    expect(body.details).toEqual({ retryAfterSec: 30 });
    const row = (await h.row(run.id))!;
    expect(row.phase).toBe('draft');
    expect(row.send_lease_until).toBeNull();
    expect(row.error_code).toBe('rate_limited');
    expect(row.rd_request_id).toBeNull();
  });

  it('404 document_extraction_disabled и 5xx: черновик с текстом «RD занят / приём выключен»', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);

    h.rd.inject({ op: 'create', status: 404, code: 'document_extraction_disabled' });
    const disabled = await h.send(run.id);
    expect(disabled.statusCode).toBe(409);
    expect(disabled.json().message).toMatch(/приём выключен/);
    expect((await h.row(run.id))!.error_code).toBe('document_extraction_disabled');

    h.rd.inject({ op: 'create', status: 503, code: 'unavailable', times: 5 });
    const down = await h.send(run.id);
    expect(down.statusCode).toBe(409);
    expect(down.json().message).toMatch(/RD занят/);
    expect((await h.row(run.id))!.phase).toBe('draft');
    h.rd.clearFailures();

    // Потом всё работает.
    expect((await h.send(run.id)).statusCode).toBe(200);
  });

  it('401/403 от RD — наш ответ 409 rd_access_denied (не 401/403), в строке error_code, повторов нет', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    for (const [status, code] of [
      [401, 'invalid_principal'],
      [403, 'project_forbidden'],
    ] as const) {
      h.rd.clearFailures();
      h.rd.inject({ op: 'create', status, code });
      const before = h.rd.count('create');
      const res = await h.send(run.id);
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('rd_access_denied');
      expect(res.json().message).toMatch(/ошибка доступа к RD/i);
      expect(h.rd.count('create') - before).toBe(1); // без повторов
      const row = (await h.row(run.id))!;
      expect(row.phase).toBe('draft');
      expect(row.error_code).toBe('rd_access_denied');
      expect(row.send_lease_until).toBeNull();
    }
  });

  it('422 на complete — ключ сгорел: прогон завершён с ошибкой, байты удалены, документ свободен', async () => {
    const { docId } = await h.seedCutSegment([1, 2]);
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'complete', status: 422, code: 'size_mismatch', fileIndex: 0 });

    const res = await h.send(run.id);
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe('rd_rejected');
    const row = (await h.row(run.id))!;
    expect(row.phase).toBe('finished');
    expect(row.error_code).toBe('size_mismatch');
    expect(row.rd_request_id).toBe(h.rd.lastRequest()!.id);
    expect(row.send_lease_until).toBeNull();
    expect(await h.fileRows(run.id)).toEqual([]);
    expect((await h.draft(docId)).statusCode).toBe(201);
  });

  it('409 upload_missing на complete: один повторный POST за ссылками, дозагрузка файла и complete ещё раз', async () => {
    const { docId } = await h.seedPhotos(2);
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'complete', status: 409, code: 'upload_missing', fileIndex: 1 });

    const ok = await h.send(run.id);
    expect(ok.statusCode).toBe(200);
    expect(h.rd.count('create')).toBe(2);
    expect(h.rd.count('complete')).toBe(2);
    // Все файлы загружены, дозагружен именно файл 1.
    expect(h.rd.calls('upload').map((c) => c.path.split('/').pop())).toEqual(['0', '1', '1']);
  });

  it('второй upload_missing — черновик с ошибкой, в тексте имя файла; повторных POST больше одного нет', async () => {
    const { docId } = await h.seedPhotos(2);
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'complete', status: 409, code: 'upload_missing', fileIndex: 1, times: 2 });

    const res = await h.send(run.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain('лист2.jpg');
    expect(h.rd.count('create')).toBe(2);
    const row = (await h.row(run.id))!;
    expect(row.phase).toBe('draft');
    expect(row.error_code).toBe('upload_missing');
    expect(row.send_lease_until).toBeNull();
  });

  it('истёкшая ссылка загрузки: один повторный POST и дозагрузка; второй отказ — черновик с ошибкой', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'upload', status: 403, s3Code: 'ExpiredToken' });
    const ok = await h.send(run.id);
    expect(ok.statusCode).toBe(200);
    expect(h.rd.count('create')).toBe(2);
    expect(h.rd.count('upload')).toBe(2);

    const second = await h.seedSingle();
    const run2 = await h.mustDraft(second.docId);
    h.rd.inject({ op: 'upload', status: 403, s3Code: 'ExpiredToken', times: 2 });
    const before = h.rd.count('create');
    const res = await h.send(run2.id);
    expect(res.statusCode).toBe(409);
    expect(h.rd.count('create') - before).toBe(2); // начальный + один повторный
    expect((await h.row(run2.id))!.phase).toBe('draft');
  });

  it('бюджет отправки: RD не успел — 409 send_timeout, аренда снята', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    rdRunTuning.sendBudgetMs = 400;
    h.rd.inject({ op: 'upload', delayMs: 2000 });

    const res = await h.send(run.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('send_timeout');
    const row = (await h.row(run.id))!;
    expect(row.phase).toBe('draft');
    expect(row.send_lease_until).toBeNull();
    expect(row.error_code).toBe('send_timeout');
  });

  // ─── Файлы изменились ─────────────────────────────────────────────────────

  it('sha256 файла «как есть» не совпал — 409 file_changed, заявка в RD не заводится', async () => {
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
  });

  it('вложение исчезло из хранилища — 409 file_changed; сбой хранилища — 409 storage_failed', async () => {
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
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    // Состав испорчен так, что разбор после аренды падает TypeError (быстрая проверка это пропускает).
    await h.sql`UPDATE rd_extraction_requests SET files = '{"bad": true}'::jsonb WHERE id = ${run.id}`;

    const res = await h.send(run.id);
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toBe('rd_internal_error');
    const row = (await h.row(run.id))!;
    expect(row.send_lease_until).toBeNull();
    expect(row.error_code).toBe('send_internal_error');
    expect(h.rd.count('create')).toBe(0);
    // журнал: имя ошибки и место, без текста сообщения
    expect(h.logLines.join('\n')).toContain('TypeError');
  });

  it('сбой хранилища (S3 503) — 409 storage_failed без S3-ключа, заявка в RD не заводится; потом отправка проходит', async () => {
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

  it('upload_missing с file_index, которого нет в заявке, — обработанный отказ (bad_response), не 500', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'complete', status: 409, code: 'upload_missing', fileIndex: 7 });

    const res = await h.send(run.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('rd_send_failed');
    const row = (await h.row(run.id))!;
    expect(row.phase).toBe('draft');
    expect(row.error_code).toBe('bad_response');
    expect(row.send_lease_until).toBeNull();
  });

  it('вторая загрузка перепроверяет файл: изменился между проверкой и загрузкой — заявка остаётся черновиком', async () => {
    const { docId, key, bytes } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    // Между сверкой до POST и загрузкой файл подменили.
    h.rd.inject({ op: 'create', delayMs: 300 });
    const pending = h.send(run.id);
    await vi.waitFor(() => expect(h.rd.count('create')).toBe(1));
    const changed = Buffer.from(bytes);
    changed[0] = 0x00;
    hold.objects.set(key, changed);
    const res = await pending;
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('file_changed');
    expect(h.rd.count('upload')).toBe(0);
    expect((await h.row(run.id))!.phase).toBe('draft');
  });

  // ─── Прогон исчез посреди отправки ────────────────────────────────────────

  it('документ удалили посреди отправки — итоговый UPDATE пуст: best-effort cancel, ничего не сохранено', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'complete', delayMs: 500 });
    const pending = h.send(run.id);
    await vi.waitFor(() => expect(h.rd.count('complete')).toBe(1));
    await h.sql`DELETE FROM source_documents WHERE id = ${docId}`;

    const res = await pending;
    expect(res.statusCode).toBe(404);
    expect(await h.row(run.id)).toBeNull();
    expect(h.rd.count('cancel')).toBe(1);
  });

  it('итоговый UPDATE пуст, но строка уже submitted с тем же rd_request_id — cancel НЕ шлём', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.rd.inject({ op: 'complete', delayMs: 500 });
    const pending = h.send(run.id);
    await vi.waitFor(() => expect(h.rd.count('complete')).toBe(1));
    // «Другой отправитель после истёкшей аренды» успел раньше.
    await h.sql`UPDATE rd_extraction_requests
      SET phase = 'submitted', submitted_at = now(), send_lease_until = NULL, next_poll_at = now(),
          rd_state = 'uploaded'
      WHERE id = ${run.id}`;

    const res = await pending;
    expect(res.statusCode).toBe(200);
    expect(res.json().phase).toBe('submitted');
    expect(h.rd.count('cancel')).toBe(0);
  });

  // ─── Секреты ──────────────────────────────────────────────────────────────

  it('маркеры токена и ссылки не попадают в ответы маршрутов, error_message, строки прогона и вывод логгера', async () => {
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
          code: 'rate_limited',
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
          fileIndex: 0,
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
      if ((await h.row(run.id))?.phase === 'draft') {
        h.rd.clearFailures();
        keep(await h.send(run.id)); // и удачный повтор
        keep(await h.getRun(run.id));
      }
    }

    const rows = await h.sql<{ j: string }[]>`
      SELECT (to_jsonb(r) - 'result_raw')::text AS j FROM rd_extraction_requests r
      WHERE id = ANY(${runIds}::uuid[])`;
    const everything = [...bodies, ...rows.map((r) => r.j), h.logLines.join('\n')].join('\n');
    for (const marker of FORBIDDEN) {
      expect(everything, `маркер «${marker}» просочился`).not.toContain(marker);
    }
    // Тексты RD с ссылками и токеном действительно прошли через ветки — и были вычищены.
    expect(everything).toMatch(/\[(ссылка|скрыто|токен|подпись)\]/);
    expect(bodies.length).toBeGreaterThan(20);
    expect(h.logLines.length).toBeGreaterThan(0);
  });

  it('маркеры секретов не просачиваются и в ветках опроса и отмены (статус, результат, cancel)', async () => {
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
        arm: inj({ op: 'result', status: 410, code: 'result_missing', message: leaky() }),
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
      const sent = await h.mustSend(run.id);
      runIds.push(run.id);
      if (c.terminal) h.rd.advance(sent.rdRequestId as string, 10);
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
      WHERE id = ANY(${runIds}::uuid[])`;
    const everything = [...bodies, ...rows.map((r) => r.j), h.logLines.join('\n')].join('\n');
    for (const marker of FORBIDDEN) {
      expect(everything, `маркер «${marker}» просочился`).not.toContain(marker);
    }
    expect(everything).toMatch(/\[(ссылка|скрыто|токен|подпись)\]/);
    // Ветки действительно отработали: отказы RD дошли до строк прогонов.
    expect(rows.some((r) => /"error_code":\s*"abandoned_local"/.test(r.j))).toBe(true);
    expect(rows.some((r) => /"error_code":\s*"result_missing"/.test(r.j))).toBe(true);
    expect(rows.some((r) => /"error_code":\s*"request_not_found"/.test(r.j))).toBe(true);
  });
});
