import { useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Alert, Button, Collapse, Space, Spin, Tag, Typography } from 'antd';
import { useAutoOpenKeys } from '../../shared/hooks/useAutoOpenKeys';
import { ResponsiveTable } from '../../shared/ui/ResponsiveTable';
import { formatDateRu, formatMoneyRu } from '../../shared/utils/formatRu';
import { ApiError, api } from '../../services/api';
import { useAuthStore } from '../../stores/auth';
import { edoOperatorLabel, isManualUpd } from '../shared/edoOperator';
import { EdoCategoryCell, hasCategoryCell } from './EdoCategoryCell';
import { EdoCompareDrawer, type ComparePhoto } from './EdoCompareDrawer';
import { edoOnlyHeading } from './edoComposition';
import {
  ExpenseDocumentMenu,
  LineExpenseMark,
  LineMarkingContext,
  type LineMarking,
} from './ExpenseControls';
import { deliveryNumbersText, type LinkedEdoDocument } from './LinkedEdoChips';
import {
  deliveriesAccusative,
  edoLineSplit,
  edoTotals,
  factTotals,
  formatPartialSum,
  lineSplitText,
  lineSplitWarning,
  sharedFactTotals,
  type FactRow,
} from './edoSectionTotals';
import { useCanMarkExpenses, useExpenseMarks } from './useExpenseMarks';
import type { SharedEdoFacts } from './useDeliveryEdoShared';
import type {
  EdoCategorizationState,
  EdoItem,
  EdoItemsEntry,
  EdoItemsResponse,
} from './useDeliveryEdoItems';

/**
 * Блок материалов с привязанной УПД из ЭДО/СБИС.
 *
 * Сверху — строки УПД из ЭДО, только чтение: это юридический документ, и он
 * будет основой для «Реализации». Ниже, свёрнутым подблоком, — факт приёмки
 * (распознанное со скана и правленное инспектором): его по-прежнему правят,
 * по нему считают отчёты, его переписывает планшет. Строки ЭДО в факт не
 * переносятся и с ним не сопоставляются.
 */

const QTY = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 6 });

/** ПрТовРаб, кроме «имущества»: у материала пометки нет. */
const KIND_LABELS: Record<number, string> = {
  2: 'работа',
  3: 'услуга',
  4: 'имущественные права',
  5: 'иное',
};

function qtyText(qty: number): string {
  // 0 — в файле нет КолТов: «0» читалось бы как «ничего не поставили».
  return qty === 0 ? '—' : QTY.format(qty);
}

function rateText(rate: number | null): string {
  return rate === null ? '—' : `${QTY.format(rate)}%`;
}

function ItemName({ item }: { item: EdoItem }) {
  // Метка по ПрТовРаб — только там, где вида нет вовсе (старый сервер) или он не «доп. услуга» и
  // не «материал» по правке: иначе «услуга» спорила бы с «доп. услуга: …» и с «Это материал».
  const kind = item.itemKind !== null ? KIND_LABELS[item.itemKind] : undefined;
  const legacy =
    kind && !item.expense?.effective && item.expense?.mark?.mark !== 'material' ? kind : undefined;
  return (
    <span>
      {item.nameRaw}
      {legacy && (
        <Tag style={{ marginInlineStart: 6 }} color="default">
          {legacy}
        </Tag>
      )}
      <LineExpenseMark item={item} />
    </span>
  );
}

// Числа — фиксированной ширины: остальное место уходит наименованию, иначе
// длинные названия УПД ломаются в столбик по два слова.
const columns = [
  {
    title: '№',
    key: 'no',
    width: 48,
    render: (_: unknown, item: EdoItem) => item.lineNo ?? item.position + 1,
  },
  {
    title: 'Наименование',
    key: 'name',
    render: (_: unknown, item: EdoItem) => <ItemName item={item} />,
  },
  {
    title: 'Кол-во',
    key: 'qty',
    width: 90,
    align: 'right' as const,
    render: (_: unknown, item: EdoItem) => qtyText(item.qty),
  },
  { title: 'Ед.', key: 'unit', width: 64, render: (_: unknown, item: EdoItem) => item.unit ?? '—' },
  {
    title: 'Цена без НДС',
    key: 'price',
    width: 120,
    align: 'right' as const,
    render: (_: unknown, item: EdoItem) => formatMoneyRu(item.price),
  },
  {
    title: 'НДС %',
    key: 'rate',
    width: 72,
    align: 'right' as const,
    render: (_: unknown, item: EdoItem) => rateText(item.vatRate),
  },
  {
    title: 'Сумма НДС',
    key: 'vat',
    width: 120,
    align: 'right' as const,
    render: (_: unknown, item: EdoItem) => formatMoneyRu(item.vatSum),
  },
  {
    title: 'Сумма без НДС',
    key: 'exVat',
    width: 130,
    align: 'right' as const,
    render: (_: unknown, item: EdoItem) => formatMoneyRu(item.sumExVat),
  },
  {
    title: 'Сумма с НДС',
    key: 'sum',
    width: 130,
    align: 'right' as const,
    render: (_: unknown, item: EdoItem) => formatMoneyRu(item.sum),
  },
];

