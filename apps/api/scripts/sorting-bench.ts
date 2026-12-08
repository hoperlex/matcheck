/**
 * Замер сортировки строк по «Категориям материалов» (план
 * `temp/material-groups/plan.md`, ред. 7, раздел 5; этап Э2).
 *
 * ЖИВЫЕ ВЫЗОВЫ — ТОЛЬКО НА БОЮ И ТОЛЬКО С `--live` (решение владельца 07.12.2026).
 * Ключ и адрес OpenRouter берутся из `llm_provider_credentials` (боевой ключ,
 * как у распознавания), не из env. Без `--live` скрипт в сеть не ходит вовсе:
 * клиенты даже не создаются, печатается план вызовов и оценка токенов.
 *
 * Прокси OpenRouter боя (`api_base_url`) пропускает `POST /api/alpha/decisions` и
 * `POST /api/v1/embeddings` с 08.12.2026; ответ больше ≈2 МБ режет (502).
 *
 * Команды (каталог `--out` — вне репозитория; сборка образа падает на грязном дереве):
 *
 *   sample  — выборка строк из уже распознанных документов вразбивку по поставщикам
 *             и типам документов → `<out>/sample.json`. Только чтение БД, без сети.
 *             [--size 300] [--days 90] [--per-supplier 3] [--per-document 2]
 *             [--min-per-kind 10] [--seed sorting-bench]
 *   probe   — пробные вызовы на нейтральных строках (формат запроса и ответа, рост
 *             usage.input_tokens при 1 и 3 вопросах на одном state, эмбеддинги массивом)
 *             → `<out>/probe/*.json` — из них потом делаются контрактные фикстуры.
 *             [--live] [--decision-model …] [--embedding-model …]
 *   run     — прогон кандидатов и базовой линии по `sample.json` → `<out>/runs/<конфигурация>/rep-<n>.json`.
 *             Готовые файлы пропускаются: прерванный прогон продолжается той же командой.
 *             [--live] [--decision-models a,b,c] [--embedding-models x,y] [--k 8]
 *             [--repeats 3] [--rows-per-call 25] [--concurrency 2] [--depth 20] [--no-baseline]
 *   xlsx    — по прогонам: `<out>/labeling.xlsx` для разметки владельцем (расхождения;
 *             согласные с отметкой 30 для выборочной проверки) и `<out>/consensus.json`.
 *             [--spot-check 30]
 *   metrics — по размеченному xlsx: `<out>/metrics.md` и `<out>/metrics.json`.
 *             --labels <файл.xlsx>
 *
 * Запуск на hub (из `~/app`; контейнер работает под `node`):
 *   docker compose -f infra/docker-compose.prod.yml run --rm --no-deps -T \
 *     matcheck-api node_modules/.bin/tsx scripts/sorting-bench.ts <команда> --out /tmp/sorting-bench …
 * Каталог `--out` внутри контейнера пропадает вместе с ним (`--rm`); итоги печатаются в
 * stdout. Чтобы сохранить файлы, нужен том с каталогом, доступным `node` на запись:
 * `-v /srv/matcheck/probe-reports:/reports` без этого падает `EACCES` на `mkdir` (08.12.2026).
 *
 * Выборку (`sample`) можно снять и с adm1 под read-only ролью боевой БД (сети к
 * OpenRouter она не требует), затем положить `sample.json` в каталог на hub.
 */
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sql as drSql } from 'drizzle-orm';
import { ClassificationSchema } from '@matcheck/contracts';
import { db, sql } from '../src/db/client.js';
import { listSortCategories } from '../src/domain/sort-categories/service.js';
import { loadOpenRouterEndpoint } from '../src/domain/sorting/credentials.js';
import {
  createDecisionsClient,
  type DecisionsRequest,
} from '../src/domain/sorting/decisions.client.js';
import { buildSortDirectory, type SortDirectory } from '../src/domain/sorting/directory.js';
import { createEmbeddingsClient } from '../src/domain/sorting/embeddings.client.js';
import { OptionVectorCache } from '../src/domain/sorting/shortlist.js';
import {
  classifyRows,
  NONE_OPTION_TEXT,
  rowInstructions,
  SORTER_DEFAULTS,
  type SorterDeps,
} from '../src/domain/sorting/sorter.js';
import {
  benchConfigs,
  buildConsensus,
  computeMetrics,
  configId,
  configSlug,
  metricsMarkdown,
  readLabels,
  stratifiedSample,
  writeLabelingWorkbook,
  type BenchCandidate,
  type BenchConfig,
  type BenchRow,
  type ConsensusRow,
  type RunResult,
} from './sorting-bench-lib.js';

