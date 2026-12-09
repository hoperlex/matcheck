import { Tag, Tooltip, Typography } from 'antd';
import { fmtPercent } from '../../components/sorting/sortingLabels';
import type { EdoCategorizationState, EdoCategoryRef, EdoItem } from './useDeliveryEdoItems';

/**
 * Ячейка «Категория» у строки УПД (автокатегоризация, план
 * `temp/material-categorization/plan.md`, «Простыми словами»).
 *
 * Столбец рисуется, только если у документа есть `categorization` (старые
 * документы автокатегоризация не касается). Ячейку определяет `categoryStatus`
 * строки; поля, которых нет в ответе (старый сервер), читаются как «нет данных».
 */

/** Есть ли что показать в ячейке: `not_categorized` и отсутствующий статус — пустая ячейка. */
export function hasCategoryCell(item: EdoItem): boolean {
  return item.categoryStatus !== undefined && item.categoryStatus !== 'not_categorized';
}

/** «Категория: 42 %» — или причина, почему числа нет. */
function confidenceLine(label: string, ref: EdoCategoryRef): string {
  return ref.confidence === null
    ? `${label}: вероятность не получена`
    : `${label}: ${fmtPercent(ref.confidence)}`;
}

/** Подсказка к метке «низкая уверенность»: вероятности и склонность модели. */
function LowConfidenceHint({ item, category }: { item: EdoItem; category: EdoCategoryRef }) {
  return (
    <div>
      <div>{confidenceLine('Категория', category)}</div>
      {item.subcategory && <div>{confidenceLine('Подкатегория', item.subcategory)}</div>}
      {item.categoryReason === 'none_preferred' && <div>модель склонялась к «нет подходящего»</div>}
    </div>
  );
}

/** Категория и подкатегория: «КАТЕГОРИЯ / ПОДКАТЕГОРИЯ», при необходимости с меткой и пояснением. */
function AssignedCategory({ item }: { item: EdoItem }) {
  const category = item.category;
  if (!category) return <Typography.Text type="secondary">не определена</Typography.Text>;
  const text = item.subcategory ? `${category.name} / ${item.subcategory.name}` : category.name;
  // Подкатегории нет, а причины («у категории их нет») тоже нет — модель не нашла.
  const subcategoryMissing = !item.subcategory && !item.subcategorySkipped;
  return (
    <div>
      <span>{text}</span>
      {item.categoryStatus === 'low_confidence' && (
        <Tooltip title={<LowConfidenceHint item={item} category={category} />}>
          <Tag color="gold" style={{ marginInlineStart: 6 }}>
            низкая уверенность
          </Tag>
        </Tooltip>
      )}
      {subcategoryMissing && (
        <div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            подкатегория: не определена
          </Typography.Text>
        </div>
      )}
    </div>
  );
}

/**
 * `documentState` — состояние категоризации документа: от него зависит, что значит
 * «результата строки нет» (`pending`). Пока документ в работе — «определяется…». У
 * закрытого документа (`done`, `skipped`) результат уже не придёт, опроса нет, и вечное
 * «определяется…» обмануло бы (например, ключи строк разошлись при выкатке по частям).
 */
export function EdoCategoryCell({
  item,
  documentState,
}: {
  item: EdoItem;
  documentState?: EdoCategorizationState;
}) {
  switch (item.categoryStatus) {
    case 'classified':
    case 'low_confidence':
      return <AssignedCategory item={item} />;
    case 'unclassified':
      return <Typography.Text type="secondary">не определена</Typography.Text>;
    case 'pending':
      return documentState === 'done' || documentState === 'skipped' ? (
        <Typography.Text type="secondary">не определялась</Typography.Text>
      ) : (
        <Typography.Text type="secondary">определяется…</Typography.Text>
      );
    case 'failed':
      return <Typography.Text type="warning">не получены</Typography.Text>;
    case 'service':
      return <Typography.Text type="secondary">— услуга, без категории</Typography.Text>;
    default:
      // `not_categorized` при непустой `categorization` по контракту не бывает.
      return null;
  }
}
