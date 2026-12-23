/**
 * Рендер PDF — один на весь API: УПД для сверки (domain/edo/upd-review-pdf.ts) и
 * накладная на перемещение (domain/transfers/print/waybill.ts).
 *
 * pdfmake 0.3 — синглтон с глобальными шрифтами и политиками доступа, поэтому настройка
 * живёт только здесь: вторая перезаписала бы первую.
 *
 * Подключается лениво, при первом рендере: если с пакетом или его шрифтами что-то не
 * так, падает один маршрут, а не старт всего API.
 */
import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';
import type { PdfDocumentDefinition, PdfMake } from 'pdfmake';

/** Потолок готового файла: 1000 строк УПД дают около 300 КБ. */
export const PDF_MAX_BYTES = 10 * 1024 * 1024;
/**
 * Потолок времени одного рендера. Промис getBuffer у pdfmake не слушает
 * ошибку потока и при сбое посреди записи ждал бы вечно, держа слот.
 */
const RENDER_TIMEOUT_MS = 20_000;

/** PDF не построился или не прошёл проверку готового файла. */
export class PdfRenderError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PdfRenderError';
  }
}

let engine: Promise<PdfMake> | null = null;

/**
 * Сеть запрещена совсем (в документах только текст), с диска можно читать лишь каталог
 * шрифтов Roboto из самого пакета — в нём есть кириллица, а путь не зависит от шрифтов,
 * установленных в образе.
 */
function loadEngine(): Promise<PdfMake> {
  engine ??= (async () => {
    const pdfmake = (await import('pdfmake')).default;
    const fontDir = join(
      dirname(createRequire(import.meta.url).resolve('pdfmake/package.json')),
      'fonts',
      'Roboto',
    );
    pdfmake.setUrlAccessPolicy(() => false);
    pdfmake.setLocalAccessPolicy((path) => path.startsWith(fontDir + sep));
    pdfmake.setFonts({
      Roboto: {
        normal: join(fontDir, 'Roboto-Regular.ttf'),
        bold: join(fontDir, 'Roboto-Medium.ttf'),
        italics: join(fontDir, 'Roboto-Italic.ttf'),
        bolditalics: join(fontDir, 'Roboto-MediumItalic.ttf'),
      },
    });
    return pdfmake;
  })().catch((err: unknown) => {
    // Не запоминаем сбой: следующая попытка загрузит модуль заново.
    engine = null;
    throw err;
  });
  return engine;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PdfRenderError(`рендер дольше ${ms} мс`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Построить и проверить файл.
 *
 * @throws {PdfRenderError} pdfmake не загрузился, рендер упал или затянулся, файл больше
 *   потолка или без сигнатуры PDF.
 */
export async function renderPdf(definition: PdfDocumentDefinition): Promise<Buffer> {
  let pdf: Buffer;
  try {
    const pdfmake = await loadEngine();
    pdf = await withTimeout(pdfmake.createPdf(definition).getBuffer(), RENDER_TIMEOUT_MS);
  } catch (err) {
    if (err instanceof PdfRenderError) throw err;
    throw new PdfRenderError('pdfmake не построил документ', { cause: err });
  }
  if (pdf.length > PDF_MAX_BYTES) {
    throw new PdfRenderError(`PDF ${pdf.length} байт больше потолка ${PDF_MAX_BYTES}`);
  }
  if (pdf.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new PdfRenderError('в результате нет сигнатуры %PDF-');
  }
  return pdf;
}
