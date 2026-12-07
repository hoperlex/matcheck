/**
 * Логика замера сортировки (`sorting-bench.ts`) без БД и без сети: выборка
 * вразбивку, согласие моделей, xlsx для разметки владельцем, чтение разметки,
 * метрики (план `temp/material-groups/plan.md`, ред. 7, раздел 5).
 *
 * Эталона нет (в номенклатуре нет привязки), поэтому:
 *  1. все конфигурации и базовая линия раскладывают одни и те же строки;
 *  2. где все сошлись — ответ принимается; 30 таких строк владелец проверяет
 *     выборочно (больше двух ошибок — проверяет все согласные);
 *  3. где разошлись — строку размечает владелец в xlsx (колонка «Верно»);
 *  4. проверенные ответы — эталон для метрик.
 */
import ExcelJS from 'exceljs';
import {
  CLASSIFICATION_NONE_KEY,
  type Classification,
  type ClassificationItem,
} from '@matcheck/contracts';
import type { SortDirectory } from '../src/domain/sorting/directory.js';

// ───────────────────────────── выборка ─────────────────────────────

/** Строка-кандидат из БД. `h` — детерминированный «случайный» порядок (md5 от id и соли). */
export interface BenchCandidate {
  rowKey: string;
  sourceDocumentId: string;
  /** Тип документа (`source_documents.kind`). */
  kind: string;
  /** Поставщик: id справочника, иначе ИНН из документа, иначе `unknown`. */
  supplierKey: string;
  name: string;
  unit: string | null;
  h: string;
}

export type BenchRow = Omit<BenchCandidate, 'h'>;

/**
 * Выборка вразбивку: не больше `perSupplier` строк от одного поставщика и не
 * больше `perDocument` из одного документа; типы документов — пропорционально
 * доле, но не меньше `minPerKind` (если столько есть). Дубли наименований
 * (без регистра и лишних пробелов) отбрасываются. Порядок и состав определяются
 * `h` — повторный запуск с той же солью даёт ту же выборку.
 */
export function stratifiedSample(
  candidates: readonly BenchCandidate[],
  opts: { size: number; perSupplier: number; perDocument: number; minPerKind: number },
): BenchRow[] {
  const ordered = [...candidates].sort((a, b) => (a.h < b.h ? -1 : a.h > b.h ? 1 : 0));
  const seenNames = new Set<string>();
  const perSupplier = new Map<string, number>();
  const perDocument = new Map<string, number>();
  const eligible: BenchCandidate[] = [];
  for (const c of ordered) {
    const name = c.name.trim().replace(/\s+/g, ' ').toLowerCase();
    if (!name || seenNames.has(name)) continue;
    if ((perSupplier.get(c.supplierKey) ?? 0) >= opts.perSupplier) continue;
    if ((perDocument.get(c.sourceDocumentId) ?? 0) >= opts.perDocument) continue;
    seenNames.add(name);
    perSupplier.set(c.supplierKey, (perSupplier.get(c.supplierKey) ?? 0) + 1);
    perDocument.set(c.sourceDocumentId, (perDocument.get(c.sourceDocumentId) ?? 0) + 1);
    eligible.push(c);
  }

  const byKind = new Map<string, BenchCandidate[]>();
  for (const c of eligible) {
    const list = byKind.get(c.kind) ?? [];
    list.push(c);
    byKind.set(c.kind, list);
  }
  const size = Math.min(opts.size, eligible.length);
  const quota = new Map<string, number>();
  for (const [kind, list] of byKind) {
    const proportional = Math.round((size * list.length) / eligible.length);
    quota.set(kind, Math.min(list.length, Math.max(proportional, opts.minPerKind)));
  }
  // Минимумы могли перебрать размер — урезаем самые крупные типы.
  let total = [...quota.values()].reduce((s, q) => s + q, 0);
  while (total > size) {
    const [kind] = [...quota.entries()].sort((a, b) => b[1] - a[1])[0]!;
    quota.set(kind, quota.get(kind)! - 1);
    total -= 1;
  }
  const picked = new Set<BenchCandidate>();
  for (const [kind, list] of byKind) list.slice(0, quota.get(kind)).forEach((c) => picked.add(c));
  // Округление могло недобрать — добиваем по порядку `h`.
  for (const c of eligible) {
    if (picked.size >= size) break;
    picked.add(c);
  }
  return eligible.filter((c) => picked.has(c)).map(({ h: _h, ...row }) => row);
}

