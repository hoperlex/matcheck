import { Alert, Divider, Tag, Tooltip, Typography, type TableProps } from 'antd';
import type { ColumnType } from 'antd/es/table';
import type { CSSProperties, ReactNode } from 'react';
import {
  reconcileDocument,
  type ReconDocumentSources,
  type ReconFactRow,
  type ReconInput,
  type ReconLine,
  type ReconResult,
  type ReconciliationSources,
} from '@matcheck/contracts';
import { ResponsiveTable } from '../../shared/ui/ResponsiveTable';
import { formatMoneyRu } from '../../shared/utils/formatRu';
import { deliveriesAccusative } from '../../shared/utils/edoSummaryView';
import { toNum } from './itemMoney';

/**
 * Сверка строк УПД прямо в таблице материалов блока «Материалы · УПД № …».
 *
 * Три источника по строке: «План» — распознанный документ (колонка была),
 * «Факт» — приёмка (была), «ЭДО» — УПД из ЭДО (новая колонка, только при
 * подтверждённой паре и прочитанном XML). Рядом — «Сверка»: короткие теги по
 * НЕЗАВИСИМЫМ результатам строки (документ ↔ ЭДО, факт ↔ ЭДО, нет в ЭДО), а
 * «на фото: N» — подписью под «План».
 *
 * Выводы считает `reconcileDocument` (contracts) по ТЕКУЩИМ строкам формы,
 * включая несохранённые правки: факт, набранный секунду назад, сразу меняет
 * теги. Сервер отдаёт только источники (useReconciliationSources).
 *
 * Здесь только отображение: строки формы, их сохранение, суммы и планшет не
 * трогаются. Строки, которых нет в распознанном документе, рисуются отдельной
 * серой таблицей под основной и в форму не попадают.
 *
 * Блок без ЭДО, фото и более полной загрузки остаётся ровно прежним — ни
 * колонок, ни подписей.
 */

type Column<T> = NonNullable<TableProps<T>['columns']>[number];

/** Что сверке нужно от строки формы приёмки (DraftItem в KppPage). */
export type ReconFormRow = {
  clientKey: string;
  sourceDocumentId: string | null;
  sourceDocumentItemId: string | null;
  nameRaw: string;
  qtyActual: string | null;
  unit: string;
};

/** Сверка одного документа для отрисовки. */
export type ReconView = {
  documentId: string;
  result: ReconResult;
  /** Колонка «ЭДО»: пара с ЭДО подтверждена, XML прочитан. */
  showEdo: boolean;
  /** Колонка «Сверка»: есть ЭДО с выводами, фото документа или более полная загрузка. */
  showCheck: boolean;
  /** XML УПД из ЭДО не прочитан — сверка идёт без ЭДО. */
  edoUnavailable: boolean;
  /** Почему пара с ЭДО не подтверждена (текст сервера). */
  identityReasons: string[];
  /** На сколько приёмок УПД из ЭДО всего (эта + другие); null — только на эту. */
  edoDeliveries: number | null;
  /** Подпись более полной загрузки того же УПД. */
  fullerLabel: string | null;
  /**
   * Строка формы → позиция сверки. `first` — первая строка формы этой позиции:
   * позицию, разбитую на несколько строк, подписываем один раз.
   */
  byRowKey: Map<string, { line: ReconLine; first: boolean }>;
};

const QTY = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 });
// Цена сверяется с точностью документа (до 4 знаков) — так её и показываем.
const PRICE = new Intl.NumberFormat('ru-RU', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});

function qtyText(v: number | null | undefined): string {
  return v == null ? '—' : QTY.format(v);
}

function priceText(v: number | null | undefined): string {
  return v == null ? '—' : `${PRICE.format(v)} ₽`;
}

/** Строки формы → факт для сверки: количество строкой → число, пустая единица → null. */
export function toReconFactRows(rows: readonly ReconFormRow[]): ReconFactRow[] {
  return rows.map((r) => ({
    key: r.clientKey,
    sourceDocumentId: r.sourceDocumentId,
    sourceDocumentItemId: r.sourceDocumentItemId,
    nameRaw: r.nameRaw,
    qtyActual: toNum(r.qtyActual),
    unit: r.unit.trim() ? r.unit : null,
  }));
}

