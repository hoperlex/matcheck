// Стороны перемещения на экране: Центральный склад объекта, МОЛ или подрядчик — и
// маршрут одной строкой. Общее для списка, карточки, формы и «Моих материалов».

import { Tag, Typography } from 'antd';
import type { TransferHolder, TransferSide } from '@matcheck/contracts';

export const CENTRAL = 'central';
export const CENTRAL_LABEL = 'Центральный склад';

/** Сторона в форме и в адресе: central, mol:<id>, contractor:<id>. */
export type SideRef = string;

export const isMolRef = (ref: SideRef | null | undefined): boolean => !!ref?.startsWith('mol:');
export const isContractorRef = (ref: SideRef | null | undefined): boolean => !!ref?.startsWith('contractor:');
export const idOfRef = (ref: SideRef): string => ref.slice(ref.indexOf(':') + 1);

export const holderRef = (h: Pick<TransferHolder, 'kind' | 'id'>): SideRef => `${h.kind}:${h.id}`;

export function sideRef(s: TransferSide): SideRef | null {
  if (s.kind === 'central') return CENTRAL;
  if (s.kind === 'mol') return s.mol ? `mol:${s.mol.id}` : null;
  return s.contractor ? `contractor:${s.contractor.id}` : null;
}

export function holderTitle(h: Pick<TransferHolder, 'kind' | 'name'>): string {
  return h.kind === 'mol' ? `МОЛ ${h.name}` : h.name;
}

/** «Центральный склад», «МОЛ Кенгашев У.А.», «ООО "КС"». */
export function sideTitle(s: TransferSide): string {
  if (s.kind === 'central') return CENTRAL_LABEL;
  if (s.kind === 'mol') return s.mol ? `МОЛ ${s.mol.name}` : 'МОЛ не указан';
  return s.contractor?.name ?? 'подрядчик не указан';
}

type RouteParts = {
  from: TransferSide;
  to: TransferSide;
  sameSite: boolean;
  viaCentral: boolean;
};

/** Маршрут: на одном объекте «Д56: кто → кому», между объектами «Д56 · кто → АЛ13 · кому». */
export function TransferRoute({ t, tags = true }: { t: RouteParts; tags?: boolean }) {
  return (
    <span>
      <b>{t.from.site.code}</b>
      {t.sameSite ? ': ' : ' · '}
      {sideTitle(t.from)} →{' '}
      {t.sameSite ? null : (
        <>
          <b>{t.to.site.code}</b>
          {' · '}
        </>
      )}
      {sideTitle(t.to)}
      {tags && t.viaCentral ? <Tag style={{ marginInline: '6px 0' }}>через Центральный склад</Tag> : null}
      {tags && t.sameSite ? (
        <Typography.Text type="secondary" style={{ fontSize: 12, marginLeft: 6 }}>
          на объекте, без вывоза
        </Typography.Text>
      ) : null}
    </span>
  );
}
