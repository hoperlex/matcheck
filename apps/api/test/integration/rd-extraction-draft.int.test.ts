/**
 * Прогоны RD OCR v1, часть 1 — права, список, черновик (заявка на каждый файл), замена и
 * срок черновика, отмена черновика, каскад удаления документа. Настоящий PostgreSQL +
 * подставной RD v1 (`helpers/fake-rd.ts`) + подмена S3, через `app.inject`. Живых вызовов
 * RD и OpenRouter нет.
 *
 * Запуск: нужен `TEST_DATABASE_URL` (база с миграциями до 0168); без него набор пропускается.
 * Общий стенд — `rd-extraction.harness.ts`.
 */
import { vi } from 'vitest';
import type * as SentryModule from '@sentry/node';
import type * as RdClientModule from '../../src/domain/rd/client.js';

const hold = vi.hoisted(() => {
  // Настройки читает модульный db (domain/settings/app-settings.ts): он создаётся на импорте.
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  return {
    fake: null as { config(): unknown } | null,
    objects: new Map<string, Buffer>(),
    s3Fail: new Set<string>(),
    sentry: vi.fn(),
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
// Sentry сервера: в тесте — ловушка, чтобы проверить, ЧТО именно туда уходит.
vi.mock('@sentry/node', async (importOriginal) => ({
  ...(await importOriginal<typeof SentryModule>()),
  captureException: hold.sentry,
}));
vi.mock('../../src/domain/rd/config.js', async (importOriginal) => {
  const { fakeRdConfigMock } = await import('../helpers/fake-rd-config.js');
  return fakeRdConfigMock(hold, importOriginal);
});
vi.mock('../../src/domain/rd/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof RdClientModule>();
  return {
    ...actual,
    // Быстрые повторы без пауз; сроки — по умолчанию либо подмена теста.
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
import { isValidRdExternalId } from '../../src/domain/rd/request-body.js';
import { rdRunTuning } from '../../src/domain/rd/runs-errors.js';
import * as fx from '../fixtures/rd/files.js';
import { RdHarness, sha256 } from './rd-extraction.harness.js';

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;

suite('прогоны RD: черновик (реальный PostgreSQL)', () => {
  const h = new RdHarness(hold);
  const tuningSaved = { ...rdRunTuning };

  beforeAll(() => h.init());
  afterAll(() => h.destroy());
  beforeEach(async () => {
    Object.assign(rdRunTuning, tuningSaved);
    hold.sentry.mockClear();
    await h.reset();
  });

  // ─── Права ────────────────────────────────────────────────────────────────

  // Окно RD открыто admin и manager (решение владельца 03.12, план сортировки ред. 7).
  it.each(['inspector_kpp', 'monitor', 'contractor', 'observer'] as const)(
    '%s — 403 на всех шести маршрутах',
    async (role) => {
      const { docId } = await h.seedSingle();
      const run = await h.mustDraft(docId);
      h.user = h.as(h.managerId, role);
      const calls = [
        h.runs(docId),
        h.draft(docId),
        h.getRun(run.id),
        h.result(run.id),
        h.send(run.id),
        h.cancel(run.id),
      ];
      for (const res of await Promise.all(calls)) expect(res.statusCode).toBe(403);
      // Ни один отказ не дошёл до RD и не тронул прогон.
      expect(h.rd.count('create')).toBe(0);
      expect((await h.row(run.id))?.phase).toBe('draft');
    },
  );

  it('manager — окно открыто: список прогонов и прогон читаются', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    h.user = h.as(h.managerId, 'manager');
    expect((await h.runs(docId)).statusCode).toBe(200);
    expect((await h.getRun(run.id)).statusCode).toBe(200);
  });

  // ─── Список ───────────────────────────────────────────────────────────────

  it('список: не настроен RD — причина без значений, прогоны без результатов, новые сверху', async () => {
    const { docId } = await h.seedSingle();
    const first = await h.mustDraft(docId);
    // Первый прогон завершаем «руками», чтобы появился второй: файл с результатом, прогон закрыт.
    await h.sql`UPDATE rd_ocr_requests
      SET phase = 'finished', rd_state = 'completed', finished_at = now(),
          result_raw = '{"big":true}', result_etag = 'e'
      WHERE run_id = ${first.id}`;
    await h.sql`UPDATE rd_extraction_requests
      SET phase = 'finished', finished_at = now() WHERE id = ${first.id}`;
    const second = await h.mustDraft(docId);

    const ok = (await h.runs(docId)).json();
    expect(ok.configured).toBe(true);
    expect(ok.configError).toBeNull();
    expect(ok.runs.map((r: { id: string }) => r.id)).toEqual([second.id, first.id]);
    expect(JSON.stringify(ok)).not.toContain('big');
    expect(ok.runs[0]).not.toHaveProperty('resultRaw');
    // Признак результата и сводное состояние — в списке (подпись прогона в выборе), тело — нет.
    expect(ok.runs.map((r: { hasResult: boolean }) => r.hasResult)).toEqual([false, true]);
    expect(ok.runs.map((r: { rdState: string | null }) => r.rdState)).toEqual([null, 'completed']);

    await h.reset(null); // RD не настроен
    const { docId: d2 } = await h.seedSingle();
    const off = (await h.runs(d2)).json();
    expect(off).toEqual({
      configured: false,
      configError: expect.stringMatching(/^RD не настроен/),
      runs: [],
    });
    const refused = await h.draft(d2);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toBe('rd_not_configured');
  });

  it('документа нет — 404 на списке и на черновике', async () => {
    const ghost = '00000000-0000-4000-8000-0000000000aa';
    expect((await h.runs(ghost)).statusCode).toBe(404);
    expect((await h.draft(ghost)).statusCode).toBe(404);
    expect((await h.getRun(ghost)).statusCode).toBe(404);
    expect((await h.result(ghost)).statusCode).toBe(404);
    expect((await h.send(ghost)).statusCode).toBe(404);
    expect((await h.cancel(ghost)).statusCode).toBe(404);
  });

  // ─── Черновик ─────────────────────────────────────────────────────────────

  it('черновик: тело файла и превью совпадают, ключ заявки файла, в RD ничего не создано, S3-ключа в ответе нет', async () => {
    const { docId, bytes, key, attId } = await h.seedSingle();

    const res = await h.draft(docId);
    expect(res.statusCode).toBe(201);
    const run = res.json();

    expect(run.phase).toBe('draft');
    expect(run.externalRequestId).toBe(`matcheck:sd:${docId}:${run.id}`);
    expect(run.canSend).toBe(true);
    expect(run.sendBlockedReason).toBeNull();
    expect(run.sendInProgress).toBe(false);
    expect(run.draftExpired).toBe(false);
    for (const f of [
      'promptHint',
      'promptHintChanged',
      'requestBody',
      'rdRequestId',
      'lastStatus',
      'lastXRequestId',
    ]) {
      expect(run, f).not.toHaveProperty(f);
    }
    expect(run.rdHost).toBe(new URL(h.rd.origin).host);
    expect(run.files).toEqual([
      {
        fileIndex: 0,
        name: 'скан.jpg',
        mime: 'image/jpeg',
        size: bytes.length,
        sha256: sha256(bytes),
        pages: [1],
        attachmentId: attId,
        method: 'as_is',
      },
    ]);

    // Заявка на файл: pending, ключ …:f0 подходит под шаблон RD, тело заморожено.
    expect(run.ocrRequests).toHaveLength(1);
    const ocr = run.ocrRequests[0];
    expect(ocr).toMatchObject({
      fileIndex: 0,
      phase: 'pending',
      externalRequestId: `${run.externalRequestId}:f0`,
      rdRequestId: null,
      rdState: null,
      nextSendAt: null,
      errorCode: null,
      hasResult: false,
    });
    expect(isValidRdExternalId(ocr.externalRequestId)).toBe(true);
    expect(JSON.parse(ocr.requestBody)).toEqual({
      external_request_id: ocr.externalRequestId,
      external_project_id: 'matcheck',
      project_name: 'MatCheck',
      file_name: 'скан.jpg',
      display_name: 'скан.jpg',
      mime_type: 'image/jpeg',
      size_bytes: bytes.length,
      sha256: sha256(bytes),
    });
    // Устаревшего v2 в теле нет.
    for (const f of ['document_type', 'prompt_hint', 'include_ocr_text', 'files']) {
      expect(JSON.parse(ocr.requestBody)).not.toHaveProperty(f);
    }
    // В БД строка заявки — та же строка тела (то, что уйдёт в RD байт в байт).
    expect((await h.ocr(run.id, 0)).request_body).toBe(ocr.requestBody);
    expect((await h.row(run.id))?.request_body).toBe(''); // у прогона целиком тела нет

    // Готовности OCR и попыток извлечения у черновика нет.
    expect(run.ocrReady).toBe(false);
    expect(run.extractions).toEqual([]);

    // Превью наружу без S3-ключей и без чего-либо секретного.
    expect(res.body).not.toContain(key);
    expect(res.body).not.toContain('s3_key');
    expect(res.body).not.toContain(h.rd.token);

    // В RD только `capabilities`; «как есть» байтов в БД не копится.
    expect(h.rd.count('capabilities')).toBe(1);
    expect(h.rd.count('create')).toBe(0);
    expect(await h.fileRows(run.id)).toEqual([]);
    const row = await h.row(run.id);
    expect(row?.files[0]).toMatchObject({ s3_key: key, derived: false, file_index: 0 });
  });

  it('вердикт извлечения: УПД — доступно с моделью по умолчанию; ТН и >5 листов — причина; модель из настройки', async () => {
    // УПД, один файл: доступно, модель — по умолчанию.
    const a = await h.seedSingle();
    const run = await h.mustDraft(a.docId);
    expect(run.extraction).toEqual({
      docKind: 'upd',
      promptDocKind: 'upd',
      available: true,
      reason: null,
      model: 'google/gemini-3-flash-preview',
      pageCount: 1,
      maxPages: 5,
    });

    // Накладная ТН (не М-15): промта нет, OCR всё равно собирается и отправляется.
    const w = await h.seedPhotos(2);
    const waybill = await h.mustDraft(w.docId);
    expect(waybill.extraction).toMatchObject({
      docKind: 'transport_waybill',
      promptDocKind: null,
      available: false,
      reason: 'no_prompt_for_kind',
      pageCount: 2,
    });
    expect(waybill.canSend).toBe(true);

    // М-15 — накладная с parse_mode m15_vision: промт m15.
    const m15 = await h.seedDoc('transport_waybill', 'm15_vision');
    await h.seedAtt(m15, { filename: 'м15.jpg', bytes: fx.jpegBytes() });
    expect((await h.mustDraft(m15)).extraction).toMatchObject({
      docKind: 'm15',
      promptDocKind: 'm15',
      available: true,
    });

    // Листов больше предела: УПД — вырезка из 6 листов PDF.
    const many = await h.seedCutSegment([1, 2, 3, 4, 5, 6], 7);
    const six = await h.mustDraft(many.docId);
    expect(six.extraction).toMatchObject({
      available: false,
      reason: 'too_many_pages',
      pageCount: 6,
    });
    expect(six.canSend).toBe(true); // OCR отправить можно и без извлечения

    // Модель — из настройки rd.or_model.
    await h.sql`INSERT INTO settings (key, value) VALUES ('rd.or_model', '"vendor/model-x"'::jsonb)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    try {
      expect((await h.getRun(run.id)).json().extraction.model).toBe('vendor/model-x');
    } finally {
      await h.sql`DELETE FROM settings WHERE key = 'rd.or_model'`;
    }
  });

  it('GET прогона-черновика в RD не ходит (окно опрашивает его раз в 5 с)', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    const before = h.rd.log.length;
    for (let i = 0; i < 3; i += 1) expect((await h.getRun(run.id)).statusCode).toBe(200);
    expect(h.rd.log.length).toBe(before);
  });

  it('xlsx — черновик с причиной: состав не собран, заявок файлов нет, Отправить недоступна, /send — 409 без вызова RD', async () => {
    const docId = await h.seedDoc('upd');
    await h.seedAtt(docId, { filename: 'смета.xlsx', bytes: fx.xlsxBytes() });

    const run = await h.mustDraft(docId);
    expect(run.files).toEqual([]);
    expect(run).not.toHaveProperty('requestBody');
    expect(run.ocrRequests).toEqual([]);
    expect(run.canSend).toBe(false);
    expect(run.sendBlockedReason).toMatch(/RD не принимает тип/);

    const refused = await h.send(run.id);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toBe('send_blocked');
    expect(h.rd.count('create')).toBe(0);
    expect((await h.row(run.id))?.send_lease_until).toBeNull();
  });

  it('несколько файлов: заявка на каждый со своим ключом :f<i> и телом; canSend без features', async () => {
    const { docId, bytes } = await h.seedPhotos(3);
    const run = await h.mustDraft(docId);
    expect(run.canSend).toBe(true);
    expect(run.files.map((f: { fileIndex: number }) => f.fileIndex)).toEqual([0, 1, 2]);
    expect(run.ocrRequests!.map((r: { fileIndex: number }) => r.fileIndex)).toEqual([0, 1, 2]);
    for (let i = 0; i < 3; i += 1) {
      const r = run.ocrRequests![i]!;
      expect(r.externalRequestId).toBe(`matcheck:sd:${docId}:${run.id}:f${i}`);
      expect(r.phase).toBe('pending');
      const body = JSON.parse(r.requestBody);
      // Один файл на заявку: свой размер и sha256, никакого files[].
      expect(body).toMatchObject({
        external_request_id: r.externalRequestId,
        file_name: `лист${i + 1}.jpg`,
        size_bytes: bytes[i]!.length,
        sha256: sha256(bytes[i]!),
      });
      expect(body).not.toHaveProperty('files');
    }
    // Ключи в БД уникальны; ни одной заявки в RD.
    const keys = (await h.ocrRows(run.id)).map((r) => r.external_request_id);
    expect(new Set(keys).size).toBe(3);
    expect(h.rd.count('create')).toBe(0);
  });

  it('лимиты RD — на каждый файл, а не на все вместе; файлов не больше 20', async () => {
    const { docId } = await h.seedPhotos(3); // каждый файл ≈ 75 байт
    // Все файлы вместе (≈ 225) больше лимита 100, но каждый — меньше: отправка разрешена.
    h.rd.setCapabilities({ max_file_bytes: 100, max_pages: 1 });
    const ok = await h.mustDraft(docId);
    expect(ok.canSend).toBe(true);
    expect(ok.checks.filter((c: { ok: boolean }) => !c.ok)).toEqual([]);

    // Один файл больше лимита — блокировка с названием файла (другие файлы в порядке).
    const mixed = await h.seedDoc('transport_waybill');
    for (const [i, extra] of [0, 0, 120].entries()) {
      await h.seedAtt(mixed, {
        filename: `ф${i + 1}.jpg`,
        bytes: Buffer.concat([fx.jpegBytes(), Buffer.alloc(extra, 0x41), Buffer.from(`-${i}`)]),
        createdAt: `2026-11-01T10:0${i}:00Z`,
      });
    }
    h.rd.setCapabilities({ max_file_bytes: 150, max_pages: 1 });
    const big = await h.mustDraft(mixed);
    expect(big.canSend).toBe(false);
    // Вложение больше лимита RD отсекается ДО скачивания (предел чтения — меньшее из потолка
    // окна и `max_file_bytes`): блокировка состава `attachment_too_big`, а не проверка файла.
    expect(big.checks.find((c: { code: string }) => c.code === 'attachment_too_big')).toMatchObject(
      {
        ok: false,
        severity: 'block',
      },
    );
    expect(big.sendBlockedReason).toMatch(/ф3\.jpg/);
    expect(big.sendBlockedReason).not.toMatch(/ф1\.jpg/);

    // Листов в файле больше лимита (лимит 1, а в файле 2 листа).
    h.rd.setCapabilities({ max_file_bytes: 1_000_000, max_pages: 1 });
    const pdfDoc = await h.seedCutSegment([1, 2]); // вырезка из двух листов
    const long = await h.mustDraft(pdfDoc.docId);
    expect(long.checks.find((c: { code: string }) => c.code === 'file_pages')).toMatchObject({
      ok: false,
    });
    expect(long.canSend).toBe(false);

    // Потолок числа файлов прогона — 20.
    h.rd.setCapabilities({ max_file_bytes: 67_108_864, max_pages: 50 });
    const many = await h.seedPhotos(21);
    const over = await h.mustDraft(many.docId);
    expect(over.checks.find((c: { code: string }) => c.code === 'files_count')).toMatchObject({
      ok: false,
      severity: 'block',
    });
    expect(over.canSend).toBe(false);
    const exactly = await h.seedPhotos(20);
    expect((await h.mustDraft(exactly.docId)).canSend).toBe(true);
  });

  it('вырезка листов: байты черновика — в rd_extraction_files, в ответе метод cut', async () => {
    const { docId } = await h.seedCutSegment([2, 3]);
    const run = await h.mustDraft(docId);
    expect(run.files).toHaveLength(1);
    expect(run.files[0]).toMatchObject({ method: 'cut', pages: [2, 3], mime: 'application/pdf' });
    expect(run.files[0]!.name).toBe('scan (листы 2–3).pdf');

    const stored = await h.sql<{ bytes: Buffer }[]>`
      SELECT bytes FROM rd_extraction_files WHERE request_id = ${run.id} AND file_index = 0`;
    expect(stored).toHaveLength(1);
    expect(sha256(stored[0]!.bytes)).toBe(run.files[0]!.sha256);
    expect(stored[0]!.bytes.length).toBe(run.files[0]!.size);
    expect(fx.pdfPageTexts(stored[0]!.bytes)).toEqual(['LIST-2', 'LIST-3']);
    const row = await h.row(run.id);
    expect(row?.files[0]).toMatchObject({ derived: true, s3_key: null });
    // Заявка файла-вырезки: тело описывает именно вырезку (имя, размер, sha256).
    const body = JSON.parse(run.ocrRequests![0]!.requestBody);
    expect(body).toMatchObject({
      file_name: 'scan (листы 2–3).pdf',
      mime_type: 'application/pdf',
      size_bytes: stored[0]!.bytes.length,
      sha256: sha256(stored[0]!.bytes),
    });
  });

  // ─── Один незавершённый прогон, замена, гонки ─────────────────────────────

  it('повторный черновик заменяет прежний; одна строка на документ', async () => {
    const { docId } = await h.seedSingle();
    const first = await h.mustDraft(docId);
    const second = await h.mustDraft(docId);
    expect(second.id).not.toBe(first.id);
    expect(second.externalRequestId).not.toBe(first.externalRequestId);
    const rows = await h.rowsOf(docId);
    expect(rows.map((r) => r.id)).toEqual([second.id]);
    // Заявки заменённого черновика ушли вместе с ним, у нового — свои, с другими ключами.
    expect(await h.ocrRows(first.id)).toEqual([]);
    const fresh = await h.ocrRows(second.id);
    expect(fresh).toHaveLength(1);
    expect(fresh[0]!.external_request_id).toBe(`${second.externalRequestId}:f0`);
  });

  it('две /draft параллельно — одна строка, вторая 409 (порядок задан занятым слотом, без гонки по времени)', async () => {
    const { docId } = await h.seedSingle();
    // Слот занят: оба запроса прочитают свой `startedAt` и встанут в очередь — только потом
    // слот освобождается. Так оба начала сборки раньше любой вставки при любой скорости стенда.
    let release!: () => void;
    const occupied = rdSlot(() => new Promise<void>((resolve) => (release = resolve)));
    const pair = [h.draft(docId), h.draft(docId)];
    await vi.waitFor(() => expect(rdSlot.stats().queued).toBe(2));
    release();
    await occupied;
    const [a, b] = await Promise.all(pair);

    expect([a!.statusCode, b!.statusCode].sort()).toEqual([201, 409]);
    const loser = a!.statusCode === 409 ? a! : b!;
    expect(loser.json().error).toBe('draft_race');
    const rows = await h.rowsOf(docId);
    expect(rows).toHaveLength(1);
    const winner = a!.statusCode === 201 ? a! : b!;
    expect(rows[0]!.id).toBe(winner.json().id);
  });

  it('отправленный незавершённый прогон — /draft 409, строка не тронута', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    await h.mustSend(run.id);
    const before = await h.row(run.id);

    const res = await h.draft(docId);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('open_run_exists');
    const after = await h.rowsOf(docId);
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(run.id);
    expect(after[0]!.phase).toBe('submitted');
    expect(after[0]!.request_body).toBe(before!.request_body);
  });

  it('/draft при живой аренде — 409, байты и тело черновика не тронуты', async () => {
    const { docId } = await h.seedCutSegment([1, 2]);
    const run = await h.mustDraft(docId);
    const bytesBefore = await h.sql<{ sha: string }[]>`
      SELECT encode(sha256(bytes), 'hex') AS sha FROM rd_extraction_files WHERE request_id = ${run.id}`;
    await h.sql`UPDATE rd_extraction_requests
      SET send_lease_until = now() + interval '5 minutes' WHERE id = ${run.id}`;

    const res = await h.draft(docId);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('send_in_progress');

    const rows = await h.rowsOf(docId);
    expect(rows.map((r) => r.id)).toEqual([run.id]);
    expect((await h.ocrRows(run.id))[0]!.request_body).toBe(run.ocrRequests![0]!.requestBody);
    const bytesAfter = await h.sql<{ sha: string }[]>`
      SELECT encode(sha256(bytes), 'hex') AS sha FROM rd_extraction_requests r
      JOIN rd_extraction_files f ON f.request_id = r.id WHERE r.id = ${run.id}`;
    expect(bytesAfter).toEqual(bytesBefore);
    // Живую аренду видно и в DTO.
    const dto = (await h.getRun(run.id)).json();
    expect(dto.sendInProgress).toBe(true);
    expect(dto.canSend).toBe(false);
  });

  it('аренда истекла — черновик заменяется', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    await h.sql`UPDATE rd_extraction_requests
      SET send_lease_until = now() - interval '1 minute' WHERE id = ${run.id}`;
    const next = await h.mustDraft(docId);
    expect((await h.rowsOf(docId)).map((r) => r.id)).toEqual([next.id]);
  });

  it('замена черновика ничего не отменяет в RD: заявок у черновика нет', async () => {
    const { docId } = await h.seedSingle();
    await h.mustDraft(docId);
    await h.mustDraft(docId);
    expect(h.rd.count('cancel')).toBe(0);
    expect(h.rd.count('create')).toBe(0);
  });

  it('черновик старше 24 часов: draftExpired, /send — 409, новый черновик чужого документа его убирает', async () => {
    const a = await h.seedSingle();
    const old = await h.mustDraft(a.docId);
    await h.sql`UPDATE rd_extraction_requests SET created_at = now() - interval '25 hours'
      WHERE id = ${old.id}`;
    const dto = (await h.getRun(old.id)).json();
    expect(dto.draftExpired).toBe(true);
    expect(dto.canSend).toBe(false);
    expect(dto.sendBlockedReason).toMatch(/24 часов/);
    const refused = await h.send(old.id);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toBe('draft_expired');
    expect(h.rd.count('create')).toBe(0);

    // Мусор окна чистится при сборке черновика ДРУГОГО документа.
    const b = await h.seedSingle();
    await h.mustDraft(b.docId);
    expect(await h.row(old.id)).toBeNull();
  });

  it('просроченный черновик с живой арендой не удаляется', async () => {
    const a = await h.seedSingle();
    const old = await h.mustDraft(a.docId);
    await h.sql`UPDATE rd_extraction_requests
      SET created_at = now() - interval '25 hours', send_lease_until = now() + interval '3 minutes'
      WHERE id = ${old.id}`;
    const b = await h.seedSingle();
    await h.mustDraft(b.docId);
    expect(await h.row(old.id)).not.toBeNull();
  });

  it('бюджет сборки черновика: RD не отвечает — 409 draft_timeout, строки нет', async () => {
    const { docId } = await h.seedSingle();
    rdRunTuning.draftBudgetMs = 300;
    h.rd.inject({ op: 'capabilities', delayMs: 1500 });
    const res = await h.draft(docId);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('draft_timeout');
    expect(await h.rowsOf(docId)).toEqual([]);
  });

  it('бюджет сборки включает ожидание в очереди: слот занят дольше бюджета — 409 draft_timeout сразу, без работы после', async () => {
    const { docId } = await h.seedSingle();
    rdRunTuning.draftBudgetMs = 300;
    let release!: () => void;
    const occupied = rdSlot(() => new Promise<void>((resolve) => (release = resolve)));
    const t0 = Date.now();
    const res = await h.draft(docId);
    expect(Date.now() - t0).toBeLessThan(2500); // не ждали, пока слот освободится
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('draft_timeout');
    release();
    await occupied;
    // Задача, ждавшая в очереди, вышла, не начав работу: ни RD, ни строки.
    await new Promise((r) => setTimeout(r, 100));
    expect(h.rd.count('capabilities')).toBe(0);
    expect(await h.rowsOf(docId)).toEqual([]);
  });

  it('неожиданная ошибка БД — 500 rd_internal_error; значения запроса (байты, тела) в журнал не попадают', async () => {
    const { docId } = await h.seedSingle();
    const spy = vi.spyOn(h.app.db, 'transaction').mockRejectedValueOnce(
      Object.assign(
        new Error('Failed query: insert into "x" values ($1)\nparams: SECRET-BYTES-PD'),
        {
          cause: { code: '08006' },
        },
      ),
    );
    try {
      const res = await h.draft(docId);
      expect(res.statusCode).toBe(500);
      expect(res.json().error).toBe('rd_internal_error');
      expect(res.body).not.toContain('SECRET-BYTES-PD');
      const logs = h.logLines.join('\n');
      expect(logs).not.toContain('SECRET-BYTES-PD');
      expect(logs).toContain('08006'); // код SQLSTATE для разбора — есть
      // В Sentry сервера — ОЧИЩЕННАЯ ошибка: имя и SQLSTATE, без исходного текста и cause.
      expect(hold.sentry).toHaveBeenCalledTimes(1);
      const sent = hold.sentry.mock.calls[0]![0] as Error & { cause?: unknown };
      expect(sent.message).toBe('rd route: Error 08006');
      expect(sent.cause).toBeUndefined();
      expect(sent.stack).not.toContain('SECRET-BYTES-PD');
      expect(sent.stack).not.toContain('Failed query');
    } finally {
      spy.mockRestore();
    }
  });

  it('сбой хранилища при сборке (S3 503) — 409 storage_failed без S3-ключа в ответе и журнале, строки нет', async () => {
    const { docId, key } = await h.seedSingle();
    hold.s3Fail.add(key);
    const res = await h.draft(docId);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('storage_failed');
    expect(res.body).not.toContain(key);
    expect(h.logLines.join('\n')).not.toContain(key);
    expect(h.logLines.join('\n')).toContain('storage_failed');
    expect(await h.rowsOf(docId)).toEqual([]);
    expect(hold.sentry).not.toHaveBeenCalled(); // ждали сбой хранилища — не «неожиданная» ошибка

    hold.s3Fail.clear(); // хранилище поправили — тот же документ собирается
    expect((await h.draft(docId)).statusCode).toBe(201);
  });

  it('срок истёк в очереди ограничителя — запись из очереди уходит сразу, место свободно для новых', async () => {
    const a = await h.seedSingle();
    const b = await h.seedSingle();
    rdRunTuning.draftBudgetMs = 200;
    let release!: () => void;
    const occupied = rdSlot(() => new Promise<void>((resolve) => (release = resolve)));
    const expired = await Promise.all([h.draft(a.docId), h.draft(b.docId)]);
    expect(expired.map((r) => r.json().error)).toEqual(['draft_timeout', 'draft_timeout']);
    expect(rdSlot.stats().queued).toBe(0); // «мёртвых» записей нет

    // Слот всё ещё занят, но очередь свободна: две новые сборки встают в неё, а не получают 503.
    rdRunTuning.draftBudgetMs = tuningSaved.draftBudgetMs;
    const next = [h.draft(a.docId), h.draft(b.docId)];
    await vi.waitFor(() => expect(rdSlot.stats().queued).toBe(2));
    release();
    await occupied;
    expect((await Promise.all(next)).map((r) => r.statusCode)).toEqual([201, 201]);
  });

  it('RD отказал в доступе на capabilities — 409 rd_access_denied (не 401/403), строки нет', async () => {
    const { docId } = await h.seedSingle();
    h.rd.inject({ op: 'capabilities', status: 401, code: 'invalid_principal' });
    const res = await h.draft(docId);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('rd_access_denied');
    expect(await h.rowsOf(docId)).toEqual([]);
  });

  it('RD выключил приём (enabled: false) — черновик с причиной, отправить нельзя', async () => {
    const { docId } = await h.seedSingle();
    h.rd.setCapabilities({ enabled: false });
    const run = await h.mustDraft(docId);
    expect(run.canSend).toBe(false);
    expect(run.sendBlockedReason).toMatch(/приём выключен/);
  });

  // ─── Отмена черновика, каскад ─────────────────────────────────────────────

  it('отмена черновика удаляет строку, заявки файлов и байты, ответ {deleted: true}; в RD ничего не уходит', async () => {
    const { docId } = await h.seedCutSegment([1, 2]);
    const run = await h.mustDraft(docId);
    expect(await h.fileRows(run.id)).toHaveLength(1);
    expect(await h.ocrRows(run.id)).toHaveLength(1);

    const res = await h.cancel(run.id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ deleted: true });
    expect(await h.row(run.id)).toBeNull();
    expect(await h.fileRows(run.id)).toEqual([]);
    expect(await h.ocrRows(run.id)).toEqual([]);
    expect(h.rd.count('cancel')).toBe(0);
  });

  it('отмена черновика при живой аренде — 409, черновик на месте', async () => {
    const { docId } = await h.seedSingle();
    const run = await h.mustDraft(docId);
    await h.sql`UPDATE rd_extraction_requests
      SET send_lease_until = now() + interval '5 minutes' WHERE id = ${run.id}`;
    const res = await h.cancel(run.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('send_in_progress');
    expect(await h.row(run.id)).not.toBeNull();
    expect(h.rd.count('cancel')).toBe(0);
  });

  it('удаление документа удаляет прогоны, заявки файлов и строки rd_extraction_files', async () => {
    const { docId } = await h.seedCutSegment([1, 2]);
    const run = await h.mustDraft(docId);
    expect(await h.fileRows(run.id)).toHaveLength(1);
    expect(await h.ocrRows(run.id)).toHaveLength(1);

    await h.sql`DELETE FROM source_documents WHERE id = ${docId}`;
    expect(await h.rowsOf(docId)).toEqual([]);
    expect(await h.row(run.id)).toBeNull();
    expect(await h.fileRows(run.id)).toEqual([]);
    expect(await h.ocrRows(run.id)).toEqual([]);
  });

  it('один незавершённый прогон на документ — индекс не даёт вставить второй', async () => {
    const { docId } = await h.seedSingle();
    await h.mustDraft(docId);
    await expect(
      h.sql`INSERT INTO rd_extraction_requests
        (id, source_document_id, phase, external_request_id, request_body, files)
        VALUES (${crypto.randomUUID()}, ${docId}, 'draft', ${`x:${Date.now()}`}, '', '[]'::jsonb)`,
    ).rejects.toThrow(/rd_extraction_requests_open_doc_uq/);
  });

  it('вложение больше предела чтения — черновик с причиной без чтения из S3', async () => {
    const docId = await h.seedDoc('upd');
    await h.seedAtt(docId, { filename: 'huge.pdf', size: 70 * 1024 * 1024 });
    const run = await h.mustDraft(docId);
    expect(run.canSend).toBe(false);
    expect(run.sendBlockedReason).toMatch(/больше предела чтения/);
  });
});
