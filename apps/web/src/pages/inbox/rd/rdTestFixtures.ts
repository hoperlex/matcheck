/**
 * Фикстуры для тестов окна «Распознать в RD» (RD OCR v1 + извлечение OpenRouter). Не
 * используются в рабочем коде.
 */
import type {
  RdExtractionVerdict,
  RdFile,
  RdOcrRequest,
  RdOrExtraction,
  RdRunDetail,
  RdRunResultResponse,
  RdRunSummary,
} from '@matcheck/contracts';

export const DOC_ID = '11111111-1111-4111-8111-111111111111';
export const RUN_DRAFT = '22222222-2222-4222-8222-222222222222';
export const RUN_SENT = '33333333-3333-4333-8333-333333333333';
export const RUN_DONE = '44444444-4444-4444-8444-444444444444';
export const ATT_ID = '55555555-5555-4555-8555-555555555555';

export const SHA_A = 'a'.repeat(64);
export const SHA_B = 'b'.repeat(64);
export const SHA_C = 'c'.repeat(64);

export const SCHEMA_V1 = 'rdweb.document_ocr.result.v1';

/** Тело `POST /requests` файла `i` — как его замораживает сервер (готовая строка). */
export function bodyJson(i = 0, name = 'upd.pdf'): string {
  return JSON.stringify({
    external_request_id: `matcheck:sd:${DOC_ID}:${RUN_DRAFT}:f${i}`,
    external_project_id: 'matcheck-docs',
    project_name: 'MatCheck',
    file_name: name,
    display_name: name,
    mime_type: name.endsWith('.jpg') ? 'image/jpeg' : 'application/pdf',
    size_bytes: 1234 + i,
    sha256: i === 0 ? SHA_A : SHA_B,
  });
}

export const BODY_JSON = bodyJson(0);

/** Файл состава: `i` — номер с 0; sha256 у нулевого — A, у остальных — B. */
export function fileOf(i = 0, name = i === 0 ? 'upd.pdf' : `page${i + 1}.jpg`): RdFile {
  return {
    fileIndex: i,
    name,
    mime: name.endsWith('.jpg') ? 'image/jpeg' : 'application/pdf',
    size: 1234 + i,
    sha256: i === 0 ? SHA_A : SHA_B,
    pages: i === 0 ? [1, 2] : [1],
    attachmentId: ATT_ID,
    method: 'as_is',
  };
}

/** Заявка файла `i`: по умолчанию не отправлена (`pending`), тело заморожено. */
export function ocrRequest(i = 0, over: Partial<RdOcrRequest> = {}): RdOcrRequest {
  const name = i === 0 ? 'upd.pdf' : `page${i + 1}.jpg`;
  return {
    fileIndex: i,
    phase: 'pending',
    externalRequestId: `matcheck:sd:${DOC_ID}:${RUN_DRAFT}:f${i}`,
    requestBody: bodyJson(i, name),
    rdRequestId: null,
    rdState: null,
    lastStatus: null,
    nextSendAt: null,
    nextPollAt: null,
    lastXRequestId: null,
    errorCode: null,
    errorMessage: null,
    hasResult: false,
    submittedAt: null,
    finishedAt: null,
    cancelRequestedAt: null,
    ...over,
  };
}

/** Заявка файла, у которой RD довёл результат до конца. */
export function doneOcrRequest(i = 0, over: Partial<RdOcrRequest> = {}): RdOcrRequest {
  return ocrRequest(i, {
    phase: 'finished',
    rdRequestId: `dococr_${i + 1}`,
    rdState: 'completed',
    lastXRequestId: `x-req-${77 + i}`,
    hasResult: true,
    submittedAt: '2026-12-07T09:01:00.000Z',
    finishedAt: '2026-12-07T09:03:00.000Z',
    lastStatus: {
      state: 'completed',
      terminal: true,
      result_available: true,
      file: {
        file_name: i === 0 ? 'upd.pdf' : `page${i + 1}.jpg`,
        mime_type: i === 0 ? 'application/pdf' : 'image/jpeg',
        detected_mime_type: i === 0 ? 'application/pdf' : 'image/jpeg',
        size_bytes: 1234 + i,
        sha256: i === 0 ? SHA_A : SHA_B,
      },
      pages: { total: i === 0 ? 2 : 1, recognized: i === 0 ? 2 : 1, failed: 0 },
      waiting_reason: null,
      error: null,
      cancel_requested: false,
      poll_after_sec: 20,
    },
    ...over,
  });
}

