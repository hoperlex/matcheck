/**
 * Правило «файл годен для извлечения» и «OCR готов» для извлечения через OpenRouter: чистые
 * функции без БД.
 *
 * Файл годен, когда заявка OCR (`rd_ocr_requests`) в `phase = 'finished'`, с состоянием RD
 * `completed` / `completed_with_issues`, результат сохранён И РАЗОБРАН. Разбор (`parseOcrResult`)
 * идёт при заборе результата (`runs-poll.ts`): не разобрался — сырой результат сохраняется для
 * вкладки JSON, а в `error_code` файла ложится код ошибки разбора (`bad_response` /
 * `result_schema_unsupported`); у годного файла `error_code` пуст. Одного `result_raw` мало: у
 * `failed` / `canceled` после запуска результат тоже может лежать (частичный, его показывает
 * вкладка «Текст OCR»), но такой файл для извлечения — «без результата».
 *
 * Прогон готов к извлечению, когда годны ВСЕ файлы состава. Одно правило (`isOcrFileUsable`) —
 * для ворот `POST /runs/:id/extract` (409 `ocr_not_ready`), детали прогона (`ocrReady`),
 * закрытия прогона (`closeRunIfDone`) и сводки (`summarizeRun`): окно и сервер не разойдутся.
 */
import { RD_OCR_RESULT_STATES } from './parse.js';

/** Почему файл не готов. Незнакомое состояние RD отдельным кодом не прячется: оно — `not_completed`. */
export const RD_OCR_NOT_READY_REASONS = [
  /** Для файла нет строки заявки (досылка ещё не создала её). */
  'no_request',
  /** Заявка не завершена: не отправлена или RD ещё считает. */
  'not_finished',
  /** Заявка закрыта без результата: `failed`, `canceled`, `expired` или незнакомое состояние. */
  'not_completed',
  /** Состояние `completed*`, но тело результата не сохранено. */
  'no_result',
  /** Результат сохранён, но не разобран (другая схема, неверные листы): сырой — во вкладке JSON. */
  'parse_failed',
] as const;
export type RdOcrNotReadyReason = (typeof RD_OCR_NOT_READY_REASONS)[number];

/** Что правилу нужно от строки заявки: без тела результата — только признак его наличия. */
export type RdOcrReadyRow = {
  fileIndex: number;
  phase: string;
  rdState: string | null;
  hasResult: boolean;
  /** Код ошибки заявки; у годного файла (`completed*` с разобранным результатом) он пуст. */
  errorCode: string | null;
};

/** Состояние RD — из тех, у которых бывает полный результат (`completed`, `completed_with_issues`). */
export const isOcrResultState = (state: string | null): boolean =>
  (RD_OCR_RESULT_STATES as readonly string[]).includes(state ?? '');

/**
 * Почему файл не годен для извлечения; `null` — годен. Единственное место правила (см. шапку).
 */
export function ocrFileNotReadyReason(
  row: Pick<RdOcrReadyRow, 'phase' | 'rdState' | 'hasResult' | 'errorCode'>,
): RdOcrNotReadyReason | null {
  if (row.phase !== 'finished') return 'not_finished';
  if (!isOcrResultState(row.rdState)) return 'not_completed';
  if (!row.hasResult) return 'no_result';
  if (row.errorCode !== null) return 'parse_failed';
  return null;
}

/** Файл годен для извлечения (см. `ocrFileNotReadyReason`). */
export const isOcrFileUsable = (
  row: Pick<RdOcrReadyRow, 'phase' | 'rdState' | 'hasResult' | 'errorCode'>,
): boolean => ocrFileNotReadyReason(row) === null;

export type RdOcrReadyVerdict = {
  ready: boolean;
  /** Файлы, у которых результата для извлечения нет, по `fileIndex`. Пусто, если `ready`. */
  notReady: Array<{ fileIndex: number; reason: RdOcrNotReadyReason }>;
};

/**
 * Готов ли OCR прогона. `files` — файлы состава (`rd_extraction_requests.files`), `rows` — строки
 * `rd_ocr_requests` прогона. Лишние строки (индекс вне состава) игнорируются. Пустой состав —
 * НЕ готов: извлекать не из чего (в `notReady` пусто, `ready: false`).
 */
export function isRdRunOcrReady(
  files: ReadonlyArray<{ fileIndex: number }>,
  rows: ReadonlyArray<RdOcrReadyRow>,
): RdOcrReadyVerdict {
  const byIndex = new Map(rows.map((r) => [r.fileIndex, r]));
  const notReady: RdOcrReadyVerdict['notReady'] = [];
  const sorted = [...files].sort((a, b) => a.fileIndex - b.fileIndex);
  for (const f of sorted) {
    const row = byIndex.get(f.fileIndex);
    const reason: RdOcrNotReadyReason | null = row ? ocrFileNotReadyReason(row) : 'no_request';
    if (reason) notReady.push({ fileIndex: f.fileIndex, reason });
  }
  return { ready: files.length > 0 && notReady.length === 0, notReady };
}
