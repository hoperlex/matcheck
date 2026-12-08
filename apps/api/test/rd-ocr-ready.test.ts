/**
 * Окно RD, Э3б: правило «OCR готов» (`isRdRunOcrReady`) — чистая функция без БД. Ею пользуются
 * ворота `POST /runs/:id/extract` (409 `ocr_not_ready`) и деталь прогона (`ocrReady`).
 */
import { describe, expect, it } from 'vitest';
import {
  isOcrFileUsable,
  isRdRunOcrReady,
  ocrFileNotReadyReason,
  type RdOcrReadyRow,
} from '../src/domain/rd/ocr-ready.js';

const row = (fileIndex: number, over: Partial<RdOcrReadyRow> = {}): RdOcrReadyRow => ({
  fileIndex,
  phase: 'finished',
  rdState: 'completed',
  hasResult: true,
  errorCode: null,
  ...over,
});
const files = (n: number) => Array.from({ length: n }, (_, fileIndex) => ({ fileIndex }));

describe('isRdRunOcrReady', () => {
  it('все файлы завершены с результатом — готов', () => {
    expect(isRdRunOcrReady(files(2), [row(0), row(1)])).toEqual({ ready: true, notReady: [] });
  });

  it('completed_with_issues с результатом тоже готов', () => {
    const r = isRdRunOcrReady(files(1), [row(0, { rdState: 'completed_with_issues' })]);
    expect(r.ready).toBe(true);
  });

  it('нет строки заявки у файла → no_request', () => {
    expect(isRdRunOcrReady(files(2), [row(0)])).toEqual({
      ready: false,
      notReady: [{ fileIndex: 1, reason: 'no_request' }],
    });
  });

  it('заявка не завершена (pending / submitted) → not_finished, даже если результат уже есть', () => {
    const r = isRdRunOcrReady(files(2), [
      row(0, { phase: 'pending', rdState: null, hasResult: false }),
      row(1, { phase: 'submitted', rdState: 'running', hasResult: true }),
    ]);
    expect(r.notReady).toEqual([
      { fileIndex: 0, reason: 'not_finished' },
      { fileIndex: 1, reason: 'not_finished' },
    ]);
  });

  it.each(['failed', 'canceled', 'expired', 'brand_new_state'])(
    'finished в состоянии %s — без результата для извлечения, даже при сохранённом result_raw',
    (rdState) => {
      const r = isRdRunOcrReady(files(1), [row(0, { rdState, hasResult: true })]);
      expect(r).toEqual({ ready: false, notReady: [{ fileIndex: 0, reason: 'not_completed' }] });
    },
  );

  it('finished без состояния → not_completed', () => {
    const r = isRdRunOcrReady(files(1), [row(0, { rdState: null })]);
    expect(r.notReady).toEqual([{ fileIndex: 0, reason: 'not_completed' }]);
  });

  it('completed, но тело результата не сохранено → no_result', () => {
    const r = isRdRunOcrReady(files(1), [row(0, { hasResult: false })]);
    expect(r.notReady).toEqual([{ fileIndex: 0, reason: 'no_result' }]);
  });

  it('результат сохранён, но не разобран (error_code у completed* файла) → parse_failed: файл не годен, деталь и ворота совпадают', () => {
    const r = isRdRunOcrReady(files(2), [
      row(0),
      row(1, { errorCode: 'result_schema_unsupported' }),
    ]);
    expect(r).toEqual({ ready: false, notReady: [{ fileIndex: 1, reason: 'parse_failed' }] });
  });

  it('несколько причин сразу — по порядку fileIndex, независимо от порядка входа', () => {
    const r = isRdRunOcrReady(
      [{ fileIndex: 2 }, { fileIndex: 0 }, { fileIndex: 1 }],
      [row(1, { hasResult: false }), row(0)],
    );
    expect(r.notReady).toEqual([
      { fileIndex: 1, reason: 'no_result' },
      { fileIndex: 2, reason: 'no_request' },
    ]);
  });

  it('лишние строки (индекс вне состава) игнорируются', () => {
    expect(isRdRunOcrReady(files(1), [row(0), row(5, { rdState: 'failed' })]).ready).toBe(true);
  });

  it('пустой состав — не готов (извлекать не из чего), причин нет', () => {
    expect(isRdRunOcrReady([], [row(0)])).toEqual({ ready: false, notReady: [] });
  });
});

describe('isOcrFileUsable — единое правило «файл годен» (ворота, деталь, closeRunIfDone, summarizeRun)', () => {
  const usable = { phase: 'finished', rdState: 'completed', hasResult: true, errorCode: null };

  it('completed / completed_with_issues с разобранным результатом — годен', () => {
    expect(isOcrFileUsable(usable)).toBe(true);
    expect(isOcrFileUsable({ ...usable, rdState: 'completed_with_issues' })).toBe(true);
  });

  it.each([
    ['не завершён', { phase: 'submitted' }, 'not_finished'],
    ['failed с частичным результатом', { rdState: 'failed' }, 'not_completed'],
    ['canceled', { rdState: 'canceled' }, 'not_completed'],
    ['состояния нет', { rdState: null }, 'not_completed'],
    ['тела нет', { hasResult: false }, 'no_result'],
    ['не разобран', { errorCode: 'bad_response' }, 'parse_failed'],
  ] as const)('%s — не годен: %s', (_name, over, reason) => {
    expect(isOcrFileUsable({ ...usable, ...over })).toBe(false);
    expect(ocrFileNotReadyReason({ ...usable, ...over })).toBe(reason);
  });
});
