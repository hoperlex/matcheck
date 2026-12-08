/**
 * RD Web, блок Б2: байты заявки по составу — тип по сигнатуре, вырезка листов
 * (`pdfseparate` + `pdfunite`), размер, sha256, число листов, потолки.
 * S3 подменён хелперами `s3.signer`; poppler — настоящий.
 */
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RdComposedFile } from '../src/domain/rd/composition.js';
import type * as PdfCutModule from '../src/domain/rd/pdf-cut.js';

const s3 = vi.hoisted(() => ({
  objects: new Map<string, Buffer>(),
  getObject: vi.fn(),
}));
vi.mock('../src/domain/storage/s3.signer.js', () => ({
  getObject: s3.getObject,
}));

// Потолок вырезки в 16 МБ настоящим PDF не проверить — подменяем только вырезку.
const cutSwitch = vi.hoisted(() => ({ forced: null as Buffer | null }));
vi.mock('../src/domain/rd/pdf-cut.js', async (importOriginal) => {
  const actual = await importOriginal<typeof PdfCutModule>();
  return {
    ...actual,
    cutPdfPages: (buf: Buffer, pages: number[], opts?: PdfCutModule.PdfToolOptions) =>
      cutSwitch.forced ? Promise.resolve(cutSwitch.forced) : actual.cutPdfPages(buf, pages, opts),
  };
});

const {
  materializeComposition,
  RD_ATTACHMENT_READ_MAX_BYTES,
  RD_CUT_MAX_BYTES,
  RD_CUTS_RETAINED_MAX_BYTES,
} = await import('../src/domain/rd/materialize.js');
const { cutPdfPages, pdfPageCount, PdfToolError, RdAbortedError } =
  await import('../src/domain/rd/pdf-cut.js');
const fx = await import('./fixtures/rd/files.js');

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const MB = 1024 * 1024;
const LIMIT = 64 * MB;

function put(key: string, buf: Buffer): void {
  s3.objects.set(key, buf);
}

function composed(over: Partial<RdComposedFile> & Pick<RdComposedFile, 's3Key'>): RdComposedFile {
  const bytes = s3.objects.get(over.s3Key);
  return {
    fileIndex: 0,
    attachmentId: `att:${over.s3Key}`,
    name: 'doc.pdf',
    attachmentName: 'doc.pdf',
    sizeBytes: bytes?.length ?? null,
    pages: [],
    method: 'as_is',
    ...over,
  };
}

/** Каталоги `rd-pdf-*` во временной папке — вырезка обязана их убирать. */
const leftovers = () => readdirSync(tmpdir()).filter((n) => n.startsWith('rd-pdf-'));

beforeEach(() => {
  s3.objects.clear();
  cutSwitch.forced = null;
  s3.getObject.mockReset();
  s3.getObject.mockImplementation(async (key: string) => {
    const b = s3.objects.get(key);
    if (!b) throw new Error(`S3 GET ${key} failed: HTTP 404`);
    return b;
  });
});

describe('pdf-cut', () => {
  it('число листов и вырезка нужных листов в порядке заявки', async () => {
    const pdf = fx.pdfWithMarkers(5);
    expect(await pdfPageCount(pdf)).toBe(5);

    const cut = await cutPdfPages(pdf, [2, 3]);
    expect(fx.pdfPageTexts(cut)).toEqual(['LIST-2', 'LIST-3']);

    const one = await cutPdfPages(pdf, [4]);
    expect(fx.pdfPageTexts(one)).toEqual(['LIST-4']);

    // порядок листов — как в заявке, а не по возрастанию; лист из середины диапазона не лишний
    const reordered = await cutPdfPages(pdf, [5, 1]);
    expect(fx.pdfPageTexts(reordered)).toEqual(['LIST-5', 'LIST-1']);
  });

  it('временные файлы удаляются — и после успеха, и после ошибки', async () => {
    const before = leftovers();
    await cutPdfPages(fx.pdfWithMarkers(3), [1, 3]);
    await pdfPageCount(fx.pdfWithMarkers(2));
    await expect(pdfPageCount(Buffer.from('%PDF-1.4 это не PDF'))).rejects.toBeInstanceOf(
      PdfToolError,
    );
    await expect(cutPdfPages(Buffer.from('%PDF-1.4 мусор'), [1, 2])).rejects.toBeInstanceOf(
      PdfToolError,
    );
    expect(leftovers()).toEqual(before);
  });
});

