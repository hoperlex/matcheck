/**
 * Разбор ответов RD OCR v1 (чистые функции, без сети): состояния, результат
 * `rdweb.document_ocr.result.v1` (пустой лист, `failed`, `missing`, `completed_with_issues`,
 * незнакомые поля и версия схемы), таблица кодов отказа §6 контракта и её классификация.
 */
import { describe, expect, it } from 'vitest';
import {
  classifyRdFailureCode,
  RD_CODE_RESULT_NOT_READY,
  RD_CODE_RESULT_UNAVAILABLE,
  RD_LOCAL_CODES,
  RD_OCR_ABANDON_AFTER_MINUTES,
  RD_OCR_FAILURE_CODES,
  RdError,
} from '../src/domain/rd/errors.js';
import {
  isRdOcrTerminalState,
  parseCapabilities,
  parseOcrResult,
  parseStatus,
  RD_OCR_PAGE_STATUSES,
  RD_OCR_RESULT_SCHEMA,
  RD_OCR_RESULT_STATES,
  RD_OCR_STATES,
  RD_OCR_TERMINAL_STATES,
  RD_OCR_WAITING_REASONS,
} from '../src/domain/rd/parse.js';

function thrown(fn: () => unknown): RdError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(RdError);
    return e as RdError;
  }
  throw new Error('не бросило');
}

describe('RD OCR v1: состояния и причины ожидания', () => {
  it('12 состояний, терминальных 5, assembling больше нет', () => {
    expect([...RD_OCR_STATES]).toEqual([
      'uploading',
      'uploaded',
      'rendering',
      'ready',
      'launching',
      'queued',
      'running',
      'completed',
      'completed_with_issues',
      'failed',
      'canceled',
      'expired',
    ]);
    expect(RD_OCR_STATES).toHaveLength(12);
    expect([...RD_OCR_TERMINAL_STATES]).toEqual([
      'completed',
      'completed_with_issues',
      'failed',
      'canceled',
      'expired',
    ]);
    expect(RD_OCR_STATES as readonly string[]).not.toContain('assembling');
    for (const s of RD_OCR_STATES) {
      expect(isRdOcrTerminalState(s)).toBe(
        (RD_OCR_TERMINAL_STATES as readonly string[]).includes(s),
      );
    }
    expect(isRdOcrTerminalState('assembling')).toBe(false);
    expect([...RD_OCR_RESULT_STATES]).toEqual(['completed', 'completed_with_issues']);
  });

  it('5 причин ожидания и 4 статуса листа по контракту', () => {
    expect([...RD_OCR_WAITING_REASONS]).toEqual([
      'document_ocr_disabled',
      'inflight_limit',
      'intake_closed',
      'route_unavailable',
      'document_job_active',
    ]);
    expect([...RD_OCR_PAGE_STATUSES]).toEqual(['recognized', 'failed', 'non_retriable', 'missing']);
  });

  it('порог ожидания заявки файла — 6 часов', () => {
    expect(RD_OCR_ABANDON_AFTER_MINUTES).toBe(360);
  });

  it('незнакомая причина ожидания и состояние в статусе — как есть', () => {
    const st = parseStatus(
      'status',
      { state: 'будущее_состояние', waiting_reason: 'новая_причина' },
      null,
    );
    expect(st).toMatchObject({
      state: 'будущее_состояние',
      waitingReason: 'новая_причина',
      terminal: false,
      resultAvailable: false,
    });
  });
});