export const VERDICT_OK: RdExtractionVerdict = {
  docKind: 'upd',
  promptDocKind: 'upd',
  available: true,
  reason: null,
  model: 'google/gemini-3-flash-preview',
  pageCount: 2,
  maxPages: 5,
};

export const VERDICT_NO_PROMPT: RdExtractionVerdict = {
  docKind: 'transport_waybill',
  promptDocKind: null,
  available: false,
  reason: 'no_prompt_for_kind',
  model: 'google/gemini-3-flash-preview',
  pageCount: 2,
  maxPages: 5,
};

export const VERDICT_TOO_MANY: RdExtractionVerdict = {
  docKind: 'upd',
  promptDocKind: 'upd',
  available: false,
  reason: 'too_many_pages',
  model: 'google/gemini-3-flash-preview',
  pageCount: 7,
  maxPages: 5,
};

export function detail(over: Partial<RdRunDetail> = {}): RdRunDetail {
  return {
    id: RUN_DRAFT,
    phase: 'draft',
    rdState: null,
    externalRequestId: `matcheck:sd:${DOC_ID}:${RUN_DRAFT}`,
    createdAt: '2026-12-07T10:00:00.000Z',
    submittedAt: null,
    finishedAt: null,
    errorCode: null,
    sourceDocumentId: DOC_ID,
    files: [fileOf(0)],
    checks: [
      { code: 'enabled', ok: true, severity: 'block', message: 'Приём у RD включён' },
      { code: 'mime', ok: true, severity: 'block', message: 'Тип файла разрешён' },
    ],
    canSend: true,
    sendBlockedReason: null,
    sendInProgress: false,
    draftExpired: false,
    nextPollAt: null,
    cancelRequestedAt: null,
    errorMessage: null,
    hasResult: false,
    rdHost: 'rd.example.test',
    ocrRequests: [ocrRequest(0)],
    extraction: VERDICT_OK,
    extractions: [],
    ocrReady: false,
    ...over,
  };
}

/** Черновик из `n` файлов: у каждого своя заявка и тело. */
export function multiDraft(n: number, over: Partial<RdRunDetail> = {}): RdRunDetail {
  return detail({
    files: Array.from({ length: n }, (_, i) => fileOf(i)),
    ocrRequests: Array.from({ length: n }, (_, i) => ocrRequest(i)),
    extraction: { ...VERDICT_OK, pageCount: n + 1 },
    ...over,
  });
}

export function sentRun(over: Partial<RdRunDetail> = {}): RdRunDetail {
  return detail({
    id: RUN_SENT,
    phase: 'submitted',
    submittedAt: '2026-12-07T10:05:00.000Z',
    canSend: false,
    ocrRequests: [
      ocrRequest(0, {
        phase: 'submitted',
        rdRequestId: 'dococr_sent',
        rdState: 'running',
        lastXRequestId: 'x-req-1',
        submittedAt: '2026-12-07T10:05:00.000Z',
        lastStatus: {
          state: 'running',
          terminal: false,
          result_available: false,
          pages: { total: 3, recognized: 1, failed: 0 },
          waiting_reason: 'inflight_limit',
          error: null,
          cancel_requested: false,
          poll_after_sec: 20,
        },
      }),
    ],
    ...over,
  });
}

export function doneRun(over: Partial<RdRunDetail> = {}): RdRunDetail {
  return detail({
    id: RUN_DONE,
    phase: 'finished',
    rdState: 'completed',
    createdAt: '2026-12-07T09:00:00.000Z',
    submittedAt: '2026-12-07T09:01:00.000Z',
    finishedAt: '2026-12-07T09:03:00.000Z',
    canSend: false,
    hasResult: true,
    ocrRequests: [doneOcrRequest(0)],
    ocrReady: true,
    ...over,
  });
}

