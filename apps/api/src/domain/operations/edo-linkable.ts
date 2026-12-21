/**
 * Какие УПД реестра ЭДО по составу можно подобрать, открыть и привязать к приёмке.
 *
 * Одно условие на все пути — подбор (`edo-candidates.ts`), файл, PDF и
 * предпросмотр (`routes/delivery-edo.ts`), привязку и «поделиться»
 * (`edo-share.ts`): иначе подбор показал бы строку, которую привязка отвергнет.
 *
 * Группы подбора:
 *  - `materials` — материалы, состав не определён или не классифицирован;
 *  - `services` — УПД «только услуги» (`content_category = 'services'`: ПрТовРаб
 *    2–5 или косвенные признаки, `document-kind.ts`), например отдельная УПД
 *    с одной «Доставкой». Решение владельца 21.12.2026: их нужно находить и
 *    привязывать; в подборе — своим запросом и своей квотой.
 *
 * `invoice_only` (в XML функция СЧФ — передачи товара нет) закрыт везде.
 */
import { inArray, isNull, or, eq, type SQL } from 'drizzle-orm';
import { edoExportDocuments } from '../../db/schema.js';

export type ExportGroup = 'materials' | 'services';

/** Строки реестра одной группы подбора. */
export function exportGroupSql(group: ExportGroup): SQL {
  const t = edoExportDocuments;
  return group === 'services'
    ? eq(t.contentCategory, 'services')
    : or(inArray(t.contentCategory, ['materials', 'undetermined']), isNull(t.contentCategory))!;
}

/** Строка реестра, которую по составу можно открыть и привязать: любая группа подбора. */
export function linkableExportCategorySql(): SQL {
  return or(exportGroupSql('materials'), exportGroupSql('services'))!;
}
