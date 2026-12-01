import { useMemo } from 'react';
import { Alert, Button, Descriptions, Popconfirm, Space, Spin, Typography } from 'antd';
import type { RdRunDetail } from '@matcheck/contracts';
import { RD_POLL_MS } from '../../../services/rdExtraction';
import {
  DASH,
  fmtDateTime,
  rdErrorLabel,
  rdRunKindLabel,
  rdStateLabel,
  rdWaitingReasonLabel,
} from './rdLabels';
import { parseRdStatus } from './rdResultParse';
import { RdExecutionBlock } from './RdServiceTab';

/**
 * Ход отправленной заявки (план, п. 1.6): состояние RD, этап, причина ожидания,
 * срок обработки, `execution` по мере закрытия этапов. Данные приходят из
 * `lastStatus` — последнего ответа RD, который сервер сохранил при опросе;
 * сам опрос — в окне (`GET /runs/:id` раз в 5 с).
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
  const status = useMemo(() => parseRdStatus(run.lastStatus), [run.lastStatus]);
  const state = run.rdState ?? status.state;

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Alert
        type="info"
        showIcon
        icon={<Spin size="small" />}
        message={
          state ? `Заявка в RD: ${rdStateLabel(state)}` : 'Заявка отправлена, ждём первый ответ RD'
        }
        description={`Состояние обновляется раз в ${RD_POLL_MS / 1000} с. Окно можно закрыть: прогон доработает, а результат будет здесь.`}
      />

      {run.errorMessage && (
        <Alert
          type="warning"
          showIcon
          message="Не удалось получить состояние у RD"
          description={
            <>
              {run.errorCode && <div>{rdErrorLabel(run.errorCode)}</div>}
              <div>{run.errorMessage}</div>
            </>
          }
        />
      )}

      <Descriptions bordered size="small" column={{ xs: 1, md: 2 }}>
        <Descriptions.Item label="Состояние">{rdStateLabel(state)}</Descriptions.Item>
        <Descriptions.Item label="Этап">
          {status.runKind ? rdRunKindLabel(status.runKind) : DASH}
        </Descriptions.Item>
        <Descriptions.Item label="Ожидание" span="filled">
          {status.waitingReason ? rdWaitingReasonLabel(status.waitingReason) : 'нет'}
        </Descriptions.Item>
        <Descriptions.Item label="Срок обработки до">
          {fmtDateTime(status.deadlineAt)}
        </Descriptions.Item>
        <Descriptions.Item label="Отправлено">{fmtDateTime(run.submittedAt)}</Descriptions.Item>
        {run.cancelRequestedAt && (
          <Descriptions.Item label="Отмена запрошена" span="filled">
            {fmtDateTime(run.cancelRequestedAt)}
          </Descriptions.Item>
        )}
      </Descriptions>

      {status.execution && (
        <div>
          <Typography.Title level={5} style={{ marginTop: 0 }}>
            Выполнение
          </Typography.Title>
          <RdExecutionBlock execution={status.execution} />
        </div>
      )}

      <div>
        <Popconfirm
          title="Отменить заявку в RD?"
          description="Если результат уже опубликован, отмена его не отменит."
          okText="Отменить заявку"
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