// Столбец «Категория» — только у документа с автокатегоризацией (`categorization`
// не null): у старых документов его нет совсем. Текст переносится по словам:
// «ИЗОЛЯЦИЯ, УТЕПЛИТЕЛИ / …» в одну строку с «…» не прочитать.
//
// Числовые столбцы фиксированной ширины занимают 774 px, с «Категорией» — 964 px, а
// наименование забирает остаток (раскладка `fixed`). Карточка приёмки — окно в 95 % ширины
// (таблица в нём ≈ 1130 px на экране 1280 и ≈ 1210 на 1366), и остатка не хватало:
// наименование сжималось до ~100 px. Поэтому у таблицы с «Категорией» есть минимальная
// ширина: где места меньше, таблица прокручивается вбок, а наименование остаётся не уже
// `CATEGORY_TABLE_MIN_WIDTH - 964` = 246 px.
const CATEGORY_COLUMN_WIDTH = 190;
const CATEGORY_TABLE_MIN_WIDTH = 1210;
const categoryColumn = (documentState: EdoCategorizationState) => ({
  title: 'Категория',
  key: 'category',
  width: CATEGORY_COLUMN_WIDTH,
  ellipsis: false,
  render: (_: unknown, item: EdoItem) => (
    <EdoCategoryCell item={item} documentState={documentState} />
  ),
});

/** `documentState` — состояние категоризации документа; null — столбца «Категория» нет. */
function itemCard(item: EdoItem, documentState: EdoCategorizationState | null) {
  return (
    <div style={{ width: '100%' }}>
      <Typography.Text strong>№{item.lineNo ?? item.position + 1}</Typography.Text>{' '}
      <ItemName item={item} />
      <div style={{ marginTop: 4 }}>
        <Typography.Text type="secondary">
          {qtyText(item.qty)} {item.unit ?? ''} × {formatMoneyRu(item.price)} · НДС{' '}
          {rateText(item.vatRate)} {formatMoneyRu(item.vatSum)}
        </Typography.Text>
      </div>
      <div>
        без НДС {formatMoneyRu(item.sumExVat)} · с НДС {formatMoneyRu(item.sum)}
      </div>
      {documentState && hasCategoryCell(item) && (
        <div style={{ marginTop: 4 }}>
          <Typography.Text type="secondary">Категория</Typography.Text>
          <EdoCategoryCell item={item} documentState={documentState} />
        </div>
      )}
    </div>
  );
}

/** «По УПД из ЭДО · СБИС № 41296 от 23.10.2026 · исправление № 1». */
function documentTitle(entry: EdoItemsEntry): string {
  const label = entry.data?.label;
  const operator = label?.operator ?? entry.match.operator;
  const number = label?.docNumber ?? entry.match.docNumber;
  const date = label?.docDate ?? entry.match.docDate;
  const correction = label?.correctionNumber;
  return [
    isManualUpd(operator)
      ? `По УПД, загруженной вручную, № ${number ?? 'без номера'}`
      : `По УПД из ЭДО · ${edoOperatorLabel(operator)} № ${number ?? 'без номера'}`,
    date ? ` от ${formatDateRu(date)}` : '',
    correction ? ` · исправление № ${correction}` : '',
  ].join('');
}

export type EdoFileActions = {
  /** Сырой XML (оригинал импорта) — `GET …/edo-matches/:matchId/file`. */
  onOpenXml: (match: LinkedEdoDocument) => void;
  /** PDF из XML рядом с фото приёмки; только у УПД из реестра. */
  onOpenPdf: (match: LinkedEdoDocument, event: MouseEvent<HTMLElement>) => void;
};