/** Кандидаты узкого замера (план, раздел 5). Точные версии, не `~…-latest`. */
const DEFAULT_DECISION_MODELS = [
  'perplexity/pplx-decider-v1.2',
  'typesafe/jev-1.14',
  'google/gemini-decision-1',
];
const DEFAULT_EMBEDDING_MODELS = ['google/gemini-embedding-001', 'qwen/qwen3-embedding-8b'];

/** Нейтральные строки для пробы: не из документов. */
const PROBE_ROWS = [
  { rowKey: 'probe:1', name: 'Кирпич керамический полнотелый М150', unit: 'шт' },
  { rowKey: 'probe:2', name: 'Болт М12х60 оцинкованный', unit: 'шт' },
  { rowKey: 'probe:3', name: 'Бетон товарный В25 П4 F150 W6', unit: 'м3' },
];

function arg(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1]! : null;
}
const has = (flag: string) => process.argv.includes(flag);
const num = (flag: string, fallback: number) => {
  const v = arg(flag);
  if (v === null) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${flag}: не число «${v}»`);
  return n;
};
const list = (flag: string, fallback: readonly string[]) =>
  arg(flag)
    ?.split(',')
    .map((s) => s.trim())
    .filter(Boolean) ?? [...fallback];

async function writeJson(path: string, data: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(data, null, 2) + '\n', 'utf8');
}
async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8')) as T;
}

async function loadDirectory(): Promise<SortDirectory> {
  const directory = buildSortDirectory(await listSortCategories(db));
  console.info(
    `[bench] справочник: ${directory.options.length} действующих вариантов, версия ${directory.version.slice(0, 19)}…`,
  );
  return directory;
}

/** Клиенты с боевым ключом. Вызывается ТОЛЬКО под `--live`. */
async function liveDeps(): Promise<SorterDeps> {
  const endpoint = await loadOpenRouterEndpoint(db);
  // Ключ — только маской (CLAUDE.md §3): первый символ и два последних.
  const k = endpoint.apiKey;
  const masked = k.length > 6 ? `${k.slice(0, 1)}***${k.slice(-2)}` : '***';
  console.info(`[bench] ЖИВЫЕ ВЫЗОВЫ: ${endpoint.apiBaseUrl}, ключ ${masked} (${k.length} симв.)`);
  return {
    decisions: createDecisionsClient(endpoint),
    embeddings: createEmbeddingsClient(endpoint),
    cache: new OptionVectorCache(),
  };
}

// ───────────────────────────── sample ─────────────────────────────

async function cmdSample(out: string): Promise<void> {
  const size = num('--size', 300);
  const days = num('--days', 90);
  const seed = arg('--seed') ?? 'sorting-bench';
  const rows = (await db.execute(drSql`
    SELECT
      'sdi:' || i.id::text                                                         AS "rowKey",
      sd.id::text                                                                  AS "sourceDocumentId",
      sd.kind::text                                                                AS kind,
      coalesce(sd.supplier_directory_id::text, nullif(sd.supplier_inn_raw, ''), 'unknown') AS "supplierKey",
      i.name_raw                                                                   AS name,
      nullif(i.unit, '')                                                           AS unit,
      md5(i.id::text || ${seed})                                                   AS h
    FROM source_document_items i
    JOIN source_documents sd ON sd.id = i.source_document_id
    WHERE sd.status = 'parsed'
      AND sd.created_at > now() - make_interval(days => ${days})
      AND length(btrim(i.name_raw)) > 0
  `)) as unknown as BenchCandidate[];
  const sample = stratifiedSample(rows, {
    size,
    perSupplier: num('--per-supplier', 3),
    perDocument: num('--per-document', 2),
    minPerKind: num('--min-per-kind', 10),
  });
  await writeJson(join(out, 'sample.json'), sample);
  const byKind = new Map<string, number>();
  for (const r of sample) byKind.set(r.kind, (byKind.get(r.kind) ?? 0) + 1);
  console.info(
    `[bench] кандидатов ${rows.length}, в выборке ${sample.length} строк, поставщиков ` +
      `${new Set(sample.map((r) => r.supplierKey)).size}, документов ` +
      `${new Set(sample.map((r) => r.sourceDocumentId)).size}; по типам: ` +
      [...byKind].map(([k, n]) => `${k} ${n}`).join(', '),
  );
}

// ───────────────────────────── probe ─────────────────────────────

async function cmdProbe(out: string, directory: SortDirectory): Promise<void> {
  const decisionModel = arg('--decision-model') ?? SORTER_DEFAULTS.decisionModel;
  const embeddingModel = arg('--embedding-model') ?? SORTER_DEFAULTS.embeddingModel;
  const criteria: Record<string, string> = Object.fromEntries(
    directory.options.slice(0, 8).map((o) => [o.code, o.text]),
  );
  criteria['none-of-these'] = NONE_OPTION_TEXT;
  const state = { rows: PROBE_ROWS.map((r, i) => ({ n: i + 1, name: r.name, unit: r.unit })) };
  const question = (n: number) => ({
    type: 'choice' as const,
    instructions: rowInstructions(n),
    criteria,
  });
  const one: DecisionsRequest = { model: decisionModel, state, questions: { r1: question(1) } };
  const three: DecisionsRequest = {
    model: decisionModel,
    state,
    questions: { r1: question(1), r2: question(2), r3: question(3) },
  };

  if (!has('--live')) {
    console.info('[bench] сухая проба (без --live): сеть не используется. Запросы:');
    console.info(
      JSON.stringify(
        { one, three, embeddings: { model: embeddingModel, input: PROBE_ROWS.map((r) => r.name) } },
        null,
        2,
      ),
    );
    return;
  }
  const deps = await liveDeps();
  const dir = join(out, 'probe');
  await mkdir(dir, { recursive: true });
  for (const [name, req] of [
    ['decisions-1q', one],
    ['decisions-3q', three],
  ] as const) {
    try {
      const res = await deps.decisions.decide(req);
      await writeJson(join(dir, `${name}.json`), {
        url: res.url,
        httpStatus: res.httpStatus,
        attempts: res.attempts,
        durationMs: res.durationMs,
        request: req,
        response: res.raw,
      });
      console.info(
        `[probe] ${name}: HTTP ${res.httpStatus}, модель ${res.response.model}, input_tokens ${res.response.usage.input_tokens}, cost ${res.response.usage.cost ?? '—'}, ${res.durationMs} мс`,
      );
    } catch (err) {
      console.error(`[probe] ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  try {
    const emb = await deps.embeddings.embed({
      model: embeddingModel,
      input: PROBE_ROWS.map((r) => r.name),
    });
    await writeJson(join(dir, 'embeddings.json'), {
      url: emb.url,
      httpStatus: emb.httpStatus,
      servedModel: emb.servedModel,
      dimensions: emb.dimensions,
      inputTokens: emb.inputTokens,
      costUsd: emb.costUsd,
      durationMs: emb.durationMs,
      // Для фикстуры хватает начала векторов.
      vectorsHead: emb.vectors.map((v) => v.slice(0, 8)),
    });
    console.info(
      `[probe] embeddings: ${emb.vectors.length}×${emb.dimensions}, модель ${emb.servedModel ?? '—'}, токенов ${emb.inputTokens ?? '—'}, cost ${emb.costUsd ?? '—'}, ${emb.durationMs} мс`,
    );
  } catch (err) {
    console.error(`[probe] embeddings: ${err instanceof Error ? err.message : String(err)}`);
  }
  const classification = await classifyRows(
    PROBE_ROWS,
    directory,
    { ...SORTER_DEFAULTS, debug: true },
    deps,
  );
  await writeJson(join(dir, 'classification.json'), classification);
  console.info(
    `[probe] сортировщик: ${classification.status}, вызовов ${classification.usage.calls}, ` +
      `токенов ${classification.usage.inputTokens}, $${classification.usage.costUsd}` +
      (classification.error ? `, ошибка: ${classification.error.message}` : ''),
  );
}