/**
 * Вход `reconcileDocument` по источникам документа и текущему факту формы.
 *
 * ЭДО: без права — нет вовсе; XML не прочитан — в сверку не идёт (иначе каждая
 * строка документа вышла бы «нет в ЭДО»), но неподтверждённая пара всё равно
 * передаётся — сверка ответит «проверьте привязку» и выводов не сделает.
 */
export function buildReconInput(
  doc: ReconDocumentSources,
  sources: Pick<ReconciliationSources, 'edoAllowed' | 'confirmed'>,
  factRows: readonly ReconFactRow[],
): ReconInput {
  const edo = sources.edoAllowed ? (doc.edo ?? null) : null;
  let edoInput: ReconInput['edo'] = null;
  if (edo && (edo.state === 'ready' || edo.identity === 'unconfirmed')) {
    edoInput = {
      identity: edo.identity,
      rows: edo.state === 'ready' ? edo.rows : [],
      shared: edo.shared,
    };
  }
  return {
    documentId: doc.documentId,
    docRows: doc.rows,
    factRows,
    edo: edoInput,
    photos: doc.photos,
    photoByNumber: doc.photoByNumber,
    fuller: doc.fuller ? { label: doc.fuller.label, rows: doc.fuller.rows } : null,
    confirmed: sources.confirmed,
  };
}

/** Сверка одного документа; null — показывать нечего, блок остаётся прежним. */
export function buildReconView(
  doc: ReconDocumentSources,
  sources: Pick<ReconciliationSources, 'edoAllowed' | 'confirmed'>,
  factRows: readonly ReconFactRow[],
): ReconView | null {
  const edo = sources.edoAllowed ? (doc.edo ?? null) : null;
  const result = reconcileDocument(buildReconInput(doc, sources, factRows));
  const showEdo = edo != null && edo.identity === 'confirmed' && edo.state === 'ready';
  // Фото — только если хоть одна его строка сопоставилась с документом (или
  // лежит за последней строкой документа). Снимок, прочитанный мусором
  // (24688, УПД 2728: «Воздуховод стальной» вместо «Дроссель клапан»), ничего
  // не говорит, и пустая колонка «Сверка» лишь отнимала бы ширину. От факта
  // формы это не зависит: колонки не появляются и не пропадают при наборе.
  const photoMatched = result.lines.some((line) => line.photo != null);
  const showCheck = showEdo || photoMatched || doc.fuller != null;
  const edoUnavailable = edo != null && edo.state === 'unavailable';
  if (!showEdo && !showCheck && !result.edoPairUnconfirmed && !edoUnavailable) return null;

  const byRowKey = new Map<string, { line: ReconLine; first: boolean }>();
  for (const line of result.lines) {
    line.factKeys.forEach((key, i) => byRowKey.set(key, { line, first: i === 0 }));
  }
  return {
    documentId: doc.documentId,
    result,
    showEdo,
    showCheck,
    edoUnavailable,
    identityReasons: edo?.identityReasons ?? [],
    edoDeliveries: edo?.shared ? edo.shared.deliveries + 1 : null,
    fullerLabel: doc.fuller?.label ?? null,
    byRowKey,
  };
}

/** Сверка всех документов приёмки по id документа. */
export function buildReconViews(
  sources: ReconciliationSources | null | undefined,
  rows: readonly ReconFormRow[],
): Map<string, ReconView> {
  const views = new Map<string, ReconView>();
  if (!sources) return views;
  const factRows = toReconFactRows(rows);
  for (const doc of sources.documents) {
    const view = buildReconView(doc, sources, factRows);
    if (view) views.set(doc.documentId, view);
  }
  return views;
}

