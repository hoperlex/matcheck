/**
 * RD Web (чистые функции): тип по сигнатуре, подписи листов, тело `POST /requests` RD OCR
 * v1 (один файл), проверки против лимитов RD на каждый файл. Без БД и без S3.
 */
import { describe, expect, it } from 'vitest';
import {
  evaluateCanSend,
  RD_MAX_FILES_PER_RUN,
  runRdChecks,
  type RdLimits,
} from '../src/domain/rd/checks.js';
import { cutFileName, formatPageList } from '../src/domain/rd/composition.js';
import { buildRdOcrRequestBody, isValidRdExternalId } from '../src/domain/rd/request-body.js';
import {
  describeUnsupportedType,
  hasLeadingBytesBeforePdf,
  sniffMime,
  tiffFrameCount,
} from '../src/domain/rd/sniff.js';
import {
  bmpBytes,
  gifBytes,
  heicBytes,
  jpegBytes,
  pdfWithMarkers,
  pngBytes,
  tiffBytes,
  webpBytes,
  xlsBytes,
  xlsxBytes,
} from './fixtures/rd/files.js';

describe('sniffMime: тип по сигнатуре', () => {
  it('опознаёт все шесть типов RD', () => {
    expect(sniffMime(pdfWithMarkers(1))).toBe('application/pdf');
    expect(sniffMime(jpegBytes())).toBe('image/jpeg');
    expect(sniffMime(pngBytes())).toBe('image/png');
    expect(sniffMime(tiffBytes(1))).toBe('image/tiff');
    expect(sniffMime(tiffBytes(1, true))).toBe('image/tiff');
    expect(sniffMime(webpBytes())).toBe('image/webp');
    expect(sniffMime(bmpBytes())).toBe('image/bmp');
  });

  it('не принимает остальное: xlsx, xls, HEIC, GIF, текст, пустой буфер', () => {
    for (const buf of [
      xlsxBytes(),
      xlsBytes(),
      heicBytes(),
      gifBytes(),
      Buffer.from('<?xml version="1.0"?><a/>'),
      Buffer.from('BM-это просто текст, а не картинка, какой бы длинной ни была строка'),
      Buffer.alloc(0),
    ]) {
      expect(sniffMime(buf)).toBeNull();
    }
  });

  it('PDF — только с первого байта', () => {
    expect(sniffMime(Buffer.concat([Buffer.from('\n'), pdfWithMarkers(1)]))).toBeNull();
  });

  it('PDF с посторонними байтами перед заголовком отличается от «не PDF»', () => {
    const pdf = pdfWithMarkers(1);
    expect(hasLeadingBytesBeforePdf(Buffer.concat([Buffer.from('\r\n\r\n'), pdf]))).toBe(true);
    expect(hasLeadingBytesBeforePdf(pdf)).toBe(false);
    expect(hasLeadingBytesBeforePdf(xlsxBytes())).toBe(false);
    // заголовок дальше первого килобайта — уже не «лишние байты», а чужой файл
    expect(hasLeadingBytesBeforePdf(Buffer.concat([Buffer.alloc(2048, 0x20), pdf]))).toBe(false);
  });

  it('называет неподдерживаемый тип для окна', () => {
    expect(describeUnsupportedType(xlsxBytes(), 'смета.xlsx', null)).toContain('xlsx');
    expect(describeUnsupportedType(xlsBytes(), 'a.xls', null)).toContain('xls');
    expect(describeUnsupportedType(heicBytes(), 'IMG_1.heic', null)).toBe('HEIC');
    expect(describeUnsupportedType(gifBytes(), 'a.gif', null)).toBe('GIF');
    expect(describeUnsupportedType(Buffer.from('plain text'), 'a.txt', null)).toBe('txt');
    expect(describeUnsupportedType(Buffer.from('plain text'), 'noext', 'text/plain')).toBe(
      'text/plain',
    );
  });
});

