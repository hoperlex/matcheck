// «Приёмка → Ожидаемые»: блок входящих перемещений над ожидаемыми УПД — заявки,
// которые едут на объект (ждут согласования, согласованы, в пути). Клик — карточка
// перемещения, там «Отметить прибытие» / «Подтвердить приёмку». Как блок
// «Ожидаемые перемещения» на планшете получателя.
//
// Объект: один выбранный в фильтре «Ожидаемых» — входящие на него; инспектор —
// свой объект; иначе — все в работе. Переходы на одном объекте не едут — их здесь нет.
// Заявок нет — блока нет.

import { useNavigate, useSearchParams } from 'react-router-dom';
import { Card, Space, Tag, Typography } from 'antd';
import { SwapOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import type { TransferListItem } from '@matcheck/contracts';
import { useAuthStore } from '../../stores/auth';
import { transfersApi, transfersKeys } from '../../services/transfers';
import { stateLabel, transferNo } from './transferLabels';

const INCOMING_STATES = new Set(['requested', 'approved', 'shipped']);
const ORDER: Record<string, number> = { shipped: 0, approved: 1, requested: 2 };

export function IncomingTransfersBlock() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  const selected = (params.get('site') ?? '').split(',').filter(Boolean);
  const siteId =
    selected.length === 1
      ? selected[0]
      : user?.role === 'inspector_kpp'
        ? (user.siteId ?? undefined)
        : undefined;
  const query = {
    bucket: 'active' as const,
    siteId,
    direction: siteId ? ('incoming' as const) : ('any' as const),
    limit: 50,
  };
  const list = useQuery({
    queryKey: transfersKeys.list(query),
    queryFn: () => transfersApi.list(query),
    staleTime: 30_000,
  });
  const rows = (list.data?.items ?? [])
    .filter((t) => !t.sameSite && INCOMING_STATES.has(t.state))
    .sort((a, b) => (ORDER[a.state] ?? 9) - (ORDER[b.state] ?? 9));
  if (!rows.length) return null;

  const open = (t: TransferListItem) => navigate(`/operations?type=transfer&transfer=${t.id}`);
  return (
    <Card
      size="small"
      // Сверху 20: липкая шапка раздела заходит на 12px ниже своего места в потоке
      // (отступ Content) и с меньшим отступом накрывает край карточки.
      style={{ marginTop: 20, marginBottom: 12, borderColor: '#87e8de' }}
      title={
        <Space>
          <SwapOutlined />
          <span>Ожидаемые перемещения</span>
          <Typography.Text type="secondary" style={{ fontWeight: 400 }}>
            {rows.length}
          </Typography.Text>
        </Space>
      }
    >
      <Space direction="vertical" size={4} style={{ width: '100%' }}>
        {rows.map((t) => {
          const s = stateLabel(t.state);
          return (
            <a key={t.id} onClick={() => open(t)} style={{ display: 'block' }}>
              <Space wrap size={6}>
                <b>{transferNo(t.displayId)}</b>
                <span>
                  с {t.fromSite.code}
                  {siteId ? '' : ` → ${t.toSite.code}`}
                </span>
                <Typography.Text type="secondary">
                  {t.assetsCount > 0
                    ? `${t.itemsCount} поз. (ОС ${t.assetsCount})`
                    : `${t.itemsCount} поз.`}
                </Typography.Text>
                <Tag color={s.color} style={{ marginInlineEnd: 0 }}>
                  {s.label}
                </Tag>
                {t.state === 'requested' ? (
                  <Typography.Text type="warning">не согласовано — принять можно</Typography.Text>
                ) : null}
              </Space>
            </a>
          );
        })}
      </Space>
    </Card>
  );
}
