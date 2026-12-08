/**
 * Тексты ошибок окна «Распознать в RD»: текст сервера важнее общего, текст про
 * таймаут зависит от того, что делал запрос.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../services/api', () => {
  class ApiError extends Error {
    constructor(
      public status: number,
      public code: string,
      message: string,
      public payload?: unknown,
    ) {
      super(message);
    }
  }
  return { ApiError, api: {} };
});

const { ApiError } = await import('../../../services/api');
const {
  isRdExtractionAlreadyAttempted,
  isRdExtractionInProgress,
  isRdTransientError,
  rdErrorText,
  RD_EXTRACT_TIMEOUT_MS,
} = await import('../../../services/rdExtraction');

describe('rdErrorText', () => {
  it('текст сервера показывается как есть: 503, 409, 422', () => {
    expect(rdErrorText(new ApiError(503, 'rd_busy', 'RD занят, повторите через 12 с'))).toBe(
      'RD занят, повторите через 12 с',
    );
    expect(rdErrorText(new ApiError(409, 'send_in_progress', 'Уже отправляется'))).toBe(
      'Уже отправляется',
    );
    expect(rdErrorText(new ApiError(422, 'bad_state', 'Файл изменился, пересоберите превью'))).toBe(
      'Файл изменился, пересоберите превью',
    );
  });

  it('общий текст — только когда сервер текста не дал', () => {
    expect(rdErrorText(new ApiError(503, 'http_error', 'HTTP 503'))).toBe(
      'Сервер сейчас занят. Повторите через минуту.',
    );
    expect(rdErrorText(new ApiError(409, 'send_in_progress', 'Conflict'))).toBe(
      'Сервер отказал (409, send_in_progress).',
    );
    expect(rdErrorText(new ApiError(0, 'network', 'Нет соединения'))).toBe('Нет соединения');
  });

  it('отказ по правам нашего API — свой текст; ошибка доступа к RD (свой код) — текст сервера', () => {
    expect(rdErrorText(new ApiError(403, 'forbidden', 'Insufficient role'))).toMatch(
      /Недостаточно прав/,
    );
    expect(rdErrorText(new ApiError(403, 'permission_denied', 'denied'))).toMatch(
      /Недостаточно прав/,
    );
    expect(
      rdErrorText(
        new ApiError(409, 'rd_access_denied', 'Ошибка доступа к RD — настройка на стороне RD'),
      ),
    ).toBe('Ошибка доступа к RD — настройка на стороне RD');
  });

  it('таймаут: у отправки — «могла дойти до RD», у опроса — «продолжаем ждать»', () => {
    const t = new ApiError(0, 'timeout', 'Превышено время ожидания запроса');
    expect(rdErrorText(t, 'poll')).toBe('RD долго отвечает — продолжаем ждать.');
    expect(rdErrorText(t, 'send')).toContain('Отправка могла дойти до RD');
    expect(rdErrorText(t, 'draft')).not.toContain('до RD');
    expect(rdErrorText(t, 'cancel')).toContain('отмену');
  });

  it('извлечение: таймаут — «ответ не дождались», а не «до RD»; текст ворот сервера показывается как есть', () => {
    const t = new ApiError(0, 'timeout', 'Превышено время ожидания запроса');
    expect(rdErrorText(t, 'extract')).toContain('Ответ на извлечение не дождались');
    expect(rdErrorText(t, 'extract')).not.toContain('до RD');
    expect(
      rdErrorText(
        new ApiError(409, 'ocr_not_ready', 'OCR ещё не готов: файл 2 — RD ещё обрабатывает файл'),
        'extract',
      ),
    ).toBe('OCR ещё не готов: файл 2 — RD ещё обрабатывает файл');
    expect(
      rdErrorText(new ApiError(503, 'creds_missing', 'Ключ OpenRouter не настроен'), 'extract'),
    ).toBe('Ключ OpenRouter не настроен');
    expect(
      rdErrorText(new ApiError(422, 'too_many_pages', 'Листов 7, максимум 5'), 'extract'),
    ).toBe('Листов 7, максимум 5');
    // 503 без текста — общий текст «сервер занят»
    expect(rdErrorText(new ApiError(503, 'http_error', 'HTTP 503'), 'extract')).toBe(
      'Сервер сейчас занят. Повторите через минуту.',
    );
  });

  it('retryAfterSec из details: «повторите через N с» добавляется, если сервер его в тексте не дал', () => {
    const body = { error: 'rd_send_failed', details: { retryAfterSec: 12 } };
    expect(
      rdErrorText(new ApiError(409, 'rd_send_failed', 'RD занят, отправка не удалась', body)),
    ).toBe('RD занят, отправка не удалась. Повторите через 12 с.');
    // без текста сервера — тоже
    expect(rdErrorText(new ApiError(409, 'rd_send_failed', 'Conflict', body))).toBe(
      'Сервер отказал (409, rd_send_failed). Повторите через 12 с.',
    );
  });

  it('retryAfterSec уже назван в тексте сервера — второй раз не дублируется', () => {
    const body = { error: 'rd_send_failed', details: { retryAfterSec: 12 } };
    const text = 'RD занят, повторите через 12 с';
    expect(rdErrorText(new ApiError(409, 'rd_send_failed', text, body))).toBe(text);
    // другое число в тексте тоже считается сказанным
    expect(
      rdErrorText(new ApiError(409, 'rd_send_failed', 'RD занят, повторите через 15 с.', body)),
    ).toBe('RD занят, повторите через 15 с.');
  });

  it('retryAfterSec не число или нет details — текст не меняется', () => {
    expect(
      rdErrorText(
        new ApiError(409, 'rd_busy', 'RD занят', { details: { retryAfterSec: 'скоро' } }),
      ),
    ).toBe('RD занят');
    expect(rdErrorText(new ApiError(409, 'rd_busy', 'RD занят', null))).toBe('RD занят');
    expect(
      rdErrorText(new ApiError(409, 'rd_busy', 'RD занят', { details: { retryAfterSec: 0 } })),
    ).toBe('RD занят');
  });

  it('отправка: 5xx и обрыв без тела — «могла дойти до RD»; с текстом сервера — он', () => {
    const uncertain = 'Отправка могла дойти до RD — обновите окно через минуту.';
    expect(rdErrorText(new ApiError(502, 'http_error', 'HTTP 502'), 'send')).toBe(uncertain);
    expect(rdErrorText(new ApiError(503, 'http_error', 'HTTP 503'), 'send')).toBe(uncertain);
    expect(rdErrorText(new ApiError(0, 'network', 'HTTP 0'), 'send')).toBe(uncertain);
    expect(rdErrorText(new TypeError('Failed to fetch'), 'send')).toBe(uncertain);
    expect(rdErrorText(new ApiError(0, 'timeout', 'x'), 'send')).toBe(uncertain);
    // текст сервера важнее
    expect(
      rdErrorText(new ApiError(503, 'rd_busy', 'Сервер занят сборкой другого прогона'), 'send'),
    ).toBe('Сервер занят сборкой другого прогона');
    // не отправка — прежний общий текст
    expect(rdErrorText(new ApiError(502, 'http_error', 'HTTP 502'), 'poll')).toBe(
      'Сервер отказал (502, http_error).',
    );
    expect(rdErrorText(new TypeError('Failed to fetch'), 'poll')).toBe(
      'Нет соединения с сервером. Повторите попытку.',
    );
  });

  it('сеть без ApiError', () => {
    expect(rdErrorText(new TypeError('Failed to fetch'))).toBe(
      'Нет соединения с сервером. Повторите попытку.',
    );
  });
});

describe('извлечение OpenRouter', () => {
  it('бюджет клиента — 300 с (сервер держит до 240 с)', () => {
    expect(RD_EXTRACT_TIMEOUT_MS).toBe(300_000);
  });

  it('409 extraction_in_progress — «уже идёт», не ошибка; другой 409 и тот же код с другим статусом — нет', () => {
    expect(isRdExtractionInProgress(new ApiError(409, 'extraction_in_progress', 'x'))).toBe(true);
    expect(isRdExtractionInProgress(new ApiError(409, 'ocr_not_ready', 'x'))).toBe(false);
    expect(isRdExtractionInProgress(new ApiError(503, 'extraction_in_progress', 'x'))).toBe(false);
    expect(isRdExtractionInProgress(new Error('x'))).toBe(false);
  });

  it('409 extraction_already_attempted — отказ авто-запуска, не ошибка; другой код и другой статус — нет', () => {
    expect(
      isRdExtractionAlreadyAttempted(new ApiError(409, 'extraction_already_attempted', 'x')),
    ).toBe(true);
    expect(isRdExtractionAlreadyAttempted(new ApiError(409, 'extraction_in_progress', 'x'))).toBe(
      false,
    );
    expect(
      isRdExtractionAlreadyAttempted(new ApiError(422, 'extraction_already_attempted', 'x')),
    ).toBe(false);
    expect(isRdExtractionAlreadyAttempted(new Error('x'))).toBe(false);
  });
});

describe('isRdTransientError', () => {
  it('таймаут, сеть и 5xx — временные; 404 и 403 — нет', () => {
    expect(isRdTransientError(new ApiError(0, 'timeout', 'x'))).toBe(true);
    expect(isRdTransientError(new ApiError(502, 'http_error', 'x'))).toBe(true);
    expect(isRdTransientError(new TypeError('Failed to fetch'))).toBe(true);
    expect(isRdTransientError(new ApiError(404, 'not_found', 'x'))).toBe(false);
    expect(isRdTransientError(new ApiError(403, 'forbidden', 'x'))).toBe(false);
  });
});