/**
 * Что показать человеку, когда повтор категоризации отклонён. 404 приходит без
 * `message` (`{ error: 'not_found' }`), и `api.ts` подставляет «HTTP 404»; у 409 без
 * `message` — «Conflict». Такие заглушки не показываем: у 409 есть своё объяснение
 * сервера, а без него — общий текст.
 */
function retryErrorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 404) return 'Привязка УПД не найдена — обновите карточку';
    const bare = error.message === 'Conflict' || /^HTTP \d+$/.test(error.message);
    if (error.message && !bare) return error.message;
    if (error.status === 409) return 'Повтор уже запущен или не нужен';
  }
  return 'Не удалось повторить — попробуйте ещё раз';
}

/**
 * «Повторить» для admin, когда категории УПД не получены (`failed` — попытки
 * кончились). Повтор — на документ целиком, поэтому кнопка одна на блок УПД, а не
 * на строку. После ответа строки перечитываются: ячейки уходят в «определяется…»
 * и опрос (`useDeliveryEdoItems`) ведёт их дальше сам. Кнопка занята, пока строки
 * не перечитаны: иначе второе нажатие, пришедшее раньше обновления, получило бы 409.
 */
function CategorizationRetry({ deliveryId, entry }: { deliveryId: string; entry: EdoItemsEntry }) {
  const retry = useMutation({
    mutationFn: () =>
      api.post(`/deliveries/${deliveryId}/edo-matches/${entry.match.id}/categorization/retry`),
    onSuccess: () => entry.refetch(),
    // 409 — состояние документа уже иное (повтор идёт или не нужен): покажем актуальное.
    // Текст ошибки показываем сразу, не дожидаясь перечитывания.
    onError: (error) => {
      if (error instanceof ApiError && error.status === 409) void entry.refetch();
    },
  });
  return (
    <Space size={8} wrap>
      <Typography.Text type="secondary">Категории строк не получены</Typography.Text>
      <Button size="small" loading={retry.isPending} onClick={() => retry.mutate()}>
        Повторить
      </Button>
      {retry.isError && (
        <Typography.Text type="danger">{retryErrorText(retry.error)}</Typography.Text>
      )}
    </Space>
  );
}

