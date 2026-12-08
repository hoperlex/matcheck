/**
 * Вердикт «можно ли извлекать поля документа через OpenRouter» для окна RD: превью до
 * отправки и ворота `POST /runs/:id/extract`.
 *
 * Какие документы читает боевой vision-путь: УПД (`upd`) и М-15 (`m15`) — для них в `prompts`
 * есть промт. Остальные виды (ТН-2116, 1-Т, ОС-2, заявки) окно показывает как OCR, а извлечение
 * для них недоступно с причиной `no_prompt_for_kind`.
 *
 * Где в БД лежит вид документа (`source_documents`):
 *  - `kind` (enum `source_kind`): `upd` | `request` | `transport_waybill` | `os2_transfer`;
 *  - М-15 отдельного значения не имеет: это `kind = 'transport_waybill'` + `parse_mode = 'm15_vision'`
 *    (колонку пишет воркер при разборе промтом М-15). У документов до появления `parse_mode`
 *    признак берётся из реестра импорта (`bundle_import_items.detected_kind = 'm15'`) — тот же
 *    приём, что у повторного разбора (`sourceDocuments/reparse-plan.ts`, `parsedAsM15`).
 *  - `kind = 'transport_waybill'` без М-15 — ТН / 1-Т (`waybill_prompt_kind`): промта окна нет.
 */
import { and, eq, sql as drSql } from 'drizzle-orm';
import type { RdExtractionVerdict } from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import { bundleImportItems, sourceDocuments } from '../../db/schema.js';
import { MAX_PAGES_FOR_OPENROUTER } from '../edo/upd-vision.parser.js';

/** Промты, которые окно умеет брать из `prompts`. */
export type RdPromptDocKind = 'upd' | 'm15';

/** `parse_mode`, которым воркер помечает документ, разобранный промтом М-15. */
export const RD_M15_PARSE_MODE = 'm15_vision';

/** Вид документа → промт окна; вид без промта (и null) → null. Регистр и пробелы не правим. */
export function rdPromptDocKindOf(docKind: string | null): RdPromptDocKind | null {
  return docKind === 'upd' || docKind === 'm15' ? docKind : null;
}

/**
 * Вид документа для вердикта по колонкам `source_documents`: `m15` — если документ разобран
 * промтом М-15, иначе значение `kind` как есть (`upd`, `transport_waybill`, `request`, …).
 * `detectedM15` — признак из реестра импорта для документов без `parse_mode`.
 */
export function rdDocKindOf(doc: {
  kind: string;
  parseMode: string | null;
  detectedM15?: boolean;
}): string {
  if (doc.kind !== 'transport_waybill') return doc.kind;
  if (doc.parseMode) return doc.parseMode === RD_M15_PARSE_MODE ? 'm15' : doc.kind;
  return doc.detectedM15 ? 'm15' : doc.kind;
}

/**
 * Вид документа из БД для `rdExtractionVerdict`; документа нет → null.
 * Реестр импорта читается только у накладных без `parse_mode` (у остальных ответ уже известен).
 */
export async function loadRdDocKind(db: Db, sourceDocumentId: string): Promise<string | null> {
  const [doc] = await db
    .select({ kind: sourceDocuments.kind, parseMode: sourceDocuments.parseMode })
    .from(sourceDocuments)
    .where(eq(sourceDocuments.id, sourceDocumentId))
    .limit(1);
  if (!doc) return null;

  let detectedM15 = false;
  if (doc.kind === 'transport_waybill' && !doc.parseMode) {
    const [item] = await db
      .select({ id: bundleImportItems.id })
      .from(bundleImportItems)
      .where(
        and(
          eq(bundleImportItems.detectedKind, 'm15'),
          // jsonb-массив созданных документов содержит наш id.
          drSql`${bundleImportItems.createdDocumentIds} @> ${JSON.stringify([sourceDocumentId])}::jsonb`,
        ),
      )
      .limit(1);
    detectedM15 = Boolean(item);
  }
  return rdDocKindOf({ kind: doc.kind, parseMode: doc.parseMode, detectedM15 });
}

/**
 * Вердикт извлечения. Сначала вид документа (нет промта — число листов уже не важно), затем
 * предел листов (`MAX_PAGES_FOR_OPENROUTER`, как в боевом пути). `available` — причины нет.
 */
export function rdExtractionVerdict(input: {
  docKind: string | null;
  pageCount: number;
  model: string;
}): RdExtractionVerdict {
  const promptDocKind = rdPromptDocKindOf(input.docKind);
  let reason: 'no_prompt_for_kind' | 'too_many_pages' | null = null;
  if (promptDocKind === null) reason = 'no_prompt_for_kind';
  else if (input.pageCount > MAX_PAGES_FOR_OPENROUTER) reason = 'too_many_pages';
  return {
    docKind: input.docKind,
    promptDocKind,
    available: reason === null,
    reason,
    model: input.model,
    pageCount: input.pageCount,
    maxPages: MAX_PAGES_FOR_OPENROUTER,
  };
}
