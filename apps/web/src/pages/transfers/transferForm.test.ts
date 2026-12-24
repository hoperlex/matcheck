/**
 * Модель формы «Новое перемещение»: какие вопросы задаются при выбранных сторонах, чего не
 * хватает и какое тело уходит на сервер. Условия — те же, что у сервера (resolveSides).
 */
import { describe, expect, it } from 'vitest';
import type { TransferPreviewResponse } from '@matcheck/contracts';
import { CENTRAL, CENTRAL_LABEL } from './sides';
import { groupChanges } from './ChangesPreview';
import { FX, cardItem, centralSide, conSide, molSide, transferCard } from './transferCard.fixture';
import {
  EMPTY_SIDES,
  copyInitial,
  draftItemErrors,
  isBlankDraft,
  requestedTotal,
  shortageInitial,
  shortageText,
  sideQuestions,
  sidesProblem,
  transferBody,
  type DraftItem,
  type FormSides,
} from './transferForm';

const A = FX.siteA.id;
const B = FX.siteB.id;
const MOL = `mol:${FX.molA.id}`;
const MOL2 = `mol:${FX.molB.id}`;
const KS = `contractor:${FX.ks.id}`;
const FORTEX = `contractor:${FX.fx.id}`;

const line = (patch: Partial<DraftItem> = {}): DraftItem => ({
  key: 'k',
  itemKind: 'material',
  nameRaw: 'Труба',
  unit: 'шт',
  qty: '2',
  inventoryNumber: null,
  serialNumber: null,
  comment: null,
  ...patch,
});
const sides = (patch: Partial<FormSides>): FormSides => ({ ...EMPTY_SIDES, fromSiteId: A, ...patch });

describe('строки формы', () => {
  it('наименование, единица, количество > 0, ОС — 1', () => {
    expect(draftItemErrors(line())).toEqual([]);
    expect(draftItemErrors(line({ nameRaw: ' ', unit: null, qty: '0' }))).toEqual([
      'Нет наименования',
      'Нет единицы',
      'Количество больше нуля',
    ]);
    expect(draftItemErrors(line({ itemKind: 'asset', qty: '2' }))).toEqual(['ОС — количество 1']);
  });

  it('со склада: у строки есть держатель, у позиции подрядчика — откуда', () => {
    expect(draftItemErrors(line(), { central: true })).toEqual(['Укажите, чья позиция']);
    expect(draftItemErrors(line({ holder: MOL }), { central: true })).toEqual([]);
    expect(draftItemErrors(line({ holder: KS }), { central: true })).toEqual([
      'Укажите, откуда: с хранения или у подрядчика',
    ]);
    expect(draftItemErrors(line({ holder: KS, fromStorage: false }), { central: true })).toEqual([]);
  });

  it('пустая строка — только если в ней ничего не введено', () => {
    const blank = line({ nameRaw: ' ', unit: null, qty: null });
    expect(isBlankDraft(blank)).toBe(true);
    expect(isBlankDraft({ ...blank, qty: '' })).toBe(true);
    for (const patch of [
      { nameRaw: 'Труба' },
      { unit: 'шт' },
      { qty: '1' },
      { comment: 'с объекта' },
      { inventoryNumber: '0042' },
      { importErrors: ['Строка 3: Нет наименования'] },
    ]) {
      expect(isBlankDraft({ ...blank, ...patch })).toBe(false);
    }
  });

  it('сумма по одной позиции в разных строках; разные держатели и части — отдельно', () => {
    const items = [
      line({ sourceKey: 'p', qty: '8' }),
      line({ sourceKey: 'p', qty: '8' }),
      line({ sourceKey: 'p', qty: '1', holder: KS, fromStorage: true }),
      line({ sourceKey: 'p', qty: '2', holder: KS, fromStorage: false }),
    ];
    expect(requestedTotal(items, [], 0)).toEqual({ total: 16, rows: 2 });
    expect(requestedTotal(items, [], 2)).toEqual({ total: 1, rows: 1 });
    expect(shortageText('12', { total: 16, rows: 2 })).toBe('Доступно 12, указано 16 (во всех строках позиции)');
    expect(shortageText('12', { total: 15, rows: 1 })).toBe('Доступно 12, указано 15');
  });
});