// ───────────────────────────── конфигурации ─────────────────────────────

export interface BenchConfig {
  decisionModel: string;
  /** null — базовая линия: весь список вариантов в каждом вопросе. */
  embeddingModel: string | null;
  k: number;
}

export function configId(c: BenchConfig): string {
  return c.embeddingModel === null
    ? `${c.decisionModel} | весь список`
    : `${c.decisionModel} | ${c.embeddingModel} | K=${c.k}`;
}

/** Имя каталога прогона: только безопасные для файловой системы символы. */
export function configSlug(c: BenchConfig): string {
  return configId(c)
    .replace(/[^a-zA-Z0-9.=-]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** Кандидаты плана (раздел 5) × эмбеддинги + базовая линия на каждую модель решений. */
export function benchConfigs(args: {
  decisionModels: readonly string[];
  embeddingModels: readonly string[];
  k: number;
  baseline: boolean;
}): BenchConfig[] {
  const out: BenchConfig[] = [];
  for (const decisionModel of args.decisionModels) {
    for (const embeddingModel of args.embeddingModels) {
      out.push({ decisionModel, embeddingModel, k: args.k });
    }
    if (args.baseline) out.push({ decisionModel, embeddingModel: null, k: 0 });
  }
  return out;
}

// ───────────────────────────── ответы и согласие ─────────────────────────────

/** Выбор модели по строке: код варианта (и при низкой уверенности), «нет подходящего» или null (отказ, ошибка). */
export function choiceOf(item: ClassificationItem): string | null {
  if (item.subgroup) return item.subgroup.code;
  if (item.reason === 'none') return CLASSIFICATION_NONE_KEY;
  return null;
}

export interface RunResult {
  config: BenchConfig;
  repeat: number;
  classification: Classification;
}

export interface ConsensusRow {
  row: BenchRow;
  /** configId → выбор в первом повторе. */
  choices: Record<string, string | null>;
  /** Все конфигурации дали один и тот же не-null выбор. */
  agreed: string | null;
  /** Отмечена для выборочной проверки владельцем. */
  spotCheck: boolean;
}

/** Согласие по первому повтору каждой конфигурации; `spotCheckCount` согласных строк — для выборочной проверки. */
export function buildConsensus(
  rows: readonly BenchRow[],
  runs: readonly RunResult[],
  spotCheckCount: number,
): ConsensusRow[] {
  const firsts = runs.filter((r) => r.repeat === 1);
  const byConfig = new Map(
    firsts.map((r) => [
      configId(r.config),
      new Map(r.classification.items.map((i) => [i.rowKey, choiceOf(i)])),
    ]),
  );
  const out: ConsensusRow[] = rows.map((row) => {
    const choices: Record<string, string | null> = {};
    for (const [id, map] of byConfig) choices[id] = map.get(row.rowKey) ?? null;
    const values = Object.values(choices);
    const agreed =
      values.length > 0 && values.every((v) => v !== null && v === values[0]) ? values[0]! : null;
    return { row, choices, agreed, spotCheck: false };
  });
  // Выборочная проверка — равномерно по согласным строкам (порядок выборки уже случайный).
  const agreedRows = out.filter((c) => c.agreed !== null);
  const step = agreedRows.length / Math.max(1, Math.min(spotCheckCount, agreedRows.length));
  for (let i = 0; i < Math.min(spotCheckCount, agreedRows.length); i++) {
    agreedRows[Math.floor(i * step)]!.spotCheck = true;
  }
  return out;
}

// ───────────────────────────── xlsx ─────────────────────────────

const SHEET_OPTIONS = 'Варианты';
const SHEET_DISAGREED = 'Расхождения';
const SHEET_AGREED = 'Согласные';
const NONE_LABEL = `${CLASSIFICATION_NONE_KEY} — нет подходящего`;

export function optionLabel(code: string, directory: SortDirectory): string {
  if (code === CLASSIFICATION_NONE_KEY) return NONE_LABEL;
  const o = directory.byCode.get(code);
  return o ? `${code} — ${o.text}` : code;
}

/** Код из ячейки «Верно»: всё до « — » (или вся ячейка, если владелец вписал код руками). */
export function parseLabel(value: unknown): string | null {
  const text =
    typeof value === 'string'
      ? value
      : value && typeof value === 'object' && 'richText' in value
        ? (value as { richText: { text: string }[] }).richText.map((r) => r.text).join('')
        : value == null
          ? ''
          : String(value);
  const code = text.split(' — ')[0]!.trim();
  return code || null;
}

function shortChoice(item: ClassificationItem | undefined, directory: SortDirectory): string {
  if (!item) return '';
  const code = choiceOf(item);
  if (code === null) return `— (${item.reason ?? item.status})`;
  const conf = item.confidence === null ? '' : ` (${item.confidence.toFixed(2)})`;
  return `${optionLabel(code, directory)}${conf}`;
}

/** xlsx для владельца: расхождения — разметить; согласные — с отметкой 30 для проверки; список вариантов. */
export async function writeLabelingWorkbook(args: {
  path: string;
  directory: SortDirectory;
  consensus: readonly ConsensusRow[];
  runs: readonly RunResult[];
}): Promise<void> {
  const { directory } = args;
  const wb = new ExcelJS.Workbook();
  const optionsSheet = wb.addWorksheet(SHEET_OPTIONS);
  optionsSheet.columns = [{ header: 'Вариант (код — КАТЕГОРИЯ / ПОДКАТЕГОРИЯ)', width: 90 }];
  for (const o of directory.options) optionsSheet.addRow([optionLabel(o.code, directory)]);
  optionsSheet.addRow([NONE_LABEL]);
  const listFormula = `'${SHEET_OPTIONS}'!$A$2:$A$${directory.options.length + 2}`;

  const firsts = args.runs.filter((r) => r.repeat === 1);
  const itemsByConfig = new Map(
    firsts.map((r) => [
      configId(r.config),
      new Map(r.classification.items.map((i) => [i.rowKey, i])),
    ]),
  );
  const configIds = [...itemsByConfig.keys()];

  const disagreed = wb.addWorksheet(SHEET_DISAGREED);
  disagreed.columns = [
    { header: 'rowKey', width: 14 },
    { header: 'Тип документа', width: 14 },
    { header: 'Наименование', width: 60 },
    { header: 'Ед.', width: 8 },
    ...configIds.map((id) => ({ header: id, width: 40 })),
    { header: 'Верно', width: 60 },
    { header: 'Комментарий', width: 30 },
  ];
  const labelColD = 5 + configIds.length;
  for (const c of args.consensus.filter((x) => x.agreed === null)) {
    const row = disagreed.addRow([
      c.row.rowKey,
      c.row.kind,
      c.row.name,
      c.row.unit ?? '',
      ...configIds.map((id) => shortChoice(itemsByConfig.get(id)!.get(c.row.rowKey), directory)),
      '',
      '',
    ]);
    row.getCell(labelColD).dataValidation = {
      type: 'list',
      allowBlank: true,
      formulae: [listFormula],
    };
  }

  const agreed = wb.addWorksheet(SHEET_AGREED);
  agreed.columns = [
    { header: 'rowKey', width: 14 },
    { header: 'Тип документа', width: 14 },
    { header: 'Наименование', width: 60 },
    { header: 'Ед.', width: 8 },
    { header: 'Проверить', width: 10 },
    { header: 'Верно (заполнено согласным ответом — исправьте, если неверно)', width: 70 },
    { header: 'Комментарий', width: 30 },
  ];
  for (const c of args.consensus.filter((x) => x.agreed !== null)) {
    const row = agreed.addRow([
      c.row.rowKey,
      c.row.kind,
      c.row.name,
      c.row.unit ?? '',
      c.spotCheck ? 'да' : '',
      optionLabel(c.agreed!, directory),
      '',
    ]);
    row.getCell(6).dataValidation = { type: 'list', allowBlank: true, formulae: [listFormula] };
    if (c.spotCheck) {
      row.eachCell((cell) => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } };
      });
    }
  }
  for (const ws of [disagreed, agreed]) {
    ws.getRow(1).font = { bold: true };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
  }
  await wb.xlsx.writeFile(args.path);
}