/** Одна УПД из ЭДО: заголовок и строки — или то, почему строк нет. */
function EdoDocumentLines({
  deliveryId,
  entry,
  actions,
  showSplit = false,
}: {
  deliveryId: string;
  entry: EdoItemsEntry;
  actions: EdoFileActions;
  /** Под таблицей — «По строкам: … · в т. ч. материалы … · доп. услуги …» (у блока без своей сводки). */
  showSplit?: boolean;
}) {
  const { match, data } = entry;
  const isAdmin = useAuthStore((s) => s.user?.role === 'admin');
  const canMark = useCanMarkExpenses();
  const { mutate: writeMark, isPending: markPending } = useExpenseMarks(deliveryId);
  // Правка вида строк: только у разобранной УПД с версией документа (без неё сервер правку не
  // примет) и только тем, кто ставит ②.
  const documentVersion = data?.state === 'ready' ? (data.documentVersion ?? null) : null;
  const marking = useMemo<LineMarking | null>(
    () =>
      canMark && documentVersion
        ? {
            pending: markPending,
            choose: (item, choice) => {
              if (!item.expense) return;
              writeMark({
                kind: 'line',
                matchId: match.id,
                documentVersion,
                key: item.expense.key,
                mark: choice,
              });
            },
          }
        : null,
    [canMark, documentVersion, markPending, match.id, writeMark],
  );
  const documentState = data?.categorization?.state ?? null;
  const withCategory = documentState !== null;
  const tableColumns = useMemo(
    () => (documentState ? [...columns, categoryColumn(documentState)] : columns),
    [documentState],
  );
  const manual = isManualUpd(data?.label.operator ?? match.operator);
  // У УПД, загруженной вручную, оригинал — загруженный файл (PDF, скан, Excel).
  const xmlButton = (
    <Button size="small" onClick={() => actions.onOpenXml(match)}>
      {manual ? 'Открыть файл' : 'Открыть XML'}
    </Button>
  );
  let body: ReactNode;
  if (entry.status === 'loading') {
    body = (
      <Space>
        <Spin size="small" />
        <Typography.Text type="secondary">Загружаю строки УПД…</Typography.Text>
      </Space>
    );
  } else if (entry.status === 'error' || data?.state === 'storage_failed') {
    body = (
      <Alert
        type="warning"
        showIcon
        message="Строки УПД не загрузились"
        description="Файл УПД не получен — повторите. Факт приёмки ниже доступен как обычно."
        action={
          <Button size="small" onClick={() => void entry.refetch()}>
            Повторить
          </Button>
        }
      />
    );
  } else if (data?.state === 'processing') {
    body = (
      <Space>
        <Spin size="small" />
        <Typography.Text type="secondary">
          Распознаём УПД — строки появятся сами, обычно в течение минуты
        </Typography.Text>
      </Space>
    );
  } else if (data?.state === 'parse_failed' && manual) {
    body = (
      <Alert
        type="warning"
        showIcon
        message="УПД не распозналась"
        description="Отвяжите её и загрузите файл получше — PDF или чёткий скан. Факт приёмки ниже доступен как обычно."
        action={xmlButton}
      />
    );
  } else if (data?.state === 'parse_failed') {
    body = (
      <Alert
        type="warning"
        showIcon
        message="Файл УПД не разобрался"
        description="Строки не показать — источник правды остаётся в XML документа."
        action={xmlButton}
      />
    );
  } else if (data?.state === 'too_large') {
    body = (
      <Alert
        type="info"
        showIcon
        message="УПД слишком большая для карточки"
        description={data.reasons.length ? data.reasons.join('; ') : 'Откройте XML документа.'}
        action={xmlButton}
      />
    );
  } else if (data?.state === 'incomplete') {
    body = (
      <Alert
        type="warning"
        showIcon
        message="В файле УПД не прочитаны позиции"
        description={data.reasons.join('; ')}
        action={
          <Space direction="vertical">
            {data.source === 'export' && (
              <Button size="small" onClick={(event) => actions.onOpenPdf(match, event)}>
                Открыть файл
              </Button>
            )}
            {xmlButton}
          </Space>
        }
      />
    );
  } else if (data) {
    body = (
      <ResponsiveTable<EdoItem>
        items={data.items}
        columns={tableColumns}
        rowKey={(item) => String(item.position)}
        cardRender={(item) => itemCard(item, documentState)}
        scrollX={withCategory ? CATEGORY_TABLE_MIN_WIDTH : undefined}
        // Как у блоков материалов: собственный скролл у каждой таблицы
        // превратил бы карточку в набор окон.
        scrollY={false}
        pagination={{ pageSize: 100, showSizeChanger: false, hideOnSinglePage: true }}
      />
    );
  }
  const split = showSplit && isReady(entry) ? edoLineSplit([entry.data]) : null;
  const splitWarning = split ? lineSplitWarning(split) : null;
  return (
    <div>
      <Space size={12} wrap>
        <Typography.Text strong>{documentTitle(entry)}</Typography.Text>
        {/* Пока строки не показаны (сбой чтения файла и т. п.), «Повторить» уже занято
            кнопкой перечитывания файла — вторую с другим смыслом не рисуем. */}
        {isAdmin && data?.state === 'ready' && data.categorization?.state === 'failed' && (
          <CategorizationRetry deliveryId={deliveryId} entry={entry} />
        )}
      </Space>
      <LineMarkingContext.Provider value={marking}>
        <div style={{ marginTop: 6 }}>{body}</div>
      </LineMarkingContext.Provider>
      {split && (
        <div style={{ marginTop: 4 }}>
          <Typography.Text type="secondary">{lineSplitText(split)}</Typography.Text>
          {splitWarning && (
            <Typography.Text type="warning" style={{ marginInlineStart: 8 }}>
              {splitWarning}
            </Typography.Text>
          )}
        </div>
      )}
    </div>
  );
}

/** Готова ли УПД: строки есть и показаны. */
function isReady(entry: EdoItemsEntry): entry is EdoItemsEntry & { data: EdoItemsResponse } {
  return entry.status === 'done' && entry.data?.state === 'ready';
}

/**
 * Та же УПД ещё в других приёмках: «УПД на 3 приёмки: эта, 23420, 23422 · ЭДО:
 * … · Факт по всем: …». Строки УПД между машинами не делятся — рядом с итогом
 * УПД стоит факт всех её приёмок. Факт этой приёмки — из формы, с
 * несохранёнными правками; соседей — сохранённый.
 */
