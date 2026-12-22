import { createContext, useContext } from 'react';
import { Button, Dropdown, Tag, Tooltip } from 'antd';
import type { MenuProps } from 'antd';
import { DownOutlined } from '@ant-design/icons';
import {
  EXPENSE_KINDS,
  EXPENSE_KIND_LABELS,
  type ExpenseKind,
  type ExpenseMark,
  type LineExpense,
} from '@matcheck/contracts';
import { formatDateTimeRu } from '../../shared/utils/formatRu';
import type { EdoItem, EdoItemsEntry } from './useDeliveryEdoItems';
import { useCanMarkExpenses, useExpenseMarks } from './useExpenseMarks';

/**
 * Вид строки УПД и правка диспетчера (план temp/upd-additional-expenses, B3).
 *
 * Метка «доп. услуга: <вид>» стоит вместо прежней «услуга/работа» по ПрТовРаб (она остаётся
 * только там, где сервер вида не прислал). У тех, кто ставит ②, метка — меню: вид, «Это материал»,
 * «Как определено автоматически»; у материала — маленькая «▾». «Тип УПД ▾» в заголовке блока —
 * то же для всей УПД. Правка — свойство документа (общая УПД размечается одинаково во всех
 * приёмках), в 1С пока уходит обычной строкой УПД.
 */

/** «доп. услуга: доставка», «доп. услуга: резка и обработка». */
export function expenseTagText(kind: ExpenseKind): string {
  return `доп. услуга: ${EXPENSE_KIND_LABELS[kind].toLowerCase()}`;
}

/** Откуда вид: правило, признак в XML или правка диспетчера (кто и когда). */
export function expenseSourceText(expense: LineExpense): string {
  const source = expense.effective?.source ?? (expense.mark ? 'manual' : null);
  if (source === 'xml') return 'авто: по признаку XML';
  if (source === 'rule') return 'авто: по названию';
  const mark = expense.mark;
  const who = mark?.by ? `${mark.by}, ` : '';
  return `вручную: ${who}${mark ? formatDateTimeRu(mark.at) : '—'}`;
}

/** Чем отвечает меню строки: «Это материал» — `material`, «Как определено автоматически» — null. */
export type LineChoice = ExpenseMark | null;

export type LineMarking = {
  /** Запись идёт — меню занято. */
  pending: boolean;
  choose: (item: EdoItem, choice: LineChoice) => void;
};

/**
 * Право и действие правки строк для ячеек таблицы УПД. null — править нельзя (нет права,
 * строки не разобраны, старый сервер без `documentVersion`): метка без меню.
 */
export const LineMarkingContext = createContext<LineMarking | null>(null);

const KIND_PREFIX = 'kind:';

function lineMenu(expense: LineExpense): MenuProps {
  const effective = expense.effective;
  return {
    selectedKeys: [effective ? `${KIND_PREFIX}${effective.kind}` : 'material'],
    items: [
      ...EXPENSE_KINDS.map((kind) => ({
        key: `${KIND_PREFIX}${kind}`,
        label: EXPENSE_KIND_LABELS[kind],
      })),
      { type: 'divider' as const },
      { key: 'material', label: 'Это материал', disabled: effective === null },
      { key: 'auto', label: 'Как определено автоматически', disabled: expense.mark === null },
    ],
  };
}

function choiceOf(key: string): LineChoice {
  if (key === 'auto') return null;
  if (key === 'material') return 'material';
  return key.slice(KIND_PREFIX.length) as ExpenseKind;
}

const CHIP_STYLE = { marginInlineStart: 6, marginInlineEnd: 0 } as const;

/**
 * Метка вида у наименования строки: «доп. услуга: <вид>» (с подсказкой об источнике), у строки с
 * правкой «Это материал» — «материал», у остальных (с меню) — маленькая «▾». null — показывать
 * нечего; прежнюю метку по ПрТовРаб тогда решает вызывающий.
 */
