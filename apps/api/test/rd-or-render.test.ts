/**
 * Окно RD, Э3а: листы для модели из байтов файлов состава (`renderRdPages`).
 *
 * poppler и Jimp — настоящие, S3 и БД не нужны. Проверяется порядок листов
 * (по файлам, затем по листам), тип по сигнатуре, метка листа (номер файла,
 * размеры, DPI) и что PDF рендерится тем же боевым `renderPdf`.
 */
import { describe, expect, it, vi } from 'vitest';
import { Jimp } from 'jimp';
import { pdfWithMarkers } from './fixtures/rd/files.js';

// Модули тянут клиент БД ради провайдеров LLM; рендеру он не нужен.
vi.mock('../src/db/client.js', () => ({ db: {} }));

const { renderRdPages } = await import('../src/domain/rd/or-extract.js');
const { renderPdf } = await import('../src/domain/edo/page-render.js');

const PNG_MAGIC = '89504e47';

async function photo(width: number, height: number, mime: 'image/jpeg' | 'image/png') {
  const img = new Jimp({ width, height, color: 0xccddeeff });
  return (await img.getBuffer(mime)) as Buffer;
}

describe('renderRdPages', () => {
  it.each([1, 2, 5])('PDF из %i листов → столько же PNG по порядку', async (n) => {
    const pages = await renderRdPages([{ bytes: pdfWithMarkers(n), mime: 'application/pdf' }]);
    expect(pages).toHaveLength(n);
    expect(pages.map((p) => [p.fileNo, p.pageInFile])).toEqual(
      Array.from({ length: n }, (_, i) => [1, i + 1]),
    );
    for (const p of pages) {
      expect(p.buffer.subarray(0, 4).toString('hex')).toBe(PNG_MAGIC);
      expect(p.mimeType).toBe('image/png');
      expect(p.width).toBeGreaterThan(100);
      expect(p.height).toBeGreaterThan(p.width!);
      expect(p.dpi).toBeGreaterThan(0);
    }
  }, 60_000);

  it('PDF рендерится тем же боевым renderPdf: те же байты листа', async () => {
    const pdf = pdfWithMarkers(2);
    const direct = await renderPdf(pdf, {});
    const pages = await renderRdPages([{ bytes: pdf, mime: 'application/pdf' }]);
    expect(pages.map((p) => p.buffer.equals(direct[pages.indexOf(p)]!))).toEqual([true, true]);
  }, 60_000);

  it('фото — один лист; длинная сторона не больше 2400 px, DPI нет', async () => {
    const big = await photo(3000, 2000, 'image/jpeg');
    const pages = await renderRdPages([{ bytes: big, mime: 'image/jpeg' }]);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toMatchObject({ fileNo: 1, pageInFile: 1, dpi: null, mimeType: 'image/png' });
    expect(pages[0]!.width).toBe(2400);
    expect(pages[0]!.buffer.subarray(0, 4).toString('hex')).toBe(PNG_MAGIC);
  }, 60_000);

  it('накладная из трёх фото: листы по порядку файлов', async () => {
    const files = [
      { bytes: await photo(300, 200, 'image/jpeg'), mime: 'image/jpeg' },
      { bytes: await photo(400, 300, 'image/png'), mime: 'image/png' },
      { bytes: await photo(500, 400, 'image/jpeg'), mime: 'image/jpeg' },
    ];
    const pages = await renderRdPages(files);
    expect(pages.map((p) => [p.fileNo, p.pageInFile, p.width])).toEqual([
      [1, 1, 300],
      [2, 1, 400],
      [3, 1, 500],
    ]);
  }, 60_000);

  it('смесь PDF и фото: файлы по порядку, листы PDF — внутри своего файла', async () => {
    const pages = await renderRdPages([
      { bytes: pdfWithMarkers(2), mime: 'application/pdf' },
      { bytes: await photo(300, 200, 'image/jpeg'), mime: 'image/jpeg' },
      { bytes: pdfWithMarkers(1), mime: 'application/pdf' },
    ]);
    expect(pages.map((p) => [p.fileNo, p.pageInFile])).toEqual([
      [1, 1],
      [1, 2],
      [2, 1],
      [3, 1],
    ]);
    expect(pages.map((p) => p.dpi !== null)).toEqual([true, true, false, true]);
  }, 60_000);

  it('тип — по байтам: PDF с чужим mime всё равно рендерится как PDF', async () => {
    const pages = await renderRdPages([
      { bytes: pdfWithMarkers(1), mime: 'application/octet-stream' },
    ]);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.dpi).not.toBeNull();
  }, 60_000);

  it('нераспознанный тип — понятная ошибка с номером файла', async () => {
    await expect(
      renderRdPages([
        { bytes: await photo(100, 100, 'image/png'), mime: 'image/png' },
        { bytes: Buffer.from('PK\u0003\u0004 zip'), mime: 'application/zip' },
      ]),
    ).rejects.toThrow(/файл 2: тип application\/zip не поддерживается/);
  }, 60_000);

  it('пустой состав — пустой список листов', async () => {
    expect(await renderRdPages([])).toEqual([]);
  });
});
