/**
 * Терпимый разбор ответов RD в браузере (план, п. 1.8).
 *
 * Сервер отдаёт результат и последний статус как есть (`resultRaw` строкой,
 * `lastStatus` без схемы): RD добавляет поля (`execution`, `pages.items`,
 * `files[]`, `ocr_text`), и жёсткая схема на нашей стороне ломала бы окно при
 * каждом таком расширении. Поэтому каждая часть разбирается своим `safeParse`
 * с `.passthrough()`: не разобралась часть — предупреждение у её вкладки,
 * остальное показываем. Элементы массивов разбираются по одному: одна
 * кривая таблица не прячет остальные.
 *
 * Значения не нормализуются: даты, суммы, ИНН — строки как напечатаны.
 */
import { z } from 'zod';
import type { RdRunDetail } from '@matcheck/contracts';

export const RD_SCHEMA_V2 = 'rdweb.document_extraction.v2';

const optStr = z.string().nullable().optional();
/** Число; число строкой («0») тоже принимаем — RD «значения не нормализует». */
const optNum = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : v),
  z.number().nullable().optional(),
);
const optBool = z.boolean().nullable().optional();

// ───────────────────────────── схемы частей ─────────────────────────────

const StageSchema = z.object({ name: optStr, sec: optNum, queue_wait_sec: optNum }).passthrough();
const ModelSchema = z.object({ stage: optStr, name: optStr, prompt_version: optStr }).passthrough();
export type RdStage = z.infer<typeof StageSchema>;
export type RdModel = z.infer<typeof ModelSchema>;
/** Этапы и модели разбираются поэлементно (см. `parseExecution`), поэтому шапка — отдельно. */
const ExecutionHeadSchema = z
  .object({
    queued_at: optStr,
    started_at: optStr,
    completed_at: optStr,
    total_sec: optNum,
    pool_wait_sec: optNum,
    queue_wait_sec: optNum,
    stages: z.unknown().optional(),
    models: z.unknown().optional(),
  })
  .passthrough();
export interface RdExecution {
  queued_at?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  total_sec?: number | null;
  pool_wait_sec?: number | null;
  queue_wait_sec?: number | null;
  stages?: RdStage[] | null;
  models?: RdModel[] | null;
  /**
   * Сколько этапов из `stages[]` разбор отбросил (не объект и т. п.). Их секунды неизвестны,
   * поэтому «служебные переходы RD» при `> 0` не считаются: иначе пропавший этап превратился
   * бы в «переходы».
   */
  stagesSkipped?: number;
}

const PageItemSchema = z
  .object({
    page_index: optNum,
    file_index: optNum,
    status: optStr,
    failure_code: optStr,
    ocr_status: optStr,
    image_downscaled: optBool,
    ocr_text_truncated: optBool,
    ocr_tokens: optNum,
    extract_prompt_tokens: optNum,
    extract_completion_tokens: optNum,
    attempts: optNum,
    ocr_text: optStr,
  })
  .passthrough();
export type RdPageItem = z.infer<typeof PageItemSchema>;

const PagesSchema = z
  .object({
    total: optNum,
    // failed и items разбираются отдельно: кривой элемент одного не прячет другое (см. parseRdResult)
    failed: z.unknown().optional(),
    items: z.unknown().optional(),
  })
  .passthrough();

const ResultFileSchema = z
  .object({
    file_index: optNum,
    file_name: optStr,
    content_sha256: optStr,
    page_count: optNum,
  })
  .passthrough();
export type RdResultFile = z.infer<typeof ResultFileSchema>;

const StatusFileSchema = z
  .object({
    file_index: optNum,
    file_name: optStr,
    mime_type: optStr,
    detected_mime_type: optStr,
    size_bytes: optNum,
    declared_sha256: optStr,
    content_sha256: optStr,
    page_count: optNum,
  })
  .passthrough();
export type RdStatusFile = z.infer<typeof StatusFileSchema>;

// Поля и таблицы лениво: значения приводятся к строке (`scalarText`), кривое — пропускается по одному.
const FieldSchema = z
  .object({ name: z.unknown(), content: z.unknown(), page_index: optNum })
  .passthrough();
