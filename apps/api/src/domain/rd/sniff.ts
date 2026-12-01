// Тип файла для RD — по сигнатуре байтов, а не по расширению и не по MIME
// из БД: RD сверяет содержимое с заявленным `mime_type` (`content_mismatch`),
// поэтому в заявку идёт то, что файл есть на самом деле.
//
// Принимаются только форматы RD: PDF, JPEG, PNG, TIFF, WEBP, BMP. Конвертаций
// у нас нет (HEIC в БД — 0 из 16 228 вложений), всё остальное — отказ с
// названием типа для окна.

import { sniffImageKind } from '../edo/page-render.js';

function startsWith(buf: Buffer, bytes: number[]): boolean {
  if (buf.length < bytes.length) return false;
  for (let i = 0; i < bytes.length; i += 1) {
    if (buf[i] !== bytes[i]) return false;
  }
  return true;
}

/**
 * MIME по сигнатуре; `null` — формат RD не принимает или он не опознан.
 *
 * PDF — `%PDF-` строго с первого байта: так же проверяет RD, смещённый
 * заголовок он отвергнет как `content_mismatch`.
 */
export function sniffMime(buf: Buffer): string | null {
  if (startsWith(buf, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'application/pdf'; // %PDF-
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(buf, [0x49, 0x49, 0x2a, 0x00]) || startsWith(buf, [0x4d, 0x4d, 0x00, 0x2a])) {
    return 'image/tiff';
  }
  // WEBP (RIFF....WEBP) опознаёт общий хелпер проекта; HEIC он тоже знает, но
  // RD его не принимает — для нас это «неизвестный тип».
  if (sniffImageKind(buf) === 'webp') return 'image/webp';
  // BMP: «BM», размер заголовка и два нулевых зарезервированных поля — иначе
  // любой текстовый файл на «BM…» сошёл бы за картинку.
  if (
    buf.length >= 26 &&
    buf[0] === 0x42 &&
    buf[1] === 0x4d &&
    buf.readUInt32LE(6) === 0 &&
    buf.readUInt32LE(14) >= 12
  ) {
    return 'image/bmp';
  }
  return null;
}

/**
 * PDF, перед заголовком которого есть посторонние байты (`%PDF-` не с нулевого,
 * но в первом килобайте). Спецификация PDF и poppler такое терпят, RD —
 * нет (`content_mismatch`): админу нужно сказать об этом прямо, а не «тип pdf
 * не принимается».
 */
export function hasLeadingBytesBeforePdf(buf: Buffer): boolean {
  if (startsWith(buf, [0x25, 0x50, 0x44, 0x46, 0x2d])) return false;
  return buf.subarray(0, 1024).includes('%PDF-', 0, 'latin1');
}

/**
 * Число кадров TIFF: RD раскладывает многокадровый TIFF по листам, и лимит
 * `max_pages` считается по кадрам. Обход цепочки IFD с защитой от петель и
 * выхода за границы; при любой неувязке возвращается то, что успели посчитать
 * (не меньше 1).
 */
export function tiffFrameCount(buf: Buffer): number {
  if (buf.length < 8) return 1;
  const little = buf[0] === 0x49;
  const u16 = (o: number) => (little ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o: number) => (little ? buf.readUInt32LE(o) : buf.readUInt32BE(o));

  const seen = new Set<number>();
  let offset = u32(4);
  let frames = 0;
  while (offset > 0 && offset + 2 <= buf.length && !seen.has(offset) && frames < 10_000) {
    seen.add(offset);
    const entries = u16(offset);
    const nextAt = offset + 2 + entries * 12;
    if (nextAt + 4 > buf.length) {
      frames += 1;
      break;
    }
    frames += 1;
    offset = u32(nextAt);
  }
  return Math.max(1, frames);
}

/**
 * Как назвать неподдерживаемый тип в сообщении окна. Сначала по сигнатуре
 * (xlsx и docx — это ZIP, xls — OLE), затем по расширению и заявленному MIME.
 */
export function describeUnsupportedType(
  buf: Buffer,
  filename: string,
  declaredMime: string | null,
): string {
  if (startsWith(buf, [0x50, 0x4b, 0x03, 0x04])) return 'ZIP / Office Open XML (xlsx, docx)';
  if (startsWith(buf, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    return 'Office 97–2003 (xls, doc)';
  }
  if (sniffImageKind(buf) === 'heic') return 'HEIC';
  if (startsWith(buf, [0x47, 0x49, 0x46, 0x38])) return 'GIF';
  if (buf.subarray(0, 64).toString('utf8').trimStart().startsWith('<')) return 'XML / HTML';
  if (buf.length === 0) return 'пустой файл';
  const ext = /\.([A-Za-z0-9]{1,8})$/.exec(filename)?.[1]?.toLowerCase();
  if (ext) return ext;
  return declaredMime?.trim() || 'неизвестный';
}