/** Позиция документа, у которой всё проверенное сошлось. */
export function lineAllClear(line: ReconLine): boolean {
  if (!line.doc || line.missingInDoc || line.extraInDoc || line.photo?.conflict) return false;
  const checks = [line.docVsEdo?.status, line.factVsEdo?.status, line.docVsPhoto?.status].filter(
    (s) => s != null,
  );
  return checks.length > 0 && checks.every((s) => s === 'match');
}

/** Есть что проверять: расхождение хоть по одному сравнению или лишние строки. */
export function reconHasDiscrepancy(view: ReconView | null | undefined): boolean {
  if (!view) return false;
  const s = view.result.summary;
  return (
    s.docVsEdoDiffers + s.factVsEdoDiffers + s.missingInDoc + s.extraInDoc + s.docVsPhotoDiffers > 0
  );
}

/**
 * «Сверка: совпало 10 · распознано ≠ ЭДО 1 · факт ≠ ЭДО 1 · предварительно».
 * Нулевые части не показываются; null — сказать нечего.
 */
export function reconSummaryText(view: ReconView): string | null {
  const s = view.result.summary;
  const ok = view.result.lines.filter(lineAllClear).length;
  const parts: string[] = [];
  if (ok) parts.push(`совпало ${ok}`);
  if (s.docVsEdoDiffers) parts.push(`распознано ≠ ЭДО ${s.docVsEdoDiffers}`);
  if (s.factVsEdoDiffers) parts.push(`факт ≠ ЭДО ${s.factVsEdoDiffers}`);
  if (s.missingInDoc) parts.push(`нет в документе ${s.missingInDoc}`);
  if (s.extraInDoc) parts.push(`нет в ЭДО ${s.extraInDoc}`);
  if (s.docVsPhotoDiffers) parts.push(`фото расходится ${s.docVsPhotoDiffers}`);
  if (view.result.edoPairUnconfirmed) parts.push('привязка ЭДО не подтверждена');
  if (view.edoUnavailable) parts.push('ЭДО недоступно');
  if (parts.length === 0) return null;
  // До подтверждения МОЛ факт ещё могут поправить — выводы предварительные.
  if (view.result.preliminary) parts.push('предварительно');
  return `Сверка: ${parts.join(' · ')}`;
}

/** Заголовок блока со сводкой сверки второй строкой. */
export function withReconSummary(label: ReactNode, view: ReconView | null | undefined): ReactNode {
  const text = view ? reconSummaryText(view) : null;
  if (!text) return label;
  return (
    <span>
      {label}
      <Typography.Text
        // Неподтверждённая пара с ЭДО — тоже повод действовать: проверить привязку.
        type={
          reconHasDiscrepancy(view) || view?.result.edoPairUnconfirmed ? 'warning' : 'secondary'
        }
        style={{ display: 'block', fontSize: 12, whiteSpace: 'normal' }}
      >
        {text}
      </Typography.Text>
    </span>
  );
}

// ─── Ячейки ────────────────────────────────────────────────────────────────

const TAG_STYLE: CSSProperties = { marginInlineEnd: 0, whiteSpace: 'normal', height: 'auto' };
const NOTE_STYLE: CSSProperties = { fontSize: 11, lineHeight: 1.3, display: 'block' };

function tipLines(lines: readonly string[]): ReactNode {
  return (
    <>
      {lines.map((line) => (
        <div key={line}>{line}</div>
      ))}
    </>
  );
}

/** Цена и сумма документа против ЭДО — только то, что разошлось. */
function moneyDiffLines(line: ReconLine): string[] {
  const fields = line.docVsEdo?.fields ?? [];
  const out: string[] = [];
  if (fields.includes('price')) {
    out.push(
      `Цена: в документе ${priceText(line.doc?.price)}, в ЭДО ${priceText(line.edo?.price)}`,
    );
  }
  if (fields.includes('sum')) {
    out.push(
      `Сумма: в документе ${formatMoneyRu(line.doc?.sum)}, в ЭДО ${formatMoneyRu(line.edo?.sum)}`,
    );
  }
  return out;
}

