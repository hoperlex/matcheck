import { useEffect } from 'react';
import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { RdOrExtraction, RdRunDetail } from '@matcheck/contracts';
import { ApiError } from '../../../services/api';
import {
  extractRdRun,
  isRdExtractionAlreadyAttempted,
  isRdExtractionInProgress,
  rdErrorText,
  rdRunKey,
} from '../../../services/rdExtraction';
import { hasLiveAttempt } from './rdProgress';

/**
 * Прогоны, по которым авто-запуск извлечения уже сработал. Привязан к клиенту react-query,
 * а не к компоненту: закрытие окна и повторное открытие (компонент пересоздаётся) второй
 * вызов не дают. Пока ответ ещё не вернулся, деталь прогона в кэше может не знать о
 * попытке — эта защита и держит «ровно один раз на прогон» в одной вкладке; между вкладками и
 * после перезагрузки это держит сервер (авто-запрос идёт с `auto: true`). Повтор — только
 * кнопкой.
 */
const autoStarted = new WeakMap<QueryClient, Set<string>>();

function startedRuns(qc: QueryClient): Set<string> {
  let set = autoStarted.get(qc);
  if (!set) {
    set = new Set();
    autoStarted.set(qc, set);
  }
  return set;
}

/** Попытка в список по номеру: новая — в конец, та же — заменяется. */
function upsertAttempt(list: readonly RdOrExtraction[], a: RdOrExtraction): RdOrExtraction[] {
  return [...list.filter((x) => x.id !== a.id && x.attemptNo !== a.attemptNo), a].sort(
    (x, y) => x.attemptNo - y.attemptNo,
  );
}

export interface RdExtractControl {
  /** Новая попытка извлечения («Извлечь заново»). */
  start: () => void;
  /** Наш запрос `POST /extract` ещё не вернулся. */
  pending: boolean;
  /**
   * Итог последнего запроса, который стоит показать: текст ошибки ворот или сети. `null` —
   * ошибки нет, либо это 409 «уже идёт» (ждём; не ошибка).
   */
  errorText: string | null;
  /** Запрос не дождался ответа (таймаут): попытка могла завершиться, ждём деталь прогона. */
  timedOut: boolean;
  /** Другая вкладка или прошлый запрос держит живую попытку (409): ждём и опрашиваем деталь. */
  waitingForOther: boolean;
  /** Можно запустить новую попытку: OCR готов, вердикт «доступно», живой попытки нет. */
  canStart: boolean;
}

/**
 * Запуск извлечения OpenRouter для завершённого прогона.
 *
 * Авто-запуск — ровно один раз на прогон: `ocrReady && extraction.available &&
 * extractions.length === 0`, окно открыто и деталь свежая (последний запрос детали удался и
 * не идёт перезапрос). Шлёт `{ auto: true }`: сервер откажет, если попытка уже есть.
 * «Извлечь заново» шлёт без `auto`.
 * 409 `extraction_in_progress` — не ошибка: окно ждёт и опрашивает деталь (`onWait`).
 * 409 `extraction_already_attempted` — тоже не ошибка: деталь тихо перечитывается, попытка
 * появится в ней. Ошибки ворот (409 `ocr_not_ready`, 422, 503) возвращаются текстом.
 */
export function useRdExtract({
  run,
  open,
  fresh,
  onWait,
}: {
  run: RdRunDetail;
  open: boolean;
  /**
   * Деталь прогона не устарела: последний запрос детали удался (`status === 'success'`, а не
   * ошибка перезапроса поверх прежних данных) и перезапроса сейчас нет — решает окно.
   */
  fresh: boolean;
  /** Продолжить опрос детали (409 или обрыв ожидания): попытка идёт на сервере. */
  onWait: () => void;
}): RdExtractControl {
  const qc = useQueryClient();

  const mutation = useMutation({
    mutationFn: (opts: { auto: boolean }) => extractRdRun(run.id, opts),
    onSuccess: (res) => {
      qc.setQueryData<RdRunDetail>(rdRunKey(run.id), (old) =>
        old ? { ...old, extractions: upsertAttempt(old.extractions, res.extraction) } : old,
      );
      void qc.invalidateQueries({ queryKey: rdRunKey(run.id) });
    },
    onError: (err) => {
      if (isRdExtractionInProgress(err) || (err instanceof ApiError && err.code === 'timeout')) {
        onWait();
      }
      // Ворота могли что-то изменить (попытка закрыта по аренде), а при 409
      // `extraction_already_attempted` попытка уже есть на сервере: перечитываем деталь.
      void qc.invalidateQueries({ queryKey: rdRunKey(run.id) });
    },
  });
  const { mutate } = mutation;

  const canStart =
    run.phase === 'finished' &&
    run.ocrReady &&
    run.extraction.available &&
    !mutation.isPending &&
    !hasLiveAttempt(run.extractions);

  const wantAuto =
    open &&
    fresh &&
    run.phase === 'finished' &&
    run.ocrReady &&
    run.extraction.available &&
    run.extractions.length === 0 &&
    !mutation.isPending;
  useEffect(() => {
    if (!wantAuto) return;
    const started = startedRuns(qc);
    if (started.has(run.id)) return;
    started.add(run.id);
    mutate({ auto: true });
  }, [wantAuto, qc, run.id, mutate]);

  const err = mutation.error;
  const inProgress = isRdExtractionInProgress(err);
  const timedOut = err instanceof ApiError && err.code === 'timeout';
  const alreadyAttempted = isRdExtractionAlreadyAttempted(err);
  return {
    start: () => mutate({ auto: false }),
    pending: mutation.isPending,
    errorText:
      err && !inProgress && !timedOut && !alreadyAttempted ? rdErrorText(err, 'extract') : null,
    timedOut,
    waitingForOther: inProgress,
    canStart,
  };
}