export function SharedEdoLine({
  entry,
  shared,
  currentRows,
  scopeHasOtherEdo,
}: {
  entry: EdoItemsEntry;
  shared: SharedEdoFacts;
  /** Факт этой приёмки по области связи: позиции блока или все позиции. */
  currentRows: readonly FactRow[];
  /** В той же области этой приёмки есть другая УПД из ЭДО. */
  scopeHasOtherEdo: boolean;
}) {
  const total = shared.count + 1;
  const fact = sharedFactTotals(currentRows, shared.deliveries);
  const edo = isReady(entry) ? (entry.data.totals?.totalExVat ?? null) : undefined;
  const edoText = edo === undefined ? '…' : edo === null ? '—' : formatMoneyRu(edo);
  const partial = shared.deliveries.length < shared.count;
  const mixed = scopeHasOtherEdo || shared.deliveries.some((delivery) => delivery.otherEdoInScope);
  return (
    <div>
      <Typography.Text type="secondary">
        {`УПД на ${total} ${deliveriesAccusative(total)}: эта, ${deliveryNumbersText(shared.deliveries, shared.count)}`}
        {` · ЭДО: без НДС ${edoText}`}
        {` · Факт по всем: строк ${fact.count} · без НДС ${formatPartialSum(fact.exVat, 'цены', 'rows')} · НДС ${formatPartialSum(fact.vat, 'НДС', 'rows')}`}
        {partial &&
          ` (по ${shared.deliveries.length + 1} ${deliveriesDative(shared.deliveries.length + 1)})`}
        {mixed && ' · в блоке есть другая УПД — факт блока посчитан целиком'}
      </Typography.Text>
    </div>
  );
}

/** «по 51 приёмке», «по 52 приёмкам». */
function deliveriesDative(n: number): string {
  return n % 10 === 1 && n % 100 !== 11 ? 'приёмке' : 'приёмкам';
}

/**
 * Счётчик для заголовка блока: строки готовых УПД; «…» — пока грузятся;
 * пусто — какая-то УПД не готова (сбой виден внутри блока).
 */
export function edoCountLabel(entries: readonly EdoItemsEntry[]): string {
  if (entries.some((entry) => entry.status === 'loading')) return ' (…)';
  if (!entries.every(isReady)) return '';
  return ` (${entries.reduce((n, entry) => n + (entry.data?.items.length ?? 0), 0)})`;
}

/** Все УПД блока готовы — тогда и только тогда факт сворачивается сам. */
export function allEdoReady(entries: readonly EdoItemsEntry[]): boolean {
  return entries.length > 0 && entries.every(isReady);
}

/**
 * Раскрыт ли подблок «Факт приёмки» в блоке с ЭДО — состояние по id документа.
 *
 * Выбор человека важнее всего. Выбора нет — подблок раскрыт, пока строки ЭДО
 * блока не готовы (при загрузке и любом сбое факт под рукой), и свёрнут, когда
 * готовы, — если сверка не нашла расхождений (`discrepancy`): теги сверки
 * живут в таблице факта, и свёрнутыми их бы не увидели. Новая строка
 * («+ Материал») ложится в факт и раскрывает его — иначе её не было бы видно;
 * это считается выбором человека.
 *
 * Живёт в карточке, а не в теле блока: тело перемонтируется, а опрос
 * карточки каждые 5 с выбор сбрасывать не должен.
 */
export function useFactPanels() {
  const [choice, setChoice] = useState<Record<string, boolean>>({});
  return {
    isOpen: (documentId: string, entries: readonly EdoItemsEntry[], discrepancy = false) =>
      choice[documentId] ?? (!allEdoReady(entries) || discrepancy),
    setOpen: (documentId: string, open: boolean) =>
      setChoice((prev) => ({ ...prev, [documentId]: open })),
    rowAdded: (documentId: string) => setChoice((prev) => ({ ...prev, [documentId]: true })),
  };
}