/** «на фото: 29» под «План»; «снимки расходятся» — два снимка прочитаны по-разному. */
export function photoCaptionText(line: ReconLine): string | null {
  if (line.photo?.conflict) return 'снимки расходятся';
  const status = line.docVsPhoto?.status;
  if (status === 'differs') return `на фото: ${qtyText(line.photo?.qty)}`;
  if (status === 'unit_differs') {
    return `на фото: ${qtyText(line.photo?.qty)}${line.photo?.unit ? ` ${line.photo.unit}` : ''}`;
  }
  return null;
}

function PhotoCaption({ line }: { line: ReconLine }) {
  const text = photoCaptionText(line);
  if (!text) return null;
  const tip = line.photo?.conflict
    ? 'Снимки этого документа прочитаны по-разному — сверьте с фото'
    : 'С фото документа прочитано другое количество — сверьте с фото';
  return (
    <Tooltip title={tip}>
      <Typography.Text type="warning" style={NOTE_STYLE}>
        {text}
      </Typography.Text>
    </Tooltip>
  );
}

function EdoCell({ line }: { line: ReconLine }) {
  if (!line.edo) {
    return (
      <Tooltip title="Этой позиции нет в УПД из ЭДО">
        <Typography.Text type="secondary">—</Typography.Text>
      </Tooltip>
    );
  }
  const unitDiffers = line.docVsEdo?.status === 'unit_differs';
  const text = `${qtyText(line.edo.qty)}${unitDiffers && line.edo.unit ? ` ${line.edo.unit}` : ''}`;
  const vsFact = line.factVsEdo?.status === 'less' || line.factVsEdo?.status === 'more';
  const vsDoc = unitDiffers || (line.docVsEdo?.fields.includes('qty') ?? false);
  // Факт ≠ ЭДО — красным (принято не то, что в юридическом документе);
  // только распознанное ≠ ЭДО — оранжевым (ошибка чтения скана).
  const type = vsFact ? 'danger' : vsDoc ? 'warning' : undefined;
  const money = moneyDiffLines(line);
  const node = (
    <Typography.Text
      type={type}
      strong={type !== undefined}
      style={money.length ? { textDecoration: 'underline dotted' } : undefined}
    >
      {text}
    </Typography.Text>
  );
  return money.length ? <Tooltip title={tipLines(money)}>{node}</Tooltip> : node;
}

function moneyLabel(fields: readonly ('price' | 'sum')[]): string {
  if (fields.includes('price') && fields.includes('sum')) return 'цена и сумма ≠ ЭДО';
  return fields.includes('price') ? 'цена ≠ ЭДО' : 'сумма ≠ ЭДО';
}

/** Тег с подробностями в подсказке: в ячейке — вывод, числа и пояснения — при наведении. */
function TipTag({ color, text, tip }: { color?: string; text: string; tip: readonly string[] }) {
  return (
    <Tooltip title={tipLines(tip)}>
      <Tag color={color} style={TAG_STYLE}>
        {text}
      </Tag>
    </Tooltip>
  );
}

/** «меньше ЭДО на 9» — направление и величина расхождения факта с ЭДО. */
function factDiffText(status: 'less' | 'more', diff: number | null): string {
  const by = diff == null ? '' : ` на ${qtyText(Math.abs(diff))}`;
  return status === 'less' ? `меньше ЭДО${by}` : `больше ЭДО${by}`;
}

/**
 * Теги «Сверки» по позиции — коротко. Числа не повторяются: распознанное,
 * факт и ЭДО уже стоят рядом в «Плане», «Факте» и «ЭДО»; в ячейке — вывод, а
 * все числа и пояснения — в подсказке тега.
 *
 * Факт почти всегда скопирован с распознанного (бой, 30 дней: 10 176 строк из
 * 10 181), и тогда «распознано ≠ ЭДО» и «факт ≠ ЭДО» — одно и то же
 * расхождение: показываем один тег «меньше ЭДО на 9» с подписью «факт =
 * распознанному». Раздельно — только когда факт правили или УПД на несколько
 * приёмок. «✓» — если сошлось всё, с чем есть что сравнить.
 */
