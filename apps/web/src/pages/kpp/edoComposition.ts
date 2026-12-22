import { DOCUMENT_COMPOSITION_LABELS, type DocumentComposition } from '@matcheck/contracts';
import type { EdoItemsEntry } from './useDeliveryEdoItems';

/**
 * Тип УПД в заголовке блока (план temp/upd-additional-expenses, B3.4): «УПД с материалами»,
 * «Материалы + доп. услуги», «УПД с доп. услугами» вместо прежнего «Материалы». `unknown`
 * (строки не разобраны, старый сервер без поля) и `empty` — прежний текст.
 */

/** Прежний заголовок блока. */
export const MATERIALS_HEADING = 'Материалы';

/** Пометка блока скана, к которому привязана только УПД доп. услуг. */
export const ONLY_EXPENSES_NOTE = 'привязана только УПД доп. услуг';

type KnownComposition = keyof typeof DOCUMENT_COMPOSITION_LABELS;

function isKnown(composition: DocumentComposition | undefined): composition is KnownComposition {
  return composition !== undefined && composition in DOCUMENT_COMPOSITION_LABELS;
}

/** Блок УПД из ЭДО без блока скана — по самой УПД. */
export function edoOnlyHeading(entry: EdoItemsEntry): string {
  const composition = entry.data?.composition;
  return isKnown(composition) ? DOCUMENT_COMPOSITION_LABELS[composition] : MATERIALS_HEADING;
}

/**
 * Блок скана с УПД из ЭДО — по тем из них, чей состав НЕ «только доп. услуги»: отдельная УПД
 * «Доставка» блок материалов не описывает. Если привязана только такая УПД — заголовок прежний
 * «Материалы» с пометкой. Смесь «материалы» и «материалы + доп. услуги» — «Материалы + доп.
 * услуги». Загружается, не разобрана, `empty` — прежний текст без пометки.
 */
export function scanBlockHeading(entries: readonly EdoItemsEntry[]): {
  heading: string;
  note: string | null;
} {
  const compositions = entries.map((entry) => entry.data?.composition);
  const covering = compositions.filter((composition) => composition !== 'expenses_only');
  if (compositions.length > 0 && covering.length === 0) {
    return { heading: MATERIALS_HEADING, note: ONLY_EXPENSES_NOTE };
  }
  if (covering.includes('mixed')) return { heading: DOCUMENT_COMPOSITION_LABELS.mixed, note: null };
  if (covering.includes('materials')) {
    return { heading: DOCUMENT_COMPOSITION_LABELS.materials, note: null };
  }
  return { heading: MATERIALS_HEADING, note: null };
}
