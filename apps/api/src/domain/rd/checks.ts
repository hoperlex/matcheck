// Проверки превью против лимитов RD (`GET /capabilities`) и результатов
// состава/байтов. Выход — список `RdCheck` для окна; «Отправить» недоступна,
// пока не пройдена хотя бы одна проверка с `severity: 'block'`. Предупреждения
// (`warn`) отправке не мешают.
//
// RD OCR v1: каждый файл — отдельная заявка, поэтому лимиты RD (`max_file_bytes`,
// `max_pages`) считаются НА КАЖДЫЙ файл, а не на все вместе. Свой потолок — файлов в
// прогоне не больше `RD_MAX_FILES_PER_RUN`.

import type { RdCheck } from '@matcheck/contracts';
import type { RdBlocker } from './composition.js';

/**
 * Наш потолок числа файлов (= заявок RD) в одном прогоне: защита от случайно огромного
 * пакета. К лимитам RD отношения не имеет (RD ограничивает незакрытые заявки проекта сам,
 * `429 client_backlog_full`).
 */
export const RD_MAX_FILES_PER_RUN = 20;

/**
 * Лимиты и возможности RD, нужные проверкам. Свой тип блока: разбор `capabilities`
 * живёт в клиенте RD, при сборке прогона значения переносятся сюда.
 */
export type RdLimits = {
  enabled: boolean;
  /** На КАЖДЫЙ файл. */
  maxFileBytes: number;
  /** Листов в КАЖДОМ файле. */
  maxPages: number;
  allowedMimeTypes: string[];
};

export type RdCheckFile = {
  name: string;
  mime: string;
  size: number;
  pageCount: number;
};

export type RdChecksInput = {
  limits: RdLimits;
  files: RdCheckFile[];
  /** Блокировки состава и байтов (`composition.ts`, `materialize.ts`). */
  blockers: RdBlocker[];
};

const mb = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} МБ`;

const block = (code: string, ok: boolean, message: string): RdCheck => ({
  code,
  ok,
  severity: 'block',
  message,
});

/** Перечень нарушителей для сообщения: первые три, остальное — «и ещё N». */
function listOffenders(items: string[]): string {
  const shown = items.slice(0, 3).join(', ');
  return items.length > 3 ? `${shown} и ещё ${items.length - 3}` : shown;
}

export function runRdChecks(input: RdChecksInput): RdCheck[] {
  const { limits, files, blockers } = input;
  const checks: RdCheck[] = [];

  // Состав и байты — первыми: без них остальные цифры ничего не значат.
  for (const b of blockers) checks.push(block(b.code, false, b.message));
  // Пустая заявка без объяснений — защита на уровне проверок: тело запроса из
  // нуля файлов не собрать.
  if (files.length === 0 && blockers.length === 0) {
    checks.push(block('no_files', false, 'В заявке нет файлов'));
  }

  checks.push(
    limits.enabled
      ? block('rd_enabled', true, 'Приём заявок в RD включён')
      : block('rd_enabled', false, 'RD сейчас не принимает заявки: приём выключен'),
  );

  // Без файлов (состав заблокирован) цифры по файлам ничего не значат — причина уже выше.
  if (files.length > 0) {
    const badMime = files.filter((f) => !limits.allowedMimeTypes.includes(f.mime));
    checks.push(
      badMime.length === 0
        ? block('mime_allowed', true, 'Типы файлов разрешены в RD')
        : block(
            'mime_allowed',
            false,
            `RD не принимает тип: ${listOffenders(badMime.map((f) => `«${f.name}» (${f.mime})`))}`,
          ),
    );

    // Лимиты — на каждый файл: файл идёт отдельной заявкой.
    const tooBig = files.filter((f) => f.size > limits.maxFileBytes);
    const biggest = Math.max(...files.map((f) => f.size));
    checks.push(
      tooBig.length === 0
        ? block(
            'file_bytes',
            true,
            files.length === 1
              ? `Размер файла: ${mb(biggest)} из ${mb(limits.maxFileBytes)}`
              : `Самый большой файл: ${mb(biggest)} из ${mb(limits.maxFileBytes)}`,
          )
        : block(
            'file_bytes',
            false,
            `Больше лимита RD на файл (${mb(limits.maxFileBytes)}): ${listOffenders(
              tooBig.map((f) => `«${f.name}» ${mb(f.size)}`),
            )}`,
          ),
    );

    const tooLong = files.filter((f) => f.pageCount > limits.maxPages);
    const longest = Math.max(...files.map((f) => f.pageCount));
    checks.push(
      tooLong.length === 0
        ? block(
            'file_pages',
            true,
            files.length === 1
              ? `Листов в файле: ${longest} из ${limits.maxPages}`
              : `Больше всего листов в файле: ${longest} из ${limits.maxPages}`,
          )
        : block(
            'file_pages',
            false,
            `Больше лимита RD на файл (${limits.maxPages} листов): ${listOffenders(
              tooLong.map((f) => `«${f.name}» — ${f.pageCount}`),
            )}`,
          ),
    );

    checks.push(
      files.length <= RD_MAX_FILES_PER_RUN
        ? block(
            'files_count',
            true,
            files.length === 1 ? 'Один файл' : `Файлов: ${files.length} из ${RD_MAX_FILES_PER_RUN}`,
          )
        : block(
            'files_count',
            false,
            `Файлов ${files.length} — больше предела прогона ${RD_MAX_FILES_PER_RUN}`,
          ),
    );
  }

  return checks;
}

/** Можно ли отправить: первая не прошедшая проверка с `severity: 'block'` — причина. */
export function evaluateCanSend(checks: RdCheck[]): { canSend: boolean; reason: string | null } {
  const failed = checks.find((c) => !c.ok && c.severity === 'block');
  return failed ? { canSend: false, reason: failed.message } : { canSend: true, reason: null };
}