export interface Labels {
  /** rowKey → код или «нет подходящего». Строки без разметки отсутствуют. */
  byRow: Map<string, string>;
  /** Ошибки выборочной проверки: отмеченные согласные строки, где «Верно» ≠ согласный ответ. */
  spotCheckErrors: string[];
  spotChecked: number;
  /** Коды в «Верно», которых нет среди вариантов. */
  unknownCodes: string[];
}

/** Разметка владельца из xlsx (тот же файл, что выдал `writeLabelingWorkbook`, после правки). */
export async function readLabels(args: {
  path: string;
  directory: SortDirectory;
  consensus: readonly ConsensusRow[];
}): Promise<Labels> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(args.path);
  const known = (code: string) =>
    code === CLASSIFICATION_NONE_KEY || args.directory.byCode.has(code);
  const agreedBy = new Map(args.consensus.map((c) => [c.row.rowKey, c]));
  const labels: Labels = {
    byRow: new Map(),
    spotCheckErrors: [],
    spotChecked: 0,
    unknownCodes: [],
  };

  const read = (sheetName: string, labelCol: (ws: ExcelJS.Worksheet) => number) => {
    const ws = wb.getWorksheet(sheetName);
    if (!ws) throw new Error(`В файле разметки нет листа «${sheetName}»`);
    const col = labelCol(ws);
    ws.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const rowKey = parseLabel(row.getCell(1).value);
      const code = parseLabel(row.getCell(col).value);
      if (!rowKey || !code) return;
      if (!known(code)) {
        labels.unknownCodes.push(`${sheetName}!${rowNumber}: ${code}`);
        return;
      }
      labels.byRow.set(rowKey, code);
    });
  };
  read(SHEET_DISAGREED, (ws) => {
    const header = ws.getRow(1);
    for (let c = 1; c <= ws.columnCount; c++) {
      if (parseLabel(header.getCell(c).value) === 'Верно') return c;
    }
    throw new Error(`На листе «${SHEET_DISAGREED}» нет колонки «Верно»`);
  });
  read(SHEET_AGREED, () => 6);

  for (const c of args.consensus) {
    if (!c.spotCheck) continue;
    labels.spotChecked += 1;
    const label = labels.byRow.get(c.row.rowKey);
    if (label !== undefined && label !== agreedBy.get(c.row.rowKey)!.agreed) {
      labels.spotCheckErrors.push(c.row.rowKey);
    }
  }
  return labels;
}

