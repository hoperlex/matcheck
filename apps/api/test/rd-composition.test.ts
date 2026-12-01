/**
 * RD Web, блок Б2 (чистые функции): тип по сигнатуре, подписи листов, тело
 * `POST /requests`, проверки против лимитов RD. Без БД и без S3.
 */
import { describe, expect, it } from 'vitest';
import { evaluateCanSend, runRdChecks, type RdLimits } from '../src/domain/rd/checks.js';
import { cutFileName, formatPageList } from '../src/domain/rd/composition.js';
import {
  buildRdRequestBody,
  isValidRdExternalId,
  shouldIncludeOcrText,
} from '../src/domain/rd/request-body.js';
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

describe('buildRdRequestBody', () => {
  const base = {
    externalRequestId:
      'matcheck:sd:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222',
    externalProjectId: 'matcheck',
    projectName: 'MatCheck',
  };
  const f1 = { name: 'накладная.pdf', mime: 'application/pdf', size: 1234, sha256: 'a'.repeat(64) };
  const f2 = { name: 'лист2.jpg', mime: 'image/jpeg', size: 99, sha256: 'b'.repeat(64) };

  it('один файл: поля файла в корне, порядок ключей зафиксирован', () => {
    const body = buildRdRequestBody({ ...base, files: [f1] });
    expect(typeof body).toBe('string');
    expect(Object.keys(JSON.parse(body))).toEqual([
      'external_request_id',
      'external_project_id',
      'project_name',
      'document_type',
      'file_name',
      'mime_type',
      'size_bytes',
      'sha256',
    ]);
    expect(JSON.parse(body)).toMatchObject({
      document_type: 'tabular',
      file_name: 'накладная.pdf',
      size_bytes: 1234,
    });
  });

  it('без подсказки и без флага OCR — этих ключей нет; пробелы — тоже «нет»', () => {
    for (const promptHint of [undefined, null, '', '   \n']) {
      const body = buildRdRequestBody({ ...base, files: [f1], promptHint });
      expect(body).not.toContain('prompt_hint');
      expect(body).not.toContain('include_ocr_text');
    }
    const off = buildRdRequestBody({ ...base, files: [f1], includeOcrText: false });
    expect(off).not.toContain('include_ocr_text');
  });

  it('подсказка и флаг идут в конце, подсказка раньше флага', () => {
    const body = buildRdRequestBody({
      ...base,
      files: [f1],
      promptHint: 'Договор ищи в шапке',
      includeOcrText: true,
    });
    expect(Object.keys(JSON.parse(body)).slice(-2)).toEqual(['prompt_hint', 'include_ocr_text']);
    expect(JSON.parse(body).include_ocr_text).toBe(true);
    expect(JSON.parse(body).prompt_hint).toBe('Договор ищи в шапке');
  });

  it('несколько файлов: files[] вместо полей файла, у каждого четыре ключа по порядку', () => {
    const body = buildRdRequestBody({ ...base, files: [f1, f2], promptHint: 'x' });
    const parsed = JSON.parse(body);
    expect(Object.keys(parsed)).toEqual([
      'external_request_id',
      'external_project_id',
      'project_name',
      'document_type',
      'files',
      'prompt_hint',
    ]);
    expect(parsed.file_name).toBeUndefined();
    expect(parsed.files).toHaveLength(2);
    expect(Object.keys(parsed.files[1])).toEqual([
      'file_name',
      'mime_type',
      'size_bytes',
      'sha256',
    ]);
    expect(parsed.files[1].file_name).toBe('лист2.jpg');
  });

  it('строка детерминирована: два вызова — байт в байт', () => {
    const input = { ...base, files: [f1, f2], promptHint: 'x', includeOcrText: true };
    expect(buildRdRequestBody(input)).toBe(buildRdRequestBody(input));
  });

  it('отвергает идентификаторы не по шаблону RD и пустой список файлов', () => {
    expect(() => buildRdRequestBody({ ...base, externalRequestId: '-bad', files: [f1] })).toThrow();
    expect(() => buildRdRequestBody({ ...base, externalRequestId: 'a b', files: [f1] })).toThrow();
    expect(() => buildRdRequestBody({ ...base, externalProjectId: '', files: [f1] })).toThrow();
    expect(() => buildRdRequestBody({ ...base, files: [] })).toThrow();
  });

  it('ключ Б3 matcheck:sd:<документ>:<прогон> укладывается в шаблон RD', () => {
    expect(isValidRdExternalId(base.externalRequestId)).toBe(true);
    expect(base.externalRequestId.length).toBeLessThanOrEqual(128);
    expect(isValidRdExternalId('a'.repeat(128))).toBe(true);
    expect(isValidRdExternalId('a'.repeat(129))).toBe(false);
    expect(isValidRdExternalId('matcheck:sd:абв')).toBe(false);
  });

  it('include_ocr_text — по признаку в features', () => {
    expect(shouldIncludeOcrText(['execution', 'include_ocr_text'])).toBe(true);
    expect(shouldIncludeOcrText(['execution', 'files'])).toBe(false);
    expect(shouldIncludeOcrText([])).toBe(false);
  });
});

