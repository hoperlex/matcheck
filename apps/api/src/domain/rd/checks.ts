// Проверки превью против лимитов RD (`GET /capabilities`) и результатов
// состава/байтов. Выход — список `RdCheck` для окна; «Отправить» недоступна,
// пока не пройдена хотя бы одна проверка с `severity: 'block'`. Предупреждения
// (`warn`) отправке не мешают.

import type { RdCheck } from '@matcheck/contracts';
import type { RdBlocker } from './composition.js';

/** Схема результата, которую окно разбирает целиком. */
export const RD_SUPPORTED_SCHEMA_VERSION = 'rdweb.document_extraction.v2';

/**
 * Лимиты и возможности RD, нужные проверкам. Свой тип блока: разбор
 * `capabilities` живёт в клиенте RD (Б1), при сборке прогона (Б3) значения
 * переносятся сюда.
 */
export type RdLimits = {
  enabled: boolean;
  /** На ВСЕ файлы заявки вместе (отчёт RD 30.11, §3). */
  maxFileBytes: number;
  /** На все листы всех файлов вместе. */
  maxPages: number;
  maxFiles: number;
  allowedMimeTypes: string[];
  maxPromptHintChars: number;
  resultSchemaVersion: string;
  features: string[];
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
  promptHint: string | null;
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

/** Число символов так, как считает RD (кодовые точки, а не единицы UTF-16). */
const charCount = (s: string): number => [...s].length;

export function runRdChecks(input: RdChecksInput): RdCheck[] {
  const { limits, files, promptHint, blockers } = input;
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
            `RD не принимает тип: ${badMime.map((f) => `«${f.name}» (${f.mime})`).join(', ')}`,
          ),
    );

    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    checks.push(
      totalBytes <= limits.maxFileBytes
        ? block(
            'total_bytes',
            true,
            `Все файлы вместе: ${mb(totalBytes)} из ${mb(limits.maxFileBytes)}`,
          )
        : block(
            'total_bytes',
            false,
            `Все файлы вместе весят ${mb(totalBytes)} — больше лимита RD ${mb(limits.maxFileBytes)}`,
          ),
    );

    const totalPages = files.reduce((sum, f) => sum + f.pageCount, 0);
    checks.push(
      totalPages <= limits.maxPages
        ? block('total_pages', true, `Листов всего: ${totalPages} из ${limits.maxPages}`)
        : block(
            'total_pages',
            false,
            `Листов всего ${totalPages} — больше лимита RD ${limits.maxPages}`,
          ),
    );

    if (files.length > 1) {
      if (!limits.features.includes('files')) {
        checks.push(block('files_count', false, 'RD пока принимает один файл; ждём выпуска files'));
      } else if (files.length > limits.maxFiles) {
        checks.push(
          block(
            'files_count',
            false,
            `Файлов ${files.length} — больше лимита RD ${limits.maxFiles}`,
          ),
        );
      } else {
        checks.push(block('files_count', true, `Файлов: ${files.length} из ${limits.maxFiles}`));
      }
    } else {
      checks.push(block('files_count', true, 'Один файл'));
    }
  }

  const hintChars = promptHint ? charCount(promptHint) : 0;
  checks.push(
    hintChars <= limits.maxPromptHintChars
      ? block(
          'prompt_hint_chars',
          true,
          `Подсказка: ${hintChars} из ${limits.maxPromptHintChars} символов`,
        )
      : block(
          'prompt_hint_chars',
          false,
          `Подсказка ${hintChars} символов — больше лимита RD ${limits.maxPromptHintChars}`,
        ),
  );

  const schemaOk = limits.resultSchemaVersion === RD_SUPPORTED_SCHEMA_VERSION;
  checks.push({
    code: 'result_schema_version',
    ok: schemaOk,
    severity: 'warn',
    message: schemaOk
      ? `Схема результата RD: ${limits.resultSchemaVersion}`
      : `RD отдаёт схему «${limits.resultSchemaVersion}», окно разбирает ${RD_SUPPORTED_SCHEMA_VERSION}: результат покажем только как JSON`,
  });

  return checks;
}

/** Можно ли отправить: первая не прошедшая проверка с `severity: 'block'` — причина. */
export function evaluateCanSend(checks: RdCheck[]): { canSend: boolean; reason: string | null } {
  const failed = checks.find((c) => !c.ok && c.severity === 'block');
  return failed ? { canSend: false, reason: failed.message } : { canSend: true, reason: null };
}
