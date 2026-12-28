/**
 * Разово: дописать строкам остатков, загруженным скриптом import-warehouse-1c.ts, то, что
 * загрузка 22.12.2026 не сохранила:
 *   без ключа — счёт 1С (account_code, 0176): по нему «Склады» показывают «Тип» материала;
 *   --names   — исходное название из 1С (onec_name, 0178): его получает 1С с перемещениями.
 * Файл и дата — те же, что при загрузке: план строится тем же кодом.
 *
 * Меняется только эта колонка. Обновляются только действующие загрузки этого файла; каждая
 * строка сверяется с файлом, любое расхождение — отказ целиком. Логика —
 * src/domain/warehouse/onec-import/backfill-accounts.ts.
 *
 * Порядок:
 *   1. dry-run (по умолчанию) — только чтение: сводка и отпечаток плана;
 *   2. --apply --confirm <первые 16 символов отпечатка> — одна транзакция;
 *   3. повторный dry-run должен показать 0 строк.
 *
 * Запуск на бою:
 * (--user — владелец каталога, matcheck: пользователю образа node он закрыт, без ключа — EACCES)
 *   docker compose -f infra/docker-compose.prod.yml run --rm --no-deps -T \
 *     --user 992:986 -v /srv/matcheck/tmp:/data matcheck-api node_modules/.bin/tsx scripts/backfill-warehouse-accounts.ts \
 *     --file /data/ostatki-1c-2026-12-22.xlsx --as-of 2026-12-22 [--names]
 *
 * Флаги: --lock-timeout-ms <мс> — сколько ждать блокировок (по умолчанию 10000).
 * Имя файла должно быть тем же, что при загрузке: оно входит в сверку загрузок
 * (--file-name <имя>, если файл переименован).
 *
 * Коды выхода: 0 — успех; 1 — расхождения или ошибка (ничего не записано); 2 — занято, не
 * дождались блокировки или план изменился после dry-run; 3 — файл или аргументы.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { MATERIAL_TYPE_LABELS } from '@matcheck/contracts';
import { db, sql } from '../src/db/client.js';
import { typeOfAccount } from '../src/domain/warehouse/material-type.js';
import { OnecImportError } from '../src/domain/warehouse/onec-import/apply.js';
import {
  runColumnBackfill,
  type BackfillPlan,
} from '../src/domain/warehouse/onec-import/backfill-accounts.js';
import { OnecFileError, readOnecSheet } from '../src/domain/warehouse/onec-import/parse.js';
import { FINGERPRINT_SHOWN } from '../src/domain/warehouse/onec-import/plan.js';

function argValue(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1]! : null;
}

const SHOWN_PROBLEMS = 50;
const names = process.argv.includes('--names');

function printPlan(p: BackfillPlan) {
  const byStatus = new Map<string, number>();
  for (const u of p.uploads) byStatus.set(u.status, (byStatus.get(u.status) ?? 0) + 1);
  console.info(`Загрузки файла: ${[...byStatus].map(([k, n]) => `${k} ${n}`).join(', ') || 'нет'}`);
  for (const u of p.uploads) {
    if (u.status !== 'same') console.info(`  не трогаем (${u.status}): ${u.molName}, строк ${u.rows}`);
  }
  console.info(`Строк в действующих загрузках: ${p.rows}`);
  if (p.uncovered) console.info(`  без изменений останутся строки загрузок, которых нет в плане: ${p.uncovered}`);
  for (const a of names ? [] : p.accounts) {
    const type = typeOfAccount(a.account);
    console.info(`  ${a.account.padEnd(8)} ${String(a.rows).padStart(6)}  ${type ? MATERIAL_TYPE_LABELS[type] : 'ТИП НЕ ОПРЕДЕЛЁН'}`);
  }
  console.info(`Записать ${names ? 'название 1С' : 'счёт'} строкам: ${p.ops}`);
  if (p.problems.length) {
    console.info(`РАСХОЖДЕНИЯ (${p.problems.length}) — запись невозможна:`);
    for (const x of p.problems.slice(0, SHOWN_PROBLEMS)) console.info(`  ${x}`);
    if (p.problems.length > SHOWN_PROBLEMS) console.info(`  … ещё ${p.problems.length - SHOWN_PROBLEMS}`);
  }
}

function pgCode(err: unknown): string | undefined {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = e?.code ?? e?.cause?.code;
  return typeof code === 'string' ? code : undefined;
}

async function main(): Promise<number> {
  const filePath = argValue('--file');
  const asOf = argValue('--as-of');
  const apply = process.argv.includes('--apply');
  if (!filePath || !asOf || !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
    console.error('нужны --file (та же выгрузка 1С, xlsx) и --as-of ГГГГ-ММ-ДД (дата загрузки)');
    return 3;
  }
  try {
    const buffer = await readFile(filePath);
    const file = {
      name: argValue('--file-name') ?? basename(filePath),
      sha256: createHash('sha256').update(buffer).digest('hex'),
      sheet: readOnecSheet(buffer),
    };
    console.info(`Файл ${file.name}, sha256 ${file.sha256.slice(0, 16)}…, остатки на начало ${asOf}`);
    const lockTimeout = argValue('--lock-timeout-ms');
    const res = await runColumnBackfill(db, file, {
      asOfDate: asOf,
      column: names ? 'onec_name' : 'account_code',
      apply,
      confirm: argValue('--confirm') ?? undefined,
      lockTimeoutMs: lockTimeout ? Number(lockTimeout) : undefined,
    });
    printPlan(res.plan);
    if (res.applied) {
      console.info(`Записано строк: ${res.changed}. Повторный dry-run должен показать 0.`);
      return 0;
    }
    if (res.plan.problems.length) return 1;
    const shown = res.plan.fingerprint.slice(0, FINGERPRINT_SHOWN);
    console.info(`Отпечаток плана: ${shown}`);
    console.info(res.plan.ops ? `Записать: тот же запуск с --apply --confirm ${shown}` : 'Изменений нет.');
    return 0;
  } catch (err) {
    if (err instanceof OnecFileError || (err as { code?: string }).code === 'ENOENT') {
      console.error(`${(err as Error).message} — в базу ничего не записано`);
      return 3;
    }
    if (err instanceof OnecImportError) {
      console.error(`Не выполнено: ${err.message}`);
      return err.code === 'busy' || err.code === 'fingerprint' ? 2 : 1;
    }
    // Не дождались блокировки, statement_timeout, взаимная блокировка, конфликт снимков.
    const code = pgCode(err);
    if (code && ['55P03', '57014', '40P01', '40001'].includes(code)) {
      console.error(`Не дождались блокировки (${code}) — в базу ничего не записано. Повторите позже.`);
      return 2;
    }
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    return 1;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

process.exitCode = await main();