/** Панель «PDF рядом с фото» для УПД из реестра — та же, что у чипа. */
function useEdoPdf(
  deliveryId: string,
  photos: readonly ComparePhoto[],
  onOpenXml: (m: LinkedEdoDocument) => void,
) {
  const [compare, setCompare] = useState<LinkedEdoDocument | null>(null);
  const [open, setOpen] = useState(false);
  // Куда вернуть фокус после панели: в обёртку карточки-модалки, иначе
  // следующий ESC её не закроет (см. LinkedEdoChips).
  const focusReturn = useRef<HTMLElement | null>(null);
  const openPdf = (match: LinkedEdoDocument, event: MouseEvent<HTMLElement>) => {
    focusReturn.current = event.currentTarget.closest<HTMLElement>('.ant-modal-wrap');
    setCompare(match);
    setOpen(true);
  };
  const drawer = (
    <EdoCompareDrawer
      open={open}
      deliveryId={deliveryId}
      candidate={
        compare && {
          id: compare.documentId,
          docNumber: compare.docNumber,
          docDate: compare.docDate,
          supplierName: compare.supplierName,
        }
      }
      photos={photos}
      onClose={() => setOpen(false)}
      afterClose={() => {
        focusReturn.current?.focus({ preventScroll: true });
        setCompare(null);
      }}
      onOpenXml={() => {
        if (compare) onOpenXml(compare);
      }}
    />
  );
  return { openPdf, drawer };
}

const FACT_KEY = 'fact';

export function DeliveryEdoSectionBody({
  deliveryId,
  entries,
  factTable,
  factRows,
  factCaption,
  factOpen,
  onFactOpenChange,
  photos,
  onOpenXml,
  shared,
  notice,
}: {
  deliveryId: string;
  /** УПД из ЭДО, привязанные к этому блоку. */
  entries: readonly EdoItemsEntry[];
  /** Таблица факта — та же, что была телом блока без ЭДО. */
  factTable: ReactNode;
  factRows: readonly FactRow[];
  /** Подпись подблока факта: «Факт приёмки — распознано со скана (M)» и пометки. */
  factCaption: ReactNode;
  factOpen: boolean;
  onFactOpenChange: (open: boolean) => void;
  photos: readonly ComparePhoto[];
  onOpenXml: (match: LinkedEdoDocument) => void;
  /** Общие УПД блока: та же УПД в других приёмках — по id привязки. */
  shared?: ReadonlyMap<string, SharedEdoFacts>;
  /**
   * Строка над подблоком факта — предупреждения сверки («проверьте привязку
   * УПД из ЭДО», «ЭДО недоступно»): видны и при свёрнутом факте.
   */
  notice?: ReactNode;
}) {
  const { openPdf, drawer } = useEdoPdf(deliveryId, photos, onOpenXml);
  const actions: EdoFileActions = { onOpenXml, onOpenPdf: openPdf };
  const ready = entries.filter(isReady).map((entry) => entry.data);
  const edo = edoTotals(ready);
  const fact = factTotals(factRows);
  const edoSummary =
    ready.length === entries.length
      ? `ЭДО: строк ${edo.count} · без НДС ${formatPartialSum(edo.exVat, 'итога без НДС', 'documents')} · НДС ${formatPartialSum(edo.vat, 'НДС', 'documents')}`
      : 'ЭДО: …';
  // Разбивка по строкам — когда готовы все УПД блока и сервер прислал вид каждой строки.
  const split = ready.length === entries.length ? edoLineSplit(ready) : null;
  const splitWarning = split ? lineSplitWarning(split) : null;
  const factSummary = `Факт: строк ${fact.count} · без НДС ${formatPartialSum(fact.exVat, 'цены', 'rows')} · НДС ${formatPartialSum(fact.vat, 'НДС', 'rows')}`;

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      {entries.map((entry) => {
        const facts = shared?.get(entry.match.id);
        return (
          <Space key={entry.match.id} direction="vertical" size={4} style={{ width: '100%' }}>
            <EdoDocumentLines deliveryId={deliveryId} entry={entry} actions={actions} />
            {facts && (
              <SharedEdoLine
                entry={entry}
                shared={facts}
                currentRows={factRows}
                scopeHasOtherEdo={entries.length > 1}
              />
            )}
          </Space>
        );
      })}
      <div>
        <div>
          <Typography.Text type="secondary">{edoSummary}</Typography.Text>
        </div>
        {split && (
          <div>
            <Typography.Text type="secondary">{lineSplitText(split)}</Typography.Text>
            {splitWarning && (
              <Typography.Text type="warning" style={{ marginInlineStart: 8 }}>
                {splitWarning}
              </Typography.Text>
            )}
          </div>
        )}
        <div>
          <Typography.Text type="secondary">{factSummary}</Typography.Text>
        </div>
      </div>
      {notice}
      <Collapse
        size="small"
        activeKey={factOpen ? [FACT_KEY] : []}
        onChange={(keys) =>
          onFactOpenChange((Array.isArray(keys) ? keys : [keys]).includes(FACT_KEY))
        }
        items={[{ key: FACT_KEY, label: factCaption, children: factTable }]}
      />
      {drawer}
    </Space>
  );
}

