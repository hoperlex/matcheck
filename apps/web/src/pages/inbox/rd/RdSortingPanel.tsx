import { useEffect, useRef } from 'react';
import { Alert, Button, Space, Typography } from 'antd';
import { SORTING_MAX_ROWS, type SortingInputRow } from '@matcheck/contracts';
import { SortingOutcome } from '../../../components/sorting/SortingOutcome';
import { useSortingRun } from '../../../services/sorting';

export interface RdSortingPanelProps {
  /** Строки на сортировку — позиции результата OpenRouter (`itemsToSortingRows`), в порядке ответа. */
  rows: SortingInputRow[];
  /** `all` — «Сортировать строки» (все позиции, сортировка сразу); `selected` — «На сортировку». */
  scope: 'all' | 'selected';
  /** Вернуться к позициям (выбор сохраняется). */
  onBack: () => void;
}

/**
 * Панель «На сортировку»: открывается вместо содержимого вкладки «Документ». Показывает,
 * сколько позиций уйдёт, «Назад» и «Сортировать» → `POST /sorting/run` с `{ rows }`, и
 * результат (`SortingResultView`) прямо в панели. Справочник берёт сервер; ничего не
 * сохраняется — результат пропадает с «Назад» или закрытием окна.
 *
 * «Сортировать строки» (все позиции) сортирует сразу: это то же нажатие, второго не нужно.
 */
export function RdSortingPanel({ rows, scope, onBack }: RdSortingPanelProps) {
  const run = useSortingRun();
  const tooMany = rows.length > SORTING_MAX_ROWS;
  const canRun = rows.length > 0 && !tooMany;
  const sort = () => run.mutate({ rows });

  // Ровно один раз на открытие панели кнопкой «Сортировать строки». Ref, а не состояние:
  // переживает повторный эффект StrictMode, и второй вызов не уходит.
  const autoStarted = useRef(false);
  useEffect(() => {
    if (scope !== 'all' || !canRun || autoStarted.current) return;
    autoStarted.current = true;
    run.mutate({ rows });
    // Только при открытии панели: дальше — «Сортировать» по нажатию.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Space wrap>
        <Button onClick={onBack}>Назад</Button>
        <Button type="primary" disabled={!canRun} loading={run.isPending} onClick={sort}>
          {run.data || run.error ? 'Сортировать заново' : 'Сортировать'}
        </Button>
        <Typography.Text>
          {scope === 'all'
            ? `Все позиции документа: ${rows.length}.`
            : `Выбрано позиций: ${rows.length}.`}
        </Typography.Text>
      </Space>
      {tooMany && (
        <Alert
          type="warning"
          showIcon
          message={`За один раз — не больше ${SORTING_MAX_ROWS} позиций`}
          description="Вернитесь к позициям и отметьте часть из них."
        />
      )}
      <SortingOutcome run={run} />
    </Space>
  );
}