// ───────────────────────────── run ─────────────────────────────

/** Грубая оценка токенов: ~3 символа кириллицы на токен (план, раздел 4.3). */
const estTokens = (chars: number) => Math.round(chars / 3);

function dryRunEstimate(
  rows: readonly BenchRow[],
  directory: SortDirectory,
  configs: BenchConfig[],
  repeats: number,
  rowsPerCall: number,
): void {
  const avgOption =
    directory.options.reduce((s, o) => s + o.code.length + o.text.length + 6, 0) /
    Math.max(1, directory.options.length);
  const rowChars = rows.reduce((s, r) => s + r.name.length + (r.unit?.length ?? 0) + 30, 0);
  const questionOverhead = rowInstructions(1).length + NONE_OPTION_TEXT.length + 30;
  const chunks = Math.ceil(rows.length / rowsPerCall);
  let totalTokens = 0;
  console.info(
    `[bench] СУХОЙ ПРОГОН (без --live): сеть не используется. Строк ${rows.length}, частей ${chunks}.`,
  );
  for (const c of configs) {
    const options = c.embeddingModel === null ? directory.options.length : c.k;
    const decisionsChars = rowChars + rows.length * (questionOverhead + options * avgOption);
    const embChars = c.embeddingModel === null ? 0 : rows.reduce((s, r) => s + r.name.length, 0);
    const reps = c.embeddingModel === null ? 1 : repeats;
    const tokens = estTokens(decisionsChars + embChars) * reps;
    totalTokens += tokens;
    console.info(
      `  ${configId(c)}: повторов ${reps}, вызовов ~${reps * chunks * (c.embeddingModel === null ? 1 : 2)}, токенов ~${tokens}`,
    );
  }
  console.info(
    `[bench] всего ~${totalTokens} токенов: $${((totalTokens * 0.02) / 1e6).toFixed(3)} при $0,02 за млн, ` +
      `$${((totalTokens * 0.19) / 1e6).toFixed(3)} при $0,19 за млн (потолок цен моделей решений на 03.12).`,
  );
}

