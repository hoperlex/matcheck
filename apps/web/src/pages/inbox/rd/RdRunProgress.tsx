import { Alert, Button, Popconfirm, Space, Spin } from 'antd';
import type { RdRunDetail } from '@matcheck/contracts';
import { RD_POLL_MS } from '../../../services/rdExtraction';
import { fmtDateTime } from './rdLabels';
import { finishedFilesCount } from './rdProgress';
import { RdExtractionRow } from './RdExtractionRow';
import { RdFilesProgress } from './RdFilesProgress';

/**
 * Ход отправленного прогона (RD OCR v1): строка на файл — состояние заявки RD, причина
 * ожидания, листов готово из всего, «ждёт места в очереди RD до HH:MM»; затем строка
 * «Извлечение OpenRouter» («ждёт OCR», пока RD не вернул текст по всем файлам). Данные —
 * `ocrRequests[].lastStatus`, который сервер сохранил при опросе; сам опрос — в окне
 * (`GET /runs/:id` раз в 5 с).
 */
export function RdRunProgress({
  run,
  cancelling,
  onCancel,
}: {
  run: RdRunDetail;
  cancelling: boolean;
  onCancel: () => void;
}) {
  const now = Date.now();
  const total = run.ocrRequests.length;
  const done = finishedFilesCount(run);
  // Файлы, которые мы ещё не отправили (очередь RD, пауза после отказа): без окна они не уйдут.
  const unsent = run.ocrRequests.filter((r) => r.phase === 'pending');
  // Заявка заведена в RD, а файл не загружен (сбой загрузки): у RD она сгорает через срок
  // ссылки плюс запас, ~20 минут; потом файл закрывается, и нужен новый прогон.
  const unsentRegistered = unsent.some((r) => r.rdRequestId !== null);

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Alert
        type="info"
        showIcon
        icon={<Spin size="small" />}
        message={
          total > 0
            ? `Распознавание в RD: завершено файлов ${done} из ${total}`
            : 'Заявки отправлены, ждём первый ответ RD'
        }
        description={`Состояние обновляется раз в ${RD_POLL_MS / 1000} с. Окно можно закрыть: файлы, которые RD уже принял, он распознает и без окна, а результат заберётся при следующем открытии окна.`}
      />

      {unsent.length > 0 && (
        <Alert
          type="warning"
          showIcon
          message="Не закрывайте окно, пока все файлы не отправлены"
          description={
            <>
              <div>
                {`Неотправленных файлов: ${unsent.length}. Они уходят в RD, только пока окно открыто.`}
              </div>
              {unsentRegistered && (
                <div>
                  Файл, заведённый в RD, но не загруженный, сгорает у RD примерно через 20 минут:
                  тогда он закроется ошибкой, и нужен новый прогон.
                </div>
              )}
            </>
          }
        />
      )}

      <RdFilesProgress run={run} now={now} />

      <RdExtractionRow run={run} extract={null} now={now} />

      <div>
        {run.submittedAt && (
          <div style={{ marginBottom: 8 }}>Отправлено: {fmtDateTime(run.submittedAt)}</div>
        )}
        {run.cancelRequestedAt && (
          <div style={{ marginBottom: 8 }}>
            Отмена запрошена: {fmtDateTime(run.cancelRequestedAt)}
          </div>
        )}
        <Popconfirm
          title="Отменить заявки в RD?"
          description="Если результат файла уже опубликован, отмена его не отменит."
          okText="Отменить заявки"
          cancelText="Нет"
          onConfirm={onCancel}
          disabled={cancelling}
        >
          <Button danger loading={cancelling} disabled={cancelling}>
            Отменить
          </Button>
        </Popconfirm>
      </div>
    </Space>
  );
}