/**
 * УПД из ЭДО без блока бумажного документа: привязаны к приёмке целиком или их
 * бумажный документ отвязан. Отдельный блок на каждую, раскрыт сразу.
 */
export function DeliveryEdoOnlyBlocks({
  deliveryId,
  entries,
  photos,
  onOpenXml,
  shared,
  factRows = [],
  otherEdoOnDelivery = false,
  extra,
}: {
  deliveryId: string;
  entries: readonly EdoItemsEntry[];
  photos: readonly ComparePhoto[];
  onOpenXml: (match: LinkedEdoDocument) => void;
  /** Общие УПД: та же УПД в других приёмках — по id привязки. */
  shared?: ReadonlyMap<string, SharedEdoFacts>;
  /** Все позиции формы — факт связи «к приёмке целиком». */
  factRows?: readonly FactRow[];
  /** У приёмки есть и другие УПД из ЭДО — их факт в тех же позициях. */
  otherEdoOnDelivery?: boolean;
  /**
   * Правая часть заголовка блока — как sectionExtra у блоков скана: в режиме
   * «Разные получатели» там получатель, признак и договор этой УПД (0152).
   */
  extra?: (match: LinkedEdoDocument) => ReactNode;
}) {
  const [openKeys, setOpenKeys] = useAutoOpenKeys(entries.map((entry) => entry.match.id));
  const { openPdf, drawer } = useEdoPdf(deliveryId, photos, onOpenXml);
  if (entries.length === 0) return null;
  const actions: EdoFileActions = { onOpenXml, onOpenPdf: openPdf };
  return (
    <>
      <Collapse
        size="small"
        activeKey={openKeys}
        onChange={(keys) => setOpenKeys(Array.isArray(keys) ? keys : [keys])}
        items={entries.map((entry) => {
          const operator = entry.data?.label.operator ?? entry.match.operator;
          const number = entry.data?.label.docNumber ?? entry.match.docNumber;
          const extraContent = extra?.(entry.match);
          // Заголовок — тип УПД по её строкам (`unknown`/`empty` — прежнее «Материалы»).
          const heading = edoOnlyHeading(entry);
          return {
            key: entry.match.id,
            label: isManualUpd(operator)
              ? `${heading} · УПД № ${number ?? 'без номера'} · вручную${edoCountLabel([entry])}`
              : `${heading} · УПД № ${number ?? 'без номера'} из ЭДО · ${edoOperatorLabel(operator)}${edoCountLabel([entry])}`,
            // Клик по чипам не должен сворачивать блок — как у блоков скана
            // (OperationItemsSections): всплывающие окна живут в портале, но их
            // события всё равно всплывают сюда. «Тип УПД ▾» — там же, справа в заголовке.
            extra: (
              <span onClick={(e) => e.stopPropagation()}>
                <Space size={4} wrap style={{ justifyContent: 'flex-end' }}>
                  {extraContent}
                  <ExpenseDocumentMenu deliveryId={deliveryId} entry={entry} />
                </Space>
              </span>
            ),
            children: (() => {
              const facts = shared?.get(entry.match.id);
              return facts ? (
                <Space direction="vertical" size={4} style={{ width: '100%' }}>
                  <EdoDocumentLines
                    deliveryId={deliveryId}
                    entry={entry}
                    actions={actions}
                    showSplit
                  />
                  <SharedEdoLine
                    entry={entry}
                    shared={facts}
                    currentRows={factRows}
                    scopeHasOtherEdo={otherEdoOnDelivery}
                  />
                </Space>
              ) : (
                <EdoDocumentLines
                  deliveryId={deliveryId}
                  entry={entry}
                  actions={actions}
                  showSplit
                />
              );
            })(),
          };
        })}
      />
      {drawer}
    </>
  );
}
