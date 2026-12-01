/**
 * Фикстуры для тестов состава файла RD: PDF с маркерами на листах и минимальные
 * «картинки» с настоящими сигнатурами. Всё генерируется в памяти — чужих
 * документов в репозиторий не кладём.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeTextPdfPages } from '../../helpers/make-pdf.js';

/** PDF из `n` листов; на листе k стоит текст-маркер `LIST-k`. */
export function pdfWithMarkers(n: number): Buffer {
  return makeTextPdfPages(Array.from({ length: n }, (_, i) => [`LIST-${i + 1}`]));
}

/** Текст каждого листа PDF (`pdftotext`), по порядку. */
export function pdfPageTexts(pdf: Buffer): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'rd-fixture-'));
  try {
    const path = join(dir, 'in.pdf');
    writeFileSync(path, pdf);
    const out = execFileSync('pdftotext', ['-layout', path, '-'], { encoding: 'utf8' });
    const pages = out.split('\f');
    if (pages[pages.length - 1]?.trim() === '') pages.pop();
    return pages.map((p) => p.trim());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Только сигнатура и немного хвоста: для опознания типа этого достаточно. */
const tail = (n: number, fill = 0x20) => Buffer.alloc(n, fill);

export const jpegBytes = (): Buffer =>
  Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), tail(60)]);

export const pngBytes = (): Buffer =>
  Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), tail(60)]);

export const webpBytes = (): Buffer =>
  Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.from([0x24, 0, 0, 0]),
    Buffer.from('WEBPVP8 '),
    tail(40),
  ]);

export const heicBytes = (): Buffer =>
  Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), tail(40)]);

export const gifBytes = (): Buffer => Buffer.concat([Buffer.from('GIF89a'), tail(40)]);

/** BMP: «BM», размер, два нулевых поля, смещение данных, заголовок DIB 40 байт. */
export function bmpBytes(): Buffer {
  const b = Buffer.alloc(54);
  b.write('BM', 0, 'latin1');
  b.writeUInt32LE(54, 2);
  b.writeUInt32LE(54, 10);
  b.writeUInt32LE(40, 14);
  return b;
}

/** TIFF из `frames` кадров: заголовок и цепочка пустых IFD (по 0 записей). */
export function tiffBytes(frames: number, bigEndian = false): Buffer {
  const buf = Buffer.alloc(8 + frames * 6);
  buf.write(bigEndian ? 'MM' : 'II', 0, 'latin1');
  if (bigEndian) buf.writeUInt16BE(42, 2);
  else buf.writeUInt16LE(42, 2);
  const w32 = (v: number, at: number) =>
    bigEndian ? buf.writeUInt32BE(v, at) : buf.writeUInt32LE(v, at);
  w32(8, 4);
  for (let i = 0; i < frames; i += 1) {
    const at = 8 + i * 6; // u16 число записей (0) + u32 смещение следующего IFD
    w32(i === frames - 1 ? 0 : at + 6, at + 2);
  }
  return buf;
}

/** xlsx — это ZIP: сигнатура `PK\x03\x04`. */
export const xlsxBytes = (): Buffer =>
  Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), tail(60)]);

export const xlsBytes = (): Buffer =>
  Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), tail(60)]);
