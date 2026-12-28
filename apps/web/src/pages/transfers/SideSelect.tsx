import { Select, Typography } from 'antd';
import type { CSSProperties } from 'react';
import { useBreakpoint } from '../../shared/hooks/useBreakpoint';
import { plural } from '../warehouses/shared';
import type { SideRef } from './sides';
import type { SideGroup, SideOption } from './useSideOptions';

/** Один список сторон с поиском: МОЛ · Подрядчики. */
export function SideSelect({
  value,
  groups,
  onChange,
  placeholder,
  loading,
  failed,
  disabled,
  allowClear = false,
  exclude,
  style,
  size,
  ariaLabel,
}: {
  value: SideRef | null;
  groups: SideGroup[];
  onChange: (ref: SideRef | null) => void;
  placeholder: string;
  loading?: boolean;
  /** Список не загрузился: пустой он не потому, что выбирать некого. */
  failed?: boolean;
  disabled?: boolean;
  allowClear?: boolean;
  /** Недоступный вариант: отправитель в «Кому». */
  exclude?: SideRef | null;
  style?: CSSProperties;
  size?: 'small' | 'middle';
  ariaLabel: string;
}) {
  const phone = useBreakpoint() === 'mobile';
  return (
    <Select<SideRef, SideOption>
      aria-label={ariaLabel}
      showSearch
      allowClear={allowClear}
      size={size}
      placeholder={placeholder}
      style={{ width: '100%', ...style }}
      // На телефоне список шириной с поле: 420px вышли бы за край экрана.
      popupMatchSelectWidth={phone ? true : 420}
      listHeight={360}
      value={value ?? undefined}
      onChange={(v?: SideRef) => onChange(v ?? null)}
      loading={loading}
      disabled={disabled}
      optionFilterProp="label"
      notFoundContent={
        loading ? 'Загружаем…' : failed ? 'Список не загрузился — закройте форму и откройте снова' : 'Ничего не найдено'
      }
      options={
        groups.map((g) => ({
          label: g.label,
          options: g.options.map((o) => ({ ...o, disabled: o.disabled || (!!exclude && o.value === exclude) })),
        })) as unknown as SideOption[]
      }
      optionRender={(o) => {
        const n = o.data.positions;
        return (
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
            <span style={{ whiteSpace: 'normal' }}>{o.data.label}</span>
            {n === undefined ? null : (
              <Typography.Text type="secondary" style={{ flex: 'none' }}>
                {n ? `${n.toLocaleString('ru-RU')} ${plural(n, 'позиция', 'позиции', 'позиций')}` : 'нет остатка'}
              </Typography.Text>
            )}
          </div>
        );
      }}
    />
  );
}