describe('проверки по лимитам RD', () => {
  const MB = 1024 * 1024;
  const limits: RdLimits = {
    enabled: true,
    maxFileBytes: 64 * MB,
    maxPages: 50,
    maxFiles: 50,
    allowedMimeTypes: [
      'application/pdf',
      'image/jpeg',
      'image/png',
      'image/tiff',
      'image/webp',
      'image/bmp',
    ],
    maxPromptHintChars: 2000,
    resultSchemaVersion: 'rdweb.document_extraction.v2',
    features: ['execution', 'page_items', 'files', 'include_ocr_text'],
  };
  const pdf = { name: 'a.pdf', mime: 'application/pdf', size: 1 * MB, pageCount: 3 };
  const jpg = { name: 'b.jpg', mime: 'image/jpeg', size: 2 * MB, pageCount: 1 };

  const run = (over: Partial<Parameters<typeof runRdChecks>[0]> = {}) =>
    runRdChecks({ limits, files: [pdf], promptHint: null, blockers: [], ...over });
  const byCode = (checks: ReturnType<typeof run>, code: string) =>
    checks.find((c) => c.code === code)!;

  it('всё в пределах — можно отправить, причины нет', () => {
    const checks = run({ files: [pdf, jpg], promptHint: 'подсказка' });
    expect(checks.every((c) => c.ok)).toBe(true);
    expect(evaluateCanSend(checks)).toEqual({ canSend: true, reason: null });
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

  it('лимит считается на ВСЕ файлы вместе, а не на каждый', () => {
    const big = { name: 'x.pdf', mime: 'application/pdf', size: 40 * MB, pageCount: 1 };
    expect(byCode(run({ files: [big] }), 'total_bytes').ok).toBe(true);
    const two = run({ files: [big, { ...big, name: 'y.pdf' }] });
    expect(byCode(two, 'total_bytes').ok).toBe(false);
    expect(evaluateCanSend(two).reason).toMatch(/80,0 МБ.*64,0 МБ/);
  });

  it('листов всего: сумма по файлам против maxPages', () => {
    const f = { name: 'x.pdf', mime: 'application/pdf', size: 1, pageCount: 30 };
    expect(byCode(run({ files: [f] }), 'total_pages').ok).toBe(true);
    const checks = run({ files: [f, { ...f, name: 'y.pdf' }] });
    expect(byCode(checks, 'total_pages')).toMatchObject({ ok: false, severity: 'block' });
  });

  it('подсказка длиннее лимита — блокировка; считаются символы, не единицы UTF-16', () => {
    expect(byCode(run({ promptHint: 'я'.repeat(2000) }), 'prompt_hint_chars').ok).toBe(true);
    expect(byCode(run({ promptHint: 'я'.repeat(2001) }), 'prompt_hint_chars').ok).toBe(false);
    // 1000 эмодзи — 2000 единиц UTF-16, но 1000 символов
    expect(byCode(run({ promptHint: '😀'.repeat(1000) }), 'prompt_hint_chars').ok).toBe(true);
  });

  it('два файла без features.files — причина «ждём выпуска files»', () => {
    const checks = run({
      limits: { ...limits, features: ['execution'] },
      files: [pdf, jpg],
    });
    expect(byCode(checks, 'files_count')).toMatchObject({ ok: false, severity: 'block' });
    expect(evaluateCanSend(checks)).toEqual({
      canSend: false,
      reason: 'RD пока принимает один файл; ждём выпуска files',
    });
  });

  it('один файл без features.files — не мешает', () => {
    const checks = run({ limits: { ...limits, features: [] } });
    expect(byCode(checks, 'files_count').ok).toBe(true);
    expect(evaluateCanSend(checks).canSend).toBe(true);
  });

  it('файлов больше maxFiles — блокировка', () => {
    const many = Array.from({ length: 3 }, (_, i) => ({ ...jpg, name: `${i}.jpg` }));
    const checks = run({ limits: { ...limits, maxFiles: 2 }, files: many });
    expect(byCode(checks, 'files_count').ok).toBe(false);
    expect(byCode(checks, 'files_count').message).toContain('3');
  });

  it('не v2 — только предупреждение: отправку не блокирует', () => {
    const checks = run({
      limits: { ...limits, resultSchemaVersion: 'rdweb.document_extraction.v3' },
    });
    expect(byCode(checks, 'result_schema_version')).toMatchObject({ ok: false, severity: 'warn' });
    expect(evaluateCanSend(checks)).toEqual({ canSend: true, reason: null });
  });

  it('все проверки, кроме схемы, — block', () => {
    const checks = run({ files: [pdf, jpg], promptHint: 'x' });
    for (const c of checks) {
      expect(c.severity).toBe(c.code === 'result_schema_version' ? 'warn' : 'block');
    }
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
    expect(checks.find((c) => c.code === 'total_bytes')).toBeUndefined();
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
