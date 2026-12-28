// Нижние вкладки «Пользователя» на телефоне: «Материалы · Перемещения · История» — то же, что
// вкладки страницы «Мои материалы» на компьютере, под большим пальцем и всегда на виду.

import { Badge } from 'antd';
import { AppstoreOutlined, HistoryOutlined, SwapOutlined } from '@ant-design/icons';
import { useLocation, useNavigate } from 'react-router-dom';
import { MY_MATERIALS_PATH } from './navItems';

const TABS = [
  { key: 'materials', label: 'Материалы', Icon: AppstoreOutlined },
  { key: 'transfers', label: 'Перемещения', Icon: SwapOutlined },
  { key: 'history', label: 'История', Icon: HistoryOutlined },
] as const;

export function MemberTabs({ awaiting }: { awaiting: number }) {
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const params = new URLSearchParams(search);
  const current = pathname === MY_MATERIALS_PATH ? (params.get('tab') ?? 'materials') : null;

  const open = (key: string) => {
    // Объект и поиск остаются: человек смотрит те же материалы на соседней вкладке.
    const next = pathname === MY_MATERIALS_PATH ? params : new URLSearchParams();
    if (key === 'materials') next.delete('tab');
    else next.set('tab', key);
    next.delete('page');
    const qs = next.toString();
    navigate(`${MY_MATERIALS_PATH}${qs ? `?${qs}` : ''}`);
  };

  return (
    <nav
      aria-label="Разделы"
      style={{
        flex: 'none',
        display: 'grid',
        gridTemplateColumns: 'repeat(3, 1fr)',
        background: '#fff',
        borderTop: '1px solid #dadce0',
        paddingBottom: 'env(safe-area-inset-bottom)',
      }}
    >
      {TABS.map(({ key, label, Icon }) => {
        const active = current === key;
        const count = key === 'transfers' ? awaiting : 0;
        return (
          <button
            key={key}
            type="button"
            aria-current={active ? 'page' : undefined}
            aria-label={count ? `${label}, ждут подтверждения: ${count}` : label}
            onClick={() => open(key)}
            style={{
              height: 56,
              border: 0,
              background: 'none',
              font: 'inherit',
              fontSize: 13,
              fontWeight: active ? 600 : 400,
              color: active ? '#1677ff' : '#52525b',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 3,
              cursor: 'pointer',
            }}
          >
            <Badge count={count} size="small" offset={[6, 0]}>
              <Icon style={{ fontSize: 21, color: active ? '#1677ff' : '#52525b' }} />
            </Badge>
            {label}
          </button>
        );
      })}
    </nav>
  );
}
