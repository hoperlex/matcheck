// Позиция списком на телефоне: отметка — нажатием в любое место карточки, количество всегда на
// виду справа. Столбцы таблицы на узком экране уходили за правый край вместе с количеством.

import type { CSSProperties, ReactNode } from 'react';
import { Checkbox, Typography } from 'antd';

const CARD: CSSProperties = {
  display: 'flex',
  alignItems: 'stretch',
  borderRadius: 8,
  marginBottom: 8,
};

export function PickCard({
  name,
  qty,
  unit,
  notes,
  checked = false,
  disabled = false,
  onChange,
  aside,
}: {
  name: ReactNode;
  qty: ReactNode;
  unit: string;
  /** Пояснения под названием: инв. номер, «доступно», причина запрета. */
  notes?: ReactNode;
  checked?: boolean;
  disabled?: boolean;
  /** Нет — отмечать нечего, карточка только для чтения. */
  onChange?: (on: boolean) => void;
  /** Кнопка справа — вне зоны отметки. */
  aside?: ReactNode;
}) {
  const body = (
    <span style={{ display: 'flex', gap: 12, justifyContent: 'space-between' }}>
      <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{name}</span>
      <span style={{ flex: 'none', maxWidth: '45%', textAlign: 'right' }}>
        <b style={{ fontSize: 16 }}>{qty}</b> {unit}
      </span>
    </span>
  );
  return (
    <div style={{ ...CARD, background: checked ? '#e6f4ff' : '#fff', border: `1px solid ${checked ? '#1677ff' : '#dadce0'}` }}>
      <div style={{ flex: 1, minWidth: 0, padding: onChange ? 0 : 12 }}>
        {onChange ? (
          <Checkbox
            className="mc-pick"
            style={{ display: 'flex', padding: 12 }}
            checked={checked}
            disabled={disabled}
            onChange={(e) => onChange(e.target.checked)}
          >
            {body}
          </Checkbox>
        ) : (
          body
        )}
        {notes ? <div style={{ padding: onChange ? '0 12px 10px 36px' : '4px 0 0', fontSize: 13 }}>{notes}</div> : null}
      </div>
      {aside ? <div style={{ flex: 'none', display: 'flex', alignItems: 'center' }}>{aside}</div> : null}
      {/* Подпись занимает всю ширину карточки, квадрат отметки — у первой строки названия. */}
      <style>{`.mc-pick > span:last-child{flex:1;min-width:0;padding-inline-end:0}.mc-pick .ant-checkbox{align-self:flex-start;top:3px;transform:scale(1.25)}`}</style>
    </div>
  );
}

/** Серая строка-пояснение в карточке. */
export const CardNote = ({ children }: { children: ReactNode }) => (
  <div>
    <Typography.Text type="secondary" style={{ fontSize: 13 }}>
      {children}
    </Typography.Text>
  </div>
);
