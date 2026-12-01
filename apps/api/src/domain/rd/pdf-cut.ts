// Вырезка листов PDF для заявки в RD: `pdfseparate` + `pdfunite` (poppler-utils
// есть в образе API) и `pdfinfo` для числа листов.
//
// Работа идёт во временном каталоге; он удаляется в `finally` при любом исходе.
// Внешние процессы запускаются без shell, с таймаутом (SIGKILL), stderr
// обрезается — в сообщение об ошибке попадает только короткая строка poppler
// (без временных путей); таймаут называется таймаутом. `signal` вызывающего
// убивает процесс (Node шлёт SIGTERM) и даёт `RdAbortedError`; процесс может
// ещё дописывать файлы, поэтому удаление каталога повторяется.
//
// `pdfunite` недетерминирован (внутри метаданные и порядок объектов), поэтому
// результат вырезки нельзя пересобрать при отправке: его байты хранятся.

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TOOL_TIMEOUT_MS = 60_000;

/** Опции вызова: срок вызывающего и (для тестов) свой таймаут процесса. */
export type PdfToolOptions = { signal?: AbortSignal; timeoutMs?: number };

/**
 * Сборка прервана вызывающим (`AbortSignal`): окно закрыли, истёк срок запроса.
 * Не блокировка состава — повторять с теми же данными имеет смысл.
 */
export class RdAbortedError extends Error {
  constructor() {
    super('Сборка превью прервана: запрос отменён или истёк его срок');
    this.name = 'RdAbortedError';
  }
}

/** Ошибка poppler / отсутствие утилиты — текст безопасен для окна (без байтов файла). */
export class PdfToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PdfToolError';
  }
}

const formatDuration = (ms: number): string => (ms >= 1000 ? `${ms / 1000} с` : `${ms} мс`);

/** Временные пути в сообщение для окна не попадают. */
const stripTempPaths = (text: string): string => text.replace(/\S*rd-pdf-[A-Za-z0-9]+\/?/g, '');

function run(tool: string, args: string[], opts: PdfToolOptions): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? TOOL_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    execFile(
      tool,
      args,
      {
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 1024 * 1024,
        // Срок вызывающего: отмена убивает процесс, каталог уберёт `finally`.
        ...(opts.signal ? { signal: opts.signal } : {}),
        // Числа и подписи poppler не переводит, но язык вывода фиксируем.
        env: { ...process.env, LC_ALL: 'C' },
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve(stdout);
          return;
        }
        if (opts.signal?.aborted || err.name === 'AbortError') {
          reject(new RdAbortedError());
          return;
        }
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(new PdfToolError(`${tool} не найден: poppler-utils не установлен`));
          return;
        }
        // Убит по таймауту: stderr при этом обычно пуст, а err.message содержит
        // команду с временным путём — в окно идёт только суть.
        if (err.killed) {
          reject(new PdfToolError(`${tool}: превышен срок ${formatDuration(timeoutMs)}`));
          return;
        }
        const detail = stripTempPaths(String(stderr).trim().split('\n')[0] ?? '')
          .trim()
          .slice(0, 200);
        reject(new PdfToolError(`${tool}: ${detail || 'завершился с ошибкой'}`));
      },
    );
  });
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'rd-pdf-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(
      () => undefined,
    );
  }
}

/** Число листов PDF (`pdfinfo`). Нечитаемый или зашифрованный файл — `PdfToolError`. */
export async function pdfPageCount(buf: Buffer, opts: PdfToolOptions = {}): Promise<number> {
  if (opts.signal?.aborted) throw new RdAbortedError();
  return withTempDir(async (dir) => {
    const path = join(dir, 'in.pdf');
    await writeFile(path, buf);
    const out = await run('pdfinfo', [path], opts);
    const m = /^Pages:\s+(\d+)\s*$/m.exec(out);
    const n = m ? Number(m[1]) : 0;
    if (!Number.isInteger(n) || n < 1)
      throw new PdfToolError('pdfinfo: число листов не определено');
    return n;
  });
}

/**
 * Вырезает листы (нумерация с 1) в заданном порядке и склеивает в один PDF.
 * Все номера обязаны лежать в `1..pageCount` — это проверяет вызывающий.
 */
export async function cutPdfPages(
  buf: Buffer,
  pages: number[],
  opts: PdfToolOptions = {},
): Promise<Buffer> {
  if (pages.length === 0) throw new PdfToolError('вырезка: не указаны листы');
  if (opts.signal?.aborted) throw new RdAbortedError();
  return withTempDir(async (dir) => {
    const input = join(dir, 'in.pdf');
    await writeFile(input, buf);

    // Одним вызовом на весь диапазон от минимального до максимального листа;
    // лишние листы уйдут вместе с каталогом.
    const first = Math.min(...pages);
    const last = Math.max(...pages);
    await run(
      'pdfseparate',
      ['-f', String(first), '-l', String(last), input, join(dir, 'p-%d.pdf')],
      opts,
    );

    const parts = pages.map((p) => join(dir, `p-${p}.pdf`));
    if (parts.length === 1) return readFile(parts[0]!);

    const merged = join(dir, 'out.pdf');
    await run('pdfunite', [...parts, merged], opts);
    return readFile(merged);
  });
}