function CheckCell({ line, view }: { line: ReconLine; view: ReconView }) {
  const items: ReactNode[] = [];
  const dv = line.docVsEdo;
  const fv = line.factVsEdo;
  const money = moneyDiffLines(line);
  const edoQty = line.edo?.qty ?? null;
  const qtyDiffers = dv?.fields.includes('qty') ?? false;
  const shared = view.edoDeliveries != null;
  const factOff = fv != null && (fv.status === 'less' || fv.status === 'more');
  // Один тег на два сравнения: факт = распознанному, и оба расходятся с ЭДО.
  const merged = qtyDiffers && factOff && !shared && fv?.factEqualsDoc === true;

  // Документ ↔ ЭДО.
  if (dv?.status === 'unit_differs') {
    items.push(
      <TipTag
        key="unit"
        color="orange"
        text="ед. ≠ ЭДО"
        tip={[
          `В документе: ${line.unit ?? '—'}, в ЭДО: ${line.edo?.unit ?? '—'}`,
          'Количество не сравнивается',
        ]}
      />,
    );
  }
  if (qtyDiffers && !merged) {
    items.push(
      <TipTag
        key="qty"
        color="orange"
        text={`распознано ${qtyText(line.doc?.qty)}`}
        tip={[
          `Распознано: ${qtyText(line.doc?.qty)}, в ЭДО: ${qtyText(edoQty)}`,
          ...(fv?.status === 'match'
            ? ['Факт совпадает с ЭДО — ошибка только в распознавании']
            : []),
          ...money,
        ]}
      />,
    );
  }
  if (dv) {
    // Сумма при разном количестве расходится всегда — это следствие, оно уже
    // в подсказке тега количества. Отдельный тег — только у самостоятельного.
    const moneyFields = dv.fields.filter(
      (f): f is 'price' | 'sum' => f === 'price' || (f === 'sum' && !dv.fields.includes('qty')),
    );
    if (moneyFields.length) {
      items.push(<TipTag key="money" color="orange" text={moneyLabel(moneyFields)} tip={money} />);
    }
  }

  // Факт ↔ ЭДО.
  if (fv && factOff) {
    const total =
      edoQty != null && fv.diff != null ? Math.round((edoQty + fv.diff) * 1000) / 1000 : null;
    const tip = [
      shared
        ? `Факт всех ${view.edoDeliveries} приёмок этой УПД: ${qtyText(total)}`
        : `Факт: ${qtyText(line.fact)}`,
      `В ЭДО: ${qtyText(edoQty)}`,
      ...(merged ? [`Распознано: ${qtyText(line.doc?.qty)}`] : []),
      ...(fv.factEqualsDoc === true
        ? ['Факт не менялся после распознавания — проверьте, сколько привезли']
        : fv.factEqualsDoc === false
          ? ['Факт изменён в приёмке']
          : []),
      ...(merged ? money : []),
    ];
    const note = shared
      ? `по ${view.edoDeliveries} приёмкам вместе`
      : fv.factEqualsDoc === true
        ? 'факт = распознанному'
        : fv.factEqualsDoc === false
          ? 'факт изменён в приёмке'
          : null;
    items.push(
      <div key="fact">
        <TipTag color="red" text={factDiffText(fv.status as 'less' | 'more', fv.diff)} tip={tip} />
        {note && (
          <Typography.Text type="secondary" style={NOTE_STYLE}>
            {note}
          </Typography.Text>
        )}
      </div>,
    );
  } else if (fv?.status === 'empty') {
    items.push(
      <TipTag
        key="fact"
        text="факт не внесён"
        tip={[`В ЭДО: ${qtyText(edoQty)}`, 'Факт по позиции пуст']}
      />,
    );
  } else if (fv?.status === 'partial') {
    const n = view.edoDeliveries;
    items.push(
      <TipTag
        key="fact"
        color="blue"
        text="частичная приёмка"
        tip={[
          n != null ? `УПД на ${n} ${deliveriesAccusative(n)}` : 'УПД на несколько приёмок',
          'Факт других приёмок сопоставлен не весь — «меньше/больше» не считается',
        ]}
      />,
    );
  }

  // Строка документа, которой нет в ЭДО.
  if (line.extraInDoc) {
    items.push(
      <TipTag
        key="extra"
        color="orange"
        text="нет в ЭДО"
        tip={['Позиции распознанного документа нет в УПД из ЭДО — проверьте, не лишняя ли строка']}
      />,
    );
  }

  if (items.length === 0) {
    return lineAllClear(line) ? (
      <Tooltip title="Всё, с чем есть что сравнить, сошлось">
        <Typography.Text type="success">✓</Typography.Text>
      </Tooltip>
    ) : null;
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2 }}>
      {items}
    </div>
  );
}

