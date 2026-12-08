/**
 * Терпимый разбор данных окна «Распознать в RD» в браузере (OCR v1 + извлечение OpenRouter).
 *
 * Сервер отдаёт результат OCR каждого файла и последний статус RD как есть (`resultRaw`
 * строкой, `lastStatus` без схемы), а ответ модели извлечения — как сохранён (`result`):
 * RD и модели добавляют поля (`layout`, `executors`, незнакомые ключи), и жёсткая схема на
 * нашей стороне ломала бы окно при каждом таком расширении. Поэтому каждая часть
 * разбирается своим `safeParse` с `.passthrough()`: не разобралась часть — предупреждение
 * у её вкладки, остальное показываем. Элементы массивов разбираются по одному: один
 * кривой лист или позиция не прячет остальные. Другая версия схемы — не разбираем, а
 * показываем JSON.
 *
 * Значения не нормализуются (правило «без автоправки чисел»): даты, суммы, ИНН и
 * количества — как напечатаны RD или вернула модель.
 */
import { z } from 'zod';
import type { RdRunResultResponse } from '@matcheck/contracts';

/** Версия схемы результата OCR файла, которую окно разбирает (контракт RD §3 `GET /result`). */
export const RD_SCHEMA_OCR_V1 = 'rdweb.document_ocr.result.v1';

/** Версия метки листов попытки извлечения (`rd_or_extractions.pages.v`). */
export const RD_ATTEMPT_PAGES_V = 1;

const optStr = z.string().nullable().optional();
/** Число; число строкой («0») тоже принимаем — RD «значения не нормализует». */
const optNum = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : v),
  z.number().nullable().optional(),
);
const optBool = z.boolean().nullable().optional();

// ───────────────────────────── вспомогательное ─────────────────────────────

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Значение → строка. Пусто (`null`) — пустая строка, не «null»; объект — его JSON. */
export function cellValue(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(v);
}

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** Значение поля → строка для показа «как есть»; `null` — значения нет. */
function scalarText(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return cellValue(v);
}

