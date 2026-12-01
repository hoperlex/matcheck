// Состав заявки в RD: какие листы каких вложений документа уходят и в каком
// порядке. Только чтение БД — байты не скачиваются (их читает materialize.ts).
//
// Источник — не `GET /source-documents/:id/pages`: тот пуст у документов без
// сегмента пакета (≈47 %). Путь выбирает `resolveReparsePlan`, то есть тот же
// вопрос «каким путём документ появился», что и у повторного распознавания:
//
//   * сегмент пакета      — страницы манифеста (`page_refs`) → вложения;
//   * накладная ТН/ОС-2   — все оригиналы по порядку загрузки;
//   * одиночный УПД, М-15 — единственный оригинал.
//
// Что не удалось определить — БЛОКИРОВКА с причиной, а не пропуск: лист,
// потерянный молча, отправил бы в RD не тот документ, который видит админ.

import { and, asc, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  bundleSegments,
  sourceBundles,
  sourceDocumentAttachments,
  sourceDocuments,
} from '../../db/schema.js';
import { selectRegistryRows } from '../sourceDocuments/bundle-import-registry.js';
import {
  isBlocked,
  REPARSE_BLOCK_MESSAGES,
  REPARSE_DOC_COLUMNS,
  resolveReparsePlan,
} from '../sourceDocuments/reparse-plan.js';

/** Причина, по которой отправлять нельзя. `code` стабилен, `message` — для окна. */
export type RdBlocker = { code: string; message: string };

/**
 * Как собирается файл заявки.
 *   as_is — байты вложения целиком, без копии;
 *   cut   — вырезка перечисленных листов PDF.
 *
 * Здесь это ПРОГНОЗ по манифесту: сколько листов в PDF, без байтов не
 * известно, поэтому у PDF-сегмента метод `cut` — пока materialize не увидит,
 * что перечислены все листы файла, и не сведёт его к `as_is`.
 */
export type RdFileMethod = 'as_is' | 'cut';

export type RdComposedFile = {
  /** Номер файла в заявке с 0 — тот же, что `file_index` у RD. */
  fileIndex: number;
  attachmentId: string;
  s3Key: string;
  /** Имя в заявке: имя вложения; у вырезки — с пометкой листов. */
  name: string;
  /** Имя вложения как есть — к нему возвращается файл, если вырезка оказалась целым файлом. */
  attachmentName: string;
  /** Размер вложения по БД; null — неизвестен (проверяется только существование объекта). */
  sizeBytes: number | null;
  /**
   * Листы вложения с 1 в порядке заявки. Пустой массив у `as_is` — «все листы
   * вложения» (сколько их, видно только по байтам).
   */
  pages: number[];
  method: RdFileMethod;
};

export type RdComposition = { files: RdComposedFile[]; blockers: RdBlocker[] };

function blocked(code: string, message: string): RdComposition {
  return { files: [], blockers: [{ code, message }] };
}

// ─── Имена и подписи листов ────────────────────────────────────────────────

/** «1, 3–4»: подряд идущие номера сворачиваются в диапазон (тире — среднее). */
export function formatPageList(pages: number[]): string {
  const parts: string[] = [];
  let i = 0;
  while (i < pages.length) {
    let j = i;
    while (j + 1 < pages.length && pages[j + 1] === pages[j]! + 1) j += 1;
    parts.push(j > i ? `${pages[i]}–${pages[j]}` : String(pages[i]));
    i = j + 1;
  }
  return parts.join(', ');
}

/** `накладная.pdf` + [2,3] → `накладная (листы 2–3).pdf`. */
export function cutFileName(attachmentName: string, pages: number[]): string {
  const label = `${pages.length === 1 ? 'лист' : 'листы'} ${formatPageList(pages)}`;
  const dot = attachmentName.lastIndexOf('.');
  // Точка в начале имени (`.hidden`) — не расширение.
  if (dot > 0) return `${attachmentName.slice(0, dot)} (${label})${attachmentName.slice(dot)}`;
  return `${attachmentName} (${label})`;
}

type Att = {
  id: string;
  s3Key: string;
  filename: string;
  mimeType: string | null;
  sizeBytes: number | null;
};

/** PDF ли вложение — так же, как решает воркер при чтении страниц сегмента. */
function looksLikePdf(a: Att): boolean {
  return (a.mimeType ?? '').toLowerCase() === 'application/pdf' || /\.pdf$/i.test(a.filename);
}