describe('RD OCR v1: capabilities', () => {
  it('минимум — enabled, max_file_bytes, max_pages; остальное необязательно', () => {
    expect(
      parseCapabilities({ enabled: false, max_file_bytes: 1, max_pages: 2 }, null),
    ).toMatchObject({
      enabled: false,
      maxFileBytes: 1,
      maxPages: 2,
      allowedMimeTypes: [],
      modes: [],
      schemaVersion: null,
    });
  });

  it('нестроковые элементы списков отбрасываются, незнакомые поля остаются в raw', () => {
    const json = {
      schema_version: 'rdweb.document_ocr.capabilities.v1',
      enabled: true,
      max_file_bytes: 10,
      max_pages: 5,
      allowed_mime_types: ['application/pdf', 7, null],
      modes: ['careful', {}],
      future: 1,
    };
    const caps = parseCapabilities(json, null);
    expect(caps.allowedMimeTypes).toEqual(['application/pdf']);
    expect(caps.modes).toEqual(['careful']);
    expect(caps.raw).toBe(json);
  });

  it('нет enabled / max_file_bytes / max_pages — bad_response, значения в тексте не светятся', () => {
    const err = thrown(() => parseCapabilities({ enabled: 'да', max_pages: 'много' }, 'fake-1'));
    expect(err).toMatchObject({ op: 'capabilities', code: 'bad_response', xRequestId: 'fake-1' });
    expect(err.message).not.toContain('много');
  });
});