/** Число или число строкой; иначе нет значения. */
function numOrNull(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

/** JSON с отступами; не JSON — как пришло. */
export function prettyJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

/** Разбор массива по одному элементу: кривые считаем, остальные берём. */
function parseEach<S extends z.ZodTypeAny>(
  raw: unknown,
  schema: S,
): { ok: Array<{ index: number; value: z.infer<S> }>; bad: number } | null {
  if (!Array.isArray(raw)) return null;
  const ok: Array<{ index: number; value: z.infer<S> }> = [];
  let bad = 0;
  raw.forEach((item, index) => {
    const r = schema.safeParse(item);
    if (r.success) ok.push({ index, value: r.data as z.infer<S> });
    else bad += 1;
  });
  return { ok, bad };
}

// ───────────────────────────── результат OCR файла ─────────────────────────────

const ExecutorSchema = z.object({ phase: optStr, endpoint_id: optStr, kind: optStr }).passthrough();
const OcrPageSchema = z
  .object({
    page_index: optNum,
    status: optStr,
    markdown: optStr,
    text: optStr,
    blank: optBool,
    reason: optStr,
    layout: z.unknown().optional(),
    executors: z.unknown().optional(),
  })
  .passthrough();
const RecognitionSchema = z
  .object({ job_id: optStr, model_id: optStr, prompt_profile_id: optStr, refinement: optBool })
  .passthrough();

/** Исполнитель листа (`executors[]`): где посчитана страница — служебное поле RD. */
export interface RdExecutor {
  phase: string | null;
  endpointId: string | null;
  kind: string | null;
}

/** Лист результата OCR. `layout` не разбираем и не рисуем — только признак «разметка есть». */
export interface RdOcrPage {
  /** `page_index` RD — с нуля внутри файла. */
  pageIndex: number;
  status: string | null;
  markdown: string | null;
  text: string | null;
  blank: boolean | null;
  reason: string | null;
  hasLayout: boolean;
  executors: RdExecutor[];
}

export interface RdRecognition {
  jobId: string | null;
  modelId: string | null;
  promptProfileId: string | null;
  refinement: boolean | null;
}

/** Результат OCR одного файла прогона. */
export interface RdParsedOcrFile {
  fileIndex: number;
  /** Тело как пришло от RD; нет результата у файла — null. */
  raw: string | null;
  etag: string | null;
  jsonOk: boolean;
  /** `raw` с отступами, если это JSON; иначе как пришло (пусто у файла без результата). */
  pretty: string;
  schemaVersion: string | null;
  /** Разбирается только v1; остальное — вкладка JSON с предупреждением. */
  isV1: boolean;
  requestId: string | null;
  state: string | null;
  pageCount: number | null;
  /** `null` — листы не разобраны (нет результата, не JSON или другая версия схемы). */
  pages: RdOcrPage[] | null;
  recognition: RdRecognition | null;
  generatedAt: string | null;
  warnings: string[];
}

function parseExecutors(raw: unknown, warnings: string[], label: string): RdExecutor[] {
  if (raw === undefined || raw === null) return [];
  const each = parseEach(raw, ExecutorSchema);
  if (!each) {
    warnings.push(`${label}: executors пришли не списком.`);
    return [];
  }
  if (each.bad > 0) warnings.push(`${label}: не разобрано исполнителей: ${each.bad}.`);
  return each.ok.map(({ value }) => ({
    phase: value.phase ?? null,
    endpointId: value.endpoint_id ?? null,
    kind: value.kind ?? null,
  }));
}

/** Результат OCR файла (`files[].resultRaw` из `/result`). `null` — результата у файла нет. */
export function parseOcrFile(
  fileIndex: number,
  raw: string | null,
  etag: string | null = null,
): RdParsedOcrFile {
  const out: RdParsedOcrFile = {
    fileIndex,
    raw,
    etag,
    jsonOk: false,
    pretty: raw ?? '',
    schemaVersion: null,
    isV1: false,
    requestId: null,
    state: null,
    pageCount: null,
    pages: null,
    recognition: null,
    generatedAt: null,
    warnings: [],
  };
  if (raw === null) return out;

  let root: unknown;
  try {
    root = JSON.parse(raw);
  } catch {
    return out;
  }
  out.jsonOk = true;
  out.pretty = JSON.stringify(root, null, 2);
  if (!isRecord(root)) return out;

  out.schemaVersion = strOrNull(root.schema_version);
  out.isV1 = out.schemaVersion === RD_SCHEMA_OCR_V1;
  // Не v1 — разбор по листам не делаем: поля другой версии нам не известны.
  if (!out.isV1) return out;

  out.requestId = strOrNull(root.request_id);
  out.state = strOrNull(root.state);
  out.pageCount = numOrNull(root.page_count);
  out.generatedAt = strOrNull(root.generated_at);

  if (root.recognition !== undefined && root.recognition !== null) {
    const rec = RecognitionSchema.safeParse(root.recognition);
    if (rec.success) {
      out.recognition = {
        jobId: rec.data.job_id ?? null,
        modelId: rec.data.model_id ?? null,
        promptProfileId: rec.data.prompt_profile_id ?? null,
        refinement: rec.data.refinement ?? null,
      };
    } else {
      out.warnings.push('Блок recognition не разобран — смотрите вкладку JSON.');
    }
  }

  const pages = parseEach(root.pages, OcrPageSchema);
  if (!pages) {
    out.warnings.push('Поле pages пришло не списком — смотрите вкладку JSON.');
    out.pages = [];
    return out;
  }
  if (pages.bad > 0) {
    out.warnings.push(`Не разобрано листов: ${pages.bad} — они есть на вкладке JSON.`);
  }
  out.pages = pages.ok
    .map(({ value, index }): RdOcrPage => {
      const pageIndex = value.page_index ?? null;
      if (pageIndex === null) {
        out.warnings.push(`У листа №${index + 1} нет page_index — номер взят по порядку в списке.`);
      }
      return {
        pageIndex: pageIndex ?? index,
        status: value.status ?? null,
        markdown: value.markdown ?? null,
        text: value.text ?? null,
        blank: value.blank ?? null,
        reason: value.reason ?? null,
        hasLayout: value.layout !== undefined && value.layout !== null,
        executors: parseExecutors(
          value.executors,
          out.warnings,
          `Лист ${(pageIndex ?? index) + 1}`,
        ),
      };
    })
    .sort((a, b) => a.pageIndex - b.pageIndex);
  return out;
}

/** Ответ `GET /runs/:id/result` в разобранном виде. */
export interface RdParsedRunResult {
  /** Все файлы состава по порядку `fileIndex`; у файла без результата `raw === null`. */
  files: RdParsedOcrFile[];
  /** Сырые ответы OpenRouter по номеру попытки; нет вызова — null. */
  extractionRaws: Map<number, string | null>;
}

export function parseRunResult(res: RdRunResultResponse): RdParsedRunResult {
  const files = [...(Array.isArray(res.files) ? res.files : [])]
    .sort((a, b) => a.fileIndex - b.fileIndex)
    .map((f) => parseOcrFile(f.fileIndex, f.resultRaw ?? null, f.resultEtag ?? null));
  const extractionRaws = new Map<number, string | null>();
  for (const r of Array.isArray(res.extractionRaws) ? res.extractionRaws : []) {
    extractionRaws.set(r.attemptNo, r.responseRaw ?? null);
  }
  return { files, extractionRaws };
}

/** Лист в сквозной нумерации документа (файлы по порядку, листы внутри файла по `page_index`). */
export interface RdSeqPage {
  /** Сквозной номер с 1: листы предыдущих файлов + `page_index` + 1. */
  seqNo: number;
  fileIndex: number;
  page: RdOcrPage;
}

/**
 * Сквозная нумерация листов. Смещение файла — число листов предыдущих файлов: из
 * результата (`page_count`, иначе число листов в `pages[]`), а у файла без результата — из
 * состава (`fallbackCounts[fileIndex]`).
 */
export function sequencePages(
  files: readonly RdParsedOcrFile[],
  fallbackCounts: ReadonlyMap<number, number> = new Map(),
): { pages: RdSeqPage[]; offsets: Map<number, number> } {
  const pages: RdSeqPage[] = [];
  const offsets = new Map<number, number>();
  let offset = 0;
  for (const f of files) {
    offsets.set(f.fileIndex, offset);
    for (const p of f.pages ?? []) {
      pages.push({ seqNo: offset + p.pageIndex + 1, fileIndex: f.fileIndex, page: p });
    }
    offset += f.pageCount ?? f.pages?.length ?? fallbackCounts.get(f.fileIndex) ?? 0;
  }
  return { pages, offsets };
}

// ───────────────────────────── статус заявки файла ─────────────────────────────

const StatusPagesSchema = z
  .object({ total: optNum, recognized: optNum, failed: optNum })
  .passthrough();
const StatusErrorSchema = z.object({ code: optStr, message: optStr }).passthrough();
const StatusFileSchema = z
  .object({
    file_name: optStr,
    mime_type: optStr,
    detected_mime_type: optStr,
    size_bytes: optNum,
    sha256: optStr,
  })
  .passthrough();

export interface RdParsedStatus {
  state: string | null;
  terminal: boolean | null;
  resultAvailable: boolean | null;
  /** Листов: всего / распознано / не распознано (`pages`); `null` — блока нет. */
  pages: { total: number | null; recognized: number | null; failed: number | null } | null;
  waitingReason: string | null;
  pollAfterSec: number | null;
  cancelRequested: boolean | null;
  error: { code: string | null; message: string | null } | null;
  /** Файл, как его увидел RD (`file`): sha256 у RD для сверки с нашим. */
  file: {
    fileName: string | null;
    mimeType: string | null;
    detectedMimeType: string | null;
    sizeBytes: number | null;
    sha256: string | null;
  } | null;
  warnings: string[];
}

/** Последний статус заявки файла (`ocrRequests[].lastStatus`, сырой статус RD v1). */
export function parseRdStatus(lastStatus: unknown): RdParsedStatus {
  const out: RdParsedStatus = {
    state: null,
    terminal: null,
    resultAvailable: null,
    pages: null,
    waitingReason: null,
    pollAfterSec: null,
    cancelRequested: null,
    error: null,
    file: null,
    warnings: [],
  };
  if (!isRecord(lastStatus)) return out;

  out.state = strOrNull(lastStatus.state);
  out.terminal = typeof lastStatus.terminal === 'boolean' ? lastStatus.terminal : null;
  out.resultAvailable =
    typeof lastStatus.result_available === 'boolean' ? lastStatus.result_available : null;
  out.waitingReason = strOrNull(lastStatus.waiting_reason);
  out.pollAfterSec = numOrNull(lastStatus.poll_after_sec);
  out.cancelRequested =
    typeof lastStatus.cancel_requested === 'boolean' ? lastStatus.cancel_requested : null;

  if (lastStatus.pages !== undefined && lastStatus.pages !== null) {
    const p = StatusPagesSchema.safeParse(lastStatus.pages);
    if (p.success) {
      out.pages = {
        total: p.data.total ?? null,
        recognized: p.data.recognized ?? null,
        failed: p.data.failed ?? null,
      };
    } else {
      out.warnings.push('Блок pages не разобран.');
    }
  }
  if (lastStatus.error !== undefined && lastStatus.error !== null) {
    const e = StatusErrorSchema.safeParse(lastStatus.error);
    if (e.success) out.error = { code: e.data.code ?? null, message: e.data.message ?? null };
    else out.warnings.push('Блок error не разобран.');
  }
  if (lastStatus.file !== undefined && lastStatus.file !== null) {
    const f = StatusFileSchema.safeParse(lastStatus.file);
    if (f.success) {
      out.file = {
        fileName: f.data.file_name ?? null,
        mimeType: f.data.mime_type ?? null,
        detectedMimeType: f.data.detected_mime_type ?? null,
        sizeBytes: f.data.size_bytes ?? null,
        sha256: f.data.sha256 ?? null,
      };
    } else {
      out.warnings.push('Блок file не разобран.');
    }
  }
  return out;
}

// ───────────────────────────── метка листов попытки извлечения ─────────────────────────────

const AttemptFileSchema = z
  .object({
    fileIndex: optNum,
    name: optStr,
    mime: optStr,
    derived: optBool,
    composedPages: optNum,
    renderedPages: optNum,
    ocrPages: optNum,
  })
  .passthrough();
const AttemptPageSchema = z
  .object({
    no: optNum,
    fileIndex: optNum,
    pageInFile: optNum,
    width: optNum,
    height: optNum,
    bytes: optNum,
    dpi: optNum,
    ocr: optStr,
    ocrReason: optStr,
  })
  .passthrough();
const AttemptModelCallSchema = z
  .object({
    attemptNo: optNum,
    llmCallId: optStr,
    latencyMs: optNum,
    httpStatus: optNum,
    finishReason: optStr,
    promptTokens: optNum,
    completionTokens: optNum,
    reasoningTokens: optNum,
    costUsd: optNum,
    errorCode: optStr,
  })
  .passthrough();
const MismatchSchema = z.object({ fileIndex: optNum, rendered: optNum, ocr: optNum }).passthrough();
const PayloadFitSchema = z.object({ quality: optNum, scale: optNum }).passthrough();

export interface RdAttemptFile {
  fileIndex: number | null;
  name: string | null;
  mime: string | null;
  derived: boolean | null;
  composedPages: number | null;
  renderedPages: number | null;
  ocrPages: number | null;
}
export interface RdAttemptPage {
  no: number | null;
  fileIndex: number | null;
  pageInFile: number | null;
  width: number | null;
  height: number | null;
  bytes: number | null;
  dpi: number | null;
  /** `recognized` / `blank` / `missing` (незнакомое — как есть). */
  ocr: string | null;
  ocrReason: string | null;
}
export interface RdAttemptModelCall {
  attemptNo: number | null;
  llmCallId: string | null;
  latencyMs: number | null;
  httpStatus: number | null;
  finishReason: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  reasoningTokens: number | null;
  costUsd: number | null;
  errorCode: string | null;
}
export interface RdAttemptPages {
  files: RdAttemptFile[];
  pages: RdAttemptPage[];
  bodyBytes: number | null;
  /** Ступень сжатия картинок (JPEG); `null` — тело влезло как есть. */
  payloadFit: { quality: number | null; scale: number | null } | null;
  /** Файлы, у которых число листов OCR не совпало с отрисованными. */
  ocrMismatch: Array<{ fileIndex: number | null; rendered: number | null; ocr: number | null }>;
  /** Попытки модели внутри одной попытки извлечения. */
  attempts: RdAttemptModelCall[];
  warnings: string[];
}

export type RdAttemptPagesParse =
  | { kind: 'none' }
  /** Другая версия метки (или не объект): разобрать нечем, показываем JSON. */
  | { kind: 'unsupported'; version: string | null }
  | { kind: 'ok'; value: RdAttemptPages };

/** `rd_or_extractions.pages` → разобранная метка листов (форма `RdOrAttemptPages`, `v: 1`). */
export function parseAttemptPages(raw: unknown): RdAttemptPagesParse {
  if (raw === null || raw === undefined) return { kind: 'none' };
  if (!isRecord(raw)) return { kind: 'unsupported', version: null };
  if (raw.v !== RD_ATTEMPT_PAGES_V) {
    return { kind: 'unsupported', version: raw.v === undefined ? null : cellValue(raw.v) };
  }
  const warnings: string[] = [];
  const list = <S extends z.ZodTypeAny>(field: string, schema: S, label: string) => {
    const v = raw[field];
    if (v === undefined || v === null) return [] as Array<z.infer<S>>;
    const each = parseEach(v, schema);
    if (!each) {
      warnings.push(`${label} пришли не списком.`);
      return [] as Array<z.infer<S>>;
    }
    if (each.bad > 0) warnings.push(`${label}: не разобрано элементов: ${each.bad}.`);
    return each.ok.map(({ value }) => value);
  };

  const files = list('files', AttemptFileSchema, 'Файлы попытки').map(
    (f): RdAttemptFile => ({
      fileIndex: f.fileIndex ?? null,
      name: f.name ?? null,
      mime: f.mime ?? null,
      derived: f.derived ?? null,
      composedPages: f.composedPages ?? null,
      renderedPages: f.renderedPages ?? null,
      ocrPages: f.ocrPages ?? null,
    }),
  );
  const pages = list('pages', AttemptPageSchema, 'Листы попытки').map(
    (p): RdAttemptPage => ({
      no: p.no ?? null,
      fileIndex: p.fileIndex ?? null,
      pageInFile: p.pageInFile ?? null,
      width: p.width ?? null,
      height: p.height ?? null,
      bytes: p.bytes ?? null,
      dpi: p.dpi ?? null,
      ocr: p.ocr ?? null,
      ocrReason: p.ocrReason ?? null,
    }),
  );
  const attempts = list('attempts', AttemptModelCallSchema, 'Попытки модели').map(
    (a): RdAttemptModelCall => ({
      attemptNo: a.attemptNo ?? null,
      llmCallId: a.llmCallId ?? null,
      latencyMs: a.latencyMs ?? null,
      httpStatus: a.httpStatus ?? null,
      finishReason: a.finishReason ?? null,
      promptTokens: a.promptTokens ?? null,
      completionTokens: a.completionTokens ?? null,
      reasoningTokens: a.reasoningTokens ?? null,
      costUsd: a.costUsd ?? null,
      errorCode: a.errorCode ?? null,
    }),
  );
  const ocrMismatch = list('ocrMismatch', MismatchSchema, 'Расхождения числа листов').map((m) => ({
    fileIndex: m.fileIndex ?? null,
    rendered: m.rendered ?? null,
    ocr: m.ocr ?? null,
  }));

  let payloadFit: RdAttemptPages['payloadFit'] = null;
  if (raw.payloadFit !== undefined && raw.payloadFit !== null) {
    const fit = PayloadFitSchema.safeParse(raw.payloadFit);
    if (fit.success) {
      payloadFit = { quality: fit.data.quality ?? null, scale: fit.data.scale ?? null };
    } else {
      warnings.push('Ступень сжатия (payloadFit) не разобрана.');
    }
  }
  return {
    kind: 'ok',
    value: {
      files,
      pages,
      bodyBytes: numOrNull(raw.bodyBytes),
      payloadFit,
      ocrMismatch,
      attempts,
      warnings,
    },
  };
}

// ───────────────────────────── результат извлечения (UpdPdfParsed) ─────────────────────────────

export interface RdDocParty {
  name: string | null;
  inn: string | null;
  kpp: string | null;
}

/**
 * Запасные snake_case-ключи позиции: модель иногда отвечает `name_raw` вместо `nameRaw`, и
 * схема УПД (`SNAKE_TO_CAMEL_ITEM` в `source-documents.ts`) подхватывает их при разборе. Окно
 * показывает ответ без схемы, поэтому читает те же запасные ключи сам — только для полей,
 * которые показывает (остальные ключи схемы окну не нужны). Список в контрактах не
 * экспортируется; расхождение с ним ловит тест (`rdResultParse.test.ts`).
 */
export const RD_ITEM_SNAKE_KEYS: Readonly<Record<string, string>> = {
  nameRaw: 'name_raw',
  vatRate: 'vat_rate',
  vatSum: 'vat_sum',
};

/** Поле позиции: camelCase-ключ, а если его нет (`null`/нет) — запасной snake_case, как в схеме. */
function itemField(raw: Record<string, unknown>, camel: string): unknown {
  const v = raw[camel];
  if (v !== undefined && v !== null) return v;
  const snake = RD_ITEM_SNAKE_KEYS[camel];
  return snake === undefined ? v : raw[snake];
}

/** Позиция ответа модели. Все значения — строки «как есть» (числа без форматирования). */
export interface RdDocItem {
  /** Номер позиции в ответе модели, с 0. */
  index: number;
  rowNo: string | null;
  name: string | null;
  qty: string | null;
  unit: string | null;
  price: string | null;
  sum: string | null;
  vatRate: string | null;
  vatSum: string | null;
}

export interface RdParsedDocument {
  docNumber: string | null;
  docDate: string | null;
  totalSum: string | null;
  vatSum: string | null;
  pricing: string | null;
  itemsCount: string | null;
  confidence: string | null;
  supplier: RdDocParty | null;
  /** `recipient` ответа модели — покупатель. */
  recipient: RdDocParty | null;
  consignee: RdDocParty | null;
  consigneeRaw: string | null;
  /** `null` — поля `items` нет или оно не список. */
  items: RdDocItem[] | null;
  warnings: string[];
}

function parseParty(v: unknown, label: string, warnings: string[]): RdDocParty | null {
  if (v === undefined || v === null) return null;
  if (!isRecord(v)) {
    warnings.push(`${label} пришёл не объектом — смотрите вкладку JSON.`);
    return null;
  }
  return { name: scalarText(v.name), inn: scalarText(v.inn), kpp: scalarText(v.kpp) };
}

/**
 * Ответ модели (`rd_or_extractions.result`, форма `UpdPdfParsed`) как есть — сервер хранит его
 * без преобразований схемы УПД (она лишь ворота): единица может быть `null`, числа — строками,
 * ключи позиции — snake_case, встречаются незнакомые поля. Разбор терпимый, значения не
 * правятся. `null`, если результат не объект (у неудачной попытки результата нет).
 */
export function parseDocumentResult(result: unknown): RdParsedDocument | null {
  if (!isRecord(result)) return null;
  const warnings: string[] = [];
  let items: RdDocItem[] | null = null;
  if (result.items !== undefined && result.items !== null) {
    if (!Array.isArray(result.items)) {
      warnings.push('Поле items пришло не списком — смотрите вкладку JSON.');
    } else {
      items = [];
      let skipped = 0;
      result.items.forEach((raw, index) => {
        if (!isRecord(raw)) {
          skipped += 1;
          return;
        }
        items!.push({
          index,
          rowNo: scalarText(itemField(raw, 'rowNo')),
          name: scalarText(itemField(raw, 'nameRaw')),
          qty: scalarText(itemField(raw, 'qty')),
          unit: scalarText(itemField(raw, 'unit')),
          price: scalarText(itemField(raw, 'price')),
          sum: scalarText(itemField(raw, 'sum')),
          vatRate: scalarText(itemField(raw, 'vatRate')),
          vatSum: scalarText(itemField(raw, 'vatSum')),
        });
      });
      if (skipped > 0) warnings.push(`Пропущено позиций, пришедших не объектом: ${skipped}.`);
    }
  }
  return {
    docNumber: scalarText(result.docNumber),
    docDate: scalarText(result.docDate),
    totalSum: scalarText(result.totalSum),
    vatSum: scalarText(result.vatSum),
    pricing: scalarText(result.pricing),
    itemsCount: scalarText(result.itemsCount),
    confidence: scalarText(result.confidence),
    supplier: parseParty(result.supplier, 'Поставщик (supplier)', warnings),
    recipient: parseParty(result.recipient, 'Покупатель (recipient)', warnings),
    consignee: parseParty(result.consignee, 'Грузополучатель (consignee)', warnings),
    consigneeRaw: scalarText(result.consigneeRaw),
    items,
    warnings,
  };
}

// ───────────────────────────── строки для сортировки ─────────────────────────────

/**
 * Строка, выбранная для «На сортировку» (форма `SortingSelectedRow` из контрактов).
 * Источник строк — позиции результата OpenRouter: наименование и единица.
 */
export interface RdSelectedRow {
  tableIndex: number;
  rowIndex: number;
  table: { name: string | null; pageIndex: number | null };
  columns: string[];
  row: string[];
}

/** Подписи колонок выбранных позиций в запросе на сортировку. */
export const RD_ITEM_COLUMNS = ['Наименование', 'Единица'] as const;

/**
 * Выбранные позиции документа → строки для сортировки: наименование и единица как вернула
 * модель, в порядке ответа. Номер таблицы всегда 0 (позиции — одна «таблица»), номер строки —
 * номер позиции в ответе (с 0), листа нет.
 */
export function itemsToSelectedRows(
  items: readonly RdDocItem[],
  pickedIndexes: readonly number[],
  attemptNo: number,
): RdSelectedRow[] {
  const picked = new Set(pickedIndexes);
  return items
    .filter((it) => picked.has(it.index))
    .map((it) => ({
      tableIndex: 0,
      rowIndex: it.index,
      table: { name: `Позиции документа, попытка ${attemptNo}`, pageIndex: null },
      columns: [...RD_ITEM_COLUMNS],
      row: [it.name ?? '', it.unit ?? ''],
    }));
}
