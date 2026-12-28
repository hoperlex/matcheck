// Короткий список перемещений карточкой над таблицей: «Ожидаемые перемещения» в «Приёмке»
// и «Ждут вашего подтверждения» в «Моих материалах». Строк нет — карточки нет.

import type { ReactNode } from 'react';
import { Card, Space, Tag, Typography } from 'antd';
import { SwapOutlined } from '@ant-design/icons';
import type { TransferListItem } from '@matcheck/contracts';
import { stateLabel, transferNo } from './transferLabels';

export function TransfersStrip({
  title,
  rows,
  total = rows.length,
  route,
  note,
  onOpen,
  style,
}: {
  title: string;
  rows: readonly TransferListItem[];
  /** Сколько всего, если показаны не все. */
  total?: number;
  route: (t: TransferListItem) => ReactNode;
  /** Пояснение в конце строки. */
  note?: (t: TransferListItem) => ReactNode;
  onOpen: (t: TransferListItem) => void;
  style?: React.CSSProperties;
}): JSX.Element | null {
  if (!rows.length) return null;
  return (
    <Card
      size="small"
      style={{ marginBottom: 12, borderColor: '#87e8de', ...style }}
      title={
        <Space>
          <SwapOutlined />
          <span>{title}</span>
          <Typography.Text type="secondary" style={{ fontWeight: 400 }}>
            {total}
          </Typography.Text>
        </Space>
      }
    >
      <Space direction="vertical" size={4} style={{ width: '100%' }}>
        {rows.map((t) => {
          const s = stateLabel(t.state, t.sameSite);
          return (
            <a key={t.id} onClick={() => onOpen(t)} style={{ display: 'block' }}>
              <Space wrap size={6}>
                <span>{transferNo(t.displayId)}</span>
                <span>{route(t)}</span>
                <Typography.Text type="secondary">
                  {t.assetsCount > 0 ? `${t.itemsCount} поз. (ОС ${t.assetsCount})` : `${t.itemsCount} поз.`}
                </Typography.Text>
                <Tag color={s.color} style={{ marginInlineEnd: 0 }}>
                  {s.label}
                </Tag>
                {note?.(t)}
              </Space>
            </a>
          );
        })}
        {total > rows.length ? (
          <Typography.Text type="secondary">и ещё {total - rows.length}</Typography.Text>
        ) : null}
      </Space>
    </Card>
  );
}
