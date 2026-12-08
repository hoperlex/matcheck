// Байты заявки по составу: скачать вложения, определить тип по сигнатуре,
// вырезать листы, посчитать размер, sha256 и число листов.
//
// Правила:
//   * до скачивания — размер КАЖДОГО вложения по БД против предела чтения
//     (`RD_ATTACHMENT_READ_MAX_BYTES`, не больше `max_file_bytes` RD): больше —
//     блокировка, вложение не читается. В RD OCR v1 заявка — на каждый файл, у
//     RD нет общего предела на все файлы вместе, поэтому сумма вложений не
//     ограничивается: память определяют самое большое вложение и удерживаемые
//     вырезки;
//   * вложения читаются по одному; байты файла «как есть» наружу не отдаются —
//     только sha256, размер, тип и число листов (при отправке файл читается
//     заново и сверяется с sha256);
//   * вырезка — байты возвращаются (Б3 кладёт их в `rd_extraction_files`);
//     потолок вырезки 16 МБ: postgres-js передаёт bytea hex-текстом, и объём
//     в памяти удваивается; сумма вырезок, удерживаемых до вставки, —
//     не больше `RD_CUTS_RETAINED_MAX_BYTES`;
//   * тип не из набора RD — блокировка, конвертаций нет.
//
// Сбой чтения из S3 — исключение, а не блокировка: это не свойство документа,
// повтор может помочь. Исключение — пропавший объект (404): это свойство
// документа, и он блокирует состав, а не роняет запрос.
//
// Срок вызывающего — `signal`: проверяется между вложениями, передаётся в
// `getObject` и в poppler; ожидание чтения дополнительно гонится против него,
// чтобы обработчик освободился, даже если хелпер S3 сигнал не соблюдает (запрос
// в фоне ограничен собственными таймаутами хелпера). Отмена — `RdAbortedError`.

import { createHash } from 'node:crypto';
import { getObject } from '../storage/s3.signer.js';
import {
  cutFileName,
  type RdBlocker,
  type RdComposedFile,
  type RdFileMethod,
} from './composition.js';
import { cutPdfPages, PdfToolError, pdfPageCount, RdAbortedError } from './pdf-cut.js';
import {
  describeUnsupportedType,
  hasLeadingBytesBeforePdf,
  sniffMime,
  tiffFrameCount,
} from './sniff.js';

export { RdAbortedError };

/** Потолок вырезки (байт). */
export const RD_CUT_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Предел чтения ОДНОГО вложения при сборке превью (по `size_bytes` из БД, до скачивания):
 * потолок контракта RD на файл. Фиксированный и не зависит от `capabilities`: поднимет RD свой
 * лимит — память API (`mem_limit 700m`) от этого не вырастет. Реально берётся меньшее из него и
 * `max_file_bytes` RD. На бою самое большое вложение — 10,4 МБ.
 */
export const RD_ATTACHMENT_READ_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Сумма байтов вырезок, удерживаемых в памяти до вставки в `rd_extraction_files` (каждая до
 * `RD_CUT_MAX_BYTES`, файлов до 20; postgres-js при вставке удваивает объём hex-текстом).
 * Файлы «как есть» не удерживаются — только sha256 и размер.
 */
export const RD_CUTS_RETAINED_MAX_BYTES = 128 * 1024 * 1024;

export type RdMaterialFile = {
  fileIndex: number;
  attachmentId: string;
  s3Key: string;
  name: string;
  method: RdFileMethod;
  /** Листы вложения с 1: у `as_is` — все, у `cut` — вырезанные в порядке заявки. */
  pages: number[];
  /** MIME по сигнатуре байтов. */
  mime: string;
  /** Длина байтов файла заявки (у вырезки — самой вырезки). */
  size: number;
  sha256: string;
  /** Листов в файле заявки: PDF — `pdfinfo`, TIFF — кадры, прочие картинки — 1. */
  pageCount: number;
  /** Только у `cut`. */
  bytes?: Buffer;
};

export type RdMaterialization = { files: RdMaterialFile[]; blockers: RdBlocker[] };

const sha256Hex = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');