function wholeFile(a: Att): Omit<RdComposedFile, 'fileIndex'> {
  return {
    attachmentId: a.id,
    s3Key: a.s3Key,
    name: a.filename,
    attachmentName: a.filename,
    sizeBytes: a.sizeBytes,
    pages: [],
    method: 'as_is',
  };
}

function withIndexes(files: Array<Omit<RdComposedFile, 'fileIndex'>>): RdComposedFile[] {
  return files.map((f, fileIndex) => ({ ...f, fileIndex }));
}

async function loadOriginals(db: Db, sourceDocumentId: string): Promise<Att[]> {
  return (
    db
      .select({
        id: sourceDocumentAttachments.id,
        s3Key: sourceDocumentAttachments.s3Key,
        filename: sourceDocumentAttachments.filename,
        mimeType: sourceDocumentAttachments.mimeType,
        sizeBytes: sourceDocumentAttachments.sizeBytes,
      })
      .from(sourceDocumentAttachments)
      .where(
        and(
          eq(sourceDocumentAttachments.sourceDocumentId, sourceDocumentId),
          eq(sourceDocumentAttachments.role, 'original'),
        ),
      )
      // Детерминированный порядок: время загрузки, затем имя, затем id.
      .orderBy(
        asc(sourceDocumentAttachments.createdAt),
        asc(sourceDocumentAttachments.filename),
        asc(sourceDocumentAttachments.id),
      )
  );
}

// ─── Сегмент пакета ────────────────────────────────────────────────────────

async function composeSegment(db: Db, sourceDocumentId: string): Promise<RdComposition> {
  const segments = await db
    .select({
      bundleId: bundleSegments.bundleId,
      generation: bundleSegments.generation,
      pageRefs: bundleSegments.pageRefs,
    })
    .from(bundleSegments)
    .where(eq(bundleSegments.sourceDocumentId, sourceDocumentId));

  // Манифест живого поколения: у документа могут остаться строки прошлых
  // сборок, а значение имеет только то, что совпало с активной загрузкой пакета.
  let segment: (typeof segments)[number] | undefined;
  for (const s of segments) {
    const [root] = await db
      .select({ activeGeneration: sourceBundles.activeUploadGeneration })
      .from(sourceBundles)
      .where(eq(sourceBundles.id, s.bundleId))
      .limit(1);
    if (root && root.activeGeneration === s.generation) {
      segment = s;
      break;
    }
  }
  if (!segment) {
    return blocked('segment_manifest_stale', REPARSE_BLOCK_MESSAGES.segment_manifest_stale);
  }

  const refs = segment.pageRefs ?? [];
  if (refs.length === 0) {
    return blocked(
      'segment_no_pages',
      'В манифесте комплекта у этого документа нет ни одного листа',
    );
  }

  const attachments = await loadOriginals(db, sourceDocumentId);
  if (attachments.length === 0) {
    return blocked('no_original', REPARSE_BLOCK_MESSAGES.no_attachment);
  }
  const attachmentByKey = new Map<string, Att>();
  for (const a of attachments) if (!attachmentByKey.has(a.s3Key)) attachmentByKey.set(a.s3Key, a);

  // Те же строки реестра и тот же порядок разрешения, что у воркера при чтении
  // страниц сегмента: registryItemId, а у пакетов до реестра — inputOrder.
  const registry = await selectRegistryRows(db, segment.bundleId, segment.generation);
  const byId = new Map(registry.map((r) => [r.id, r]));
  const byOrder = new Map(registry.map((r) => [r.inputOrder ?? -1, r]));

  // Подряд идущие листы одного вложения — один файл.
  const runs: Array<{ att: Att; pages: number[] }> = [];
  const unbound: number[] = [];
  const invalid: number[] = [];
  const duplicate: number[] = [];

  refs.forEach((ref, i) => {
    const position = i + 1;
    if (!Number.isInteger(ref.pageInFile) || ref.pageInFile < 1) {
      invalid.push(position);
      return;
    }
    const row = ref.registryItemId ? byId.get(ref.registryItemId) : byOrder.get(ref.inputOrder);
    const key = row?.s3Key ?? null;
    // Запасная привязка «вложение одно — берём его» только для пакетов старше
    // реестра, где у ссылки нет `registryItemId`. Если адрес в реестре есть, а
    // строки или вложения с таким ключом нет, воркер этот лист пропустил бы, и
    // подставлять вложение по догадке нельзя.
    let att: Att | undefined;
    if (key != null) att = attachmentByKey.get(key);
    else if (ref.registryItemId == null && attachments.length === 1) att = attachments[0];
    if (!att) {
      unbound.push(position);
      return;
    }
    const last = runs[runs.length - 1];
    if (last && last.att.id === att.id) {
      // Повтор листа в серии — не пропуск и не склейка: так манифест не
      // устроен, и молча выбросить лист значило бы отправить в RD не тот состав.
      if (last.pages.includes(ref.pageInFile)) duplicate.push(position);
      else last.pages.push(ref.pageInFile);
    } else {
      runs.push({ att, pages: [ref.pageInFile] });
    }
  });

  const blockers: RdBlocker[] = [];
  if (invalid.length > 0) {
    blockers.push({
      code: 'segment_page_invalid',
      message: `В манифесте комплекта неверный номер листа в позициях: ${invalid.join(', ')}`,
    });
  }
  if (duplicate.length > 0) {
    blockers.push({
      code: 'segment_page_duplicate',
      message: `В манифесте комплекта лист повторяется внутри серии одного файла (позиции в документе: ${duplicate.join(', ')})`,
    });
  }
  if (unbound.length > 0) {
    blockers.push({
      code: 'segment_page_unbound',
      message: `Не удалось привязать к вложению листы комплекта (позиции в документе: ${unbound.join(', ')})`,
    });
  }
  if (blockers.length > 0) return { files: [], blockers };

  const files = runs.map(({ att, pages }) => {
    // Картинка — всегда один лист: вырезать нечего.
    if (!looksLikePdf(att) && pages.length === 1 && pages[0] === 1) {
      return { ...wholeFile(att), pages: [1] };
    }
    return {
      attachmentId: att.id,
      s3Key: att.s3Key,
      name: cutFileName(att.filename, pages),
      attachmentName: att.filename,
      sizeBytes: att.sizeBytes,
      pages,
      method: 'cut' as const,
    };
  });
  return { files: withIndexes(files), blockers: [] };
}