/** Наименование не должно сжиматься в полоску из-за новых колонок. */
const NAME_MIN_WIDTH = 260;

/**
 * Колонки блока со сверкой: «ЭДО» — сразу за «Факт», «Сверка» — перед
 * корзиной, подпись «на фото» — под «План». Колонки ищутся по `key`
 * ('qtyPlanned', 'qtyActual', 'actions'). undefined — добавлять нечего,
 * таблица блока остаётся прежней.
 *
 * Состав колонок зависит только от источников, не от значений формы: пока
 * человек печатает факт, колонки не появляются и не пропадают, и поле ввода
 * не теряет фокус.
 */
export function reconSectionColumns<T extends Pick<ReconFormRow, 'clientKey'>>(
  base: readonly Column<T>[],
  view: ReconView | null | undefined,
): { columns: Column<T>[]; scrollX: number } | undefined {
  if (!view || (!view.showEdo && !view.showCheck)) return undefined;

  const edoColumn: Column<T> = {
    title: 'ЭДО',
    key: 'recon-edo',
    width: 96,
    align: 'right',
    render: (_: unknown, row: T) => {
      const info = view.byRowKey.get(row.clientKey);
      if (!info) return <Typography.Text type="secondary">—</Typography.Text>;
      return info.first ? <EdoCell line={info.line} /> : null;
    },
  };
  const checkColumn: Column<T> = {
    title: 'Сверка',
    key: 'recon-check',
    // Теги короткие (числа — в подсказке): самая длинная подпись — «факт
    // изменён в приёмке», ей хватает 170.
    width: 170,
    // Теги переносятся по словам, а не режутся многоточием.
    ellipsis: false,
    render: (_: unknown, row: T) => {
      const info = view.byRowKey.get(row.clientKey);
      if (!info) return null;
      if (!info.first) {
        return (
          <Typography.Text type="secondary" style={NOTE_STYLE}>
            та же позиция — см. выше
          </Typography.Text>
        );
      }
      return <CheckCell line={info.line} view={view} />;
    },
  };
  const withPhotoCaption = (col: Column<T>): Column<T> => {
    const orig = (col as ColumnType<T>).render;
    return {
      ...col,
      // Подпись под полем переносится, а не режется многоточием по ширине «План».
      ellipsis: false,
      render: (value: unknown, row: T, index: number) => {
        const out = orig ? (orig(value, row, index) as ReactNode) : (value as ReactNode);
        const info = view.byRowKey.get(row.clientKey);
        return (
          <>
            {out}
            {info?.first ? <PhotoCaption line={info.line} /> : null}
          </>
        );
      },
    } as Column<T>;
  };

  // «Сверка» (и корзина за ней) закреплены у правого края: на экране 1366–1440
  // таблица со сверкой шире карточки, и без закрепления теги уезжали за край —
  // их видно было только прокруткой. Закрепляем, лишь когда корзина последняя:
  // antd рисует закреплённые справа колонки только в хвосте таблицы.
  const lastKey = base.length ? base[base.length - 1]!.key : undefined;
  const pinRight =
    view.showCheck && (lastKey === 'actions' || !base.some((c) => c.key === 'actions'));
  const pinned = (col: Column<T>): Column<T> =>
    pinRight ? ({ ...col, fixed: 'right' } as Column<T>) : col;

  const columns: Column<T>[] = [];
  let checkPlaced = false;
  for (const col of base) {
    if (col.key === 'actions' && view.showCheck) {
      columns.push(pinned(checkColumn));
      checkPlaced = true;
    }
    const own = col.key === 'qtyPlanned' ? withPhotoCaption(col) : col;
    columns.push(col.key === 'actions' && view.showCheck ? pinned(own) : own);
    if (col.key === 'qtyActual' && view.showEdo) columns.push(edoColumn);
  }
  if (view.showCheck && !checkPlaced) columns.push(pinned(checkColumn));
  const fixed = columns.reduce((n, c) => n + (typeof c.width === 'number' ? c.width : 0), 0);
  return { columns, scrollX: fixed + NAME_MIN_WIDTH };
}