describe('RD OCR v1: разбор результата rdweb.document_ocr.result.v1', () => {
  const page = (i: number, over: Record<string, unknown> = {}) => ({
    page_index: i,
    status: 'recognized',
    markdown: `# Лист ${i + 1}`,
    text: `Лист ${i + 1}`,
    blank: false,
    reason: null,
    ...over,
  });
  const result = (pages: unknown[], over: Record<string, unknown> = {}) =>
    JSON.stringify({
      schema_version: RD_OCR_RESULT_SCHEMA,
      request_id: 'dococr_1',
      state: 'completed',
      page_count: pages.length,
      pages,
      markdown: '# Лист 1',
      text: 'Лист 1',
      recognition: {
        job_id: 'job_1',
        model_id: 'chandra-x',
        prompt_profile_id: 'text.document',
        refinement: false,
      },
      generated_at: '2026-12-07T10:00:00Z',
      ...over,
    });

  it('обычный результат: листы, recognition, склеенные markdown/text', () => {
    const r = parseOcrResult(result([page(0), page(1)]));
    expect(r).toMatchObject({
      schemaVersion: 'rdweb.document_ocr.result.v1',
      requestId: 'dococr_1',
      state: 'completed',
      pageCount: 2,
      markdown: '# Лист 1',
      text: 'Лист 1',
      generatedAt: '2026-12-07T10:00:00Z',
      recognition: {
        jobId: 'job_1',
        modelId: 'chandra-x',
        promptProfileId: 'text.document',
        refinement: false,
      },
    });
    expect(r.pages.map((p) => [p.pageIndex, p.status, p.blank])).toEqual([
      [0, 'recognized', false],
      [1, 'recognized', false],
    ]);
    expect(r.pages[0]).toMatchObject({ markdown: '# Лист 1', text: 'Лист 1', reason: null });
  });

  it('пустой лист: recognized + blank, пустая строка markdown не превращается в null', () => {
    const r = parseOcrResult(result([page(0), page(1, { markdown: '', text: '', blank: true })]));
    expect(r.pages[1]).toMatchObject({ status: 'recognized', blank: true, markdown: '', text: '' });
  });

  it('completed_with_issues: failed, non_retriable и missing с причинами', () => {
    const r = parseOcrResult(
      result(
        [
          page(0),
          page(1, { status: 'failed', markdown: null, text: null, reason: 'output_truncated' }),
          page(2, { status: 'non_retriable', markdown: null, text: null, reason: 'x' }),
          page(3, { status: 'missing', markdown: null, text: null, reason: 'page_render_failed' }),
          page(4, { status: 'missing', markdown: null, text: null, reason: 'not_recognized' }),
        ],
        { state: 'completed_with_issues' },
      ),
    );
    expect(r.state).toBe('completed_with_issues');
    expect(r.pages.map((p) => [p.status, p.reason, p.markdown])).toEqual([
      ['recognized', null, '# Лист 1'],
      ['failed', 'output_truncated', null],
      ['non_retriable', 'x', null],
      ['missing', 'page_render_failed', null],
      ['missing', 'not_recognized', null],
    ]);
  });

  it('failed с частичным результатом и без листов (pages: [])', () => {
    expect(parseOcrResult(result([], { state: 'failed', markdown: '', text: '' })).pages).toEqual(
      [],
    );
    expect(parseOcrResult(result([page(0)], { state: 'failed' })).state).toBe('failed');
  });

  it('layout и executors сохраняются как есть; незнакомые поля — в raw листа и результата', () => {
    const layout = [{ bbox: [0, 0, 1000, 100], label: 'Table', truncated: true }, { bbox: null }];
    const executors = [{ phase: 'ocr', endpoint_id: 'ep_1', kind: 'chandra' }];
    const r = parseOcrResult(
      result([page(0, { layout, executors, x_page_future: { a: 1 } })], { x_future: [1, 2] }),
    );
    expect(r.pages[0]!.layout).toEqual(layout);
    expect(r.pages[0]!.executors).toEqual(executors);
    expect(r.pages[0]!.raw.x_page_future).toEqual({ a: 1 });
    expect((r.raw as Record<string, unknown>).x_future).toEqual([1, 2]);
  });

  it('layout: null и отсутствие layout — null; незнакомый статус листа не ошибка', () => {
    const r = parseOcrResult(
      result([page(0, { layout: null }), { page_index: 1, status: 'новый_статус' }]),
    );
    expect(r.pages[0]!.layout).toBeNull();
    expect(r.pages[1]).toMatchObject({
      status: 'новый_статус',
      markdown: null,
      text: null,
      blank: false,
      reason: null,
      layout: null,
    });
  });

  it('листы приходят не по порядку — выдаются по page_index', () => {
    const r = parseOcrResult(result([page(2), page(0), page(1)]));
    expect(r.pages.map((p) => p.pageIndex)).toEqual([0, 1, 2]);
  });

  it('необязательные поля верхнего уровня могут отсутствовать', () => {
    const r = parseOcrResult(
      JSON.stringify({ schema_version: RD_OCR_RESULT_SCHEMA, pages: [page(0)] }),
    );
    expect(r).toMatchObject({
      requestId: null,
      state: null,
      pageCount: null,
      markdown: null,
      text: null,
      recognition: null,
      generatedAt: null,
    });
  });

  it('чужая версия схемы — result_schema_unsupported с понятным текстом, без разбора листов', () => {
    const err = thrown(() =>
      parseOcrResult(JSON.stringify({ schema_version: 'rdweb.document_ocr.result.v2', pages: [] })),
    );
    expect(err).toMatchObject({
      op: 'result',
      code: RD_LOCAL_CODES.schemaUnsupported,
      transient: false,
    });
    expect(err.message).toContain('rdweb.document_ocr.result.v2');
    expect(err.message).toContain(RD_OCR_RESULT_SCHEMA);
    // Результат старого контракта v2 — тоже «чужая схема».
    expect(
      thrown(() =>
        parseOcrResult(JSON.stringify({ schema_version: 'rdweb.document_extraction.v2' })),
      ).code,
    ).toBe('result_schema_unsupported');
  });

  it('не JSON, нет schema_version, нет pages, кривой лист, повтор page_index — bad_response', () => {
    const bad: string[] = [
      'не json',
      '[]',
      '"строка"',
      JSON.stringify({ pages: [] }),
      JSON.stringify({ schema_version: RD_OCR_RESULT_SCHEMA }),
      JSON.stringify({ schema_version: RD_OCR_RESULT_SCHEMA, pages: {} }),
      result([{ status: 'recognized' }]),
      result([{ page_index: -1, status: 'recognized' }]),
      result([{ page_index: 1.5, status: 'recognized' }]),
      result([{ page_index: 0 }]),
      result([page(0), page(0)]),
    ];
    for (const raw of bad) {
      const err = thrown(() => parseOcrResult(raw, 'fake-9'));
      expect(err, raw.slice(0, 40)).toMatchObject({
        op: 'result',
        code: 'bad_response',
        transient: false,
        xRequestId: 'fake-9',
      });
    }
  });

  it('текст ошибки не содержит значений полей (данные документа)', () => {
    const secret = 'СЕКРЕТНЫЙ-ТЕКСТ-ДОКУМЕНТА';
    const err = thrown(() =>
      parseOcrResult(result([{ page_index: secret, status: 5, markdown: secret }])),
    );
    expect(err.message).not.toContain(secret);
    expect(err.message).toContain('pages.0.page_index');
  });
});

