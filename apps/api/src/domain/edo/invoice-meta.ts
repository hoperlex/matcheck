/**
 * Реквизиты счёта-фактуры в самой УПД — для 1С (тело v3, блок `invoice` в
 * шапке документа; план temp/upd-additional-expenses, раздел «Счёт-фактура в 1С»).
 *
 * УПД со статусом 1 (функция СЧФДОП) — одновременно счёт-фактура и передаточный
 * документ; со статусом 2 (ДОП) — только передаточный, счёта-фактуры нет (НДС к
 * вычету по ней без отдельного СФ не принять). Функция СЧФ — только счёт-фактура.
 *
 * Источники (шаг 1 — только XML):
 *  - УПД реестра ЭДО — разбор XML при сборке ② (`fromParsed(...).header`);
 *    функция ещё хранится в `edo_export_documents.document_function`;
 *  - ручная XML-УПД и карточка Диадока — `source_documents.invoice_meta`, пишется
 *    один раз при загрузке/импорте (миграция 0171); у старых карточек функция — из
 *    `edo_receipts.document_function`;
 *  - ручная PDF/фото — статуса нет (шаг 2: распознавание со скана).
 */
import type { UpdParsed } from './upd.parser.js';

/** Что известно о счёте-фактуре помимо номера, даты и итогов документа. */
export type InvoiceMeta = {
  /** `@Функция` УПД: СЧФДОП | ДОП | СЧФ (как в XML). */
  function: string | null;
  correction: { number: string | null; date: string | null } | null;
  sellerInn: string | null;
  sellerKpp: string | null;
};

function clean(value: string | null | undefined): string | null {
  const v = value?.trim();
  return v ? v : null;
}

/** Реквизиты СФ из разбора XML УПД. Чистая функция: повтор даёт тот же объект. */
export function invoiceMetaOf(
  parsed: Pick<UpdParsed, 'function' | 'correction' | 'supplier'>,
): InvoiceMeta {
  const correction =
    parsed.correction && (clean(parsed.correction.number) || clean(parsed.correction.date))
      ? { number: clean(parsed.correction.number), date: clean(parsed.correction.date) }
      : null;
  return {
    function: clean(parsed.function),
    correction,
    sellerInn: clean(parsed.supplier?.inn),
    sellerKpp: clean(parsed.supplier?.kpp),
  };
}

/**
 * Статус УПД по функции: СЧФДОП и СЧФ — 1 (есть счёт-фактура), ДОП — 2 (нет),
 * иначе null (не определён). Регистр и пробелы не важны.
 */
export function invoiceStatus(fn: string | null | undefined): 1 | 2 | null {
  const f = fn?.trim().toUpperCase();
  if (f === 'СЧФДОП' || f === 'СЧФ') return 1;
  if (f === 'ДОП') return 2;
  return null;
}

/** Слить источники: первый непустой по каждому полю (разбор XML важнее сохранённого). */
export function mergeInvoiceMeta(
  ...sources: (Partial<InvoiceMeta> | null | undefined)[]
): InvoiceMeta {
  const pick = <K extends keyof InvoiceMeta>(key: K): InvoiceMeta[K] | null => {
    for (const s of sources) {
      const v = s?.[key];
      if (v !== null && v !== undefined) return v as InvoiceMeta[K];
    }
    return null;
  };
  return {
    function: pick('function'),
    correction: pick('correction'),
    sellerInn: pick('sellerInn'),
    sellerKpp: pick('sellerKpp'),
  };
}