describe('tiffFrameCount', () => {
  it('считает кадры в обоих порядках байт', () => {
    expect(tiffFrameCount(tiffBytes(1))).toBe(1);
    expect(tiffFrameCount(tiffBytes(4))).toBe(4);
    expect(tiffFrameCount(tiffBytes(3, true))).toBe(3);
  });

  it('усечённый и зацикленный файл не роняют разбор', () => {
    expect(tiffFrameCount(tiffBytes(5).subarray(0, 20))).toBeGreaterThanOrEqual(1);
    const loop = tiffBytes(1);
    loop.writeUInt32LE(8, 10); // следующий IFD — он же сам
    expect(tiffFrameCount(loop)).toBe(1);
    expect(tiffFrameCount(Buffer.from([0x49, 0x49]))).toBe(1);
  });
});

describe('подписи листов', () => {
  it('сворачивает подряд идущие номера в диапазон', () => {
    expect(formatPageList([2])).toBe('2');
    expect(formatPageList([2, 3])).toBe('2–3');
    expect(formatPageList([1, 3, 4, 5, 9])).toBe('1, 3–5, 9');
    expect(formatPageList([3, 1, 2])).toBe('3, 1–2');
  });

  it('имя вырезки: пометка перед расширением', () => {
    expect(cutFileName('накладная.pdf', [2, 3])).toBe('накладная (листы 2–3).pdf');
    expect(cutFileName('накладная.pdf', [4])).toBe('накладная (лист 4).pdf');
    expect(cutFileName('scan', [1, 2])).toBe('scan (листы 1–2)');
    expect(cutFileName('.hidden', [1])).toBe('.hidden (лист 1)');
    expect(cutFileName('a.b.pdf', [1, 2])).toBe('a.b (листы 1–2).pdf');
  });
});

describe('buildRdOcrRequestBody (один файл на заявку)', () => {
  const base = {
    externalRequestId:
      'matcheck:sd:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222:f0',
    externalProjectId: 'matcheck',
    projectName: 'MatCheck',
  };
  const file = {
    name: 'накладная.pdf',
    displayName: 'Накладная 123',
    mime: 'application/pdf',
    size: 1234,
    sha256: 'a'.repeat(64),
  };

  it('поля как в контракте OCR v1, порядок ключей зафиксирован', () => {
    const body = buildRdOcrRequestBody({ ...base, file });
    expect(typeof body).toBe('string');
    expect(Object.keys(JSON.parse(body))).toEqual([
      'external_request_id',
      'external_project_id',
      'project_name',
      'file_name',
      'display_name',
      'mime_type',
      'size_bytes',
      'sha256',
    ]);
    expect(JSON.parse(body)).toEqual({
      external_request_id: base.externalRequestId,
      external_project_id: 'matcheck',
      project_name: 'MatCheck',
      file_name: 'накладная.pdf',
      display_name: 'Накладная 123',
      mime_type: 'application/pdf',
      size_bytes: 1234,
      sha256: 'a'.repeat(64),
    });
  });

  it('полей v2 и режима распознавания нет: ни prompt_hint, ни files, ни document_type, ни recognition_mode', () => {
    const body = buildRdOcrRequestBody({ ...base, file });
    for (const gone of [
      'prompt_hint',
      'files',
      'document_type',
      'include_ocr_text',
      'recognition_mode',
    ]) {
      expect(body).not.toContain(gone);
    }
  });

  it('sha256: null пишется явно; пустое display_name заменяется именем файла', () => {
    const parsed = JSON.parse(
      buildRdOcrRequestBody({ ...base, file: { ...file, sha256: null, displayName: '  ' } }),
    );
    expect(parsed.sha256).toBeNull();
    expect(parsed.display_name).toBe('накладная.pdf');
  });

  it('строка детерминирована: два вызова — байт в байт', () => {
    expect(buildRdOcrRequestBody({ ...base, file })).toBe(buildRdOcrRequestBody({ ...base, file }));
  });

  it('отвергает то, что RD заведомо отвергнет: идентификаторы, имя, размер, sha256', () => {
    const bad = (over: Partial<typeof base>, f: Partial<typeof file> = {}) =>
      expect(() =>
        buildRdOcrRequestBody({ ...base, ...over, file: { ...file, ...f } } as never),
      ).toThrow();
    bad({ externalRequestId: '-bad' });
    bad({ externalRequestId: 'a b' });
    bad({ externalRequestId: 'a|b' });
    bad({ externalProjectId: '' });
    bad({}, { name: '' });
    bad({}, { name: 'я'.repeat(1025) });
    bad({}, { size: 0 });
    bad({}, { size: 1.5 });
    bad({}, { sha256: 'abc' });
    bad({}, { mime: '' });
    // Граница имени — 1024 символа — допустима.
    expect(() =>
      buildRdOcrRequestBody({ ...base, file: { ...file, name: 'я'.repeat(1024) } }),
    ).not.toThrow();
  });

  it('ключ файла matcheck:sd:<документ>:<прогон>:f<i> и повтор `:r2` укладываются в шаблон RD', () => {
    expect(isValidRdExternalId(base.externalRequestId)).toBe(true);
    expect(base.externalRequestId.length).toBeLessThanOrEqual(128);
    expect(isValidRdExternalId(`${base.externalRequestId}:r2`)).toBe(true);
    expect(isValidRdExternalId('a'.repeat(128))).toBe(true);
    expect(isValidRdExternalId('a'.repeat(129))).toBe(false);
    expect(isValidRdExternalId('matcheck:sd:абв')).toBe(false);
    expect(isValidRdExternalId('a|b')).toBe(false);
  });
});