describe('RD OCR v1: коды отказа заявки (контракт §6)', () => {
  const TABLE: Array<[string, 'no' | 'new_key' | 'new_key_later']> = [
    ['too_many_pages', 'no'],
    ['pdf_encrypted', 'no'],
    ['empty_document', 'no'],
    ['corrupt_file', 'no'],
    ['image_too_large', 'no'],
    ['image_too_small', 'no'],
    ['content_mismatch', 'new_key'],
    ['unsupported_content', 'no'],
    ['source_missing', 'new_key'],
    ['intake_failed', 'new_key'],
    ['document_render_failed', 'no'],
    ['no_recognizable_pages', 'no'],
    ['recognition_failed', 'new_key_later'],
    ['job_canceled', 'new_key'],
    ['job_missing', 'new_key'],
    ['upload_expired', 'new_key'],
  ];

  it('таблица полная: ровно 16 кодов контракта', () => {
    expect(Object.keys(RD_OCR_FAILURE_CODES).sort()).toEqual(TABLE.map(([c]) => c).sort());
  });

  it.each(TABLE)('%s — повтор: %s', (code, retry) => {
    const c = classifyRdFailureCode(code);
    expect(c).toMatchObject({ known: true, code, retry });
    expect(c.text.length).toBeGreaterThan(5);
  });

  it('незнакомый и пустой код — retry: unknown', () => {
    expect(classifyRdFailureCode('новый_код')).toMatchObject({
      known: false,
      code: 'новый_код',
      retry: 'unknown',
    });
    expect(classifyRdFailureCode(null)).toMatchObject({
      known: false,
      code: null,
      retry: 'unknown',
    });
    expect(classifyRdFailureCode(undefined).known).toBe(false);
    // Прототипные ключи не считаются кодами.
    expect(classifyRdFailureCode('constructor').known).toBe(false);
    expect(classifyRdFailureCode('toString').known).toBe(false);
  });

  it('error.code из статуса: failed / expired разбираются, текст очищается', () => {
    const failed = parseStatus(
      'status',
      {
        state: 'failed',
        error: { code: 'pdf_encrypted', message: 'нужен пароль rdext_SECRETTOKEN123 и http://x/y' },
      },
      null,
    );
    expect(failed.error).toEqual({
      code: 'pdf_encrypted',
      message: 'нужен пароль [токен] и [ссылка]',
    });
    const expired = parseStatus(
      'status',
      { state: 'expired', error: { code: 'upload_expired', message: 'не подтверждена' } },
      null,
    );
    expect(expired).toMatchObject({ state: 'expired', terminal: true, resultAvailable: false });
    expect(expired.error?.code).toBe('upload_expired');
    // Небезопасный код не принимается.
    expect(
      parseStatus('status', { state: 'failed', error: { code: 'плохой код', message: 'x' } }, null)
        .error?.code,
    ).toBeNull();
  });

  it('коды /result: result_not_ready и result_unavailable — константы клиента', () => {
    expect(RD_CODE_RESULT_NOT_READY).toBe('result_not_ready');
    expect(RD_CODE_RESULT_UNAVAILABLE).toBe('result_unavailable');
  });
});