describe('какие вопросы задаются', () => {
  const ask = (s: Partial<FormSides>, items: DraftItem[] = []) => {
    const q = sideQuestions(sides(s), items);
    return { via: q.viaAllowed, custody: q.askCustody, mol: q.askMol, required: q.molRequired };
  };

  it('напрямую — ничего лишнего', () => {
    expect(ask({ from: KS, to: FORTEX })).toEqual({ via: true, custody: false, mol: false, required: false });
    expect(ask({ from: MOL, to: MOL2 })).toEqual({ via: true, custody: false, mol: false, required: false });
  });

  it('подрядчик на склад: за кем числится; МОЛ — только при передаче СУ-10', () => {
    expect(ask({ from: KS, to: CENTRAL })).toMatchObject({ via: false, custody: true, mol: false });
    expect(ask({ from: KS, to: CENTRAL, custody: 'owner' })).toMatchObject({ mol: false });
    expect(ask({ from: KS, to: CENTRAL, custody: 'su10' })).toMatchObject({ mol: true, required: false });
    expect(ask({ from: KS, to: CENTRAL, custody: 'su10', sameSite: false, toSiteId: B })).toMatchObject({
      mol: true,
      required: true,
    });
  });

  it('МОЛ на склад: принимает МОЛ, про подрядчика не спрашивают', () => {
    expect(ask({ from: MOL, to: CENTRAL })).toMatchObject({ custody: false, mol: true });
  });

  it('«через склад» — пометка: ни МОЛ склада, ни хранения не спрашивают, отправить можно сразу', () => {
    for (const from of [MOL, KS]) {
      for (const where of [{}, { sameSite: false, toSiteId: B }]) {
        const s = { from, to: FORTEX, viaCentral: true, ...where };
        expect(ask(s)).toEqual({ via: true, custody: false, mol: false, required: false });
        expect(sidesProblem(sides(s), [line()])).toBeNull();
      }
    }
  });

  it('со склада: вопросы — по держателям строк', () => {
    const toWarehouse = { from: CENTRAL, to: CENTRAL, sameSite: false, toSiteId: B };
    expect(ask(toWarehouse, [line({ holder: MOL })])).toMatchObject({ custody: false, mol: true, required: true });
    expect(ask(toWarehouse, [line({ holder: KS })])).toMatchObject({ custody: true, mol: false });
    expect(ask({ from: CENTRAL, to: FORTEX }, [line({ holder: KS })])).toMatchObject({ custody: false, mol: false });
  });

  it('чего не хватает — по порядку полей', () => {
    const p = (s: Partial<FormSides>) => sidesProblem({ ...EMPTY_SIDES, ...s }, []);
    expect(p({})).toBe('Выберите объект');
    expect(p({ fromSiteId: A, sameSite: false })).toBe('Выберите, на какой объект');
    expect(p({ fromSiteId: A, sameSite: false, toSiteId: A })).toMatch(/тот же объект/);
    expect(p({ fromSiteId: A })).toBe('Выберите, от кого');
    expect(p({ fromSiteId: A, from: KS })).toBe('Выберите, кому');
    expect(p({ fromSiteId: A, from: KS, to: KS })).toMatch(/одно и то же/);
    expect(p({ fromSiteId: A, from: KS, to: CENTRAL })).toMatch(/за кем числится/);
    expect(p({ fromSiteId: A, from: KS, to: CENTRAL, custody: 'su10' })).toBeNull();
    expect(p({ fromSiteId: A, sameSite: false, toSiteId: B, from: KS, to: CENTRAL, custody: 'su10' })).toBe(
      'Выберите МОЛ склада',
    );
    // Тот же подрядчик на другом объекте — обычный рейс.
    expect(p({ fromSiteId: A, sameSite: false, toSiteId: B, from: KS, to: KS })).toBeNull();
  });
});

