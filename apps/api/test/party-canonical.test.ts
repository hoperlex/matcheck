import { describe, expect, it } from 'vitest';
import {
  buildDirectoryIndex,
  canonicalParty,
  partyAbbreviations,
  partyNameKey,
  type DirectoryParty,
} from '../src/domain/directories/party-canonical.js';

const SU10: DirectoryParty = { id: 'su10', inn: '7736255508', name: 'СУ-10', aliases: [] };
const ALLIANCE: DirectoryParty = {
  id: 'alliance',
  inn: '7716967786',
  name: 'ООО «АЛЬЯНС»',
  aliases: [],
};
const TAJ: DirectoryParty = {
  id: 'taj',
  inn: '7743464830',
  name: 'ООО «ТаджИнжСтрой»',
  aliases: ['ТАДЖИНСТРОЙ'],
};
const index = buildDirectoryIndex([SU10, ALLIANCE, TAJ]);

describe('partyNameKey / partyAbbreviation', () => {
  it('форма собственности, кавычки, регистр и дефисы не различаются', () => {
    expect(partyNameKey('ООО "СУ-10"')).toBe(partyNameKey('СУ 10'));
    expect(partyNameKey('Общество с ограниченной ответственностью «АЛЬЯНС»')).toBe(
      partyNameKey('Альянс'),
    );
  });

  it('сокращаются только первые слова; у однословного имени вариантов нет', () => {
    expect(partyAbbreviations('СТРОИТЕЛЬНОЕ УПРАВЛЕНИЕ - 10')).toContain(partyNameKey('СУ-10'));
    expect(partyAbbreviations('Строительная Компания Лоял')).toContain(partyNameKey('СК ЛОЯЛ'));
    expect(partyAbbreviations('ТОРГОВЫЙ ДОМ СИТИТРЕЙД')).toContain(partyNameKey('ТД СИТИТРЕЙД'));
    expect(partyAbbreviations('АЛЬЯНС')).toEqual([]);
  });

  it('Й = И и обрывки полной формы собственности не мешают', () => {
    expect(partyNameKey('ООО «СТРОИСЕРВИС»')).toBe(partyNameKey('Стройсервис'));
    expect(partyNameKey('ООО «ОГРАНИЧЕННОЙ ОТВЕТСТВЕННОСТЬЮ «КРОНОС ГРУПП»')).toBe(
      partyNameKey('КРОНОС ГРУПП'),
    );
  });
});

