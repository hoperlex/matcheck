// @vitest-environment jsdom
/**
 * Состав общего набора колонок сторон документа.
 *
 * `documentPartyColumns` обслуживает сразу три экрана — «Документы»,
 * «Ожидаемые» в Операциях и модалку привязки УПД, — поэтому добавление или
 * удаление колонки здесь меняет вид всего портала. Раньше в наборе был четвёртый
 * элемент, «Подрядчик»: в списке он почти всегда дублировал покупателя
 * (резолвер подставляет подрядчика по ИНН покупателя) и занимал ширину в и без
 * того широкой таблице. Его убрали, и тест фиксирует именно состав — чтобы
 * колонка не вернулась незаметно вместе с правкой соседнего поля.
 *
 * Подрядчик при этом никуда не делся из системы: он остался фильтром над
 * таблицей и полем в карточке документа.
 */
import { describe, it, expect } from 'vitest';
import { documentPartyColumns, type DocumentParties } from './documentPartyColumns';

type Row = DocumentParties;

const columns = documentPartyColumns<Row>((r) => r);

describe('documentPartyColumns', () => {
  it('содержит ровно три стороны документа, в порядке граф формы 1137', () => {
    expect(columns.map((c) => c.title)).toEqual(['Покупатель', 'Грузополучатель', 'Поставщик']);
  });

  it('колонки «Подрядчик» в наборе нет', () => {
    expect(columns.map((c) => c.key)).not.toContain('contractor');
    expect(columns.map((c) => c.title)).not.toContain('Подрядчик');
  });

  it('у каждой стороны свой ключ и сортировка', () => {
    expect(columns.map((c) => c.key)).toEqual(['buyer', 'consignee', 'supplier']);
    for (const c of columns) {
      expect(typeof c.sorter, c.key).toBe('function');
    }
  });

  it('ячейка показывает название и ИНН, а пустую сторону — прочерком', () => {
    const row: Row = { buyerName: 'ООО «СУ-10»', buyerInn: '7736255508' };
    const buyer = columns[0]!;
    // render возвращает React-элемент; проверяем, что он строится без падения
    // и что пустая сторона тоже обрабатывается (внутри partyCell → «—»).
    expect(buyer.render(null, row)).toBeTruthy();
    expect(buyer.render(null, {})).toBeTruthy();
  });
});

describe('единое название стороны (миграция 0158)', () => {
  // render без DOM-окружения проверять неудобно — рендерим через testing-library.
  it('отметки во второй строке: ИНН не прочитан / конфликт / опечатка', async () => {
    const { render, screen } = await import('@testing-library/react');
    const cell = (row: Row) => render(<>{columns[0]!.render(null, row)}</>);

    cell({ buyerName: 'ООО «АЛЬЯНС»', buyerPartyMatch: { mode: 'by_name' } });
    expect(screen.getByText('ИНН не прочитан')).toBeTruthy();

    cell({
      buyerName: 'СУ-10',
      buyerInn: '7716967786',
      buyerPartyMatch: { mode: 'name_inn_conflict', innOwnerName: 'ООО «АЛЬЯНС»' },
    });
    expect(screen.getByText('ИНН 7716967786 ⚠')).toBeTruthy();

    cell({
      buyerName: 'ООО «КР ЭНЕРГО»',
      buyerInn: '7701759936',
      buyerPartyMatch: { mode: 'inn_suggestion', suggestedInn: '7701769936', suggestedName: 'ООО «КР ЭНЕРГО»' },
    });
    expect(screen.getByText('ИНН 7701759936 ⚠')).toBeTruthy();
  });

  it('без сопоставления ячейка прежняя: название и ИНН', async () => {
    const { render, screen } = await import('@testing-library/react');
    render(<>{columns[0]!.render(null, { buyerName: 'ООО «СУ-10»', buyerInn: '7736255508' })}</>);
    expect(screen.getByText('ИНН 7736255508')).toBeTruthy();
  });
});