const TableSchema = z
  .object({ name: z.unknown(), page_index: optNum, columns: z.unknown(), rows: z.unknown() })
  .passthrough();

const StatusErrorSchema = z.object({ code: optStr, message: optStr }).passthrough();
const ProgressSchema = z.object({ run_kind: optStr }).passthrough();

// ───────────────────────────── модели для UI ─────────────────────────────

export interface RdField {
  name: string | null;
  content: string | null;
  pageIndex: number | null;
}

export interface RdTable {
  /** Номер таблицы в `tables[]` результата (с 0) — по нему строки уходят на сортировку. */
  tableIndex: number;
  name: string | null;
  pageIndex: number | null;
  /** Шапка как пришла: пустая строка — пустой заголовок. */
  columns: string[];
  /** Подписи колонок для показа: пустая шапка — «(без шапки) №k». Длина = число колонок. */
  headers: string[];
  /** Строки, которые удалось разобрать (не-массив пропущен). */
  rows: string[][];
  /** Номер каждой строки `rows` в исходном `rows[]` результата — по нему строки уходят на сортировку. */
  rowIndexes: number[];
  /** Что в таблице пришло не так (для предупреждения у вкладки); пусто — всё разобрано. */
  issues: string[];
}

/** Строка таблицы, выбранная для сортировки (раздел 2 плана; панель — блок Б5). */
export interface RdSelectedRow {
  tableIndex: number;
  rowIndex: number;
  table: { name: string | null; pageIndex: number | null };
  columns: string[];
  row: string[];
}

export interface RdPagesInfo {
  total: number | null;
  /** Индексы листов без ответа модели (с 0). `null` — RD не прислал. */
  failed: number[] | null;
  /** `null` — блока `pages.items` нет (RD его не прислал). */
  items: RdPageItem[] | null;
}

export interface RdParsedResult {
  /** `resultRaw` с отступами, если это JSON; иначе как пришло. */
  pretty: string;
  jsonOk: boolean;
  schemaVersion: string | null;
  /** Только v2 разбирается по вкладкам; остальное — вкладка JSON с предупреждением. */
  isV2: boolean;
  requestId: string | null;
  documentType: string | null;
  contentSha256: string | null;
  title: string | null;
  fields: RdField[] | null;
  tables: RdTable[] | null;
  execution: RdExecution | null;
  pages: RdPagesInfo | null;
  files: RdResultFile[] | null;
  warnings: { service: string[]; document: string[]; tables: string[] };
}

export interface RdParsedStatus {
  state: string | null;
  documentType: string | null;
  terminal: boolean | null;
  runKind: string | null;
  waitingReason: string | null;
  deadlineAt: string | null;
  pollAfterSec: number | null;
  error: { code: string | null; message: string | null } | null;
  file: RdStatusFile | null;
  files: RdStatusFile[];
  execution: RdExecution | null;
  warnings: string[];
}

// ───────────────────────────── вспомогательное ─────────────────────────────

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Ячейка таблицы → строка. Пусто (`null`) — пустая строка, не «null». */
export function cellValue(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(v);
}

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** Значение поля → строка для показа; `null` — значения нет. */
function scalarText(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return cellValue(v);
}