async function cmdRun(out: string, directory: SortDirectory): Promise<void> {
  const rows = await readJson<BenchRow[]>(join(out, 'sample.json'));
  const repeats = num('--repeats', 3);
  const rowsPerCall = num('--rows-per-call', SORTER_DEFAULTS.rowsPerCall);
  const configs = benchConfigs({
    decisionModels: list('--decision-models', DEFAULT_DECISION_MODELS),
    embeddingModels: list('--embedding-models', DEFAULT_EMBEDDING_MODELS),
    k: num('--k', SORTER_DEFAULTS.shortlistK),
    baseline: !has('--no-baseline'),
  });
  if (!has('--live')) {
    dryRunEstimate(rows, directory, configs, repeats, rowsPerCall);
    return;
  }
  const deps = await liveDeps();
  const input = rows.map((r) => ({ rowKey: r.rowKey, name: r.name, unit: r.unit }));
  for (const config of configs) {
    const dir = join(out, 'runs', configSlug(config));
    await mkdir(dir, { recursive: true });
    // Базовая линия — только для качества, один прогон.
    const reps = config.embeddingModel === null ? 1 : repeats;
    for (let repeat = 1; repeat <= reps; repeat++) {
      const file = join(dir, `rep-${repeat}.json`);
      if (existsSync(file)) {
        console.info(`[run] ${configId(config)} #${repeat}: уже есть, пропуск`);
        continue;
      }
      const classification = await classifyRows(
        input,
        directory,
        {
          decisionModel: config.decisionModel,
          embeddingModel: config.embeddingModel,
          shortlistK: config.k,
          threshold: SORTER_DEFAULTS.threshold,
          concurrency: num('--concurrency', SORTER_DEFAULTS.concurrency),
          rowsPerCall,
          debug: true,
          debugShortlistDepth: num('--depth', 20),
        },
        deps,
      );
      const result: RunResult = { config, repeat, classification };
      // Неудачный прогон не пишется под окончательным именем: повтор команды его переделает.
      if (classification.status === 'error') {
        await writeJson(join(dir, `rep-${repeat}.failed.json`), result);
        console.error(
          `[run] ${configId(config)} #${repeat}: ОШИБКА — ${classification.error?.message}`,
        );
        continue;
      }
      await writeJson(file, result);
      const s = classification.summary;
      console.info(
        `[run] ${configId(config)} #${repeat}: ${classification.status}, ${s.classified}/${s.lowConfidence}/${s.unclassified}/${s.errors} ` +
          `(уверенно/низкая/не определено/ошибки), вызовов ${classification.usage.calls}, ` +
          `токенов ${classification.usage.inputTokens}, $${classification.usage.costUsd}, ${classification.durationMs} мс`,
      );
    }
  }
}