describe('проверки по лимитам RD (на каждый файл)', () => {
  const MB = 1024 * 1024;
  const limits: RdLimits = {
    enabled: true,
    maxFileBytes: 64 * MB,
    maxPages: 50,
    allowedMimeTypes: [
      'application/pdf',
      'image/jpeg',
      'image/png',
      'image/tiff',
      'image/webp',
      'image/bmp',
    ],
  };
  const pdf = { name: 'a.pdf', mime: 'application/pdf', size: 1 * MB, pageCount: 3 };
  const jpg = { name: 'b.jpg', mime: 'image/jpeg', size: 2 * MB, pageCount: 1 };

  const run = (over: Partial<Parameters<typeof runRdChecks>[0]> = {}) =>
    runRdChecks({ limits, files: [pdf], blockers: [], ...over });
  const byCode = (checks: ReturnType<typeof run>, code: string) =>
    checks.find((c) => c.code === code)!;

  it('всё в пределах — можно отправить, причины нет; все проверки — block', () => {
    const checks = run({ files: [pdf, jpg] });
    expect(checks.every((c) => c.ok)).toBe(true);
    expect(checks.every((c) => c.severity === 'block')).toBe(true);
    expect(evaluateCanSend(checks)).toEqual({ canSend: true, reason: null });
  });

  it('набор проверок: без подсказки и схемы результата (их в v1 нет)', () => {
    expect(run({ files: [pdf, jpg] }).map((c) => c.code)).toEqual([
      'rd_enabled',
      'mime_allowed',
      'file_bytes',
      'file_pages',
      'files_count',
    ]);
  });

  it('приём выключен — блокировка', () => {
    const checks = run({ limits: { ...limits, enabled: false } });
    expect(byCode(checks, 'rd_enabled')).toMatchObject({ ok: false, severity: 'block' });
    const res = evaluateCanSend(checks);
    expect(res.canSend).toBe(false);
    expect(res.reason).toMatch(/приём выключен/);
  });

  it('тип не из allowedMimeTypes RD — блокировка с именем файла', () => {
    const checks = run({
      limits: { ...limits, allowedMimeTypes: ['application/pdf'] },
      files: [pdf, jpg],
    });
    const c = byCode(checks, 'mime_allowed');
    expect(c.ok).toBe(false);
    expect(c.message).toContain('b.jpg');
    expect(c.message).toContain('image/jpeg');
  });

  it('размер — на КАЖДЫЙ файл, а не на все вместе: два по 40 МБ проходят, один 70 МБ — нет', () => {
    const big = { name: 'x.pdf', mime: 'application/pdf', size: 40 * MB, pageCount: 1 };
    const two = run({ files: [big, { ...big, name: 'y.pdf' }] });
    expect(byCode(two, 'file_bytes').ok).toBe(true);
    expect(evaluateCanSend(two).canSend).toBe(true);

    const huge = { ...big, name: 'z.pdf', size: 70 * MB };
    const over = run({ files: [big, huge] });
    expect(byCode(over, 'file_bytes')).toMatchObject({ ok: false, severity: 'block' });
    expect(byCode(over, 'file_bytes').message).toContain('z.pdf');
    expect(byCode(over, 'file_bytes').message).not.toContain('x.pdf');
    expect(evaluateCanSend(over).reason).toMatch(/70,0 МБ/);
    expect(evaluateCanSend(over).reason).toMatch(/64,0 МБ/);
    // Граница включительно.
    expect(byCode(run({ files: [{ ...big, size: 64 * MB }] }), 'file_bytes').ok).toBe(true);
    expect(byCode(run({ files: [{ ...big, size: 64 * MB + 1 }] }), 'file_bytes').ok).toBe(false);
  });

  it('листы — на КАЖДЫЙ файл: 30 + 30 проходят при лимите 50, 51 в одном — нет', () => {
    const f = { name: 'x.pdf', mime: 'application/pdf', size: 1, pageCount: 30 };
    expect(byCode(run({ files: [f, { ...f, name: 'y.pdf' }] }), 'file_pages').ok).toBe(true);
    const checks = run({ files: [f, { ...f, name: 'y.pdf', pageCount: 51 }] });
    expect(byCode(checks, 'file_pages')).toMatchObject({ ok: false, severity: 'block' });
    expect(byCode(checks, 'file_pages').message).toContain('y.pdf');
    expect(byCode(run({ files: [{ ...f, pageCount: 50 }] }), 'file_pages').ok).toBe(true);
  });

  it('много нарушителей — в сообщении первые три и «и ещё N»', () => {
    const many = Array.from({ length: 5 }, (_, i) => ({
      name: `${i}.pdf`,
      mime: 'application/pdf',
      size: 100 * MB,
      pageCount: 1,
    }));
    const c = byCode(run({ files: many }), 'file_bytes');
    expect(c.ok).toBe(false);
    expect(c.message).toContain('0.pdf');
    expect(c.message).toContain('2.pdf');
    expect(c.message).not.toContain('3.pdf');
    expect(c.message).toContain('и ещё 2');
  });

  it('несколько файлов разрешены без каких-либо «features»; потолок прогона — 20', () => {
    expect(RD_MAX_FILES_PER_RUN).toBe(20);
    const files = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ ...jpg, name: `${i}.jpg` }));
    expect(byCode(run({ files: files(1) }), 'files_count')).toMatchObject({
      ok: true,
      message: 'Один файл',
    });
    const ok = run({ files: files(20) });
    expect(byCode(ok, 'files_count')).toMatchObject({ ok: true, message: 'Файлов: 20 из 20' });
    expect(evaluateCanSend(ok).canSend).toBe(true);
    const over = run({ files: files(21) });
    expect(byCode(over, 'files_count')).toMatchObject({ ok: false, severity: 'block' });
    expect(byCode(over, 'files_count').message).toContain('21');
    expect(evaluateCanSend(over).canSend).toBe(false);
  });

  it('блокировки состава идут первыми и становятся причиной', () => {
    const checks = run({
      files: [],
      blockers: [{ code: 'no_original', message: 'У документа нет исходного файла' }],
    });
    expect(checks[0]).toEqual({
      code: 'no_original',
      ok: false,
      severity: 'block',
      message: 'У документа нет исходного файла',
    });
    expect(evaluateCanSend(checks)).toEqual({
      canSend: false,
      reason: 'У документа нет исходного файла',
    });
    // без файлов цифры по файлам не пишутся
    expect(checks.find((c) => c.code === 'file_bytes')).toBeUndefined();
    expect(checks.find((c) => c.code === 'files_count')).toBeUndefined();
  });

  it('пустая заявка без объяснений — не «можно отправить»', () => {
    const checks = run({ files: [], blockers: [] });
    expect(byCode(checks, 'no_files')).toMatchObject({ ok: false, severity: 'block' });
    expect(evaluateCanSend(checks)).toEqual({ canSend: false, reason: 'В заявке нет файлов' });
  });

  it('«первая не прошедшая»: причина — по порядку проверок', () => {
    const checks = run({
      limits: { ...limits, enabled: false, maxPages: 1 },
      files: [pdf],
    });
    expect(evaluateCanSend(checks).reason).toMatch(/приём выключен/);
  });
});