// ───────────────────────────── метрики ─────────────────────────────

const THRESHOLDS = [0.5, 0.6, 0.7, 0.8, 0.9] as const;
const SHORTLIST_KS = [3, 5, 8, 12, 16, 20] as const;
/** Строк в месяц на бою (план, раздел 3.3) — для пересчёта цены. */
export const MONTHLY_ROWS = 13_956;

function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

const share = (num: number, den: number): number | null =>
  den === 0 ? null : Math.round((num / den) * 10_000) / 10_000;

export interface ConfigMetrics {
  config: string;
  repeats: number;
  labeled: number;
  /** Точность по подкатегории (выбор = эталон, включая «нет подходящего»). */
  accuracySubgroup: number | null;
  accuracyGroup: number | null;
  noneRate: number | null;
  /** Отказы и ошибки — строки без выбора. */
  noAnswerRate: number | null;
  /** Порог → доля строк с выбором не ниже порога и точность среди них. */
  byThreshold: { threshold: number; coverage: number | null; precision: number | null }[];
  /** K → доля строк, у которых эталонный вариант попал в шорт-лист (без строк с эталоном «нет подходящего»). */
  shortlistHit: { k: number; hit: number | null }[];
  /** Доля строк с одинаковым выбором во всех повторах. */
  repeatability: number | null;
  decisionsLatencyMs: { p50: number | null; p90: number | null };
  inputTokensPerRun: number;
  costUsdPerRun: number;
  costUsdPerMonth: number | null;
}

