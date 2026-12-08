import { useMemo, type ReactNode } from 'react';
import { Button, Space, Typography, message } from 'antd';

const PRE_STYLE = {
  margin: 0,
  padding: 8,
  background: '#fafafa',
  border: '1px solid #f0f0f0',
  borderRadius: 4,
  fontSize: 12,
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
  overflow: 'auto',
} as const;

/**
 * JSON с отступами и кнопкой «Копировать» (`navigator.clipboard`). `label` — подпись блока
 * для чтения с экрана и для кнопки («Копировать <label>»). Высота ограничена: длинный ответ
 * прокручивается внутри блока, а не растягивает окно.
 */
export function JsonBlock({
  value,
  label,
  title,
  maxHeight = 520,
  extra,
}: {
  value: unknown;
  label: string;
  /** Заголовок над блоком; нет — только кнопка. */
  title?: ReactNode;
  maxHeight?: number | string;
  extra?: ReactNode;
}) {
  const text = useMemo(() => JSON.stringify(value, null, 2) ?? 'undefined', [value]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      message.success('JSON скопирован');
    } catch {
      message.error('Не удалось скопировать');
    }
  };
  return (
    <div>
      <Space wrap style={{ marginBottom: 8 }}>
        {title && <Typography.Text strong>{title}</Typography.Text>}
        <Button size="small" aria-label={`Копировать ${label}`} onClick={() => void copy()}>
          Копировать
        </Button>
        {extra}
      </Space>
      <pre aria-label={label} style={{ ...PRE_STYLE, maxHeight }}>
        {text}
      </pre>
    </div>
  );
}