describe('canonicalParty', () => {
  it.each([
    'ООО "СУ-10"',
    'СУ-10',
    'СТРОИТЕЛЬНОЕ УПРАВЛЕНИЕ - 10',
    'Общество с ограниченной ответственностью «Строительное Управление-10»',
    'ООО СУ-10',
  ])('СУ-10 по ИНН: «%s» → запись справочника', (name) => {
    expect(canonicalParty({ name, inn: '7736255508' }, index)).toEqual({
      mode: 'by_inn',
      counterpartyId: 'su10',
    });
  });

  it('при верном ИНН из справочника допустима опечатка в имени (ТАДЖИНХСТРОЙ)', () => {
    for (const name of ['ТАДЖИНХСТРОЙ', 'ООО "ТАДЖИНКСТРОЙ"', 'ТАДЖИНСТРОЙ']) {
      expect(canonicalParty({ name, inn: '7743464830' }, index)).toEqual({
        mode: 'by_inn',
        counterpartyId: 'taj',
      });
    }
  });

  it('при верном ИНН: неполное и составное написание подтверждают организацию', () => {
    const est: DirectoryParty = { id: 'est', inn: '7714679380', name: 'СК ЭСТ', aliases: [] };
    const fortex: DirectoryParty = {
      id: 'fortex',
      inn: '7736332544',
      name: 'ООО «ФОРТЭКС»',
      aliases: [],
    };
    const idx = buildDirectoryIndex([SU10, est, fortex]);
    for (const name of [
      'СТРОИТЕЛЬНАЯ КОМПАНИЯ',
      'ЭСТ',
      'Покупатель: ООО "Строительная Компания "ЭСТ"',
    ]) {
      expect(canonicalParty({ name, inn: '7714679380' }, idx).mode).toBe('by_inn');
    }
    expect(canonicalParty({ name: 'СТРОИТЕЛЬНОЕ УПРАВЛЕНИЕ', inn: '7736255508' }, idx).mode).toBe(
      'by_inn',
    );
    expect(
      canonicalParty(
        {
          name: 'Общество с ограниченной ответственностью «ФОРТЭКС» (ООО «ФОРТЭКС»)',
          inn: '7736332544',
        },
        idx,
      ).mode,
    ).toBe('by_inn');
  });

  it('при верном ИНН чужое название остаётся конфликтом (Пластко, объект, другая организация)', () => {
    for (const name of [
      'Пластко',
      'Многофункциональный жилой комплекс с подземной автостоянкой (ЛОТ 33)',
    ]) {
      expect(canonicalParty({ name, inn: '7736255508' }, index).mode).toBe('name_inn_conflict');
    }
    expect(canonicalParty({ name: 'СУ-10', inn: '7716967786' }, index).mode).toBe(
      'name_inn_conflict',
    );
  });

  it('без ИНН опечатка в имени НЕ сопоставляется', () => {
    expect(canonicalParty({ name: 'ТАДЖИНХСТРОЙ', inn: null }, index).mode).toBe('none');
  });

  it('ИНН СУ-10, а название чужое → не подменяем, конфликт', () => {
    expect(canonicalParty({ name: 'ВОЛМА-Маркетинг', inn: '7736255508' }, index)).toEqual({
      mode: 'name_inn_conflict',
      innOwnerId: 'su10',
      innOwnerName: 'СУ-10',
    });
  });

  it('ИНН не прочитан, имя точно как у одной записи → по названию', () => {
    expect(canonicalParty({ name: 'АЛЬЯНС', inn: null }, index)).toEqual({
      mode: 'by_name',
      counterpartyId: 'alliance',
    });
    expect(canonicalParty({ name: 'ТАДЖИНСТРОЙ', inn: null }, index)).toEqual({
      mode: 'by_name',
      counterpartyId: 'taj',
    });
  });

  it('ИНН не прочитан: аббревиатура для сопоставления по имени не используется', () => {
    expect(canonicalParty({ name: 'Строительное управление 10', inn: null }, index).mode).toBe(
      'none',
    );
  });

  it('валидный ИНН вне справочника — своя организация, даже при одинаковом названии', () => {
    // «ООО АЛЬЯНС» с другим настоящим ИНН — законно другая организация.
    expect(canonicalParty({ name: 'ООО "АЛЬЯНС"', inn: '7734416608' }, index)).toEqual({
      mode: 'none',
    });
  });

  it('невалидный ИНН на одну цифру от записи с тем же именем → только подсказка', () => {
    expect(canonicalParty({ name: 'ООО "АЛЬЯНС"', inn: '716967786' }, index)).toEqual({
      mode: 'inn_suggestion',
      suggestedId: 'alliance',
      suggestedInn: '7716967786',
      suggestedName: 'ООО «АЛЬЯНС»',
    });
  });

  it('невалидный ИНН далеко от записи → ничего', () => {
    expect(canonicalParty({ name: 'ООО "АЛЬЯНС"', inn: '123' }, index)).toEqual({ mode: 'none' });
  });

  it('имя совпадает с несколькими записями → неоднозначно, ничего', () => {
    const twin: DirectoryParty = { id: 'twin', inn: '7719473633', name: 'Альянс', aliases: [] };
    const idx = buildDirectoryIndex([ALLIANCE, twin]);
    expect(canonicalParty({ name: 'АЛЬЯНС', inn: null }, idx)).toEqual({ mode: 'none' });
  });

  it('пустая сторона → ничего', () => {
    expect(canonicalParty({ name: null, inn: null }, index)).toEqual({ mode: 'none' });
  });
});
