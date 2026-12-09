/**
 * Индекс строк УПД реестра (`edo_export_document_lines`, миграция 0170) для
 * документов, принятых в реестр до него. Логика — src/domain/edo/export-line-index.ts:
 * чтение XML тем же путём и с теми же пределами, что у карточки
 * (`readExportItems`), запись строк и отметки `lines_indexed_at` одной транзакцией.
 *
 * Без --apply только считает: сколько документов получили бы индекс, сколько
 * строк, сколько не разобралось. С --apply пишет индекс и больше ничего.
 * Повтор безопасен: берутся документы без отметки.
 *
 *   --apply            записать (по умолчанию — пробный подсчёт)
 *   --days N           только полученные за N дней (по умолчанию все)
 *   --account <uuid>   только документы этой учётки ЭДО (по умолчанию все)
 *   --limit N          не больше N документов за запуск (по умолчанию все)
 *   --concurrency N    одновременных чтений из хранилища (по умолчанию 4)
 *   --pause-ms N       пауза между пачками по 200 документов (по умолчанию 500)
 *
 * Коды выхода: 0 — без сбоев; 1 — были сбои чтения или записи (повторный
 * запуск возьмёт их снова) либо запуск прерван.
 *
 * Запуск на бою:
 *   docker compose -f infra/docker-compose.prod.yml run --rm --no-deps -T matcheck-api \
 *     node_modules/.bin/tsx scripts/edo-lines-backfill.ts --days 90            # подсчёт
 *   … scripts/edo-lines-backfill.ts --days 90 --apply                          # запись
 */
import { parseArgs } from 'node:util';
import type { FastifyBaseLogger } from 'fastify';
import { db, sql } from '../src/db/client.js';
import { errorChain } from '../src/lib/error-chain.js';
import { backfillExportLineIndex } from '../src/domain/edo/export-line-index.js';

const { values: args } = parseArgs({
  options: {
    apply: { type: 'boolean', default: false },
    days: { type: 'string' },
    account: { type: 'string' },
    limit: { type: 'string' },
    concurrency: { type: 'string', default: '4' },
    'pause-ms': { type: 'string', default: '500' },
  },
});

function positiveInt(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name}: ожидается целое больше нуля`);
  return n;
}

function nonNegativeInt(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`--${name}: ожидается целое не меньше нуля`);
  return n;
}

/** Ход в stderr не чаще, чем раз в столько документов. */
const PROGRESS_EVERY = 500;

/** Предупреждения чтения — одной строкой в stderr, остальное молча. */
const note = (obj: unknown, msg?: string): void => {
  const id = (obj as { documentId?: string } | null)?.documentId;
  console.error(`! ${msg ?? ''}${id ? ` (${id})` : ''}`);
};
const log = {
  level: 'warn',
  silent: () => {},
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: note,
  error: note,
  fatal: note,
  child: () => log,
} as unknown as FastifyBaseLogger;

async function main(): Promise<number> {
  const controller = new AbortController();
  let printedAt = 0;
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => controller.abort());
  const report = await backfillExportLineIndex({
    db,
    log,
    apply: args.apply === true,
    days: positiveInt('days', args.days),
    accountId: args.account,
    limit: positiveInt('limit', args.limit),
    concurrency: positiveInt('concurrency', args.concurrency),
    pauseMs: nonNegativeInt('pause-ms', args['pause-ms']),
    signal: controller.signal,
    onProgress: (r) => {
      if (r.scanned - printedAt < PROGRESS_EVERY) return;
      printedAt = r.scanned;
      console.error(
        `… взято ${r.scanned}, индекс у ${r.indexed} (${r.lines} строк), сбоев ${r.failures.length}`,
      );
    },
  });
  const verb = args.apply ? 'записан' : 'был бы записан (пробный подсчёт, без записи)';
  const skipped = Object.entries(report.skipped)
    .map(([state, n]) => `${state} ${n}`)
    .join(', ');
  console.info(
    [
      `Документов без индекса взято: ${report.scanned}`,
      `  индекс ${verb}: ${report.indexed} документов, ${report.lines} строк`,
      `  уже индексированы за время чтения: ${report.alreadyIndexed}`,
      `  не разобраны или сверх пределов (состав останется неизвестным): ${skipped || '0'}`,
      `  сбоев: ${report.failures.length}${report.stopped ? ' — запуск прерван' : ''}`,
      ...report.failures.slice(0, 20).map((f) => `    ${f.id}: ${f.reason}`),
      ...(report.failures.length > 20 ? [`    … и ещё ${report.failures.length - 20}`] : []),
    ].join('\n'),
  );
  return report.failures.length || report.stopped ? 1 : 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(errorChain(err));
    process.exitCode = 1;
  })
  .finally(() => sql.end({ timeout: 5 }));