export function computeMetrics(args: {
  runs: readonly RunResult[];
  labels: ReadonlyMap<string, string>;
  directory: SortDirectory;
}): ConfigMetrics[] {
  const groups = new Map<string, RunResult[]>();
  for (const r of args.runs) {
    const id = configId(r.config);
    groups.set(id, [...(groups.get(id) ?? []), r]);
  }
  const groupOf = (code: string | null): string | null =>
    code === null
      ? null
      : code === CLASSIFICATION_NONE_KEY
        ? CLASSIFICATION_NONE_KEY
        : (args.directory.byCode.get(code)?.group.code ?? null);

  const out: ConfigMetrics[] = [];
  for (const [id, runs] of groups) {
    const sorted = [...runs].sort((a, b) => a.repeat - b.repeat);
    const first = sorted[0]!.classification;
    const labeledItems = first.items.filter((i) => args.labels.has(i.rowKey));
    const n = labeledItems.length;
    const label = (i: ClassificationItem) => args.labels.get(i.rowKey)!;

    const correct = labeledItems.filter((i) => choiceOf(i) === label(i)).length;
    const correctGroup = labeledItems.filter((i) => {
      const g = groupOf(choiceOf(i));
      return g !== null && g === groupOf(label(i));
    }).length;

    const byThreshold = THRESHOLDS.map((t) => {
      const covered = labeledItems.filter(
        (i) => i.subgroup !== null && i.confidence !== null && i.confidence >= t,
      );
      return {
        threshold: t,
        coverage: share(covered.length, n),
        precision: share(covered.filter((i) => choiceOf(i) === label(i)).length, covered.length),
      };
    });

    const shortlists = new Map((first.debug?.shortlists ?? []).map((s) => [s.rowKey, s.options]));
    const hitBase = labeledItems.filter(
      (i) => label(i) !== CLASSIFICATION_NONE_KEY && shortlists.has(i.rowKey),
    );
    // Глубина записанных шорт-листов (`debugShortlistDepth`): для K глубже неё попадание неизвестно.
    const depth = Math.min(...[...shortlists.values()].map((o) => o.length));
    const shortlistHit =
      first.classifier.embeddingModel === null
        ? []
        : SHORTLIST_KS.map((k) => ({
            k,
            hit:
              k > depth
                ? null
                : share(
                    hitBase.filter((i) =>
                      shortlists
                        .get(i.rowKey)!
                        .slice(0, k)
                        .some((o) => o.code === label(i)),
                    ).length,
                    hitBase.length,
                  ),
          }));

    let repeatability: number | null = null;
    if (sorted.length > 1) {
      const maps = sorted.map(
        (r) => new Map(r.classification.items.map((i) => [i.rowKey, choiceOf(i)])),
      );
      const keys = first.items.map((i) => i.rowKey);
      const stable = keys.filter((k) => maps.every((m) => m.get(k) === maps[0]!.get(k))).length;
      repeatability = share(stable, keys.length);
    }

    const latencies = sorted.flatMap((r) =>
      (r.classification.debug?.calls ?? [])
        .filter((c) => c.kind === 'decisions' && c.error === null)
        .map((c) => c.durationMs),
    );
    const tokens = sorted.map((r) => r.classification.usage.inputTokens);
    const costs = sorted.map((r) => r.classification.usage.costUsd);
    const avg = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);
    const rowsPerRun = first.items.length;
    const costPerRun = avg(costs);

    out.push({
      config: id,
      repeats: sorted.length,
      labeled: n,
      accuracySubgroup: share(correct, n),
      accuracyGroup: share(correctGroup, n),
      noneRate: share(
        labeledItems.filter((i) => choiceOf(i) === CLASSIFICATION_NONE_KEY).length,
        n,
      ),
      noAnswerRate: share(labeledItems.filter((i) => choiceOf(i) === null).length, n),
      byThreshold,
      shortlistHit,
      repeatability,
      decisionsLatencyMs: { p50: percentile(latencies, 50), p90: percentile(latencies, 90) },
      inputTokensPerRun: Math.round(avg(tokens)),
      costUsdPerRun: Math.round(costPerRun * 1e6) / 1e6,
      costUsdPerMonth:
        rowsPerRun === 0 ? null : Math.round((costPerRun / rowsPerRun) * MONTHLY_ROWS * 100) / 100,
    });
  }
  return out;
}

