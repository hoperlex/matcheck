/**
 * Состояние заявки на перемещение — функция фактов и решений
 * (domain/transfers/state.ts). Факт важнее решения: поздний факт по отменённой
 * заявке не теряется.
 */
import { describe, expect, it } from 'vitest';
import {
  computeTransferState,
  hasFacts,
  type TransferFacts,
} from '../src/domain/transfers/state.js';
import { canonQty } from '../src/domain/transfers/service.js';
import { validateKindLinks } from '../src/domain/operations/shipment-kind-links.js';

const base: TransferFacts = {
  approved: false,
  rejected: false,
  cancelled: false,
  shipmentStatus: null,
  deliveryStatus: null,
};

describe('computeTransferState', () => {
  const cases: [string, Partial<TransferFacts>, string][] = [
    ['новая заявка', {}, 'requested'],
    ['согласована', { approved: true }, 'approved'],
    ['отклонена', { rejected: true }, 'rejected'],
    ['отменена после согласования', { approved: true, cancelled: true }, 'cancelled'],
    ['черновик отгрузки — не факт', { approved: true, shipmentStatus: 'draft' }, 'approved'],
    ['не оформленная отгрузка — не факт', { shipmentStatus: 'not_filled' }, 'requested'],
    ['отгружено (1 этап)', { approved: true, shipmentStatus: 'shipped' }, 'shipped'],
    ['отгружено и подтверждено', { shipmentStatus: 'confirmed_mol' }, 'shipped'],
    ['прибыло, на сверке', { shipmentStatus: 'shipped', deliveryStatus: 'filled' }, 'arrived'],
    ['принято', { shipmentStatus: 'shipped', deliveryStatus: 'confirmed_mol' }, 'received'],
    ['принято без отгрузки', { deliveryStatus: 'confirmed_mol' }, 'received'],
    ['черновик приёмки при отгрузке', { shipmentStatus: 'shipped', deliveryStatus: 'draft' }, 'shipped'],
    ['факт после отмены — статус по факту', { cancelled: true, deliveryStatus: 'confirmed_mol' }, 'received'],
    ['отгрузка после отклонения', { rejected: true, shipmentStatus: 'shipped' }, 'shipped'],
  ];
  it.each(cases)('%s', (_name, facts, expected) => {
    expect(computeTransferState({ ...base, ...facts })).toBe(expected);
  });
});

describe('hasFacts', () => {
  it('черновики и «не оформлена» фактами не считаются', () => {
    expect(hasFacts({ shipmentStatus: 'draft', deliveryStatus: 'not_filled' })).toBe(false);
    expect(hasFacts({ shipmentStatus: null, deliveryStatus: null })).toBe(false);
  });
  it('оформленная отгрузка или начатая приёмка — факт', () => {
    expect(hasFacts({ shipmentStatus: 'shipped', deliveryStatus: null })).toBe(true);
    expect(hasFacts({ shipmentStatus: null, deliveryStatus: 'filled' })).toBe(true);
  });
});

describe('canonQty', () => {
  it('одно и то же количество — одна строка', () => {
    expect(canonQty('40.0000')).toBe('40');
    expect(canonQty('1.50')).toBe('1.5');
    expect(canonQty('12')).toBe('12');
    expect(canonQty('0.25')).toBe('0.25');
  });
});

describe('validateKindLinks для перемещения (0172)', () => {
  const base = {
    kind: 'transfer' as const,
    siteId: '00000000-0000-4000-8000-000000000001',
    destSiteId: '00000000-0000-4000-8000-000000000002',
  };
  it('получатель на новом объекте может быть ещё не известен', () => {
    expect(validateKindLinks(base)).toBeNull();
  });
  it('подрядчик или МОЛ — но не оба', () => {
    expect(validateKindLinks({ ...base, receiverCounterpartyId: base.siteId })).toBeNull();
    expect(
      validateKindLinks({ ...base, receiverCounterpartyId: base.siteId, receiverMolId: base.siteId })
        ?.code,
    ).toBe('invalid_kind_links');
  });
  it('без объекта-получателя или на свой же объект — нельзя', () => {
    expect(validateKindLinks({ ...base, destSiteId: null })?.code).toBe('invalid_kind_links');
    expect(validateKindLinks({ ...base, destSiteId: base.siteId })?.code).toBe('invalid_kind_links');
  });
});