describe('тело заявки', () => {
  it('на одном объекте: объект получателя — тот же, ненужные ответы не уходят', () => {
    // Ответы остались от прежнего выбора сторон — на сервер они попасть не должны.
    const body = transferBody(
      sides({ from: KS, to: FORTEX, custody: 'su10', warehouseMolId: FX.molA.id, toSiteId: B }),
      [line({ holder: MOL })],
      '  ',
    );
    expect(body).toMatchObject({
      from: { kind: 'contractor', siteId: A, contractorId: FX.ks.id },
      to: { kind: 'contractor', siteId: A, contractorId: FX.fx.id },
      viaCentral: false,
      viaSiteId: null,
      centralCustody: null,
      comment: null,
    });
    expect(body.items[0]).not.toHaveProperty('holder');
  });

  it('через склад: объект склада — отправителя по умолчанию; МОЛ склада и хранение не уходят', () => {
    const s = sides({
      from: KS,
      to: FORTEX,
      sameSite: false,
      toSiteId: B,
      viaCentral: true,
      custody: 'su10',
      warehouseMolId: FX.molA.id,
    });
    const body = transferBody(s, [line()], '');
    expect(body).toMatchObject({ viaCentral: true, viaSiteId: A, centralCustody: null });
    expect(body.viaMolId ?? null).toBeNull();
    expect(transferBody({ ...s, viaSiteId: B }, [line()], '').viaSiteId).toBe(B);
  });

  it('на склад: МОЛ склада — в стороне получателя', () => {
    const body = transferBody(sides({ from: MOL, to: CENTRAL, warehouseMolId: FX.molB.id }), [line()], '');
    expect(body.to).toEqual({ kind: 'central', siteId: A, molId: FX.molB.id });
    expect(body.viaMolId ?? null).toBeNull();
  });

  it('со склада: держатель и часть строки, ключ позиции и признак', () => {
    const body = transferBody(
      sides({ from: CENTRAL, to: FORTEX }),
      [
        line({ holder: MOL, sourceKey: 'p1', purpose: 'tolling_act' }),
        line({ holder: KS, fromStorage: true, sourceKey: 'p2', purpose: null }),
      ],
      'срочно',
    );
    expect(body.items[0]).toMatchObject({ holder: { molId: FX.molA.id }, sourceKey: 'p1', purpose: 'tolling_act' });
    expect(body.items[0]).not.toHaveProperty('fromStorage');
    expect(body.items[1]).toMatchObject({ holder: { contractorId: FX.ks.id }, fromStorage: true, sourceKey: 'p2' });
    expect(body.comment).toBe('срочно');
  });
});

describe('новая заявка по образцу', () => {
  it('довоз — недостача по строкам тем же маршрутом', () => {
    const init = shortageInitial(
      transferCard({
        state: 'received',
        items: [
          cardItem({ qty: '12', receivedQty: '10' }),
          cardItem({ id: '99999999-9999-4999-8999-999999999999', lineNo: 2, nameRaw: 'Опалубка', qty: '4', receivedQty: '4' }),
        ],
      }),
    );
    expect(init).toMatchObject({ fromSiteId: A, toSiteId: B, sameSite: false, from: MOL, to: MOL2 });
    expect(init.items!.map((i) => [i.nameRaw, i.qty, i.id])).toEqual([['Труба', '2', undefined]]);
  });

  it('«Создать заново» переносит стороны, склад и держателей строк, но не номера строк', () => {
    const init = copyInitial(
      transferCard({
        from: centralSide(FX.siteA),
        to: centralSide(FX.siteB, FX.molB),
        centralCustody: 'su10',
        items: [
          cardItem({
            holder: { kind: 'contractor', id: FX.ks.id, name: FX.ks.name },
            fromStorage: true,
            sourceKey: 'p',
          }),
        ],
      }),
    );
    expect(init).toMatchObject({ from: CENTRAL, to: CENTRAL, custody: 'su10', warehouseMolId: FX.molB.id });
    expect(init.items![0]).toMatchObject({ holder: KS, fromStorage: true, sourceKey: 'p', id: undefined });
    // Склада в списках формы нет: у прежней заявки его подпись берётся из неё самой.
    expect(init.names).toMatchObject({ [KS]: FX.ks.name, [MOL2]: FX.molB.name, [CENTRAL]: CENTRAL_LABEL });
  });

  it('через склад — переносится только пометка; на одном объекте второй объект пуст', () => {
    const init = copyInitial(
      transferCard({
        from: conSide(FX.siteA, FX.ks),
        to: conSide(FX.siteA, FX.fx),
        viaCentral: true,
        viaSite: FX.siteA,
        viaMol: FX.molA,
        centralCustody: 'su10',
      }),
    );
    expect(init).toMatchObject({ sameSite: true, toSiteId: undefined, viaCentral: true, custody: null, warehouseMolId: null });
    expect(copyInitial(transferCard({ to: molSide(FX.siteA, FX.molB) })).sameSite).toBe(true);
  });
});

describe('«Что изменится»', () => {
  it('стороны одной позиции — один ряд, разные признаки — разные ряды', () => {
    const c = (name: string, purpose: 'realization' | null) =>
      ({ holder: null, site: FX.siteA, name, unit: 'шт', purpose, qty: { before: '1', after: '0', delta: '-1' }, stored: null }) as TransferPreviewResponse['changes'][number];
    const g = groupChanges([c('Труба', null), c('Труба', null), c('Труба', 'realization'), c('Лист', null)]);
    expect(g.map((x) => [x.name, x.purpose, x.list.length])).toEqual([
      ['Труба', null, 2],
      ['Труба', 'realization', 1],
      ['Лист', null, 1],
    ]);
  });
});