const pct = (x: number | null) => (x === null ? '—' : `${(x * 100).toFixed(1)} %`);

/** Таблица метрик в Markdown — для отчёта владельцу (Э2). */
export function metricsMarkdown(metrics: readonly ConfigMetrics[], labels: Labels): string {
  const lines: string[] = [];
  lines.push(
    `Размечено строк: ${labels.byRow.size}. Выборочная проверка согласных: ${labels.spotChecked} строк, ` +
      `ошибок ${labels.spotCheckErrors.length}` +
      (labels.spotCheckErrors.length > 2
        ? ' — больше двух: владелец проверяет ВСЕ согласные строки (план, раздел 5).'
        : '.'),
  );
  if (labels.unknownCodes.length) {
    lines.push(`Незнакомые коды в «Верно» (не учтены): ${labels.unknownCodes.join('; ')}`);
  }
  lines.push('');
  lines.push(
    '| Конфигурация | Подкатегория | Категория | «Нет подходящего» | Без ответа | Повторяемость | Задержка p50/p90, мс | Токенов на прогон | $ на прогон | $ в месяц |',
  );
  lines.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const m of metrics) {
    lines.push(
      `| ${m.config} | ${pct(m.accuracySubgroup)} | ${pct(m.accuracyGroup)} | ${pct(m.noneRate)} | ` +
        `${pct(m.noAnswerRate)} | ${pct(m.repeatability)} | ${m.decisionsLatencyMs.p50 ?? '—'} / ` +
        `${m.decisionsLatencyMs.p90 ?? '—'} | ${m.inputTokensPerRun} | ${m.costUsdPerRun} | ` +
        `${m.costUsdPerMonth ?? '—'} |`,
    );
  }
  lines.push('');
  lines.push('**Порог: доля строк с выбором не ниже порога / точность среди них**');
  lines.push('');
  lines.push(`| Конфигурация | ${THRESHOLDS.map((t) => `≥ ${t}`).join(' | ')} |`);
  lines.push(`|---|${THRESHOLDS.map(() => '---').join('|')}|`);
  for (const m of metrics) {
    lines.push(
      `| ${m.config} | ${m.byThreshold.map((b) => `${pct(b.coverage)} / ${pct(b.precision)}`).join(' | ')} |`,
    );
  }
  lines.push('');
  lines.push('**Попадание эталона в шорт-лист при K** (цель — ≥ 98 %)');
  lines.push('');
  lines.push(`| Конфигурация | ${SHORTLIST_KS.map((k) => `K=${k}`).join(' | ')} |`);
  lines.push(`|---|${SHORTLIST_KS.map(() => '---').join('|')}|`);
  for (const m of metrics.filter((x) => x.shortlistHit.length)) {
    lines.push(`| ${m.config} | ${m.shortlistHit.map((s) => pct(s.hit)).join(' | ')} |`);
  }
  return lines.join('\n') + '\n';
}
