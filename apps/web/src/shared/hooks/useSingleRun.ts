import { useRef } from 'react';

/**
 * Второе нажатие, пока первое не отработало, пропускаем. Кнопка с `loading` гаснет только после
 * перерисовки: быстрое двойное касание успевало отправить запрос дважды и показать два сообщения.
 */
export function useSingleRun(): (run: () => Promise<void>) => Promise<void> {
  const running = useRef(false);
  return async (run) => {
    if (running.current) return;
    running.current = true;
    try {
      await run();
    } finally {
      running.current = false;
    }
  };
}
