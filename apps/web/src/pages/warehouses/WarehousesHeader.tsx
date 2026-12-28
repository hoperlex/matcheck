// Верх раздела «Склады»: заголовок и вкладки. Один и тот же в списках и на странице
// человека — вкладки видны всегда, и понятно, куда вернёшься.

import type { ReactNode } from 'react';
import { Popover, Tabs, Typography } from 'antd';
import { QuestionCircleOutlined } from '@ant-design/icons';
import { ruDay } from '../../services/warehouses';
import { useBreakpoint } from '../../shared/hooks/useBreakpoint';

export type WarehouseTab = 'mol' | 'contractor' | 'sites' | 'items';
export const WAREHOUSE_TABS: { key: WarehouseTab; label: string }[] = [
  { key: 'mol', label: 'Ответственные (МОЛ)' },
  { key: 'contractor', label: 'Подрядчики' },
  { key: 'sites', label: 'Объекты' },
  { key: 'items', label: 'Все позиции' },
];
export const readTab = (raw: string | null): WarehouseTab =>
  WAREHOUSE_TABS.find((t) => t.key === raw)?.key ?? 'mol';

/** Как получается остаток — одной подсказкой вместо текста под каждой таблицей. */
export function HowCounted() {
  return (
    <Popover
      trigger={['hover', 'click']}
      placement="bottomRight"
      title="Как считается остаток"
      content={
        <div style={{ maxWidth: 'min(440px, calc(100vw - 48px))' }}>
          <p style={{ margin: '0 0 8px' }}>
            Остаток на начало (ноль или загрузка из 1С) + приёмки на человека или подрядчика + получено − передано
            перемещениями.
          </p>
          <p style={{ margin: '0 0 8px' }}>
            Пока груз в пути, он числится за отправителем; у получателя появляется после подтверждения приёмки.
          </p>
          <p style={{ margin: 0 }}>
            Вывоз с объекта и расход на работы остаток не уменьшают. Услуги доставки, перевозки, погрузки и разгрузки
            материалом не считаются.
          </p>
        </div>
      }
    >
      <Typography.Text type="secondary" style={{ cursor: 'help', whiteSpace: 'nowrap', fontSize: 13 }}>
        Как считается <QuestionCircleOutlined />
      </Typography.Text>
    </Popover>
  );
}

export function WarehouseTabs({ active, onTab }: { active: WarehouseTab; onTab: (tab: WarehouseTab) => void }) {
  return (
    <Tabs
      className="mc-wh-tabs"
      activeKey={active}
      // Не onChange: на странице человека щелчок по выделенной вкладке тоже ведёт в список.
      onTabClick={(k) => onTab(k as WarehouseTab)}
      items={WAREHOUSE_TABS}
    />
  );
}

export function WarehousesHeader({
  active,
  onTab,
  startDate,
  startAction,
}: {
  active: WarehouseTab;
  onTab: (tab: WarehouseTab) => void;
  startDate: string | null | undefined;
  startAction?: ReactNode;
}) {
  const wide = useBreakpoint() === 'desktop';
  return (
    <div style={{ display: 'flex', alignItems: 'center', columnGap: 24, flexWrap: 'wrap' }}>
      <Typography.Title level={4} style={{ margin: 0 }}>
        Склады
      </Typography.Title>
      {wide ? (
        <div style={{ flex: '1 1 480px', minWidth: 0 }}>
          <WarehouseTabs active={active} onTab={onTab} />
        </div>
      ) : null}
      <div style={{ display: 'flex', alignItems: 'center', columnGap: 16, marginInlineStart: 'auto' }}>
        <HowCounted />
        {startDate ? (
          <Typography.Text type="secondary" style={{ whiteSpace: 'nowrap', fontSize: 13 }}>
            Учёт ведётся с {ruDay(startDate)}
          </Typography.Text>
        ) : null}
        {startAction}
      </div>
    </div>
  );
}
