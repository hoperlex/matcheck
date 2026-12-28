// «Приёмка → Ожидаемые»: блок входящих перемещений над ожидаемыми УПД — заявки,
// которые едут на объект (ждут подтверждения, согласованы, в пути). Клик — карточка
// перемещения, там «Отметить прибытие» / «Подтвердить приёмку». Как блок
// «Ожидаемые перемещения» на планшете получателя.
//
// Объект: один выбранный в фильтре «Ожидаемых» — входящие на него; инспектор —
// свой объект; иначе — все в работе. Переходы на одном объекте не едут — их здесь нет.
// Заявок нет — блока нет.

import { useNavigate, useSearchParams } from 'react-router-dom';
import { Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { useAuthStore } from '../../stores/auth';
import { transfersApi, transfersKeys } from '../../services/transfers';
import { TransfersStrip } from './TransfersStrip';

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

  return (
    <TransfersStrip
      title="Ожидаемые перемещения"
      rows={rows}
      // Сверху 20: липкая шапка раздела заходит на 12px ниже своего места в потоке
      // (отступ Content) и с меньшим отступом накрывает край карточки.
      style={{ marginTop: 20 }}
      route={(t) => `с ${t.fromSite.code}${siteId ? '' : ` → ${t.toSite.code}`}`}
      note={(t) =>
        t.state === 'requested' ? (
          <Typography.Text type="warning">не подтверждено — принять можно</Typography.Text>
        ) : null
      }
      onOpen={(t) => navigate(`/operations?type=transfer&transfer=${t.id}`)}
    />
  );
}