/** Результат OCR файла (v1): текстовый лист с разметкой, пустой лист, незнакомое поле. */
export function ocrResult(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: SCHEMA_V1,
    request_id: 'dococr_1',
    state: 'completed',
    page_count: 2,
    pages: [
      {
        page_index: 0,
        status: 'recognized',
        markdown:
          '# УПД № 123 от 01.11.2026\n\n| № | Наименование |\n|---|---|\n| 1 | Цемент М500 |',
        text: 'УПД № 123 от 01.11.2026 Цемент М500',
        blank: false,
        reason: null,
        layout: [{ label: 'Table', bbox: [0, 0, 1000, 500], text: 'LAYOUT_MARKER' }],
        executors: [{ phase: 'ocr', endpoint_id: 'ep-1', kind: 'chandra' }],
      },
      {
        page_index: 1,
        status: 'recognized',
        markdown: '',
        text: '',
        blank: true,
        reason: null,
        layout: null,
        executors: [{ phase: 'ocr', endpoint_id: 'ep-2', kind: 'chandra' }],
      },
    ],
    markdown: '# УПД № 123 от 01.11.2026',
    text: 'УПД № 123 от 01.11.2026',
    recognition: {
      job_id: 'job_1',
      model_id: 'chandra-ocr-2',
      prompt_profile_id: 'text.document',
      refinement: false,
    },
    generated_at: '2026-12-07T09:02:50Z',
    brand_new_rd_field: { x: 1 },
    ...over,
  };
}

/** Результат OCR одностраничного файла-фото (второй файл прогона). */
export function ocrResultPhoto(over: Record<string, unknown> = {}): Record<string, unknown> {
  return ocrResult({
    request_id: 'dococr_2',
    page_count: 1,
    pages: [
      {
        page_index: 0,
        status: 'recognized',
        markdown: 'Итого к оплате 12000,50\n\nДиректор Иванов',
        text: 'Итого к оплате 12000,50 Директор Иванов',
        blank: false,
        reason: null,
        layout: null,
        executors: [],
      },
    ],
    recognition: {
      job_id: 'job_2',
      model_id: 'chandra-ocr-2',
      prompt_profile_id: 'text.document',
      refinement: false,
    },
    ...over,
  });
}

/** Ответ модели (`UpdPdfParsed` как сохранён): значения не «причёсаны», есть незнакомое поле. */
export const DOC_RESULT = {
  docNumber: '123',
  docDate: '2026-11-01',
  totalSum: 12000.5,
  vatSum: 2000.08,
  pricing: 'printed',
  itemsCount: 2,
  confidence: 0.93,
  supplier: { name: 'ООО «Акме»', inn: '7701234567', kpp: '770101001' },
  recipient: { name: 'ООО «СУ-10»', inn: '7702345678', kpp: null },
  consignee: null,
  consigneeRaw: 'он же',
  items: [
    {
      rowNo: 1,
      nameRaw: 'Цемент М500',
      qty: 10,
      unit: 'меш',
      price: 500,
      sum: 6000,
      vatRate: 20,
      vatSum: 1000,
    },
    {
      rowNo: 2,
      nameRaw: 'Песок',
      qty: null,
      unit: 'шт',
      price: null,
      sum: 0,
      vatRate: null,
      vatSum: null,
    },
  ],
  brand_new_model_field: 'x',
};

