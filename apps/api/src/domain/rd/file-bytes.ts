/**
 * Байты файлов состава прогона RD со сверкой с черновиком: «как есть» — из S3 (размер и
 * sha256 из `rd_extraction_requests.files`), вырезка листов PDF — из `rd_extraction_files`
 * (bytea), та же сверка. Нужны извлечению через OpenRouter: модель должна увидеть ровно те
 * файлы, которые ушли в RD.
 *
 * Логика скопирована из `runs-send.ts` (`readFileBytes`); сам `runs-send.ts` не менялся.
 * От `RdRunError` модуль не зависит (у него HTTP-статусы окна), ошибки — свои:
 * `RdFileBytesError` с видом `changed` / `missing` / `storage`. Текст ошибки не несёт
 * S3-ключа и содержимого: в нём имя файла из состава и причина.
 *
 * Хранилище читается через `getObject` (повторы и сроки — в `s3.retry.ts`).
 */
import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { rdExtractionFiles } from '../../db/schema.js';
import { getObject } from '../storage/s3.signer.js';

/** Что нужно от файла состава (совместимо по структуре с `RdStoredFile` из `runs-dto.ts`). */
export type RdFileRef = {
  file_index: number;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  /** Адрес в хранилище — только у файлов «как есть». */
  s3_key: string | null;
  /** true — вырезка листов PDF (байты в `rd_extraction_files`). */
  derived: boolean;
};

/**
 * `changed` — байты не совпали с составом (размер или sha256) либо объекта в хранилище нет:
 * вложение заменили после сборки превью; `missing` — у вырезки нет байтов в БД;
 * `storage` — хранилище не отдало файл (сбой, а не отсутствие объекта).
 */
export type RdFileBytesErrorKind = 'changed' | 'missing' | 'storage';

export class RdFileBytesError extends Error {
  constructor(
    readonly kind: RdFileBytesErrorKind,
    message: string,
    readonly fileIndex: number,
  ) {
    super(message);
    this.name = 'RdFileBytesError';
  }
}

const sha256Hex = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');

/**
 * Файл состава целиком, сверенный по размеру и sha256. Бросает `RdFileBytesError`. Срок
 * чтения — `signal`; отмена вызывающей стороной — `storage`.
 */
export async function readRdFileBytes(
  db: Db,
  runId: string,
  file: RdFileRef,
  signal?: AbortSignal,
): Promise<Buffer> {
  let buf: Buffer;
  if (file.derived) {
    const [r] = await db
      .select({ bytes: rdExtractionFiles.bytes })
      .from(rdExtractionFiles)
      .where(
        and(
          eq(rdExtractionFiles.requestId, runId),
          eq(rdExtractionFiles.fileIndex, file.file_index),
        ),
      )
      .limit(1);
    if (!r) {
      throw new RdFileBytesError(
        'missing',
        `Байты вырезки «${file.name}» не найдены`,
        file.file_index,
      );
    }
    buf = r.bytes;
  } else {
    if (!file.s3_key) {
      throw new RdFileBytesError(
        'missing',
        `У файла «${file.name}» нет адреса в хранилище`,
        file.file_index,
      );
    }
    try {
      buf = await getObject(file.s3_key, signal ? { signal } : undefined);
    } catch (err) {
      // Текст ошибки S3 несёт ключ объекта — наружу не отдаём.
      if (!signal?.aborted && err instanceof Error && /\bHTTP 404\b/.test(err.message)) {
        throw new RdFileBytesError(
          'changed',
          `Файл «${file.name}» не найден в хранилище`,
          file.file_index,
        );
      }
      throw new RdFileBytesError(
        'storage',
        `Не удалось прочитать файл «${file.name}» из хранилища`,
        file.file_index,
      );
    }
  }
  if (buf.length !== file.size || sha256Hex(buf) !== file.sha256) {
    throw new RdFileBytesError(
      'changed',
      `Файл «${file.name}» изменился после сборки превью`,
      file.file_index,
    );
  }
  return buf;
}
