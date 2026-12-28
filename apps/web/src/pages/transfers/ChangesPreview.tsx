// «Что изменится»: было → станет по держателям. Считает сервер той же функцией, что потом
// проводит передачу; здесь только показ. Общий блок формы и окон подтверждения.

import { useState } from 'react';
import { Alert, Button, Spin, Table, Typography } from 'antd';
import type { UseQueryResult } from '@tanstack/react-query';
import type { TransferPreviewResponse } from '@matcheck/contracts';
import { ApiError } from '../../services/api';
import { useBreakpoint } from '../../shared/hooks/useBreakpoint';
import { qtyRu } from '../../services/warehouses';
import { DELIVERY_PURPOSE_LABELS } from '../../shared/utils/deliveryPurpose';
import { holderTitle } from './sides';

type Change = TransferPreviewResponse['changes'][number];
type Group = { key: string; name: string; unit: string; purpose: Change['purpose']; list: Change[] };

/** Изменения идут по строкам заявки: соседние с одной позицией — один ряд таблицы. */
export function groupChanges(changes: Change[]): Group[] {
  const out: Group[] = [];
  for (const c of changes) {
    const last = out[out.length - 1];
    if (last && last.name === c.name && last.unit === c.unit && last.purpose === c.purpose) last.list.push(c);
    else out.push({ key: String(out.length), name: c.name, unit: c.unit, purpose: c.purpose, list: [c] });
  }
  return out;
}

/**
 * Ошибка расчёта, которую надо показать. Обрыв связи при фоновой сверке — не ошибка:
 * готовый расчёт остаётся на месте; отказ сервера (4xx) показывается всегда.
 */
export function previewFailure(q: Pick<UseQueryResult<TransferPreviewResponse>, 'data' | 'error'>): unknown {
  if (!q.error) return null;
  const refused = q.error instanceof ApiError && q.error.status >= 400 && q.error.status < 500;
  return !q.data || refused ? q.error : null;
}

/** Остаток скрыт: только изменение, и словами — «−3» в столбце остатков читалось бы как минус. */
const moveText = (v: string) => `${Number(v) > 0 ? 'добавится' : 'спишется'} ${qtyRu(v.replace('-', ''))}`;

function Balance({ b }: { b: Change['qty'] }) {
  if (b.before === null || b.after === null) return <span>{moveText(b.delta)}</span>;
  return (
    <span>
      {qtyRu(b.before)} → <Typography.Text strong type={Number(b.after) < 0 ? 'danger' : undefined}>{qtyRu(b.after)}</Typography.Text>
    </span>
  );
}

function ChangeLine({ c, withSite }: { c: Change; withSite: boolean }) {
  const moved = Number(c.qty.delta) !== 0;
  return (
    <div>
      {c.holder ? holderTitle(c.holder) : 'МОЛ склада — выберет тот, кто подтвердит'}
      {withSite ? <Typography.Text type="secondary"> · {c.site.code}</Typography.Text> : null}
      {': '}
      {moved ? (
        <Balance b={c.qty} />
      ) : (
        <span>остаток {c.qty.after === null ? 'столько же' : `${qtyRu(c.qty.after)}, как было`}</span>
      )}
      {c.stored ? (
        <Typography.Text type="secondary">
          , на хранении{' '}
          {Number(c.stored.delta) === 0 && c.stored.after !== null ? (
            <span>{qtyRu(c.stored.after)}, как было</span>
          ) : (
            <Balance b={c.stored} />
          )}
        </Typography.Text>
      ) : null}
    </div>
  );
}

const PHONE_SHOWN = 10;

/** На телефоне — строками: название, под ним у кого сколько станет. */
function PhoneChanges({ groups, sameSite }: { groups: Group[]; sameSite: boolean }) {
  const [all, setAll] = useState(false);
  if (!groups.length) return <Typography.Text type="secondary">Ничего не изменится</Typography.Text>;
  const shown = all ? groups : groups.slice(0, PHONE_SHOWN);
  return (
    <div style={{ marginBottom: 8 }}>
      {shown.map((g) => (
        <div key={g.key} style={{ padding: '6px 0', borderTop: '1px solid #f0f0f0', overflowWrap: 'anywhere' }}>
          <b>{g.name}</b>, {g.unit}
          {g.purpose ? <Typography.Text type="secondary"> · {DELIVERY_PURPOSE_LABELS[g.purpose]}</Typography.Text> : null}
          {g.list.map((c, n) => (
            <ChangeLine key={n} c={c} withSite={!sameSite} />
          ))}
        </div>
      ))}
      {shown.length < groups.length ? (
        <Button type="link" style={{ paddingInline: 0 }} onClick={() => setAll(true)}>
          Показать все: {groups.length}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * Блок не мерцает: прежний расчёт стоит на месте, пока не пришёл новый, и бледнеет, только
 * если новый считается дольше 300 мс. Фоновая сверка остатков на вид не влияет.
 */
export function ChangesPreview({
  data,
  stale,
  error,
  siteCode,
  hint,
}: {
  data: TransferPreviewResponse | undefined;
  /** Расчёт прежний: новый ещё считается. */
  stale: boolean;
  error: string | null;
  /** Код объекта — для подписи перехода на одном объекте. */
  siteCode: string | undefined;
  /** Что написать, пока показывать нечего; без него — крутилка. */
  hint?: string;
}) {
  const phone = useBreakpoint() === 'mobile';
  if (error) return <Alert type="error" showIcon message={error} />;
  if (!data) return hint ? <Typography.Text type="secondary">{hint}</Typography.Text> : <Spin size="small" />;
  const groups = groupChanges(data.changes);
  return (
    <div
      data-testid="transfer-changes"
      style={{ opacity: stale ? 0.6 : 1, transition: `opacity 0.15s ${stale ? '0.3s' : '0s'}` }}
    >
      {phone ? (
        <PhoneChanges groups={groups} sameSite={data.sameSite} />
      ) : (
      <Table<Group>
        size="small"
        rowKey="key"
        dataSource={groups}
        pagination={{ pageSize: 10, hideOnSinglePage: true, showSizeChanger: false, size: 'small' }}
        locale={{ emptyText: 'Ничего не изменится' }}
        columns={[
          {
            title: 'Наименование',
            key: 'name',
            render: (_, g) => (
              <span>
                {g.name}
                {g.purpose ? (
                  <Typography.Text type="secondary"> · {DELIVERY_PURPOSE_LABELS[g.purpose]}</Typography.Text>
                ) : null}
              </span>
            ),
          },
          { title: 'Ед.', dataIndex: 'unit', key: 'unit', width: 70 },
          {
            title: 'Остаток: было → станет',
            key: 'changes',
            width: '52%',
            render: (_, g) => g.list.map((c, n) => <ChangeLine key={n} c={c} withSite={!data.sameSite} />),
          },
        ]}
      />
      )}
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {data.sameSite
          ? `Материал остаётся на ${siteCode ?? 'объекте'}: меняется только, за кем он числится. Остатки изменятся сразу после «Подтвердить передачу».`
          : 'Остатки изменятся, когда получатель подтвердит приёмку. До этого груз числится за отправителем.'}
      </Typography.Text>
    </div>
  );
}