const mb = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} МБ`;

function range(n: number): number[] {
  return Array.from({ length: n }, (_, i) => i + 1);
}

function sameList(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * Объект пропал из хранилища (404).
 *
 * Сейчас `getObject` проекта (`s3.signer.ts`, строки 76–79) бросает обычный
 * `Error` только с текстом `S3 GET <key> failed: HTTP <код> …` и числового
 * статуса не несёт, поэтому работает запасной путь — разбор текста. Если
 * хелпер начнёт отдавать `status`/`statusCode` числом, опираемся на него: смена
 * формата сообщения тогда не превратит 404 тихо в исключение. Прочие коды
 * (5xx, сеть) — не 404 и остаются исключением.
 */
function isS3NotFound(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const { status, statusCode } = err as { status?: unknown; statusCode?: unknown };
  for (const code of [status, statusCode]) {
    if (typeof code === 'number') return code === 404;
  }
  return err instanceof Error && /\bHTTP 404\b/.test(err.message);
}

/** Ожидание `promise` не дольше сигнала; фоновый запрос при этом не теряет обработчик ошибок. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new RdAbortedError());
    if (signal.aborted) {
      promise.catch(() => undefined);
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/**
 * @param maxFileBytes лимит RD (`max_file_bytes`) на файл: предел чтения вложения — меньшее из
 *   него и `RD_ATTACHMENT_READ_MAX_BYTES`.
 * @param signal срок вызывающего: отмена между вложениями, во время чтения из S3
 *   и во время вырезки — `RdAbortedError`.
 */
export async function materializeComposition(
  composed: RdComposedFile[],
  opts: { maxFileBytes: number; signal?: AbortSignal },
): Promise<RdMaterialization> {
  const { signal } = opts;
  const readMax = Math.min(RD_ATTACHMENT_READ_MAX_BYTES, opts.maxFileBytes);
  const blockers: RdBlocker[] = [];

  // 1. До скачивания: размер каждого УНИКАЛЬНОГО вложения по БД (разные листы одного PDF —
  // одно вложение) против предела чтения. Вложение без размера в БД проверить до чтения
  // нельзя (`headObject` проекта размера не отдаёт, а `getObject` читает объект целиком),
  // поэтому такое — блокировка без скачивания. На бою таких 0 из 16 242, ограничение памяти
  // остаётся строгим.
  const sizes = new Map<string, { size: number | null; name: string }>();
  for (const f of composed) {
    if (!sizes.has(f.attachmentId)) {
      sizes.set(f.attachmentId, { size: f.sizeBytes, name: f.attachmentName });
    }
  }
  for (const { size, name } of sizes.values()) {
    if (size == null) {
      blockers.push({
        code: 'size_unknown',
        message: `Размер вложения «${name}» неизвестен — RD Web не может проверить лимит`,
      });
    } else if (size > readMax) {
      blockers.push({
        code: 'attachment_too_big',
        message: `Вложение «${name}» весит ${mb(size)} — больше предела чтения ${mb(readMax)} (лимит RD на файл или потолок окна); не читается`,
      });
    }
  }
  if (blockers.length > 0) return { files: [], blockers };

  // 2. По одному вложению; соседние файлы одного вложения (разные листы PDF)
  // читают одни и те же байты — держим только последние.
  const files: RdMaterialFile[] = [];
  let retainedCuts = 0;
  let cache: { key: string; buf: Buffer } | null = null;
  const missing = new Set<string>();

  for (const f of composed) {
    if (signal?.aborted) throw new RdAbortedError();
    if (missing.has(f.s3Key)) continue;

    let buf: Buffer;
    if (cache && cache.key === f.s3Key) {
      buf = cache.buf;
    } else {
      cache = null;
      try {
        buf = await raceAbort(getObject(f.s3Key, signal ? { signal } : undefined), signal);
      } catch (err) {
        if (signal?.aborted) throw new RdAbortedError();
        if (!isS3NotFound(err)) throw err;
        missing.add(f.s3Key);
        blockers.push({
          code: 'attachment_missing',
          message: `Файл «${f.attachmentName}» не найден в хранилище`,
        });
        continue;
      }
      cache = { key: f.s3Key, buf };
    }

    const mime = sniffMime(buf);
    if (!mime) {
      if (hasLeadingBytesBeforePdf(buf)) {
        blockers.push({
          code: 'pdf_leading_bytes',
          message: `Файл «${f.attachmentName}»: PDF с лишними байтами в начале — RD его не примет`,
        });
        continue;
      }
      const label = describeUnsupportedType(buf, f.attachmentName, null);
      blockers.push({
        code: 'unsupported_type',
        message: `RD не принимает тип «${label}» (файл «${f.attachmentName}»)`,
      });
      continue;
    }

    const isPdf = mime === 'application/pdf';
    let pageCount: number;
    try {
      pageCount = isPdf
        ? await pdfPageCount(buf, { signal })
        : mime === 'image/tiff'
          ? tiffFrameCount(buf)
          : 1;
    } catch (err) {
      if (!(err instanceof PdfToolError)) throw err;
      blockers.push({
        code: 'pdf_unreadable',
        message: `Не удалось прочитать PDF «${f.attachmentName}»: ${err.message}`,
      });
      continue;
    }

    // Что нужно по составу: пусто — вложение целиком, иначе перечисленные листы.
    // Картинка — один лист (TIFF — один файл): «лист 1» это файл целиком, любой
    // другой номер вырезать не из чего. У PDF полный список листов — тоже файл
    // целиком, копия не нужна.
    //
    // Осознанное расхождение с OpenRouter: для него картинка в пакете — всегда
    // одна страница (в сегменте читается один кадр), а RD разложит
    // многокадровый TIFF по кадрам, и `pageCount` у такого файла — число кадров
    // (по ним RD считает `max_pages`). TIFF на бою — 0 вложений.
    const wanted = f.pages;
    if (!isPdf && wanted.some((p) => p !== 1)) {
      blockers.push({
        code: 'page_out_of_range',
        message: `Файл «${f.attachmentName}» — картинка (один лист), а в составе листы: ${wanted.join(', ')}`,
      });
      continue;
    }
    const whole = wanted.length === 0 || !isPdf || sameList(wanted, range(pageCount));

    if (whole) {
      files.push({
        fileIndex: f.fileIndex,
        attachmentId: f.attachmentId,
        s3Key: f.s3Key,
        name: f.attachmentName,
        method: 'as_is',
        pages: range(pageCount),
        mime,
        size: buf.length,
        sha256: sha256Hex(buf),
        pageCount,
      });
    } else {
      const bad = wanted.filter((p) => !Number.isInteger(p) || p < 1 || p > pageCount);
      if (bad.length > 0) {
        blockers.push({
          code: 'page_out_of_range',
          message: `В PDF «${f.attachmentName}» ${pageCount} л., а в составе листы: ${bad.join(', ')}`,
        });
        continue;
      }
      let cut: Buffer;
      try {
        cut = await cutPdfPages(buf, wanted, { signal });
      } catch (err) {
        if (!(err instanceof PdfToolError)) throw err;
        blockers.push({
          code: 'cut_failed',
          message: `Не удалось вырезать листы ${wanted.join(', ')} из «${f.attachmentName}»: ${err.message}`,
        });
        continue;
      }
      if (cut.length > RD_CUT_MAX_BYTES) {
        blockers.push({
          code: 'cut_too_big',
          message: `Вырезка из «${f.attachmentName}» весит ${mb(cut.length)} — больше потолка ${mb(RD_CUT_MAX_BYTES)}`,
        });
        continue;
      }
      // Вырезки удерживаются в памяти до вставки в БД: сумма ограничена (см. шапку).
      retainedCuts += cut.length;
      if (retainedCuts > RD_CUTS_RETAINED_MAX_BYTES) {
        blockers.push({
          code: 'cuts_too_big',
          message: `Вырезки листов вместе весят ${mb(retainedCuts)} — больше предела сборки превью ${mb(RD_CUTS_RETAINED_MAX_BYTES)}`,
        });
        break;
      }
      files.push({
        fileIndex: f.fileIndex,
        attachmentId: f.attachmentId,
        s3Key: f.s3Key,
        name: cutFileName(f.attachmentName, wanted),
        method: 'cut',
        pages: wanted,
        mime,
        size: cut.length,
        sha256: sha256Hex(cut),
        pageCount: wanted.length,
        bytes: cut,
      });
    }
  }

  return { files, blockers };
}
