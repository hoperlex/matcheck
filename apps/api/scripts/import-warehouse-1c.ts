/**
 * Разовый импорт остатков МОЛ из выгрузки 1С «остатки материалов и ОС в разрезе
 * материально ответственных физлиц» в «Склады» (планы temp/warehouse-1c/plan-2026-12-22.md
 * и plan-rest-2026-12-29.md — люди, которых нет в справочнике МОЛ).
 *
 * На каждого МОЛ, найденного в справочнике по точному ФИО, — одна загрузка остатков на
 * начало дня --as-of (заменяет его остатки целиком, как ручная «Загрузить остатки»). Люди
 * не из справочника, объекты 1С, которых нет в MatCheck, строки с количеством ≤ 0 — в отчёт.
 * С --create-missing люди не из справочника, у которых есть строки на объектах MatCheck,
 * заводятся в справочник МОЛ выключенными и тоже получают загрузку; организации — нет.
 * Точные копии строк убираются. Логика — src/domain/warehouse/onec-import/ (parse, plan,
 * apply, report). Миграций не требует.
 *
 * Порядок работы:
 *   1. dry-run (по умолчанию) — только чтение: сводка, отпечаток плана, отчёт xlsx.
 *   2. --apply --confirm <первые 16 символов отпечатка> — то же внутри одной транзакции;
 *      если база изменилась и план другой — ROLLBACK, код 2, нужен новый dry-run.
 *   3. повторный dry-run должен показать 0 операций.
 *   Откат: тот же файл и дата с --cancel (dry-run, затем --apply --confirm) — загрузки этого
 *   импорта отменяются, снова действуют прежние остатки. --cancel --added-only отменяет только
 *   догруженных 29.12.2026 (заведённых импортом и сопоставленных владельцем), остальные
 *   загрузки не трогает; заведённые МОЛ остаются в справочнике выключенными.
 *   После отмены тот же файл на ту же дату сам не восстановится.
 *
 * Запуск на бою:
 * (--user — владелец каталога, matcheck: пользователю образа node он закрыт, без ключа — EACCES)
 *   docker compose -f infra/docker-compose.prod.yml run --rm --no-deps -T \
 *     --user 992:986 -v /srv/matcheck/tmp:/data matcheck-api node_modules/.bin/tsx scripts/import-warehouse-1c.ts \
 *     --file /data/ostatki-1c-2026-12-22.xlsx --as-of 2026-12-22 --out-dir /data/wh1c-2026-12-22 \
 *     --create-missing
 * Имя файла и дата — те же, что при первой загрузке: они входят в её хеш, с другими план покажет
 * ошибку «уже есть с другим содержимым» (имя) или загрузит всех заново на другой день (дата).
 *
 * Локально:
 *   pnpm --filter @matcheck/api exec tsx scripts/import-warehouse-1c.ts --file … --as-of … --out-dir …
 *
 * Флаги: --actor-email <email админа> — автор загрузок в «Истории загрузок» (иначе пусто);
 * --lock-timeout-ms <мс> — сколько ждать блокировок при записи (по умолчанию 10000);
 * --create-missing — завести людей не из справочника (выключенными) и загрузить их остатки;
 * --added-only — вместе с --cancel: отменить только догруженных;
 * --ignore-unsettled-transfers — загрузить, хотя 1С провела не все перемещения (см. ниже).
 *
 * Перемещения: загрузка заменяет остатки МОЛ целиком на начало дня --as-of. Если перемещение
 * приняли раньше, а 1С его ещё не загрузила, в файле его нет — и из «Складов» оно пропало бы.
 * Поэтому такая загрузка отклоняется (код 1) и показывает номера. Порядок: 1С загрузила и
 * подтвердила перемещения → выгрузка остатков из 1С → этот скрипт.
 *
 * Коды выхода: 0 — успех; 1 — ошибка, ошибки плана (и в dry-run) или откат транзакции; 2 — занято другим
 * импортом, не дождались блокировки или план изменился после dry-run; 3 — файл или аргументы
 * не прошли проверку (до любой работы с базой).
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { db, sql } from '../src/db/client.js';
import {
  OnecImportError,
  runOnecImport,
  unsettledMessage,
  type OnecImportResult,
} from '../src/domain/warehouse/onec-import/apply.js';
import { parseFromNumber, parseSkipSites } from '../src/domain/onec/transfers/eligible.js';
import { loadEnv } from '../src/lib/env.js';
import {
  OnecFileError,
  readOnecSheet,
  SKIP_REASON_LABELS,
} from '../src/domain/warehouse/onec-import/parse.js';
import { FINGERPRINT_SHOWN } from '../src/domain/warehouse/onec-import/plan.js';
import { buildOnecReportXlsx, OUTSIDE_LABELS } from '../src/domain/warehouse/onec-import/report.js';

function argValue(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1]! : null;
}

const filePath = argValue('--file');
const asOf = argValue('--as-of');
const outDir = argValue('--out-dir');
const confirm = argValue('--confirm');
const actorEmail = argValue('--actor-email');
const lockTimeoutArg = argValue('--lock-timeout-ms');
const apply = process.argv.includes('--apply');
const cancel = process.argv.includes('--cancel');
const createMissing = process.argv.includes('--create-missing');
const addedOnly = process.argv.includes('--added-only');
const ignoreUnsettled = process.argv.includes('--ignore-unsettled-transfers');

class ExitError extends Error {
  constructor(
    readonly exitCode: number,
    message: string,
  ) {
    super(message);
  }
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function printResult(r: OnecImportResult) {
  const p = r.plan;
  const rows = p.uploads.reduce((s, u) => s + u.input.rows.length, 0);
  const assets = p.uploads.reduce((s, u) => s + u.assets, 0);
  console.info(
    `Файл: строк ${p.sheet.totalRows}, точных копий убрано ${p.sheet.duplicates}, без копий ${p.sheet.uniqueRows}`,
  );
  console.info(
    `Люди: найдено в справочнике МОЛ ${p.matchedMols.length} (есть что загрузить — ${p.uploads.length}), ` +
      `не загружаются ${p.outside.length}, неоднозначно ${p.ambiguous.length}`,
  );
  if (p.mode === 'load')
    console.info(
      r.applied
        ? `Заведено в справочник МОЛ (выключенными): ${r.createdMols}`
        : `Завести в справочник МОЛ (выключенными): ${p.newMols.length}`,
    );
  const outsideBy = new Map<string, { people: number; rows: number }>();
  for (const o of p.outside) {
    const x = outsideBy.get(OUTSIDE_LABELS[o.reason]) ?? { people: 0, rows: 0 };
    outsideBy.set(OUTSIDE_LABELS[o.reason], { people: x.people + 1, rows: x.rows + o.rows });
  }
  for (const [k, x] of outsideBy)
    console.info(`  не загружаются — ${k}: людей ${x.people}, строк ${x.rows}`);
  console.info(`Строк к загрузке: ${rows} (ОС ${assets}); остатки на начало ${p.asOfDate}`);
  for (const u of p.untypedAccounts)
    console.info(`  тип не определён — счёта «${u.account}» нет в таблице типов: строк ${u.rows}`);
  const reasons = new Map<string, number>();
  for (const s of p.skipped) {
    const label =
      s.reason === 'no_site'
        ? 'объекта нет в MatCheck'
        : s.reason === 'object_conflict'
          ? 'объект сопоставлен неоднозначно'
          : s.reason === 'mol_ambiguous'
            ? 'несколько МОЛ с таким ФИО'
            : SKIP_REASON_LABELS[s.reason];
    reasons.set(label, (reasons.get(label) ?? 0) + 1);
  }
  for (const [k, n] of reasons) console.info(`  пропущено строк у загружаемых людей — ${k}: ${n}`);
  const statuses = new Map<string, number>();
  for (const u of p.uploads) statuses.set(u.status, (statuses.get(u.status) ?? 0) + 1);
  console.info(`Загрузки: ${[...statuses].map(([k, n]) => `${k} ${n}`).join(', ') || 'нет'}`);
  for (const f of p.fatal) console.info(`  ОШИБКА: ${f}`);
  if (r.timings)
    console.info(
      `Блокировки: ждали ${r.timings.lockWaitMs} мс, держали ${r.timings.lockHeldMs} мс`,
    );
  console.info(
    `${p.mode === 'load' ? 'Записать' : p.addedOnly ? 'Отменить (только догруженные)' : 'Отменить'} ` +
      `загрузок: ${p.uploads.filter((u) => u.todo).length}`,
  );
  console.info(`Отпечаток плана: ${p.fingerprint.slice(0, FINGERPRINT_SHOWN)}`);
}

async function run(): Promise<void> {
  if (!filePath) throw new ExitError(3, 'нужен --file (выгрузка 1С, xlsx)');
  if (!asOf || !/^\d{4}-\d{2}-\d{2}$/.test(asOf))
    throw new ExitError(3, 'нужен --as-of ГГГГ-ММ-ДД (остатки на начало дня)');
  if (!outDir) throw new ExitError(3, 'нужен --out-dir (каталог для отчёта)');
  if (createMissing && cancel)
    throw new ExitError(3, '--create-missing — только для загрузки, с --cancel не сочетается');
  if (addedOnly && !cancel) throw new ExitError(3, '--added-only — только вместе с --cancel');
  const buffer = await readFile(filePath);
  let sheet: ReturnType<typeof readOnecSheet>;
  try {
    sheet = readOnecSheet(buffer);
  } catch (err) {
    if (err instanceof OnecFileError)
      throw new ExitError(3, `${err.message} — в базу ничего не записано`);
    throw err;
  }
  const file = {
    name: basename(filePath),
    sha256: createHash('sha256').update(buffer).digest('hex'),
    sheet,
  };
  console.info(`Файл ${file.name}, sha256 ${file.sha256.slice(0, 16)}…`);

  await mkdir(outDir, { recursive: true });
  const env = loadEnv();
  const result = await runOnecImport(db, file, {
    // Очередь ещё не включена — 1С не знает ни об одном перемещении, проверяются все.
    transfers: {
      fromNumber: parseFromNumber(env.ONEC_TRANSFERS_FROM_NUMBER) ?? 1,
      skipSites: parseSkipSites(env.ONEC_TRANSFERS_SKIP_SITES),
    },
    ignoreUnsettled,
    createMissing,
    addedOnly,
    mode: cancel ? 'cancel' : 'load',
    asOfDate: asOf,
    apply,
    confirm: confirm ?? undefined,
    lockTimeoutMs: lockTimeoutArg ? Number(lockTimeoutArg) : undefined,
    actorEmail,
  });
  printResult(result);

  const reportPath = join(
    outDir,
    `report-${stamp()}-${cancel ? 'cancel-' : ''}${apply ? 'apply' : 'dryrun'}.xlsx`,
  );
  await writeFile(
    reportPath,
    await buildOnecReportXlsx(result.plan, {
      mode: apply ? 'apply' : 'dry-run',
      changed: result.changed,
      createdMols: result.createdMols,
    }),
  );
  console.info(`Отчёт: ${reportPath}`);
  if (result.unsettled.length) console.info(`ВНИМАНИЕ: ${unsettledMessage(result.unsettled)}`);
  if (!apply) {
    if (result.plan.fatal.length) {
      throw new ExitError(1, 'Записать нельзя: в плане есть ошибки (см. выше и «Сводку» отчёта).');
    }
    if (result.unsettled.length && !ignoreUnsettled) {
      throw new ExitError(1, 'Записать нельзя: сначала 1С должна загрузить перемещения (см. выше).');
    }
    console.info(
      result.plan.ops === 0
        ? 'Изменений нет.'
        : `Записать: тот же запуск с --apply --confirm ${result.plan.fingerprint.slice(0, FINGERPRINT_SHOWN)}`,
    );
  } else {
    console.info(`${cancel ? 'Отменено' : 'Записано'}: ${result.changed}. Повторный dry-run должен показать 0 операций.`);
  }
}

function pgCode(err: unknown): string | undefined {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = e?.code ?? e?.cause?.code;
  return typeof code === 'string' ? code : undefined;
}

async function main(): Promise<number> {
  try {
    await run();
    return 0;
  } catch (err) {
    if (err instanceof ExitError) {
      console.error(err.message);
      return err.exitCode;
    }
    if (err instanceof OnecImportError) {
      console.error(`Импорт не выполнен: ${err.message}`);
      return err.code === 'busy' || err.code === 'fingerprint' ? 2 : 1;
    }
    // 55P03 — не дождались блокировки (lock_timeout), 57014 — statement_timeout,
    // 40P01 — взаимная блокировка.
    const code = pgCode(err);
    if (code === '55P03' || code === '57014' || code === '40P01') {
      console.error(
        `Не дождались блокировки (${code}) — в базу ничего не записано. Повторите позже.`,
      );
      return 2;
    }
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    return 1;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

process.exitCode = await main();
