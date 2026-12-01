// Ограничитель процесса для сборки черновика и отправки в RD — по образцу
// `pdfSlot` (routes/delivery-edo.ts, lib/bounded-limiter.ts): тяжёлая работа
// (чтение вложений из S3, poppler, загрузка файлов в RD держат в памяти до
// десятков МБ) идёт по одной, короткая очередь ждёт, всё сверх —
// `LimiterBusyError` (маршрут отвечает 503).
//
// Один на процесс: сборка и отправка делят слот, потому что обе читают файлы
// заявки целиком. Опрос и отмена в слот не входят: файлов заявки они не читают, но опрос
// держит тело результата (до потолка клиента) — его размер ограничивает клиент RD, а не слот.
//
// Свой, а не `createBoundedLimiter`: тот не умеет убирать из очереди ожидающего,
// чей срок истёк, и «мёртвые» записи дали бы живым запросам 503 до своей
// очереди. Правила те же: слот передаётся из рук в руки (освободившаяся задача
// будит следующую, не уменьшая счётчик), новая задача не проскакивает мимо очереди.

import { LimiterBusyError } from '../../lib/bounded-limiter.js';

export { LimiterBusyError };

const CONCURRENCY = 1;
const MAX_QUEUE = 2;

type Waiter = { grant: () => void };

let active = 0;
const waiting: Waiter[] = [];
/** Ожидание слота прервано сроком (отличается от любой ошибки задачи). */
const WAIT_ABORTED = Symbol('rd-slot-wait-aborted');

/** Занять слот: сразу, либо после очереди; `signal` прерывает ожидание и освобождает место в очереди. */
function acquire(signal?: AbortSignal): Promise<void> {
  if (active < CONCURRENCY) {
    active += 1;
    return Promise.resolve();
  }
  if (waiting.length >= MAX_QUEUE) return Promise.reject(new LimiterBusyError());
  return new Promise<void>((resolve, reject) => {
    const waiter: Waiter = {
      grant: () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
    };
    const onAbort = () => {
      const index = waiting.indexOf(waiter);
      // Уже разбужен (слот передан) — задача сама проверит срок и отдаст слот.
      if (index === -1) return;
      waiting.splice(index, 1);
      reject(WAIT_ABORTED);
    };
    waiting.push(waiter);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

function release(): void {
  const next = waiting.shift();
  if (next) next.grant();
  else active -= 1;
}

/** Работа в слоте без срока (тесты занимают слот так, чтобы воспроизвести очередь). */
export const rdSlot = Object.assign(
  async <T>(task: () => Promise<T>): Promise<T> => {
    await acquire();
    try {
      return await task();
    } finally {
      release();
    }
  },
  { stats: () => ({ active, queued: waiting.length }) },
);

/**
 * Работа в слоте с общим сроком `signal`, в который входит и ожидание очереди:
 * у веба свой таймаут (120 с у сборки, 330 с у отправки), и ждать в очереди
 * дольше бюджета нельзя. Срок истёк в очереди — запись из очереди убирается
 * сразу (место свободно для других), вызывающий получает `timeoutError()`. Срок
 * истёк, когда задача уже идёт, — его соблюдает сама задача: ответ не опережает
 * её записи в БД (снятие аренды, причина сбоя).
 */
export async function runInRdSlot<T>(
  signal: AbortSignal,
  task: () => Promise<T>,
  timeoutError: () => Error,
): Promise<T> {
  try {
    await acquire(signal);
  } catch (err) {
    throw err === WAIT_ABORTED ? timeoutError() : err;
  }
  try {
    // Слот передали одновременно со сроком — работу не начинаем.
    if (signal.aborted) throw timeoutError();
    return await task();
  } finally {
    release();
  }
}
