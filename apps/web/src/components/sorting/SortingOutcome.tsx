import { Alert, Button, Modal, Spin, Typography } from 'antd';
import type { UseMutationResult } from '@tanstack/react-query';
import type { SortingRunRequest, SortingRunResponse } from '@matcheck/contracts';
import { SortingResultView } from './SortingResultView';

export type SortingRun = UseMutationResult<SortingRunResponse, Error, SortingRunRequest>;

/**
 * Исход вызова `POST /sorting/run`: ждём / ошибка сервера (его `message`) / результат.
 * «Повторить» — только по нажатию: автоповторов нет.
 */
export function SortingOutcome({ run }: { run: SortingRun }) {
  if (run.isPending) {
    return (
      <div style={{ textAlign: 'center', padding: 24 }}>
        <Spin />{' '}
        <Typography.Text type="secondary">
          Сортируем строки… Документ до 25 строк — два вызова модели, обычно меньше минуты.
        </Typography.Text>
      </div>
    );
  }
  if (run.error) {
    const body = run.variables;
    return (
      <Alert
        type="error"
        showIcon
        message="Не удалось отсортировать строки"
        description={run.error.message}
        action={
          body ? (
            <Button size="small" onClick={() => run.mutate(body)}>
              Повторить
            </Button>
          ) : undefined
        }
      />
    );
  }
  if (run.data) return <SortingResultView classification={run.data.classification} />;
  return null;
}

/**
 * Окно «Группы (бета)» поверх карточки. Данные (мутация) и видимость (`open`) раздельны:
 * закрытие меняет только `open`, а сброс результата и возврат фокуса внешней модалке —
 * в `afterClose` (иначе ESC внешнего окна перестаёт работать, см. карточку документа).
 *
 * «Перезапустить» внизу окна — тот же запрос ещё раз (и после результата, и после ошибки),
 * без закрытия окна. Пока запрос идёт — кнопка занята.
 */
export function SortingModal({
  open,
  run,
  onClose,
  afterClose,
}: {
  open: boolean;
  run: SortingRun;
  onClose: () => void;
  afterClose: () => void;
}) {
  return (
    <Modal
      open={open}
      title="Группы (бета)"
      onCancel={onClose}
      afterClose={afterClose}
      footer={
        <Button
          disabled={!run.variables}
          loading={run.isPending}
          onClick={() => {
            if (run.variables) run.mutate(run.variables);
          }}
        >
          Перезапустить
        </Button>
      }
      width={1400}
      destroyOnHidden
    >
      <SortingOutcome run={run} />
    </Modal>
  );
}