/** Номер листа/таблицы: число или число строкой; иначе нет значения. */
function indexOrNull(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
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

function parseExecution(raw: unknown, warnings: string[]): RdExecution | null {
  if (raw === undefined || raw === null) return null;
  const head = ExecutionHeadSchema.safeParse(raw);
  if (!head.success) {
    warnings.push('Блок «Выполнение» (execution) не разобран — смотрите вкладку JSON.');
    return null;
  }
  const { stages: rawStages, models: rawModels, ...rest } = head.data;
  const out: RdExecution = { ...rest };
  if (rawStages !== undefined && rawStages !== null) {
    const stages = parseEach(rawStages, StageSchema);
    if (!stages) {
      warnings.push('Этапы выполнения (execution.stages) пришли не списком.');
    } else {
      out.stages = stages.ok.map(({ value }) => value);
      if (stages.bad > 0) {
        out.stagesSkipped = stages.bad;
        warnings.push(`Не разобрано этапов в execution.stages: ${stages.bad} — они есть в JSON.`);
      }
    }
  }
  if (rawModels !== undefined && rawModels !== null) {
    const models = parseEach(rawModels, ModelSchema);
    if (!models) {
      warnings.push('Модели выполнения (execution.models) пришли не списком.');
    } else {
      out.models = models.ok.map(({ value }) => value);
      if (models.bad > 0) {
        warnings.push(`Не разобрано моделей в execution.models: ${models.bad} — они есть в JSON.`);
      }
    }
  }
  return out;
}

/**
 * Таблица: колонки по индексу, число = max(шапка, самая длинная строка).
 * Строка, пришедшая не массивом, пропускается (с пометкой в `issues`), остальные
 * остаются на своих исходных номерах (`rowIndexes`).
 */
export function buildRdTable(
  raw: { name?: unknown; page_index?: unknown; columns?: unknown; rows?: unknown },
  tableIndex: number,
): RdTable {
  const issues: string[] = [];
  const label = `Таблица ${tableIndex + 1}`;

  let columns: string[] = [];
  if (Array.isArray(raw.columns)) {
    columns = raw.columns.map(cellValue);
  } else if (raw.columns !== undefined && raw.columns !== null) {
    issues.push(`${label}: шапка пришла не списком.`);
  }

  const rows: string[][] = [];
  const rowIndexes: number[] = [];
  if (Array.isArray(raw.rows)) {
    let skipped = 0;
    raw.rows.forEach((row, rowIndex) => {
      if (Array.isArray(row)) {
        rows.push(row.map(cellValue));
        rowIndexes.push(rowIndex);
      } else {
        skipped += 1;
      }
    });
    if (skipped > 0) issues.push(`${label}: пропущено строк, пришедших не списком: ${skipped}.`);
  } else if (raw.rows !== undefined && raw.rows !== null) {
    issues.push(`${label}: строки пришли не списком.`);
  }

  const colCount = Math.max(columns.length, ...rows.map((r) => r.length), 0);
  const headers = Array.from({ length: colCount }, (_, k) => {
    const title = columns[k] ?? '';
    return title.trim() === '' ? `(без шапки) №${k + 1}` : title;
  });
  return {
    tableIndex,
    name: scalarText(raw.name),
    pageIndex: indexOrNull(raw.page_index),
    columns,
    headers,
    rows,
    rowIndexes,
    issues,
  };
}

// ───────────────────────────── разбор результата ─────────────────────────────

export function parseRdResult(resultRaw: string): RdParsedResult {
  const out: RdParsedResult = {
    pretty: resultRaw,
    jsonOk: false,
    schemaVersion: null,
    isV2: false,
    requestId: null,
    documentType: null,
    contentSha256: null,
    title: null,
    fields: null,
    tables: null,
    execution: null,
    pages: null,
    files: null,
    warnings: { service: [], document: [], tables: [] },
  };

  let root: unknown;
  try {
    root = JSON.parse(resultRaw);
  } catch {
    return out;
  }
  out.jsonOk = true;
  out.pretty = JSON.stringify(root, null, 2);
  if (!isRecord(root)) return out;

  out.schemaVersion = strOrNull(root.schema_version);
  out.isV2 = out.schemaVersion === RD_SCHEMA_V2;
  out.requestId = strOrNull(root.request_id);
  out.documentType = strOrNull(root.document_type);
  out.contentSha256 = strOrNull(root.content_sha256);
  // Не v2 — разбор по вкладкам не делаем: поля другой версии нам не известны.
  if (!out.isV2) return out;

  const w = out.warnings;

  // Документ
  out.title = strOrNull(root.title);
  if (root.fields === undefined || root.fields === null) {
    out.fields = [];
  } else {
    const fields = parseEach(root.fields, FieldSchema);
    if (!fields) {
      w.document.push('Поле fields пришло не списком — смотрите вкладку JSON.');
    } else {
      out.fields = fields.ok.map(({ value }) => ({
        name: scalarText(value.name),
        content: scalarText(value.content),
        pageIndex: value.page_index ?? null,
      }));
      if (fields.bad > 0) {
        w.document.push(`Не разобрано полей: ${fields.bad} — они есть на вкладке JSON.`);
      }
    }
  }

  // Таблицы
  if (root.tables === undefined || root.tables === null) {
    out.tables = [];
  } else {
    const tables = parseEach(root.tables, TableSchema);
    if (!tables) {
      w.tables.push('Поле tables пришло не списком — смотрите вкладку JSON.');
    } else {
      out.tables = tables.ok.map(({ value, index }) => buildRdTable(value, index));
      for (const t of out.tables) w.tables.push(...t.issues);
      if (tables.bad > 0) {
        w.tables.push(`Не разобрано таблиц: ${tables.bad} — они есть на вкладке JSON.`);
      }
    }
  }

  // Служебное: execution, pages, files
  out.execution = parseExecution(root.execution, w.service);

  if (root.pages !== undefined && root.pages !== null) {
    const pages = PagesSchema.safeParse(root.pages);
    if (!pages.success) {
      w.service.push('Блок «Листы» (pages) не разобран — смотрите вкладку JSON.');
    } else {
      let items: RdPageItem[] | null = null;
      if (pages.data.items !== undefined && pages.data.items !== null) {
        const parsed = parseEach(pages.data.items, PageItemSchema);
        if (!parsed) {
          w.service.push('Список листов (pages.items) пришёл не списком.');
        } else {
          items = parsed.ok.map(({ value }) => value);
          if (parsed.bad > 0) {
            w.service.push(`Не разобрано листов в pages.items: ${parsed.bad}.`);
          }
        }
      }
      // pages.failed — отдельно от items: лишний элемент не числом не прячет «Листы».
      let failed: number[] | null = null;
      if (pages.data.failed !== undefined && pages.data.failed !== null) {
        if (Array.isArray(pages.data.failed)) {
          const nums = pages.data.failed.map(indexOrNull);
          failed = nums.filter((n): n is number => n !== null);
          const bad = nums.length - failed.length;
          if (bad > 0) w.service.push(`В pages.failed пропущено значений не числом: ${bad}.`);
        } else {
          w.service.push('Список pages.failed пришёл не списком.');
        }
      }
      out.pages = { total: pages.data.total ?? null, failed, items };
    }
  }

  if (root.files !== undefined && root.files !== null) {
    const files = parseEach(root.files, ResultFileSchema);
    if (!files) {
      w.service.push('Список файлов (files) не разобран.');
    } else {
      out.files = files.ok.map(({ value }) => value);
      if (files.bad > 0) w.service.push(`Не разобрано файлов в files: ${files.bad}.`);
    }
  }

  return out;
}

// ───────────────────────────── разбор статуса ─────────────────────────────

export function parseRdStatus(lastStatus: unknown): RdParsedStatus {
  const out: RdParsedStatus = {
    state: null,
    documentType: null,
    terminal: null,
    runKind: null,
    waitingReason: null,
    deadlineAt: null,
    pollAfterSec: null,
    error: null,
    file: null,
    files: [],
    execution: null,
    warnings: [],
  };
  if (!isRecord(lastStatus)) return out;

  out.state = strOrNull(lastStatus.state);
  out.documentType = strOrNull(lastStatus.document_type);
  out.terminal = typeof lastStatus.terminal === 'boolean' ? lastStatus.terminal : null;
  out.waitingReason = strOrNull(lastStatus.waiting_reason);
  out.deadlineAt = strOrNull(lastStatus.deadline_at);
  out.pollAfterSec =
    typeof lastStatus.poll_after_sec === 'number' ? lastStatus.poll_after_sec : null;

  if (lastStatus.progress !== undefined && lastStatus.progress !== null) {
    const p = ProgressSchema.safeParse(lastStatus.progress);
    if (p.success) out.runKind = p.data.run_kind ?? null;
    else out.warnings.push('Блок progress не разобран.');
  }

  if (lastStatus.error !== undefined && lastStatus.error !== null) {
    const e = StatusErrorSchema.safeParse(lastStatus.error);
    if (e.success) {
      out.error = { code: e.data.code ?? null, message: e.data.message ?? null };
    } else {
      out.warnings.push('Блок error не разобран.');
    }
  }

  if (lastStatus.file !== undefined && lastStatus.file !== null) {
    const f = StatusFileSchema.safeParse(lastStatus.file);
    if (f.success) out.file = f.data;
    else out.warnings.push('Блок file не разобран.');
  }

  if (lastStatus.files !== undefined && lastStatus.files !== null) {
    const files = parseEach(lastStatus.files, StatusFileSchema);
    if (!files) {
      out.warnings.push('Список files не разобран.');
    } else {
      out.files = files.ok.map(({ value }) => value);
      if (files.bad > 0) out.warnings.push(`Не разобрано файлов в files: ${files.bad}.`);
    }
  }

  out.execution = parseExecution(lastStatus.execution, out.warnings);
  return out;
}

// ───────────────────────────── файлы заявки ─────────────────────────────

export type RdShaMatch = 'match' | 'mismatch' | 'unknown';

export interface RdFileRow {
  fileIndex: number;
  /** Наше имя файла; нет — имя от RD. */
  name: string | null;
  ourMime: string | null;
  /** `detected_mime_type` — какой тип увидел RD. */
  rdMime: string | null;
  pageCount: number | null;
  ourSha256: string | null;
  rdSha256: string | null;
  /** `unknown` — RD sha256 не сообщил (это не «не совпадает»). */
  match: RdShaMatch;
}

/**
 * Строка на файл по `file_index`: наш состав (`run.files`) и то, что RD вернул
 * в статусе (`files[]` / `file`) и в результате (`files[]`; у одного файла —
 * верхний `content_sha256`).
 */
export function buildRdFileRows(
  run: Pick<RdRunDetail, 'files'>,
  status: RdParsedStatus,
  result: RdParsedResult | null,
): RdFileRow[] {
  const statusFiles = new Map<number, RdStatusFile>();
  if (status.files.length > 0) {
    status.files.forEach((f, pos) => statusFiles.set(f.file_index ?? pos, f));
  } else if (status.file) {
    statusFiles.set(status.file.file_index ?? 0, status.file);
  }
  const resultFiles = new Map<number, RdResultFile>();
  (result?.files ?? []).forEach((f, pos) => resultFiles.set(f.file_index ?? pos, f));
  const ours = new Map(run.files.map((f) => [f.fileIndex, f]));

  const indexes = [...new Set([...ours.keys(), ...statusFiles.keys(), ...resultFiles.keys()])].sort(
    (a, b) => a - b,
  );
  // Один файл: верхний content_sha256 результата и pages.total относятся к нему.
  const single = indexes.length === 1;

  return indexes.map((fileIndex) => {
    const our = ours.get(fileIndex);
    const st = statusFiles.get(fileIndex);
    const res = resultFiles.get(fileIndex);
    const rdSha256 =
      res?.content_sha256 ??
      st?.content_sha256 ??
      (single ? (result?.contentSha256 ?? null) : null) ??
      null;
    const ourSha256 = our?.sha256 ?? null;
    let match: RdShaMatch = 'unknown';
    if (rdSha256 && ourSha256) {
      match = rdSha256.toLowerCase() === ourSha256.toLowerCase() ? 'match' : 'mismatch';
    }
    return {
      fileIndex,
      name: our?.name ?? res?.file_name ?? st?.file_name ?? null,
      ourMime: our?.mime ?? st?.mime_type ?? null,
      rdMime: st?.detected_mime_type ?? null,
      pageCount:
        res?.page_count ?? st?.page_count ?? (single ? (result?.pages?.total ?? null) : null),
      ourSha256,
      rdSha256,
      match,
    };
  });
}

/**
 * «Служебные переходы RD» = `total − pool − Σ этапов`. Считается, только когда
 * известны все слагаемые: недостающее не подменяем нулём.
 */
export function rdServiceTransitionsSec(execution: RdExecution): number | null {
  const stages = execution.stages;
  if (typeof execution.total_sec !== 'number' || typeof execution.pool_wait_sec !== 'number') {
    return null;
  }
  if (!stages || stages.length === 0 || stages.some((s) => typeof s.sec !== 'number')) return null;
  // Отброшенный разбором этап — неизвестные секунды: считать без него значило бы записать их в «переходы».
  if ((execution.stagesSkipped ?? 0) > 0) return null;
  const sum = stages.reduce((acc, s) => acc + (s.sec as number), 0);
  // Округляем до десятых: секунды RD — с одним знаком, хвост float-арифметики не нужен.
  return Math.round((execution.total_sec - execution.pool_wait_sec - sum) * 10) / 10;
}