// ─── Предупреждения и строки вне документа ──────────────────────────────────

/** Неподтверждённая пара с ЭДО и недоступный XML — строкой в блоке. */
export function ReconNotices({ view }: { view: ReconView | null | undefined }) {
  const out = view ? noticeItems(view) : [];
  if (out.length === 0) return null;
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>{out}</div>;
}

/** Есть ли у блока предупреждения сверки — чтобы не ставить пустую строку. */
export function reconHasNotices(view: ReconView | null | undefined): boolean {
  return view ? noticeItems(view).length > 0 : false;
}

function noticeItems(view: ReconView): ReactNode[] {
  const out: ReactNode[] = [];
  if (view.result.edoPairUnconfirmed) {
    const reasons = view.identityReasons.length
      ? view.identityReasons.join('; ')
      : 'номер, дата или ИНН продавца не подтверждены';
    out.push(
      <Alert
        key="pair"
        type="warning"
        showIcon
        message={`Проверьте привязку УПД из ЭДО: ${reasons}`}
      />,
    );
  }
  if (view.edoUnavailable) {
    out.push(
      <Alert key="unavailable" type="info" showIcon message="ЭДО недоступно — сверка без ЭДО" />,
    );
  }
  return out;
}

type MissingRow = {
  key: string;
  nameRaw: string;
  qty: number | null;
  unit: string | null;
  source: string;
  /** Такая позиция в приёмке всё же есть (вручную или без связи) — второй строкой «Откуда». */
  presence: { text: string; tip: string } | null;
};

function missingRows(view: ReconView): MissingRow[] {
  return view.result.lines.flatMap((line): MissingRow[] => {
    const m = line.missingInDoc;
    if (!m) return [];
    let qty: number | null;
    let source: string;
    if (m.source === 'edo') {
      qty = line.edo?.qty ?? null;
      source = 'из ЭДО';
    } else if (m.source === 'fuller') {
      qty = line.fuller?.qty ?? null;
      source = view.fullerLabel ? `из загрузки ${view.fullerLabel}` : 'из другой загрузки';
    } else {
      qty = line.photo?.qty ?? null;
      source = line.fuller ? `с фото · в загрузке: ${qtyText(line.fuller.qty)}` : 'с фото';
    }
    const presence: MissingRow['presence'] =
      m.presentInDelivery === 'manual'
        ? {
            text: 'в приёмке есть (вручную)',
            tip: 'Такая позиция в приёмке есть — добавлена вручную',
          }
        : m.presentInDelivery === 'detached'
          ? {
              text: 'в приёмке есть (без связи)',
              tip: 'Такая позиция в приёмке есть — связь с документом потеряна при повторном распознавании',
            }
          : null;
    return [{ key: line.key, nameRaw: line.nameRaw, qty, unit: line.unit, source, presence }];
  });
}

const muted = (text: string) => <Typography.Text type="secondary">{text}</Typography.Text>;

