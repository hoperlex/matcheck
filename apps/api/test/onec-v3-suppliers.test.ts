/**
 * Поставщик в ответе 1С версии 3 (решение владельца 15.12.2026): всегда из УПД.
 * Шапка `supplier` — поставщик первой УПД с ИНН, ручной выбор поставщика в
 * приёмке на 1С не влияет; название УПД — текущее (реестр ЭДО / справочник),
 * иначе из снимка. Подстановка только при выдаче — ядро и хеш не меняются.
 */
import { describe, expect, it } from 'vitest';
import { snapshotHash, verificationFingerprint } from '../src/domain/dispatcher/verified-body.js';
import { withCategoryDefaults, withSuppliers } from '../src/domain/onec/v3.js';
import { EDO_KEY, MANUAL_KEY, body, doc, edoDoc } from './helpers/verified-body-fixture.js';

const NO_NAMES = new Map<string, string>();

describe('withSuppliers', () => {
  it('шапка пустая — из УПД: ИНН, КПП и название', () => {
    const b = withCategoryDefaults(
      body({ supplier: null, documents: [doc({ supplier: { inn: '7743917287', kpp: '774301001', name: null } })] }),
    );
    const out = withSuppliers(b, new Map([[MANUAL_KEY, 'ООО "Стил-Лайт"']]));
    expect(out.supplier).toEqual({ inn: '7743917287', kpp: '774301001', name: 'ООО "Стил-Лайт"' });
    expect(out.documents[0]!.supplier).toEqual({ inn: '7743917287', kpp: '774301001', name: 'ООО "Стил-Лайт"' });
  });

  it('ручной поставщик приёмки с другим ИНН заменяется поставщиком УПД', () => {
    const b = withCategoryDefaults(
      body({
        supplier: { inn: '7700000000', kpp: '770001001', name: 'ООО «Выбран вручную»' },
        documents: [doc({ supplier: { inn: '7716965027', kpp: null, name: 'ООО «Газобетон»' } })],
      }),
    );
    expect(withSuppliers(b, NO_NAMES).supplier).toEqual({ inn: '7716965027', kpp: null, name: 'ООО «Газобетон»' });
  });

  it('название: текущее важнее снимка; нет текущего — из снимка', () => {
    const b = withCategoryDefaults(
      body({
        documents: [
          edoDoc({ supplier: { inn: '7743429410', kpp: null, name: 'Старое название' } }),
          doc({ supplier: { inn: '7743429410', kpp: null, name: 'Из снимка' } }),
        ],
      }),
    );
    const out = withSuppliers(b, new Map([[EDO_KEY, 'ООО «Первый вентиляционный»']]));
    const byKey = new Map(out.documents.map((d) => [d.key, d.supplier.name]));
    expect(byKey.get(EDO_KEY)).toBe('ООО «Первый вентиляционный»');
    expect(byKey.get(MANUAL_KEY)).toBe('Из снимка');
  });

  it('разные поставщики — шапка из первой УПД с ИНН (порядок documents)', () => {
    const b = withCategoryDefaults(
      body({
        documents: [
          edoDoc({ supplier: { inn: null, kpp: null, name: 'Без ИНН' } }),
          doc({ supplier: { inn: '5047270241', kpp: null, name: 'ООО "ВСС"' } }),
          doc({ key: 'manual:22222222-2222-4222-8222-222222222222', supplier: { inn: '7727294638', kpp: null, name: 'ООО "ВЫСОТА"' } }),
        ],
      }),
    );
    expect(withSuppliers(b, NO_NAMES).supplier).toEqual({ inn: '5047270241', kpp: null, name: 'ООО "ВСС"' });
  });

  it('УПД нет или ни у одной нет ИНН — шапка как в снимке', () => {
    const own = { inn: '7716965027', kpp: null, name: 'ООО «Поставщик»' };
    expect(withSuppliers(withCategoryDefaults(body({ supplier: own, documents: [] })), NO_NAMES).supplier).toEqual(own);
    const noInn = withCategoryDefaults(body({ supplier: own, documents: [doc({ supplier: { inn: '  ', kpp: null, name: 'X' } })] }));
    expect(withSuppliers(noInn, NO_NAMES).supplier).toEqual(own);
  });

  it('повторный вызов ничего не меняет; снимок не мутируется — хеш и отпечаток прежние', () => {
    const stored = body({ supplier: null, documents: [doc({ supplier: { inn: '7716965027', kpp: null, name: null } })] });
    const hash = snapshotHash(stored);
    const fingerprint = verificationFingerprint(stored);
    const names = new Map([[MANUAL_KEY, 'ООО «Газобетон»']]);
    const once = withSuppliers(withCategoryDefaults(stored), names);
    expect(once.supplier).toEqual({ inn: '7716965027', kpp: null, name: 'ООО «Газобетон»' });
    expect(withSuppliers(once, names)).toEqual(once);
    expect(stored.supplier).toBeNull();
    expect(stored.documents[0]!.supplier.name).toBeNull();
    expect(snapshotHash(stored)).toBe(hash);
    expect(verificationFingerprint(stored)).toBe(fingerprint);
  });
});
