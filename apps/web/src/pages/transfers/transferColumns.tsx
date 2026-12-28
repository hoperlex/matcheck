// Столбцы списка перемещений и карточка для телефона — общие для «Операций» и «Моих
// материалов». Вид — как у «Ожидаемых» в «Приёмке»: обычный шрифт, по две строки в ячейке,
// строки одной высоты.

import { Card, Space, Tag, Typography } from 'antd';
import type { TransferListItem } from '@matcheck/contracts';
import { formatDateTimeRu, mskDate } from '../../shared/utils/formatRu';
import { TwoLineCell } from '../../shared/ui/TwoLineCell';
import type { ToolColumn } from '../../shared/ui/columnTools';
import { sideTitle } from './sides';
import { flagLabels, isAlarm, lastEventText, stateLabel, transferNo } from './transferLabels';

export type TransferColumnKey = 'no' | 'date' | 'kind' | 'from' | 'to' | 'items' | 'state' | 'last';

const kindTitle = (r: TransferListItem) => (r.sameSite ? 'На объекте' : 'Между объектами');
const viaText = (r: TransferListItem) => (r.viaCentral ? 'через Центральный склад' : '');
const siteText = (s: { code: string; name: string }) => `${s.code} · ${s.name}`;
const itemsText = (r: TransferListItem) =>
  r.assetsCount > 0 ? `${r.itemsCount} (ОС ${r.assetsCount})` : String(r.itemsCount);

function Flags({ row }: { row: TransferListItem }) {
  return flagLabels(row.flags, row.sameSite).map((f, n) => (
    <span key={f.key}>
      {n ? ' · ' : ''}
      {isAlarm(f) ? (
        <Typography.Text type="danger" style={{ fontSize: 'inherit', lineHeight: 'inherit' }}>
          {f.label}
        </Typography.Text>
      ) : (
        f.label
      )}
    </span>
  ));
}
const flagsText = (r: TransferListItem) => flagLabels(r.flags, r.sameSite).map((f) => f.label).join(' · ');

function StateTag({ row, compact }: { row: TransferListItem; compact?: boolean }) {
  const s = stateLabel(row.state, row.sameSite);
  // compact — в таблице: бейдж и строка пометок вместе не выше двух строк соседних ячеек.
  return (
    <Tag color={s.color} style={{ marginInlineEnd: 0, ...(compact ? { display: 'table', lineHeight: '16px' } : {}) }}>
      {s.label}
    </Tag>
  );
}

/** extra — воронки списка с сервера; без них сортировка и фильтры — по tools, на странице. */
export function transferColumns(
  extra: Partial<Record<TransferColumnKey, Partial<ToolColumn<TransferListItem>>>> = {},
): ToolColumn<TransferListItem>[] {
  // Обрезкой и подсказками занимается TwoLineCell, а не столбец.
  const column = (key: TransferColumnKey, c: ToolColumn<TransferListItem>): ToolColumn<TransferListItem> => ({
    key,
    ellipsis: false,
    ...c,
    ...extra[key],
  });
  return [
    column('no', {
      title: 'Номер',
      width: 90,
      tools: { text: (r) => String(r.displayId), sortValue: (r) => r.displayId, filter: false },
      render: (_, r) => r.displayId,
    }),
    column('date', {
      title: 'Дата',
      width: 110,
      tools: { date: (r) => r.createdAt, sortValue: (r) => r.createdAt },
      render: (_, r) => mskDate(r.createdAt),
    }),
    column('kind', {
      title: 'Вид',
      width: 165,
      tools: { text: kindTitle },
      render: (_, r) => <TwoLineCell top={kindTitle(r)} bottom={viaText(r)} />,
    }),
    column('from', {
      title: 'От кого',
      tools: { text: (r) => [sideTitle(r.from), siteText(r.from.site)] },
      render: (_, r) => <TwoLineCell top={sideTitle(r.from)} bottom={siteText(r.from.site)} />,
    }),
    column('to', {
      title: 'Кому',
      tools: { text: (r) => [sideTitle(r.to), siteText(r.to.site)] },
      render: (_, r) => <TwoLineCell top={sideTitle(r.to)} bottom={siteText(r.to.site)} />,
    }),
    column('items', {
      title: 'Позиций',
      width: 105,
      tools: { text: itemsText, sortValue: (r) => r.itemsCount, filter: false },
      render: (_, r) => itemsText(r),
    }),
    column('state', {
      title: 'Статус',
      width: 230,
      tools: { text: (r) => stateLabel(r.state, r.sameSite).label },
      // Без пометок передаём пустоту, а не пустой компонент: иначе строка таблицы была бы ниже.
      render: (_, r) => (
        <TwoLineCell
          top={<StateTag row={r} compact />}
          bottom={flagsText(r) ? <Flags row={r} /> : null}
          bottomTip={flagsText(r)}
        />
      ),
    }),
    column('last', {
      title: 'Последнее действие',
      width: 300,
      tools: { text: lastEventText, sortValue: (r) => r.lastEvent?.at ?? '', filter: false },
      render: (_, r) => <TwoLineCell top={lastEventText(r)} bottom={r.lastEvent ? formatDateTimeRu(r.lastEvent.at) : ''} />,
    }),
  ];
}

/** Заявка на телефоне — карточкой, как документы в «Приёмке». */
export function TransferListCard({ row: r }: { row: TransferListItem }) {
  const small = { fontSize: 12 } as const;
  const side = (s: TransferListItem['from']) => `${s.site.code} · ${sideTitle(s)}`;
  return (
    <Card style={{ width: '100%' }} size="small">
      <Space direction="vertical" size={4} style={{ width: '100%' }}>
        <Space wrap size={[8, 4]}>
          <Typography.Text>{transferNo(r.displayId)}</Typography.Text>
          <Typography.Text type="secondary">{mskDate(r.createdAt)}</Typography.Text>
          <StateTag row={r} />
        </Space>
        <Typography.Text>
          {side(r.from)} → {r.sameSite ? sideTitle(r.to) : side(r.to)}
        </Typography.Text>
        <Typography.Text type="secondary" style={small}>
          {[kindTitle(r), viaText(r), `${r.itemsCount} поз.`].filter(Boolean).join(' · ')}
        </Typography.Text>
        {flagsText(r) ? (
          <Typography.Text type="secondary" style={small}>
            <Flags row={r} />
          </Typography.Text>
        ) : null}
        <Typography.Text type="secondary" style={small}>
          {lastEventText(r)}
          {r.lastEvent ? `, ${formatDateTimeRu(r.lastEvent.at)}` : ''}
        </Typography.Text>
      </Space>
    </Card>
  );
}