// ─── Точка входа ───────────────────────────────────────────────────────────

/**
 * Какие листы каких вложений документа уходят в RD и в каком порядке.
 * Байты не читаются; `blockers` не пуст — отправлять нельзя.
 */
export async function resolveRdComposition(
  db: Db,
  sourceDocumentId: string,
): Promise<RdComposition> {
  const [doc] = await db
    .select(REPARSE_DOC_COLUMNS)
    .from(sourceDocuments)
    .where(eq(sourceDocuments.id, sourceDocumentId))
    .limit(1);
  if (!doc) return blocked('document_not_found', 'Документ не найден');

  // Путь документа тот же, что у повторного распознавания: функция только
  // читает БД и отдаёт отказы с готовыми причинами.
  const plan = await resolveReparsePlan(db, doc, doc.dispatchGeneration);
  if (isBlocked(plan)) {
    const code = plan.blocked === 'no_attachment' ? 'no_original' : plan.blocked;
    return blocked(code, REPARSE_BLOCK_MESSAGES[plan.blocked]);
  }

  if (plan.kind === 'segment') return composeSegment(db, sourceDocumentId);

  const originals = await loadOriginals(db, sourceDocumentId);
  if (originals.length === 0) return blocked('no_original', REPARSE_BLOCK_MESSAGES.no_attachment);

  if (plan.kind === 'waybill') {
    return { files: withIndexes(originals.map(wholeFile)), blockers: [] };
  }

  // Одиночный УПД и М-15: один оригинал. Несколько — неоднозначность, которую
  // воркер разрешил бы произвольно (LIMIT 1 без порядка). На бою такие
  // документы есть (2 штуки, наследие 20.08: по два JPEG, origin manual_pdf),
  // угадывать, какой файл отправлять, нельзя.
  if (originals.length > 1) {
    return blocked(
      'ambiguous_original',
      `У документа несколько исходных файлов (${originals.length}), а путь распознавания — по одному файлу: непонятно, какой отправлять`,
    );
  }
  return { files: withIndexes([wholeFile(originals[0]!)]), blockers: [] };
}