const missingColumns: Column<MissingRow>[] = [
  { title: 'Наименование', key: 'name', render: (_: unknown, r: MissingRow) => muted(r.nameRaw) },
  {
    title: 'Кол-во',
    key: 'qty',
    width: 100,
    align: 'right',
    render: (_: unknown, r: MissingRow) => muted(qtyText(r.qty)),
  },
  {
    title: 'Ед.',
    key: 'unit',
    width: 70,
    render: (_: unknown, r: MissingRow) => muted(r.unit ?? '—'),
  },
  {
    // Одна строка: длинное имя файла загрузки — в подсказке. «Есть в приёмке» —
    // второй строкой и только когда есть (раньше — колонка почти сплошь из «—»).
    title: 'Откуда',
    key: 'source',
    width: 300,
    ellipsis: false,
    render: (_: unknown, r: MissingRow) => (
      <div style={{ width: '100%', minWidth: 0 }}>
        <Typography.Text
          type="secondary"
          style={{ display: 'block' }}
          ellipsis={{ tooltip: r.source }}
        >
          {r.source}
        </Typography.Text>
        {r.presence && (
          <Tooltip title={r.presence.tip}>
            <Typography.Text type="warning" style={NOTE_STYLE}>
              {r.presence.text}
            </Typography.Text>
          </Tooltip>
        )}
      </div>
    ),
  },
];

/**
 * Позиции, которых нет в распознанном документе (есть в ЭДО, в более полной
 * загрузке или на фото за последней строкой). Только чтение: в форму, факт,
 * суммы и на планшет они не попадают.
 */
export function ReconMissingRows({ view }: { view: ReconView | null | undefined }) {
  if (!view) return null;
  const rows = missingRows(view);
  if (rows.length === 0) return null;
  return (
    <div className="recon-missing" style={{ marginTop: 8 }}>
      <Divider orientation="left" plain style={{ margin: '4px 0 6px' }}>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          нет в распознанном документе
        </Typography.Text>
      </Divider>
      <ResponsiveTable<MissingRow>
        items={rows}
        columns={missingColumns}
        rowKey="key"
        cardRender={(r) => (
          <Typography.Text type="secondary">
            {`${r.nameRaw} — ${qtyText(r.qty)} ${r.unit ?? ''} · ${r.source}${r.presence ? ` · ${r.presence.text}` : ''}`}
          </Typography.Text>
        )}
        rowClassName={() => 'recon-missing-row'}
        scrollY={false}
        pagination={false}
      />
    </div>
  );
}

/**
 * Тело блока со сверкой: предупреждения, таблица материалов и серые строки
 * «нет в распознанном документе» под ней. `notices={false}` — предупреждения
 * рисует владелец (в блоке с ЭДО они над свёрнутым подблоком факта).
 */
export function ReconSectionBody({
  view,
  table,
  notices = true,
}: {
  view: ReconView;
  table: ReactNode;
  notices?: boolean;
}) {
  const hasNotices = notices && reconHasNotices(view);
  return (
    <div>
      {hasNotices && (
        <div style={{ marginBottom: 8 }}>
          <ReconNotices view={view} />
        </div>
      )}
      {table}
      <ReconMissingRows view={view} />
    </div>
  );
}

/**
 * Сверка строки в карточном режиме (узкий экран): там колонок нет, поэтому
 * «ЭДО», теги и подпись «на фото» идут строкой под карточкой. Без сверки
 * у строки — ничего.
 */
export function ReconCardLine({
  view,
  rowKey,
}: {
  view: ReconView | null | undefined;
  rowKey: string;
}) {
  if (!view || (!view.showEdo && !view.showCheck)) return null;
  const info = view.byRowKey.get(rowKey);
  if (!info || !info.first) return null;
  const { line } = info;
  return (
    <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
      {view.showEdo && (
        <span>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            ЭДО:{' '}
          </Typography.Text>
          <EdoCell line={line} />
        </span>
      )}
      <PhotoCaption line={line} />
      {view.showCheck && <CheckCell line={line} view={view} />}
    </div>
  );
}
