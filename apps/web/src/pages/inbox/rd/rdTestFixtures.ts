/**
 * Фикстуры для тестов окна «Распознать в RD». Не используются в рабочем коде.
 */
import type { RdRunDetail, RdRunSummary } from '@matcheck/contracts';

export const DOC_ID = '11111111-1111-4111-8111-111111111111';
export const RUN_DRAFT = '22222222-2222-4222-8222-222222222222';
export const RUN_SENT = '33333333-3333-4333-8333-333333333333';
export const RUN_DONE = '44444444-4444-4444-8444-444444444444';
export const ATT_ID = '55555555-5555-4555-8555-555555555555';

export const SHA_A = 'a'.repeat(64);
export const SHA_B = 'b'.repeat(64);
export const SHA_C = 'c'.repeat(64);

export const BODY_JSON = JSON.stringify({
  external_request_id: `matcheck:sd:${DOC_ID}:${RUN_DRAFT}`,
  external_project_id: 'matcheck',
  project_name: 'MatCheck',
  document_type: 'tabular',
  include_ocr_text: true,
  file_name: 'upd.pdf',
  mime_type: 'application/pdf',
  size_bytes: 1234,
  sha256: SHA_A,
});

export function detail(over: Partial<RdRunDetail> = {}): RdRunDetail {
  return {
    id: RUN_DRAFT,
    phase: 'draft',
    rdState: null,
    externalRequestId: `matcheck:sd:${DOC_ID}:${RUN_DRAFT}`,
    createdAt: '2026-11-30T10:00:00.000Z',
    submittedAt: null,
    finishedAt: null,
    errorCode: null,
    sourceDocumentId: DOC_ID,
    requestBody: BODY_JSON,
    promptHint: null,
    files: [
      {
        fileIndex: 0,
        name: 'upd.pdf',
        mime: 'application/pdf',
        size: 1234,
        sha256: SHA_A,
        pages: [1, 2],
        attachmentId: ATT_ID,
        method: 'as_is',
      },
    ],
    checks: [
      { code: 'enabled', ok: true, severity: 'block', message: 'Приём у RD включён' },
      { code: 'mime', ok: true, severity: 'block', message: 'Тип файла разрешён' },
    ],
    canSend: true,
    sendBlockedReason: null,
    sendInProgress: false,
    promptHintChanged: false,
    draftExpired: false,
    rdRequestId: null,
    lastStatus: null,
    nextPollAt: null,
    cancelRequestedAt: null,
    errorMessage: null,
    lastXRequestId: null,
    hasResult: false,
    rdHost: 'rd.example.test',
    ...over,
  };
}

export function sentRun(over: Partial<RdRunDetail> = {}): RdRunDetail {
  return detail({
    id: RUN_SENT,
    phase: 'submitted',
    rdState: 'running',
    submittedAt: '2026-11-30T10:05:00.000Z',
    rdRequestId: 'dex_sent',
    canSend: false,
    lastStatus: {
      state: 'running',
      terminal: false,
      document_type: 'tabular',
      progress: { run_kind: 'ocr' },
      waiting_reason: 'inflight_limit',
      deadline_at: '2026-11-30T12:05:00+00:00',
      poll_after_sec: 20,
      execution: null,
    },
    ...over,
  });
}

export function doneRun(over: Partial<RdRunDetail> = {}): RdRunDetail {
  return detail({
    id: RUN_DONE,
    phase: 'finished',
    rdState: 'completed',
    createdAt: '2026-11-30T09:00:00.000Z',
    submittedAt: '2026-11-30T09:01:00.000Z',
    finishedAt: '2026-11-30T09:03:00.000Z',
    rdRequestId: 'dex_done',
    canSend: false,
    hasResult: true,
    lastXRequestId: 'x-req-77',
    lastStatus: {
      state: 'completed',
      terminal: true,
      result_available: true,
      document_type: 'tabular',
      file: {
        file_name: 'upd.pdf',
        mime_type: 'application/pdf',
        detected_mime_type: 'application/pdf',
        size_bytes: 1234,
        declared_sha256: SHA_A,
        content_sha256: SHA_A,
        page_count: 2,
      },
    },
    ...over,
  });
}

export function summary(run: RdRunDetail): RdRunSummary {
  return {
    id: run.id,
    phase: run.phase,
    rdState: run.rdState,
    externalRequestId: run.externalRequestId,
    createdAt: run.createdAt,
    submittedAt: run.submittedAt,
    finishedAt: run.finishedAt,
    errorCode: run.errorCode,
    hasResult: run.hasResult,
  };
}

export const EXECUTION = {
  queued_at: '2026-11-30T09:01:05+00:00',
  started_at: '2026-11-30T09:01:12+00:00',
  completed_at: '2026-11-30T09:02:40+00:00',
  total_sec: 95.0,
  pool_wait_sec: 0.0,
  queue_wait_sec: 9.0,
  stages: [
    { name: 'render', sec: 3.0 },
    { name: 'ocr', sec: 22.0, queue_wait_sec: 2.0 },
    { name: 'extract', sec: 51.0, queue_wait_sec: 7.0 },
  ],
  models: [
    { stage: 'ocr', name: 'chandra-ocr-2', prompt_version: 'text.document' },
    { stage: 'extract', name: 'qwen/qwen3.8-27b', prompt_version: 'image.docextract.tabular.v2' },
  ],
};

/** Результат v2: execution, pages.items с ocr_text, files[], незнакомое поле, «трудные» таблицы. */
export const RESULT_V2 = {
  schema_version: 'rdweb.document_extraction.v2',
  request_id: 'dex_done',
  document_type: 'tabular',
  content_sha256: SHA_A,
  title: 'УПД № 123 от 01.11.2026',
  fields: [
    { name: 'Грузоотправитель', content: 'ООО «Акме», ИНН 7701234567', page_index: 0 },
    { name: 'Договор', content: '№ Д-15 от 10.10.2026', page_index: 1 },
  ],
  tables: [
    {
      name: null,
      page_index: 0,
      // повторяющиеся и пустые заголовки; первая строка длиннее шапки, вторая короче
      columns: ['№', 'Наименование', 'Наименование', ''],
      rows: [
        ['1', 'Цемент М500', 'Мешок 50 кг', '', 'лишняя ячейка'],
        ['2', 'Песок'],
      ],
    },
    { name: 'Итого', page_index: 1, columns: ['Всего'], rows: [['100']] },
  ],
  pages: {
    total: 2,
    failed: [1],
    items: [
      {
        page_index: 0,
        file_index: 0,
        status: 'ok',
        failure_code: null,
        ocr_status: 'ok',
        image_downscaled: false,
        ocr_text_truncated: false,
        ocr_tokens: 1830,
        extract_prompt_tokens: 9400,
        extract_completion_tokens: 2100,
        attempts: 1,
        ocr_text: 'Текст OCR первого листа',
      },
      {
        page_index: 1,
        file_index: 0,
        status: 'failed',
        failure_code: 'brand_new_code',
        ocr_status: 'blank',
        image_downscaled: null,
        ocr_text_truncated: false,
        ocr_tokens: null,
        extract_prompt_tokens: null,
        extract_completion_tokens: null,
        attempts: 8,
        ocr_text: null,
      },
    ],
  },
  files: [{ file_index: 0, file_name: 'upd.pdf', content_sha256: SHA_A, page_count: 2 }],
  execution: EXECUTION,
  brand_new_rd_field: { x: 1 },
};
