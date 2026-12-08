import { Select, Space, Typography } from 'antd';
import type { RdOrExtraction } from '@matcheck/contracts';
import { fmtDateTime, fmtMs } from './rdLabels';
import { attemptStateText } from './rdProgress';

/**
 * Переключатель попытки извлечения: общий для вкладок «Документ» и «JSON». Подпись попытки —
 * номер, итог (готово / ошибка с кодом / идёт), когда и сколько шла.
 */
export function RdAttemptSelect({
  attempts,
  value,
  onChange,
}: {
  attempts: readonly RdOrExtraction[];
  value: number | null;
  onChange: (attemptNo: number) => void;
}) {
  return (
    <Space wrap size={8} style={{ marginBottom: 12 }}>
      <Typography.Text type="secondary">Попытка извлечения:</Typography.Text>
      <Select
        aria-label="Попытка извлечения"
        size="small"
        // Не шире контейнера: на телефоне (~390 px) выбор остаётся внутри окна, подпись обрезается.
        style={{ width: 'min(420px, calc(100vw - 96px))' }}
        value={value ?? undefined}
        onChange={onChange}
        options={attempts.map((a) => ({
          value: a.attemptNo,
          label: `№${a.attemptNo} — ${attemptStateText(a)} · ${fmtDateTime(a.startedAt)}${
            a.latencyMs !== null ? ` · ${fmtMs(a.latencyMs)}` : ''
          }`,
        }))}
      />
    </Space>
  );
}