/** Метка листов попытки (`RdOrAttemptPages`, `v: 1`). */
export const ATTEMPT_PAGES = {
  v: 1,
  files: [
    {
      fileIndex: 0,
      name: 'upd.pdf',
      mime: 'application/pdf',
      derived: false,
      composedPages: 2,
      renderedPages: 2,
      ocrPages: 1,
    },
  ],
  pages: [
    {
      no: 1,
      fileIndex: 0,
      pageInFile: 1,
      width: 1654,
      height: 2339,
      bytes: 512000,
      dpi: 200,
      ocr: 'recognized',
      ocrReason: null,
    },
    {
      no: 2,
      fileIndex: 0,
      pageInFile: 2,
      width: 1654,
      height: 2339,
      bytes: 256000,
      dpi: 200,
      ocr: 'missing',
      ocrReason: 'not_in_result',
    },
  ],
  bodyBytes: 900_000,
  payloadFit: { quality: 80, scale: 0.8 },
  ocrMismatch: [{ fileIndex: 0, rendered: 2, ocr: 1 }],
  attempts: [
    {
      attemptNo: 1,
      llmCallId: '77777777-7777-4777-8777-777777777777',
      latencyMs: 8200,
      httpStatus: 200,
      finishReason: 'stop',
      promptTokens: 10200,
      completionTokens: 900,
      reasoningTokens: 0,
      costUsd: 0.0041,
      errorCode: null,
    },
  ],
};

let attemptSeq = 0;

/** Удачная попытка извлечения №`no`. */
export function attempt(no = 1, over: Partial<RdOrExtraction> = {}): RdOrExtraction {
  attemptSeq += 1;
  return {
    id: `88888888-8888-4888-8888-${String(attemptSeq).padStart(12, '0')}`,
    attemptNo: no,
    phase: 'finished',
    leaseUntil: null,
    leaseLive: false,
    model: 'google/gemini-3-flash-preview',
    promptId: null,
    promptDocKind: 'upd',
    startedAt: '2026-12-07T09:04:00.000Z',
    finishedAt: '2026-12-07T09:04:09.000Z',
    latencyMs: 8200,
    promptTokens: 10200,
    completionTokens: 900,
    reasoningTokens: 0,
    costUsd: 0.0041,
    finishReason: 'stop',
    llmCallId: '77777777-7777-4777-8777-777777777777',
    result: DOC_RESULT,
    errorCode: null,
    errorMessage: null,
    pages: ATTEMPT_PAGES,
    createdBy: null,
    createdAt: '2026-12-07T09:04:00.000Z',
    ...over,
  };
}

/** Попытка, закрытая ошибкой `output_truncated`: результата нет. */
export function failedAttempt(no = 1, over: Partial<RdOrExtraction> = {}): RdOrExtraction {
  return attempt(no, {
    result: null,
    errorCode: 'output_truncated',
    errorMessage: 'Ответ модели обрезан: finish_reason = length',
    finishReason: 'length',
    completionTokens: 16000,
    ...over,
  });
}

/** Идущая попытка: аренда ещё действует (`leaseLive` — по часам БД сервера). */
export function runningAttempt(no = 1, over: Partial<RdOrExtraction> = {}): RdOrExtraction {
  return attempt(no, {
    phase: 'running',
    leaseUntil: new Date(Date.now() + 3 * 60_000).toISOString(),
    leaseLive: true,
    finishedAt: null,
    latencyMs: null,
    promptTokens: null,
    completionTokens: null,
    reasoningTokens: null,
    costUsd: null,
    finishReason: null,
    llmCallId: null,
    result: null,
    pages: null,
    ...over,
  });
}

/**
 * Брошенная попытка (рестарт или сбой сервера): `running`, но аренду никто не продлевает —
 * `leaseLive: false`. Срок аренды в прошлом, но веб по нему не судит: только по `leaseLive`.
 */
export function abandonedAttempt(no = 1, over: Partial<RdOrExtraction> = {}): RdOrExtraction {
  return runningAttempt(no, {
    leaseUntil: new Date(Date.now() - 60_000).toISOString(),
    leaseLive: false,
    ...over,
  });
}

/** Ответ `GET /runs/:id/result`. */
export function resultResponse(
  files: Array<Record<string, unknown> | string | null> = [ocrResult()],
  extractionRaws: Array<{ attemptNo: number; responseRaw: string | null }> = [],
): RdRunResultResponse {
  return {
    files: files.map((f, i) => ({
      fileIndex: i,
      resultRaw: f === null ? null : typeof f === 'string' ? f : JSON.stringify(f),
      resultEtag: f === null ? null : `etag-${i}`,
    })),
    extractionRaws,
  };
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
