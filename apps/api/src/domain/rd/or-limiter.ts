// Ограничитель процесса для извлечения через OpenRouter (окно RD) — по образцу
// `limiter.ts`: одна активная задача, очередь из двух, всё сверх —
// `LimiterBusyError` (маршрут отвечает 503 `limiter_busy`).
//
// Отдельный от `limiter.ts` (там сборка и отправка в RD): у извлечения свои ресурсы
// (рендер листов в poppler, вызов модели до 4 минут), и долгий вызов модели не должен
// занимать слот отправки, а отправка — слот извлечения. Поведение `limiter.ts` не менялось.
//
// Отличие от `rdSlot`: место можно ЗАБРОНИРОВАТЬ заранее (`reserveRdOrSlot`), а дождаться
// слота позже (`ticket.ready`). Маршруту это нужно, чтобы отказ «занято» пришёл ДО
// захвата попытки (строки попытки при отказе нет), а ожидание в очереди шло уже ПОСЛЕ
// захвата (повторный запрос на тот же прогон получит 409 сразу, а не встанет в очередь
// за первым и не создаст вторую попытку). Правила те же, что у `limiter.ts`: слот
// передаётся из рук в руки, новая задача не проскакивает мимо очереди.

import { LimiterBusyError } from '../../lib/bounded-limiter.js';

export { LimiterBusyError };

const CONCURRENCY = 1;
const MAX_QUEUE = 2;

type TicketState = 'waiting' | 'active' | 'released';

export type RdOrSlotTicket = {
  /** Слот выдан. У уже активного билета разрешён сразу; у ожидающего, чей билет отпущен, — не разрешается. */
  ready: Promise<void>;
  /** Отдать слот (или место в очереди). Повторный вызов ничего не делает. */
  release(): void;
};

type Entry = { state: TicketState; grant: () => void };

let active = 0;
const waiting: Entry[] = [];

/**
 * Забронировать слот: свободен — билет активен сразу; занят — место в очереди; очередь
 * заполнена — `LimiterBusyError` (синхронно, ничего не занимается).
 */
export function reserveRdOrSlot(): RdOrSlotTicket {
  let grant: () => void = () => undefined;
  const entry: Entry = { state: 'waiting', grant: () => grant() };
  let ready: Promise<void>;
  if (active < CONCURRENCY) {
    active += 1;
    entry.state = 'active';
    ready = Promise.resolve();
  } else {
    if (waiting.length >= MAX_QUEUE) throw new LimiterBusyError();
    ready = new Promise<void>((resolve) => {
      grant = resolve;
    });
    waiting.push(entry);
  }
  return {
    ready,
    release() {
      if (entry.state === 'released') return;
      if (entry.state === 'waiting') {
        // Из очереди — место освобождается сразу для других.
        const index = waiting.indexOf(entry);
        if (index !== -1) waiting.splice(index, 1);
        entry.state = 'released';
        return;
      }
      entry.state = 'released';
      const next = waiting.shift();
      if (next) {
        next.state = 'active';
        next.grant();
      } else {
        active -= 1;
      }
    },
  };
}

/** Работа в слоте целиком (бронь, ожидание, задача, возврат слота) — для тестов и простых вызовов. */
export const rdOrSlot = Object.assign(
  async <T>(task: () => Promise<T>): Promise<T> => {
    const ticket = reserveRdOrSlot();
    try {
      await ticket.ready;
      return await task();
    } finally {
      ticket.release();
    }
  },
  { stats: () => ({ active, queued: waiting.length }) },
);