async function loadRuns(out: string): Promise<RunResult[]> {
  const runsDir = join(out, 'runs');
  const results: RunResult[] = [];
  for (const slug of await readdir(runsDir)) {
    for (const f of await readdir(join(runsDir, slug))) {
      if (!/^rep-\d+\.json$/.test(f)) continue;
      const r = await readJson<RunResult>(join(runsDir, slug, f));
      ClassificationSchema.parse(r.classification);
      results.push(r);
    }
  }
  if (results.length === 0) throw new Error(`В ${runsDir} нет прогонов`);
  return results;
}

// ───────────────────────────── xlsx / metrics ─────────────────────────────

async function cmdXlsx(out: string, directory: SortDirectory): Promise<void> {
  const rows = await readJson<BenchRow[]>(join(out, 'sample.json'));
  const runs = await loadRuns(out);
  const consensus = buildConsensus(rows, runs, num('--spot-check', 30));
  await writeJson(join(out, 'consensus.json'), consensus);
  await writeLabelingWorkbook({ path: join(out, 'labeling.xlsx'), directory, consensus, runs });
  const disagreed = consensus.filter((c) => c.agreed === null).length;
  console.info(
    `[xlsx] ${join(out, 'labeling.xlsx')}: расхождений ${disagreed} из ${consensus.length} ` +
      `(${((disagreed / Math.max(1, consensus.length)) * 100).toFixed(0)} %), на выборочную проверку ` +
      `${consensus.filter((c) => c.spotCheck).length} согласных`,
  );
}

async function cmdMetrics(out: string, directory: SortDirectory): Promise<void> {
  const labelsPath = arg('--labels');
  if (!labelsPath) throw new Error('metrics: укажите --labels <размеченный xlsx>');
  const consensus = await readJson<ConsensusRow[]>(join(out, 'consensus.json'));
  const runs = await loadRuns(out);
  const labels = await readLabels({ path: labelsPath, directory, consensus });
  const metrics = computeMetrics({ runs, labels: labels.byRow, directory });
  await writeJson(join(out, 'metrics.json'), {
    labels: {
      size: labels.byRow.size,
      spotChecked: labels.spotChecked,
      spotCheckErrors: labels.spotCheckErrors,
      unknownCodes: labels.unknownCodes,
    },
    metrics,
  });
  const md = metricsMarkdown(metrics, labels);
  await writeFile(join(out, 'metrics.md'), md, 'utf8');
  console.info(md);
}

async function main(): Promise<void> {
  const command = process.argv[2];
  const out = arg('--out');
  if (!command || !out) {
    throw new Error(
      'Использование: sorting-bench.ts <sample|probe|run|xlsx|metrics> --out <каталог> [...]',
    );
  }
  await mkdir(out, { recursive: true });
  if (command === 'sample') return cmdSample(out);
  const directory = await loadDirectory();
  if (command === 'probe') return cmdProbe(out, directory);
  if (command === 'run') return cmdRun(out, directory);
  if (command === 'xlsx') return cmdXlsx(out, directory);
  if (command === 'metrics') return cmdMetrics(out, directory);
  throw new Error(`Неизвестная команда «${command}»`);
}

main()
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => sql.end({ timeout: 5 }));
