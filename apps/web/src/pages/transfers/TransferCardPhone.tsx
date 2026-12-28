// Карточка перемещения на телефоне: стороны, материалы с количеством и история — строками.
// Таблицы карточки на узком экране прокручивались вбок, и количества не было видно.

import type { ReactNode } from 'react';
import { Tag, Typography } from 'antd';
import type { Transfer, TransferEvent, TransferItem } from '@matcheck/contracts';
import { qtyRu } from '../../services/warehouses';
import { CardNote, PickCard } from '../../shared/ui/PickCard';
import { DELIVERY_PURPOSE_LABELS } from '../../shared/utils/deliveryPurpose';
import { formatDateTimeRu } from '../../shared/utils/formatRu';
import { holderTitle, sideTitle } from './sides';
import { SOURCE_LABELS, qtyDiff } from './transferLabels';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div style={{ display: 'flex', gap: 12, padding: '3px 0' }}>
      <Typography.Text type="secondary" style={{ flex: '0 0 72px' }}>
        {label}
      </Typography.Text>
      <div style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{children}</div>
    </div>
  );
}

export function PhoneRoute({ t }: { t: Transfer }) {
  const site = (s: Transfer['from']['site']) => `${s.code} · ${s.name}`;
  return (
    <div>
      <Row label="От кого">
        <b>{sideTitle(t.from)}</b>
        {t.sameSite ? null : <div>{site(t.from.site)}</div>}
      </Row>
      <Row label="Кому">
        <b>{sideTitle(t.to)}</b>
        {t.sameSite ? null : <div>{site(t.to.site)}</div>}
      </Row>
      {t.sameSite ? <Row label="Объект">{site(t.from.site)}, без вывоза</Row> : null}
    </div>
  );
}

/** «Отгружено 5 · принято 4 · разница −1» — только то, что уже случилось. */
function factText(t: Transfer, i: TransferItem): string | null {
  const diff = qtyDiff(i.qty, i.receivedQty);
  const parts = [
    !t.sameSite && i.shippedQty !== null ? `отгружено ${qtyRu(i.shippedQty)}${t.shipment?.auto ? ' (по приёмке)' : ''}` : null,
    i.receivedQty !== null ? `${t.sameSite ? 'передано' : 'принято'} ${qtyRu(i.receivedQty)}` : null,
    diff && diff !== '0' ? `разница ${diff}` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

export function PhoneItems({ t }: { t: Transfer }) {
  return (
    <>
      {t.items.map((i) => {
        const about = [
          i.inventoryNumber && `инв. ${i.inventoryNumber}`,
          i.serialNumber && `сер. ${i.serialNumber}`,
          i.purpose && DELIVERY_PURPOSE_LABELS[i.purpose],
          i.holder && `${holderTitle(i.holder)}${i.fromStorage ? ', с хранения' : ''}`,
          i.comment,
        ].filter(Boolean);
        const fact = factText(t, i);
        const repeats = t.duplicates.map((d) => `повтор №${d.displayId}: ${d.qty[i.id] ? qtyRu(d.qty[i.id]!) : '—'}`);
        return (
          <PickCard
            key={i.id}
            name={i.nameRaw}
            qty={qtyRu(i.qty)}
            unit={i.unit}
            notes={
              i.itemKind === 'asset' || about.length || fact || repeats.length ? (
                <>
                  {i.itemKind === 'asset' ? <Tag>ОС</Tag> : null}
                  {about.length ? <CardNote>{about.join(' · ')}</CardNote> : null}
                  {fact ? <CardNote>{fact}</CardNote> : null}
                  {repeats.length ? <CardNote>{repeats.join(' · ')}</CardNote> : null}
                </>
              ) : null
            }
          />
        );
      })}
    </>
  );
}

export function PhoneHistory({ events, text }: { events: TransferEvent[]; text: (e: TransferEvent) => ReactNode }) {
  return (
    <>
      {events.map((e) => (
        <div key={e.id} style={{ padding: '6px 0', borderTop: '1px solid #f0f0f0' }}>
          {text(e)}
          <CardNote>
            {formatDateTimeRu(e.occurredAt)} · {SOURCE_LABELS[e.source] ?? e.source}
            {e.recordedAt.slice(0, 16) === e.occurredAt.slice(0, 16) ? '' : ` · записано ${formatDateTimeRu(e.recordedAt)}`}
          </CardNote>
        </div>
      ))}
    </>
  );
}