describe('materializeComposition', () => {
  it('as_is PDF: байты не возвращаются, mime по сигнатуре, size/sha256/pageCount по байтам', async () => {
    const pdf = fx.pdfWithMarkers(3);
    put('a.pdf', pdf);

    const res = await materializeComposition([composed({ s3Key: 'a.pdf' })], {
      maxFileBytes: LIMIT,
    });

    expect(res.blockers).toEqual([]);
    expect(res.files).toHaveLength(1);
    const f = res.files[0]!;
    expect(f).toMatchObject({
      method: 'as_is',
      mime: 'application/pdf',
      size: pdf.length,
      sha256: sha(pdf),
      pageCount: 3,
      pages: [1, 2, 3],
      name: 'doc.pdf',
    });
    expect(f.bytes).toBeUndefined();
  });

  it('cut: ровно нужные листы (маркеры pdftotext), sha256 и size — по байтам вырезки', async () => {
    put('a.pdf', fx.pdfWithMarkers(4));
    const before = leftovers();

    const res = await materializeComposition(
      [composed({ s3Key: 'a.pdf', method: 'cut', pages: [2, 3], name: 'x (листы 2–3).pdf' })],
      { maxFileBytes: LIMIT },
    );

    expect(res.blockers).toEqual([]);
    const f = res.files[0]!;
    expect(f.method).toBe('cut');
    expect(f.name).toBe('doc (листы 2–3).pdf');
    expect(f.pages).toEqual([2, 3]);
    expect(f.pageCount).toBe(2);
    expect(f.mime).toBe('application/pdf');
    expect(f.bytes).toBeInstanceOf(Buffer);
    expect(fx.pdfPageTexts(f.bytes!)).toEqual(['LIST-2', 'LIST-3']);
    expect(f.size).toBe(f.bytes!.length);
    expect(f.sha256).toBe(sha(f.bytes!));
    expect(leftovers()).toEqual(before);
  });

  it('перечислены все листы PDF по порядку — это as_is с именем вложения, без копии', async () => {
    const pdf = fx.pdfWithMarkers(3);
    put('a.pdf', pdf);

    const res = await materializeComposition(
      [composed({ s3Key: 'a.pdf', method: 'cut', pages: [1, 2, 3], name: 'doc (листы 1–3).pdf' })],
      { maxFileBytes: LIMIT },
    );

    expect(res.blockers).toEqual([]);
    expect(res.files[0]).toMatchObject({
      method: 'as_is',
      name: 'doc.pdf',
      sha256: sha(pdf),
      size: pdf.length,
      pages: [1, 2, 3],
    });
    expect(res.files[0]!.bytes).toBeUndefined();
  });

  it('те же листы в другом порядке — вырезка, а не as_is', async () => {
    put('a.pdf', fx.pdfWithMarkers(2));
    const res = await materializeComposition(
      [composed({ s3Key: 'a.pdf', method: 'cut', pages: [2, 1] })],
      { maxFileBytes: LIMIT },
    );
    expect(res.files[0]!.method).toBe('cut');
    expect(fx.pdfPageTexts(res.files[0]!.bytes!)).toEqual(['LIST-2', 'LIST-1']);
  });

  it('несколько файлов: индексы сохраняются, соседние вырезки одного вложения читают S3 один раз', async () => {
    put('a.pdf', fx.pdfWithMarkers(6));
    put('b.jpg', fx.jpegBytes());

    const res = await materializeComposition(
      [
        composed({ s3Key: 'a.pdf', fileIndex: 0, method: 'cut', pages: [1, 2] }),
        composed({ s3Key: 'a.pdf', fileIndex: 1, method: 'cut', pages: [5] }),
        composed({
          s3Key: 'b.jpg',
          fileIndex: 2,
          attachmentName: 'b.jpg',
          name: 'b.jpg',
          pages: [1],
        }),
      ],
      { maxFileBytes: LIMIT },
    );

    expect(res.blockers).toEqual([]);
    expect(res.files.map((f) => [f.fileIndex, f.method, f.mime, f.pageCount])).toEqual([
      [0, 'cut', 'application/pdf', 2],
      [1, 'cut', 'application/pdf', 1],
      [2, 'as_is', 'image/jpeg', 1],
    ]);
    expect(s3.getObject).toHaveBeenCalledTimes(2);
  });

  it('картинки: тип по сигнатуре, а не по имени; «лист 1» — файл целиком; TIFF — число кадров', async () => {
    put('p.bin', fx.pngBytes());
    put('t.tif', fx.tiffBytes(3));

    const res = await materializeComposition(
      [
        composed({ s3Key: 'p.bin', fileIndex: 0, attachmentName: 'photo.jpg', pages: [1] }),
        composed({ s3Key: 't.tif', fileIndex: 1, attachmentName: 'scan.tif', pages: [] }),
      ],
      { maxFileBytes: LIMIT },
    );

    expect(res.blockers).toEqual([]);
    expect(res.files[0]).toMatchObject({ mime: 'image/png', method: 'as_is', pageCount: 1 });
    expect(res.files[1]).toMatchObject({ mime: 'image/tiff', pageCount: 3, pages: [1, 2, 3] });
  });

  it('xlsx и HEIC — блокировка «RD не принимает тип», остальные файлы дочитываются', async () => {
    put('t.xlsx', fx.xlsxBytes());
    put('i.heic', fx.heicBytes());
    put('ok.pdf', fx.pdfWithMarkers(1));

    const res = await materializeComposition(
      [
        composed({ s3Key: 't.xlsx', fileIndex: 0, attachmentName: 'смета.xlsx' }),
        composed({ s3Key: 'i.heic', fileIndex: 1, attachmentName: 'IMG_1.heic' }),
        composed({ s3Key: 'ok.pdf', fileIndex: 2 }),
      ],
      { maxFileBytes: LIMIT },
    );

    expect(res.blockers).toHaveLength(2);
    expect(res.blockers[0]!.code).toBe('unsupported_type');
    expect(res.blockers[0]!.message).toMatch(
      /^RD не принимает тип «.*xlsx.*» \(файл «смета\.xlsx»\)$/,
    );
    expect(res.blockers[1]!.message).toContain('HEIC');
    expect(res.files.map((f) => f.fileIndex)).toEqual([2]);
  });

  it('предел чтения вложения — 64 МиБ: константа фиксирована, не зависит от лимита RD', () => {
    expect(RD_ATTACHMENT_READ_MAX_BYTES).toBe(64 * MB);
    expect(RD_CUTS_RETAINED_MAX_BYTES).toBe(128 * MB);
  });

  it('одно вложение больше предела — attachment_too_big по размеру из БД, без чтения из S3', async () => {
    put('a.pdf', fx.pdfWithMarkers(1));

    const res = await materializeComposition(
      [composed({ s3Key: 'a.pdf', sizeBytes: 65 * MB, attachmentName: 'скан.pdf' })],
      { maxFileBytes: 1024 * MB }, // лимит RD выше — работает потолок окна 64 МиБ
    );

    expect(res.files).toEqual([]);
    expect(res.blockers.map((b) => b.code)).toEqual(['attachment_too_big']);
    expect(res.blockers[0]!.message).toMatch(/«скан\.pdf».*65,0 МБ.*64,0 МБ/);
    expect(s3.getObject).not.toHaveBeenCalled();
  });

  it('предел чтения — меньшее из потолка окна и max_file_bytes RD: 11 МБ при лимите RD 10 МБ — блокировка, ровно 10 МБ — проходит', async () => {
    put('a.pdf', fx.pdfWithMarkers(1));
    put('b.pdf', fx.pdfWithMarkers(1));

    const over = await materializeComposition([composed({ s3Key: 'a.pdf', sizeBytes: 11 * MB })], {
      maxFileBytes: 10 * MB,
    });
    expect(over.blockers.map((b) => b.code)).toEqual(['attachment_too_big']);
    expect(s3.getObject).not.toHaveBeenCalled();

    const exact = await materializeComposition([composed({ s3Key: 'b.pdf', sizeBytes: 10 * MB })], {
      maxFileBytes: 10 * MB,
    });
    expect(exact.blockers).toEqual([]);
    expect(exact.files).toHaveLength(1);
  });

  it('сумма вложений не ограничивается: 20 файлов по ~9 МБ проходят (в RD v1 заявка — на каждый файл)', async () => {
    const composedFiles: RdComposedFile[] = [];
    for (let i = 0; i < 20; i += 1) {
      put(`f${i}.pdf`, fx.pdfWithMarkers(1));
      // Размер по БД ~9 МБ (сумма 180 МБ); байты в S3 настоящие и маленькие — читаются по одному.
      composedFiles.push(
        composed({ s3Key: `f${i}.pdf`, fileIndex: i, sizeBytes: 9 * MB + i, name: `f${i}.pdf` }),
      );
    }

    const res = await materializeComposition(composedFiles, { maxFileBytes: LIMIT });

    expect(res.blockers).toEqual([]);
    expect(res.files).toHaveLength(20);
    expect(s3.getObject).toHaveBeenCalledTimes(20);
  });

  it('сумма вырезок, удерживаемых в памяти, не больше 128 МиБ: девятая вырезка по 16 МиБ — cuts_too_big', async () => {
    const composedFiles: RdComposedFile[] = [];
    for (let i = 0; i < 9; i += 1) {
      put(`c${i}.pdf`, fx.pdfWithMarkers(3));
      composedFiles.push(
        composed({ s3Key: `c${i}.pdf`, fileIndex: i, method: 'cut', pages: [1, 2] }),
      );
    }
    cutSwitch.forced = Buffer.alloc(RD_CUT_MAX_BYTES, 1); // каждая вырезка ровно 16 МиБ — под потолком одной

    const res = await materializeComposition(composedFiles, { maxFileBytes: LIMIT });

    expect(res.blockers.map((b) => b.code)).toEqual(['cuts_too_big']);
    expect(res.blockers[0]!.message).toMatch(/144,0 МБ.*128,0 МБ/);
    expect(res.files).toHaveLength(8); // 8 × 16 МиБ = 128 МиБ — ровно предел, проходит
  });

  it('размер вложения в БД неизвестен — блокировка без чтения из S3', async () => {
    put('a.pdf', fx.pdfWithMarkers(1));

    const res = await materializeComposition([composed({ s3Key: 'a.pdf', sizeBytes: null })], {
      maxFileBytes: LIMIT,
    });

    expect(res.files).toEqual([]);
    expect(res.blockers.map((b) => b.code)).toEqual(['size_unknown']);
    expect(res.blockers[0]!.message).toMatch(/размер вложения «doc\.pdf» неизвестен/i);
    expect(s3.getObject).not.toHaveBeenCalled();
  });

  it('один PDF в двух файлах читается один раз (кэш последнего вложения) и размер не суммируется', async () => {
    put('a.pdf', fx.pdfWithMarkers(4));

    const res = await materializeComposition(
      [
        composed({ s3Key: 'a.pdf', fileIndex: 0, sizeBytes: 40 * MB, method: 'cut', pages: [1] }),
        composed({ s3Key: 'a.pdf', fileIndex: 1, sizeBytes: 40 * MB, method: 'cut', pages: [3] }),
      ],
      { maxFileBytes: 64 * MB },
    );

    expect(res.blockers).toEqual([]);
    expect(res.files.map((f) => f.pages)).toEqual([[1], [3]]);
  });

  it('лист вне файла и листы 2+ у картинки — блокировка', async () => {
    put('a.pdf', fx.pdfWithMarkers(2));
    put('b.jpg', fx.jpegBytes());

    const res = await materializeComposition(
      [
        composed({ s3Key: 'a.pdf', fileIndex: 0, method: 'cut', pages: [2, 3] }),
        composed({
          s3Key: 'b.jpg',
          fileIndex: 1,
          attachmentName: 'b.jpg',
          method: 'cut',
          pages: [2],
        }),
      ],
      { maxFileBytes: LIMIT },
    );

    expect(res.files).toEqual([]);
    expect(res.blockers.map((b) => b.code)).toEqual(['page_out_of_range', 'page_out_of_range']);
    expect(res.blockers[0]!.message).toContain('2 л.');
  });

  it('вырезка больше 16 МБ — блокировка', async () => {
    put('a.pdf', fx.pdfWithMarkers(3));
    cutSwitch.forced = Buffer.alloc(RD_CUT_MAX_BYTES + 1, 1);

    const res = await materializeComposition(
      [composed({ s3Key: 'a.pdf', method: 'cut', pages: [1, 2] })],
      { maxFileBytes: 1024 * MB },
    );

    expect(res.files).toEqual([]);
    expect(res.blockers.map((b) => b.code)).toEqual(['cut_too_big']);
  });

  it('нечитаемый PDF — блокировка, а не падение', async () => {
    put('a.pdf', Buffer.from('%PDF-1.4\nэто не PDF'));
    const before = leftovers();

    const res = await materializeComposition([composed({ s3Key: 'a.pdf' })], {
      maxFileBytes: LIMIT,
    });

    expect(res.files).toEqual([]);
    expect(res.blockers.map((b) => b.code)).toEqual(['pdf_unreadable']);
    expect(leftovers()).toEqual(before);
  });

  it('пропавший объект (404) — блокировка, а не исключение', async () => {
    put('ok.pdf', fx.pdfWithMarkers(1));

    const res = await materializeComposition(
      [
        composed({ s3Key: 'нет.pdf', fileIndex: 0, attachmentName: 'пропал.pdf', sizeBytes: 10 }),
        composed({ s3Key: 'ok.pdf', fileIndex: 1 }),
      ],
      { maxFileBytes: LIMIT },
    );

    expect(res.blockers.map((b) => b.code)).toEqual(['attachment_missing']);
    expect(res.blockers[0]!.message).toContain('пропал.pdf');
    expect(res.files.map((f) => f.fileIndex)).toEqual([1]);
  });

  it('404 опознаётся по числовому статусу ошибки, а текст «HTTP 404» — запасной путь', async () => {
    // со статусом и без текста о коде: формат сообщения хелпера значения не имеет
    s3.getObject.mockRejectedValueOnce(
      Object.assign(new Error('объект недоступен'), { status: 404 }),
    );
    const byStatus = await materializeComposition(
      [composed({ s3Key: 'a.pdf', attachmentName: 'a.pdf', sizeBytes: 10 })],
      { maxFileBytes: LIMIT },
    );
    expect(byStatus.blockers.map((b) => b.code)).toEqual(['attachment_missing']);

    s3.getObject.mockRejectedValueOnce(
      Object.assign(new Error('объект недоступен'), { statusCode: 404 }),
    );
    const byStatusCode = await materializeComposition(
      [composed({ s3Key: 'a.pdf', attachmentName: 'a.pdf', sizeBytes: 10 })],
      { maxFileBytes: LIMIT },
    );
    expect(byStatusCode.blockers.map((b) => b.code)).toEqual(['attachment_missing']);

    // как бросает хелпер проекта сейчас: только текст
    s3.getObject.mockRejectedValueOnce(new Error('S3 GET k failed: HTTP 404 NoSuchKey'));
    const byText = await materializeComposition(
      [composed({ s3Key: 'a.pdf', attachmentName: 'a.pdf', sizeBytes: 10 })],
      { maxFileBytes: LIMIT },
    );
    expect(byText.blockers.map((b) => b.code)).toEqual(['attachment_missing']);

    // числовой статус главнее текста: «HTTP 404» в тексте при статусе 500 — не 404
    s3.getObject.mockRejectedValueOnce(
      Object.assign(new Error('S3 GET k failed: HTTP 404 (прокси)'), { status: 500 }),
    );
    await expect(
      materializeComposition([composed({ s3Key: 'a.pdf', sizeBytes: 10 })], {
        maxFileBytes: LIMIT,
      }),
    ).rejects.toThrow(/HTTP 404/);

    // 5xx — исключение, а не блокировка
    s3.getObject.mockRejectedValueOnce(Object.assign(new Error('сбой'), { status: 503 }));
    await expect(
      materializeComposition([composed({ s3Key: 'a.pdf', sizeBytes: 10 })], {
        maxFileBytes: LIMIT,
      }),
    ).rejects.toThrow(/сбой/);
  });

  it('прочий сбой S3 — исключение (не свойство документа), а не блокировка', async () => {
    s3.getObject.mockRejectedValueOnce(new Error('S3 GET k failed: HTTP 500 boom'));
    await expect(
      materializeComposition([composed({ s3Key: 'a.pdf', sizeBytes: 10 })], {
        maxFileBytes: LIMIT,
      }),
    ).rejects.toThrow(/HTTP 500/);
  });

  it('PDF с лишними байтами перед %PDF- — понятная блокировка, а не «тип pdf не принимается»', async () => {
    put('a.pdf', Buffer.concat([Buffer.from('\r\n'), fx.pdfWithMarkers(1)]));

    const res = await materializeComposition(
      [composed({ s3Key: 'a.pdf', attachmentName: 'акт.pdf' })],
      { maxFileBytes: LIMIT },
    );

    expect(res.files).toEqual([]);
    expect(res.blockers).toEqual([
      {
        code: 'pdf_leading_bytes',
        message: 'Файл «акт.pdf»: PDF с лишними байтами в начале — RD его не примет',
      },
    ]);
  });

  describe('срок вызывающего (signal)', () => {
    it('уже отменён — исключение сразу, из S3 ничего не читается', async () => {
      put('a.pdf', fx.pdfWithMarkers(1));
      const ctl = new AbortController();
      ctl.abort();

      await expect(
        materializeComposition([composed({ s3Key: 'a.pdf' })], {
          maxFileBytes: LIMIT,
          signal: ctl.signal,
        }),
      ).rejects.toBeInstanceOf(RdAbortedError);
      expect(s3.getObject).not.toHaveBeenCalled();
    });

    it('сигнал уходит в getObject', async () => {
      put('a.pdf', fx.pdfWithMarkers(1));
      const ctl = new AbortController();

      await materializeComposition([composed({ s3Key: 'a.pdf' })], {
        maxFileBytes: LIMIT,
        signal: ctl.signal,
      });

      expect(s3.getObject).toHaveBeenCalledWith('a.pdf', { signal: ctl.signal });
    });

    it('ожидание чтения из S3 прерывается, даже если хелпер сигнал не соблюдает', async () => {
      s3.getObject.mockImplementation(() => new Promise<Buffer>(() => undefined));
      const ctl = new AbortController();
      const started = Date.now();
      setTimeout(() => ctl.abort(), 20);

      await expect(
        materializeComposition([composed({ s3Key: 'a.pdf', sizeBytes: 10 })], {
          maxFileBytes: LIMIT,
          signal: ctl.signal,
        }),
      ).rejects.toThrow(/Сборка превью прервана/);
      expect(Date.now() - started).toBeLessThan(2000);
    });

    it('отменили, а потом чтение упало — RdAbortedError, без необработанного rejected-промиса', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const before = leftovers();
        // хелпер сигнал не соблюдает: читает дальше и падает уже после отмены
        s3.getObject.mockImplementation(
          () =>
            new Promise<Buffer>((_, reject) =>
              setTimeout(() => reject(new Error('S3 GET a.pdf failed: HTTP 500 поздно')), 30),
            ),
        );
        const ctl = new AbortController();
        setTimeout(() => ctl.abort(), 5);

        await expect(
          materializeComposition([composed({ s3Key: 'a.pdf', sizeBytes: 10 })], {
            maxFileBytes: LIMIT,
            signal: ctl.signal,
          }),
        ).rejects.toBeInstanceOf(RdAbortedError);

        // дожидаемся позднего отказа фонового чтения и тика, в котором Node
        // сообщает о необработанных rejected-промисах
        await new Promise((r) => setTimeout(r, 80));
        await new Promise((r) => setImmediate(r));

        expect(unhandled).toEqual([]);
        expect(leftovers()).toEqual(before);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('отмена посреди состава — RdAbortedError, временные каталоги убраны', async () => {
      put('a.pdf', fx.pdfWithMarkers(8));
      const before = leftovers();
      const ctl = new AbortController();
      setTimeout(() => ctl.abort(), 1);

      await expect(
        materializeComposition(
          [1, 2, 3, 4, 5, 6].map((p) =>
            composed({ s3Key: 'a.pdf', fileIndex: p - 1, method: 'cut', pages: [p, p + 1] }),
          ),
          { maxFileBytes: LIMIT, signal: ctl.signal },
        ),
      ).rejects.toBeInstanceOf(RdAbortedError);

      expect(leftovers()).toEqual(before);
    });

    it('pdf-cut: отменённый до вызова и отменённый сразу после старта — RdAbortedError без следов', async () => {
      const pdf = fx.pdfWithMarkers(3);
      const before = leftovers();

      const done = new AbortController();
      done.abort();
      await expect(pdfPageCount(pdf, { signal: done.signal })).rejects.toBeInstanceOf(
        RdAbortedError,
      );
      await expect(cutPdfPages(pdf, [1, 2], { signal: done.signal })).rejects.toBeInstanceOf(
        RdAbortedError,
      );

      // отмена между вызовом и запуском poppler: процесс убивается, каталог убирается
      const late = new AbortController();
      const pending = cutPdfPages(pdf, [1, 3], { signal: late.signal });
      late.abort();
      await expect(pending).rejects.toBeInstanceOf(RdAbortedError);

      expect(leftovers()).toEqual(before);
    });
  });

  it('таймаут poppler называется таймаутом и не светит временный путь', async () => {
    const pdf = fx.pdfWithMarkers(3);
    const before = leftovers();

    const err = await pdfPageCount(pdf, { timeoutMs: 1 }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(PdfToolError);
    expect((err as Error).message).toMatch(/^pdfinfo: превышен срок 1 мс$/);
    expect((err as Error).message).not.toContain('rd-pdf-');
    expect(leftovers()).toEqual(before);
  });

  it('ошибка poppler не содержит временного пути', async () => {
    const err = await pdfPageCount(Buffer.from('%PDF-1.4 мусор')).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(PdfToolError);
    expect((err as Error).message).not.toMatch(/rd-pdf-|\/tmp/);
  });
});
