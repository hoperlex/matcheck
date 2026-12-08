import { Alert, Button, Space, Spin, Typography } from 'antd';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { RdRunDetail } from '@matcheck/contracts';
import { fetchRdResult, rdErrorText, rdResultKey } from '../../../services/rdExtraction';
import { rdErrorLabel } from './rdLabels';
import { RdExtractionRow } from './RdExtractionRow';
import { RdResultTabs } from './RdResultTabs';
import { RdServiceTab } from './RdServiceTab';
import { useRdExtract } from './useRdExtract';

/**
 * Завершённый прогон (все файлы закрыты): строка «Извлечение OpenRouter» (авто-запуск, «Извлечь
 * заново») и вкладки результата. Результат OCR и сырые ответы модели забираются отдельным
 * запросом (`GET /runs/:id/result`): тело большое и с данными документа, после закрытия окна в
 * памяти не держится. Закрылась новая попытка извлечения — результат перечитывается (ключ
 * запроса зависит от числа закрытых попыток), старый показ остаётся до прихода нового.
 */
export function RdFinishedView({
  run,
  open,
  fresh,
  rdAvailable,
  creating,
  onNewRun,
  onWait,
}: {
  run: RdRunDetail;
  open: boolean;
  /** Деталь прогона не устарела (нет идущего перезапроса): авто-запуск ждёт свежих данных. */
  fresh: boolean;
  /** RD настроен: можно начать новый прогон. Нет — прошлые результаты остаются доступны. */
  rdAvailable: boolean;
  creating: boolean;
  onNewRun: () => void;
  /** Продолжить опрос детали: попытка извлечения идёт на сервере. */
  onWait: () => void;
}) {
  const extract = useRdExtract({ run, open, fresh, onWait });
  const closedAttempts = run.extractions.filter((a) => a.phase === 'finished').length;

  // Ключ несёт число закрытых попыток: сырой ответ модели попытки отдаёт тот же `GET /result`,
  // что и тела OCR файлов, а отдельного запроса «только ответы модели» у сервера нет — новая
  // попытка перечитывает и тела OCR. Раздельная отдача — правка сервера (хвост карточки).
  const resultQ = useQuery({
    queryKey: [...rdResultKey(run.id), closedAttempts],
    queryFn: () => fetchRdResult(run.id),
    enabled: open && run.hasResult,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    placeholderData: keepPreviousData,
  });

  const now = Date.now();
  const newRunButton = rdAvailable ? (
    <Button type="primary" loading={creating} disabled={creating} onClick={onNewRun}>
      Новый прогон
    </Button>
  ) : null;

  if (!run.hasResult) {
    const canceled = run.rdState === 'canceled';
    return (
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        <Alert
          type={canceled ? 'warning' : 'error'}
          showIcon
          message={canceled ? 'Заявки отменены, результата нет' : 'Прогон завершён без результата'}
          description={
            run.errorCode || run.errorMessage ? (
              <>
                {run.errorCode && <div>{rdErrorLabel(run.errorCode)}</div>}
                {run.errorMessage && <div>{run.errorMessage}</div>}
              </>
            ) : undefined
          }
        />
        {newRunButton && <div>{newRunButton}</div>}
        <RdExtractionRow run={run} extract={extract} now={now} />
        <RdServiceTab run={run} parsed={null} />
      </Space>
    );
  }

  if (resultQ.isLoading || (!resultQ.data && !resultQ.isError)) {
    return (
      <div style={{ textAlign: 'center', padding: 24 }}>
        <Spin /> <Typography.Text type="secondary">Загружаем результат…</Typography.Text>
      </div>
    );
  }
  if (!resultQ.data) {
    return (
      <Alert
        type="error"
        showIcon
        message="Не удалось получить результат"
        description={rdErrorText(resultQ.error)}
        action={<Button onClick={() => void resultQ.refetch()}>Повторить</Button>}
      />
    );
  }
  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      {newRunButton && <div>{newRunButton}</div>}
      <RdExtractionRow run={run} extract={extract} now={now} />
      {resultQ.isError && (
        <Alert
          type="warning"
          showIcon
          message="Не удалось обновить результат"
          description={rdErrorText(resultQ.error)}
          action={<Button onClick={() => void resultQ.refetch()}>Повторить</Button>}
        />
      )}
      <RdResultTabs run={run} result={resultQ.data} />
    </Space>
  );
}
