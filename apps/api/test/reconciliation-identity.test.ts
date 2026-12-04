/**
 * Идентичность пары «документ приёмки ↔ УПД из ЭДО» для сверки строк
 * (domain/operations/reconciliation-sources.ts).
 *
 * Без подтверждённой пары reconcileDocument выводов из ЭДО не делает, поэтому
 * здесь стережётся обе стороны: чужая УПД не проходит, а та же самая, записанная
 * по-разному («001029-01» и «1029-01»), — проходит.
 */
import { describe, expect, it } from 'vitest';
import {
  edoPairIdentity,
  fullerLabel,
  verifiedSupplierInn,
  type EdoIdentityInput,
} from '../src/domain/operations/reconciliation-sources.js';

// Настоящие контрольные суммы ИНН (алгоритм ФНС).
const INN_A = '7701677700';
const INN_B = '7736255508';
const INN_IP = '500100732259';

function input(over: {
  document?: Partial<EdoIdentityInput['document']>;
  edo?: Partial<EdoIdentityInput['edo']>;
  linkedToSection?: boolean;
}): EdoIdentityInput {
  return {
    document: { docNumber: 'УТ-1029', docDate: '2026-11-20', supplierInn: INN_A, ...over.document },
    edo: { docNumber: 'УТ-1029', docDate: '2026-11-20', sellerInns: [INN_A], ...over.edo },
    linkedToSection: over.linkedToSection ?? false,
  };
}

describe('edoPairIdentity', () => {
  it('номер, дата и ИНН продавца совпали — подтверждена, причин нет', () => {
    expect(edoPairIdentity(input({}))).toEqual({ identity: 'confirmed', reasons: [] });
  });

  it('номер сравнивается ключом пары: регистр, гомоглифы, «№», ведущие нули, разделители', () => {
    const res = edoPairIdentity(
      // «УТ» кириллицей и «YT» латиницей — гомоглифы.
      input({ document: { docNumber: '№ ут 001029-01' }, edo: { docNumber: 'YT-1029/1' } }),
    );
    expect(res.identity).toBe('confirmed');
  });

  it('ИНН продавца ищется среди всех ИНН ЭДО; битые игнорируются', () => {
    const res = edoPairIdentity(input({ edo: { sellerInns: [null, '123', INN_B, INN_A] } }));
    expect(res.identity).toBe('confirmed');
  });

  it('ИНН документа проверяется: с мусором вокруг цифр — тот же ИНН', () => {
    expect(edoPairIdentity(input({ document: { supplierInn: ` ${INN_A} ` } })).identity).toBe(
      'confirmed',
    );
  });

  it('другой номер — не подтверждена, причина с обоими номерами', () => {
    const res = edoPairIdentity(input({ edo: { docNumber: 'УТ-1030' } }));
    expect(res.identity).toBe('unconfirmed');
    expect(res.reasons).toEqual(['номер другой: УТ-1029 / УТ-1030']);
  });

  it('совпали только цифры номера — это не полный номер', () => {
    const res = edoPairIdentity(input({ edo: { docNumber: 'АБ-1029' } }));
    expect(res.identity).toBe('unconfirmed');
    expect(res.reasons[0]).toMatch(/^номер другой/);
  });

  it('другая дата — не подтверждена, даты по-русски', () => {
    const res = edoPairIdentity(input({ edo: { docDate: '2026-11-21' } }));
    expect(res).toEqual({
      identity: 'unconfirmed',
      reasons: ['дата другая: 20.11.2026 / 21.11.2026'],
    });
  });

  it('другой продавец — не подтверждена', () => {
    const res = edoPairIdentity(input({ edo: { sellerInns: [INN_B] } }));
    expect(res).toEqual({
      identity: 'unconfirmed',
      reasons: [`продавец другой: ИНН ${INN_A} / ${INN_B}`],
    });
  });

  it('непроверенный ИНН документа (КПП, битая контрольная сумма) — не подтверждена', () => {
    for (const bad of [null, '770101001', '7701677701', '0000000000']) {
      const res = edoPairIdentity(input({ document: { supplierInn: bad } }));
      expect(res.identity, String(bad)).toBe('unconfirmed');
      expect(res.reasons).toEqual(['ИНН поставщика документа не проверен']);
    }
  });

  it('в ЭДО нет ИНН продавца — не подтверждена', () => {
    const res = edoPairIdentity(input({ edo: { sellerInns: [] } }));
    expect(res.reasons).toEqual(['в ЭДО нет проверенного ИНН продавца']);
  });

  it('пустые номер и дата не совпадают сами с собой', () => {
    const res = edoPairIdentity(
      input({
        document: { docNumber: 'б/н', docDate: null },
        edo: { docNumber: 'б/н', docDate: null },
      }),
    );
    expect(res.identity).toBe('unconfirmed');
    expect(res.reasons).toEqual(['номер документа не прочитан', 'дата документа не прочитана']);
  });

  it('нет номера или даты в ЭДО — своя причина', () => {
    const res = edoPairIdentity(input({ edo: { docNumber: null, docDate: null } }));
    expect(res.reasons).toEqual(['в ЭДО нет номера', 'в ЭДО нет даты']);
  });

  it('привязка к блоку + полный номер — подтверждена при другой дате и продавце', () => {
    const res = edoPairIdentity(
      input({
        edo: { docDate: '2026-11-25', sellerInns: [INN_B] },
        linkedToSection: true,
      }),
    );
    expect(res).toEqual({ identity: 'confirmed', reasons: [] });
  });

  it('привязка к блоку не спасает другой номер; причины — все, что не сошлось', () => {
    const res = edoPairIdentity(
      input({
        edo: { docNumber: 'УТ-1030', docDate: '2026-11-25' },
        linkedToSection: true,
      }),
    );
    expect(res).toEqual({
      identity: 'unconfirmed',
      reasons: ['номер другой: УТ-1029 / УТ-1030', 'дата другая: 20.11.2026 / 25.11.2026'],
    });
  });

  it('ИП: 12-значный ИНН', () => {
    const res = edoPairIdentity(
      input({ document: { supplierInn: INN_IP }, edo: { sellerInns: [INN_IP] } }),
    );
    expect(res.identity).toBe('confirmed');
  });
});

describe('verifiedSupplierInn', () => {
  it('прочитанный ИНН верен — он', () => {
    expect(verifiedSupplierInn(INN_A, INN_B)).toBe(INN_A);
  });
  it('прочитанный битый (КПП) — справочный', () => {
    expect(verifiedSupplierInn('770101001', INN_B)).toBe(INN_B);
  });
  it('оба битые или пустые — null', () => {
    expect(verifiedSupplierInn('770101001', '')).toBeNull();
    expect(verifiedSupplierInn(null, null)).toBeNull();
  });
});

describe('fullerLabel', () => {
  it('время загрузки по Москве и имя файла', () => {
    // 06:14 UTC = 09:14 МСК.
    expect(fullerLabel(new Date('2026-11-24T06:14:00Z'), 'УПД 1029.pdf')).toBe(
      '24.11 09:14, УПД 1029.pdf',
    );
  });
  it('без имени файла — только время', () => {
    expect(fullerLabel(new Date('2026-11-24T21:05:00Z'), null)).toBe('25.11 00:05');
  });
});