export function LineExpenseMark({ item }: { item: EdoItem }): JSX.Element | null {
  const marking = useContext(LineMarkingContext);
  const expense = item.expense;
  if (!expense) return null;
  const menu = marking ? lineMenu(expense) : null;
  const dropdown = (child: JSX.Element): JSX.Element =>
    marking && menu ? (
      <Dropdown
        trigger={['click']}
        disabled={marking.pending}
        menu={{ ...menu, onClick: ({ key }) => marking.choose(item, choiceOf(key)) }}
      >
        {child}
      </Dropdown>
    ) : (
      child
    );
  const arrow = marking ? <DownOutlined style={{ fontSize: 10, marginInlineStart: 4 }} /> : null;

  if (expense.effective) {
    const tip = (
      <div>
        <div>{expenseSourceText(expense)}</div>
        <div>В 1С пока уходит обычной строкой УПД</div>
      </div>
    );
    return (
      <Tooltip title={tip}>
        <span>
          {dropdown(
            <Tag
              color="orange"
              style={{ ...CHIP_STYLE, cursor: marking ? 'pointer' : 'default' }}
              role={marking ? 'button' : undefined}
              aria-label={marking ? 'Вид строки' : undefined}
            >
              {expenseTagText(expense.effective.kind)}
              {arrow}
            </Tag>,
          )}
        </span>
      </Tooltip>
    );
  }

  if (expense.mark?.mark === 'material') {
    // Правило считало строку услугой, диспетчер вернул её в материалы — это видно и обратимо.
    const auto = expense.auto ? `Автоматически: ${expenseTagText(expense.auto.kind)}` : null;
    const tip = (
      <div>
        <div>{`${expenseSourceText(expense)} — это материал`}</div>
        {auto && <div>{auto}</div>}
      </div>
    );
    return (
      <Tooltip title={tip}>
        <span>
          {dropdown(
            <Tag
              color="default"
              style={{ ...CHIP_STYLE, cursor: marking ? 'pointer' : 'default' }}
              role={marking ? 'button' : undefined}
              aria-label={marking ? 'Вид строки' : undefined}
            >
              материал
              {arrow}
            </Tag>,
          )}
        </span>
      </Tooltip>
    );
  }

  // Материал без правки: метки нет, у права на правку — маленькая «▾».
  if (!marking) return null;
  return dropdown(
    <Button
      type="text"
      size="small"
      aria-label="Вид строки"
      style={{ marginInlineStart: 4, paddingInline: 4, height: 20 }}
      icon={<DownOutlined style={{ fontSize: 10 }} />}
    />,
  );
}

type DocumentAction = 'expenses' | 'materials' | 'auto';

/**
 * «Тип УПД ▾» — меню всей УПД в заголовке блока: «Вся УПД — доп. услуги» (вид «Доставка»),
 * «Вся УПД — материалы», «Как определено автоматически». Тем же ролям, что и метки строк;
 * нет права, строки не разобраны или нет `documentVersion` — ничего не рисует.
 * `withNumber` — у блока несколько УПД: в подписи кнопки номер документа.
 */
export function ExpenseDocumentMenu({
  deliveryId,
  entry,
  withNumber = false,
}: {
  deliveryId: string;
  entry: EdoItemsEntry;
  withNumber?: boolean;
}) {
  const canMark = useCanMarkExpenses();
  const write = useExpenseMarks(deliveryId);
  const data = entry.data;
  if (!canMark || entry.status !== 'done' || data?.state !== 'ready' || !data.documentVersion) {
    return null;
  }
  const documentVersion = data.documentVersion;
  const hasMarks = data.items.some((item) => item.expense?.mark);
  const number = data.label.docNumber ?? entry.match.docNumber;
  const run = (action: DocumentAction) =>
    write.mutate({
      kind: 'all',
      matchId: entry.match.id,
      documentVersion,
      action,
      expenseKind: action === 'expenses' ? 'delivery' : undefined,
    });
  return (
    <Dropdown
      trigger={['click']}
      disabled={write.isPending}
      menu={{
        items: [
          { key: 'expenses', label: 'Вся УПД — доп. услуги' },
          { key: 'materials', label: 'Вся УПД — материалы' },
          { type: 'divider' },
          { key: 'auto', label: 'Как определено автоматически', disabled: !hasMarks },
        ],
        onClick: ({ key }) => run(key as DocumentAction),
      }}
    >
      <Button size="small" loading={write.isPending}>
        {withNumber ? `Тип УПД № ${number ?? 'без номера'}` : 'Тип УПД'}
        <DownOutlined style={{ fontSize: 10 }} />
      </Button>
    </Dropdown>
  );
}
