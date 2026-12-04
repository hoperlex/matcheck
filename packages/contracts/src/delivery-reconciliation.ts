/**
 * Сверка строк одного УПД в приёмке: распознанный документ ↔ факт приёмки ↔ ЭДО
 * (+ второе чтение того же документа с фото и более полная загрузка того же УПД).
 *
 * Зачем. На бою за 30 дней до 24.11.2026 факт подтверждённых приёмок совпадал с
 * распознанным количеством в 10 176 строках из 10 181: инспектор почти никогда
 * не меняет предзаполненное число. Поэтому расхождение «факт ↔ ЭДО» почти
 * всегда — ошибка чтения, перенесённая в факт, а не недовоз. Сверка обязана
 * это различать и говорить прямо: результаты сравнений независимы, а у
 * «факт ↔ ЭДО» есть признак «факт не менялся после распознавания».
 *
 * Чистая функция: работает на сервере (эталон, отчёты) и в браузере — по
 * ТЕКУЩИМ значениям формы, включая несохранённые правки. Данные не меняет.
 *
 * Правила (внешнее ревью 24.11.2026):
 *   * сопоставление строк однозначное (`matchPhotoRows`): номер позиции + ключ
 *     имени → единственное имя → номер позиции при совпавших цифрах имени;
 *     количество и сумма в ключ не входят, неоднозначные строки не берутся;
 *   * количество сравнивается только при совпавшей единице;
 *   * точность: количество — 0,001 (хранение), цена — после округления ЭДО до
 *     числа знаков документа (≤ 4), суммы — до копейки; процентных допусков нет;
 *   * пара «документ ↔ ЭДО» без подтверждённой идентичности → никаких выводов;
 *   * УПД на несколько приёмок: факт сравнивается по всем приёмкам вместе; если
 *     факт других приёмок сопоставить нельзя — «частично», без «меньше».
 */

import { z } from 'zod';
import { itemNameKey, matchPhotoRows, unitKey } from './photo-document-match.js';

export type ReconDocRow = {
  id: string;
  rowNo: number | null;
  nameRaw: string;
  qty: number | null;
  unit: string | null;
  price: number | null;
  sum: number | null;
};

export type ReconEdoRow = {
  rowNo: number | null;
  nameRaw: string;
  qty: number | null;
  unit: string | null;
  price: number | null;
  sum: number | null;
};

export type ReconPhotoRow = {
  rowNo: number | null;
  nameRaw: string;
  qty: number | null;
  unit: string | null;
};

export type ReconFactRow = {
  /** Ключ строки формы (clientKey) — чтобы подсветить её в таблице. */
  key: string;
  sourceDocumentId: string | null;
  sourceDocumentItemId: string | null;
  nameRaw: string;
  qtyActual: number | null;
  unit: string | null;
};

export type ReconInput = {
  documentId: string;
  docRows: readonly ReconDocRow[];
  /** Все строки приёмки (текущая форма): свои ищутся по sourceDocumentItemId. */
  factRows: readonly ReconFactRow[];
  edo?: {
    identity: 'confirmed' | 'unconfirmed';
    rows: readonly ReconEdoRow[];
    /** Факт других приёмок той же УПД ЭДО; null — других приёмок нет. */
    shared: { deliveries: number; factRows: readonly ReconFactRow[] } | null;
  } | null;
  /** Строки фото этого УПД — по одному массиву на снимок. */
  photos?: readonly (readonly ReconPhotoRow[])[] | null;
  /** Фото опознано по номеру документа (разрешает сопоставление по номеру позиции). */
  photoByNumber?: boolean;
  /** Более полная загрузка того же УПД (используется, только если ЭДО нет). */
  fuller?: { label: string; rows: readonly ReconDocRow[] } | null;
  /** Приёмка подтверждена МОЛ; иначе выводы предварительные. */
  confirmed: boolean;
};

export type QtyCompare = 'match' | 'differs' | 'unit_differs';
export type FactVsEdo = 'match' | 'less' | 'more' | 'empty' | 'partial' | 'unit_differs';

export type ReconLine = {
  key: string;
  nameRaw: string;
  unit: string | null;
  /** Строка документа (null — строки нет в распознанном документе). */
  doc: {
    id: string;
    rowNo: number | null;
    qty: number | null;
    price: number | null;
    sum: number | null;
  } | null;
  edo: {
    rowNo: number | null;
    qty: number | null;
    unit: string | null;
    price: number | null;
    sum: number | null;
  } | null;
  /** Количество с фото; conflict — снимки одной строки прочитаны по-разному. */
  photo: { qty: number | null; unit: string | null; conflict: boolean } | null;
  /** Строка из более полной загрузки (только для строк, которых нет в документе). */
  fuller: { qty: number | null; unit: string | null } | null;
  /** Сумма факта по строкам приёмки этой позиции; null — факта нет. */
  fact: number | null;
  factKeys: string[];
  docVsEdo: { status: QtyCompare; fields: Array<'qty' | 'price' | 'sum'> } | null;
  factVsEdo: { status: FactVsEdo; factEqualsDoc: boolean | null; diff: number | null } | null;
  docVsPhoto: { status: QtyCompare } | null;
  /** Строки нет среди строк распознанного документа. */
  missingInDoc: {
    source: 'edo' | 'fuller' | 'photo';
    /** Такая позиция в приёмке есть: добавлена вручную или связь потеряна при повторном распознавании. */
    presentInDelivery: 'manual' | 'detached' | null;
  } | null;
  /** Строка документа, которой нет в ЭДО (при подтверждённой паре). */
  extraInDoc: boolean;
};

export type ReconSummary = {
  lines: number;
  docVsEdoDiffers: number;
  factVsEdoDiffers: number;
  factCopiedFromDoc: number;
  missingInDoc: number;
  extraInDoc: number;
  docVsPhotoDiffers: number;
  partial: boolean;
};

export type ReconResult = {
  documentId: string;
  lines: ReconLine[];
  summary: ReconSummary;
  /** Пара с ЭДО не подтверждена — выводы по ЭДО не делаются. */
  edoPairUnconfirmed: boolean;
  preliminary: boolean;
};

const QTY_EPS = 0.001;

function qtyEqual(a: number | null, b: number | null): boolean {
  if (a == null || b == null) return a == null && b == null;
  return Math.abs(a - b) <= QTY_EPS;
}

function centsEqual(a: number | null, b: number | null): boolean {
  if (a == null || b == null) return true; // нечего сравнивать — не расхождение
  return Math.round(a * 100) === Math.round(b * 100);
}

/** Знаков после запятой у числа документа (не больше 4). */
function decimalsOf(v: number): number {
  for (let d = 0; d <= 4; d++) {
    if (Math.abs(Math.round(v * 10 ** d) - v * 10 ** d) < 1e-6) return d;
  }
  return 4;
}

/** Цена ЭДО, округлённая до точности документа, совпала с ценой документа. */
function priceEqual(docPrice: number | null, edoPrice: number | null): boolean {
  if (docPrice == null || edoPrice == null) return true;
  const d = Math.max(decimalsOf(docPrice), 2);
  const f = 10 ** d;
  return Math.round(edoPrice * f) === Math.round(docPrice * f);
}

function unitsComparable(a: string | null, b: string | null): boolean {
  // Единица не прочитана с одной стороны — сравниваем количество как есть.
  if (!a || !b) return true;
  return unitKey(a) === unitKey(b);
}

/** Фото одного УПД: строки всех снимков в одну таблицу. */
function mergePhotos(
  photos: readonly (readonly ReconPhotoRow[])[],
): Array<ReconPhotoRow & { conflict: boolean }> {
  const merged: Array<ReconPhotoRow & { conflict: boolean }> = [];
  for (const shot of photos) {
    for (const row of shot) {
      const key = itemNameKey(row.nameRaw);
      const same = merged.find(
        (m) => m.rowNo === row.rowNo && itemNameKey(m.nameRaw) === key && key !== '',
      );
      if (!same) {
        merged.push({ ...row, conflict: false });
      } else if (!qtyEqual(same.qty, row.qty)) {
        same.conflict = true;
      }
    }
  }
  return merged;
}

function sumFact(rows: readonly ReconFactRow[]): number | null {
  let acc = 0;
  let any = false;
  for (const r of rows) {
    if (r.qtyActual == null) continue;
    acc += r.qtyActual;
    any = true;
  }
  return any ? Math.round(acc * 1000) / 1000 : null;
}

/** Строка приёмки той же позиции вне связи со строкой документа. */
function presentInDelivery(
  name: string,
  unit: string | null,
  documentId: string,
  factRows: readonly ReconFactRow[],
): 'manual' | 'detached' | null {
  const key = itemNameKey(name);
  if (!key) return null;
  for (const f of factRows) {
    if (f.sourceDocumentItemId != null) continue;
    if (itemNameKey(f.nameRaw) !== key || !unitsComparable(f.unit, unit)) continue;
    if (f.sourceDocumentId == null) return 'manual';
    if (f.sourceDocumentId === documentId) return 'detached';
  }
  return null;
}

export function reconcileDocument(input: ReconInput): ReconResult {
  const docRows = input.docRows;
  const ownFacts = (docItemId: string) =>
    input.factRows.filter((f) => f.sourceDocumentItemId === docItemId);

  const lines: ReconLine[] = docRows.map((d) => {
    const facts = ownFacts(d.id);
    return {
      key: `doc:${d.id}`,
      nameRaw: d.nameRaw,
      unit: d.unit,
      doc: { id: d.id, rowNo: d.rowNo, qty: d.qty, price: d.price, sum: d.sum },
      edo: null,
      photo: null,
      fuller: null,
      fact: sumFact(facts),
      factKeys: facts.map((f) => f.key),
      docVsEdo: null,
      factVsEdo: null,
      docVsPhoto: null,
      missingInDoc: null,
      extraInDoc: false,
    };
  });

  const edo = input.edo ?? null;
  const edoUsable = edo != null && edo.identity === 'confirmed';
  let partial = false;

  // ── ЭДО ↔ документ ────────────────────────────────────────────────────────
  if (edo && edoUsable) {
    const pairs = matchPhotoRows(
      edo.rows.map((r) => ({ rowNo: r.rowNo, nameRaw: r.nameRaw })),
      docRows.map((r) => ({ rowNo: r.rowNo, nameRaw: r.nameRaw })),
      { byNumber: true },
    );
    const docByEdo = new Map(pairs.map((p) => [p.photoIndex, p.docIndex]));
    const pairedDocs = new Set(pairs.map((p) => p.docIndex));

    // Факт других приёмок общей УПД — к строкам ЭДО по имени (однозначно).
    let sharedQty: Map<number, number> | null = null;
    if (edo.shared) {
      const sharedPairs = matchPhotoRows(
        edo.shared.factRows.map((r) => ({ rowNo: null, nameRaw: r.nameRaw })),
        edo.rows.map((r) => ({ rowNo: r.rowNo, nameRaw: r.nameRaw })),
        { byNumber: false },
      );
      if (sharedPairs.length < edo.shared.factRows.filter((r) => r.qtyActual != null).length) {
        partial = true;
      }
      sharedQty = new Map();
      for (const p of sharedPairs) {
        const q = edo.shared.factRows[p.photoIndex]!.qtyActual;
        if (q == null) continue;
        sharedQty.set(p.docIndex, (sharedQty.get(p.docIndex) ?? 0) + q);
      }
    }

    edo.rows.forEach((e, ei) => {
      const di = docByEdo.get(ei);
      const edoView = { rowNo: e.rowNo, qty: e.qty, unit: e.unit, price: e.price, sum: e.sum };
      if (di == null) {
        lines.push({
          key: `edo:${ei}`,
          nameRaw: e.nameRaw,
          unit: e.unit,
          doc: null,
          edo: edoView,
          photo: null,
          fuller: null,
          fact: null,
          factKeys: [],
          docVsEdo: null,
          factVsEdo: null,
          docVsPhoto: null,
          missingInDoc: {
            source: 'edo',
            presentInDelivery: presentInDelivery(
              e.nameRaw,
              e.unit,
              input.documentId,
              input.factRows,
            ),
          },
          extraInDoc: false,
        });
        return;
      }
      const line = lines[di]!;
      const d = docRows[di]!;
      line.edo = edoView;
      const comparable = unitsComparable(d.unit, e.unit);
      const fields: Array<'qty' | 'price' | 'sum'> = [];
      if (comparable && !qtyEqual(d.qty, e.qty)) fields.push('qty');
      if (!priceEqual(d.price, e.price)) fields.push('price');
      if (!centsEqual(d.sum, e.sum)) fields.push('sum');
      line.docVsEdo = {
        status: !comparable ? 'unit_differs' : fields.length ? 'differs' : 'match',
        fields,
      };

      const factEqualsDoc = line.fact == null || d.qty == null ? null : qtyEqual(line.fact, d.qty);
      const factUnitOk = comparable;
      if (!factUnitOk) {
        line.factVsEdo = { status: 'unit_differs', factEqualsDoc, diff: null };
      } else if (line.fact == null) {
        line.factVsEdo = { status: 'empty', factEqualsDoc: null, diff: null };
      } else {
        const others = sharedQty ? (sharedQty.get(ei) ?? 0) : 0;
        const total = Math.round((line.fact + others) * 1000) / 1000;
        if (e.qty == null) {
          line.factVsEdo = null;
        } else if (sharedQty && partial) {
          line.factVsEdo = { status: 'partial', factEqualsDoc, diff: null };
        } else if (qtyEqual(total, e.qty)) {
          line.factVsEdo = { status: 'match', factEqualsDoc, diff: 0 };
        } else {
          const diff = Math.round((total - e.qty) * 1000) / 1000;
          line.factVsEdo = { status: diff < 0 ? 'less' : 'more', factEqualsDoc, diff };
        }
      }
    });

    docRows.forEach((_, di) => {
      if (!pairedDocs.has(di)) lines[di]!.extraInDoc = true;
    });
  } else if (edo && !edoUsable) {
    // Пара не подтверждена — выводов нет, строки ЭДО не показываются.
  }

  // ── Фото ↔ документ ──────────────────────────────────────────────────────
  const photoRows = input.photos && input.photos.length ? mergePhotos(input.photos) : [];
  if (photoRows.length) {
    const pairs = matchPhotoRows(
      photoRows.map((r) => ({ rowNo: r.rowNo, nameRaw: r.nameRaw })),
      docRows.map((r) => ({ rowNo: r.rowNo, nameRaw: r.nameRaw })),
      { byNumber: input.photoByNumber === true },
    );
    const paired = new Set<number>();
    for (const p of pairs) {
      paired.add(p.photoIndex);
      const ph = photoRows[p.photoIndex]!;
      const line = lines[p.docIndex]!;
      const d = docRows[p.docIndex]!;
      line.photo = { qty: ph.qty, unit: ph.unit, conflict: ph.conflict };
      const comparable = unitsComparable(d.unit, ph.unit);
      line.docVsPhoto = {
        status: !comparable ? 'unit_differs' : qtyEqual(d.qty, ph.qty) ? 'match' : 'differs',
      };
    }
    // Строки фото ЗА последней позицией документа — документ потерял хвост.
    // Несопоставленные строки внутри диапазона не показываем: это чаще имя,
    // прочитанное иначе, чем пропуск.
    const maxDocRow = Math.max(0, ...docRows.map((r) => r.rowNo ?? 0));
    if (!edoUsable && maxDocRow > 0) {
      photoRows.forEach((ph, i) => {
        if (paired.has(i) || ph.rowNo == null || ph.rowNo <= maxDocRow) return;
        lines.push({
          key: `photo:${i}`,
          nameRaw: ph.nameRaw,
          unit: ph.unit,
          doc: null,
          edo: null,
          photo: { qty: ph.qty, unit: ph.unit, conflict: ph.conflict },
          fuller: null,
          fact: null,
          factKeys: [],
          docVsEdo: null,
          factVsEdo: null,
          docVsPhoto: null,
          missingInDoc: {
            source: 'photo',
            presentInDelivery: presentInDelivery(
              ph.nameRaw,
              ph.unit,
              input.documentId,
              input.factRows,
            ),
          },
          extraInDoc: false,
        });
      });
    }
  }

  // ── Более полная загрузка того же УПД (если ЭДО нет) ──────────────────────
  if (!edoUsable && input.fuller && input.fuller.rows.length > docRows.length) {
    const pairs = matchPhotoRows(
      input.fuller.rows.map((r) => ({ rowNo: r.rowNo, nameRaw: r.nameRaw })),
      docRows.map((r) => ({ rowNo: r.rowNo, nameRaw: r.nameRaw })),
      { byNumber: true },
    );
    const paired = new Set(pairs.map((p) => p.photoIndex));
    const already = new Set(
      lines.filter((l) => l.missingInDoc?.source === 'photo').map((l) => itemNameKey(l.nameRaw)),
    );
    input.fuller.rows.forEach((f, i) => {
      if (paired.has(i)) return;
      const key = itemNameKey(f.nameRaw);
      if (already.has(key)) {
        const line = lines.find(
          (l) => l.missingInDoc?.source === 'photo' && itemNameKey(l.nameRaw) === key,
        )!;
        line.fuller = { qty: f.qty, unit: f.unit };
        return;
      }
      lines.push({
        key: `fuller:${i}`,
        nameRaw: f.nameRaw,
        unit: f.unit,
        doc: null,
        edo: null,
        photo: null,
        fuller: { qty: f.qty, unit: f.unit },
        fact: null,
        factKeys: [],
        docVsEdo: null,
        factVsEdo: null,
        docVsPhoto: null,
        missingInDoc: {
          source: 'fuller',
          presentInDelivery: presentInDelivery(f.nameRaw, f.unit, input.documentId, input.factRows),
        },
        extraInDoc: false,
      });
    });
  }

  const summary: ReconSummary = {
    lines: lines.length,
    docVsEdoDiffers: lines.filter((l) => l.docVsEdo && l.docVsEdo.status !== 'match').length,
    factVsEdoDiffers: lines.filter(
      (l) => l.factVsEdo && (l.factVsEdo.status === 'less' || l.factVsEdo.status === 'more'),
    ).length,
    factCopiedFromDoc: lines.filter(
      (l) =>
        l.factVsEdo &&
        (l.factVsEdo.status === 'less' || l.factVsEdo.status === 'more') &&
        l.factVsEdo.factEqualsDoc === true,
    ).length,
    missingInDoc: lines.filter((l) => l.missingInDoc && !l.missingInDoc.presentInDelivery).length,
    extraInDoc: lines.filter((l) => l.extraInDoc).length,
    docVsPhotoDiffers: lines.filter((l) => l.docVsPhoto && l.docVsPhoto.status !== 'match').length,
    partial,
  };

  return {
    documentId: input.documentId,
    lines,
    summary,
    edoPairUnconfirmed: edo != null && !edoUsable,
    preliminary: !input.confirmed,
  };
}

// ─── Ответ GET /api/v1/deliveries/:id/reconciliation-sources ─────────────────
//
// Маршрут отдаёт ИСТОЧНИКИ, а не выводы: сверку считает reconcileDocument в
// браузере по текущей форме (иначе рядом с новыми числами висели бы выводы по
// старым). Блок ЭДО приходит только тем, кто проходит право чтения ЭДО
// (EDO_READ в route-map) — без него поля edo нет, и выводов из ЭДО клиент не
// делает вовсе (числа ЭДО восстанавливаются и из «недовоз 3» при известном факте).

const nullableNumber = z.number().nullable();

export const ReconDocRowSchema = z.object({
  id: z.string(),
  rowNo: z.number().int().nullable(),
  nameRaw: z.string(),
  qty: nullableNumber,
  unit: z.string().nullable(),
  price: nullableNumber,
  sum: nullableNumber,
});

export const ReconEdoRowSchema = z.object({
  rowNo: z.number().int().nullable(),
  nameRaw: z.string(),
  qty: nullableNumber,
  unit: z.string().nullable(),
  price: nullableNumber,
  sum: nullableNumber,
});

export const ReconPhotoRowSchema = z.object({
  rowNo: z.number().int().nullable(),
  nameRaw: z.string(),
  qty: nullableNumber,
  unit: z.string().nullable(),
});

export const ReconFactRowSchema = z.object({
  key: z.string(),
  sourceDocumentId: z.string().nullable(),
  sourceDocumentItemId: z.string().nullable(),
  nameRaw: z.string(),
  qtyActual: nullableNumber,
  unit: z.string().nullable(),
});

export const ReconEdoSourceSchema = z.object({
  matchId: z.string().uuid(),
  docNumber: z.string().nullable(),
  docDate: z.string().nullable(),
  /**
   * confirmed — полный номер и дата совпали, а ИНН продавца ЭДО равен
   * проверенному ИНН поставщика документа ИЛИ пара привязана человеком к блоку
   * документа и номер совпал. Иначе unconfirmed — «проверьте привязку».
   */
  identity: z.enum(['confirmed', 'unconfirmed']),
  identityReasons: z.array(z.string()),
  /** unavailable — XML не прочитан (S3, разбор, предел времени): строк нет. */
  state: z.enum(['ready', 'unavailable']),
  rows: z.array(ReconEdoRowSchema),
  /** Факт других приёмок той же УПД ЭДО; null — УПД только у этой приёмки. */
  shared: z
    .object({ deliveries: z.number().int(), factRows: z.array(ReconFactRowSchema) })
    .nullable(),
});

export const ReconDocumentSourcesSchema = z.object({
  documentId: z.string().uuid(),
  docNumber: z.string().nullable(),
  rows: z.array(ReconDocRowSchema),
  /** Строки фото этого УПД — по массиву на снимок (только upd_vision, сопоставленные с документом). */
  photos: z.array(z.array(ReconPhotoRowSchema)),
  photoByNumber: z.boolean(),
  /**
   * Более полная загрузка того же УПД: тот же проверенный ИНН поставщика +
   * полный номер + дата, не привязана к этой приёмке, строк больше.
   */
  fuller: z
    .object({
      documentId: z.string().uuid(),
      label: z.string(),
      rows: z.array(ReconDocRowSchema),
    })
    .nullable(),
  /** Отсутствует, если у пользователя нет права чтения ЭДО; null — ЭДО к документу не привязан. */
  edo: ReconEdoSourceSchema.nullable().optional(),
});

export const ReconciliationSourcesSchema = z.object({
  edoAllowed: z.boolean(),
  confirmed: z.boolean(),
  documents: z.array(ReconDocumentSourcesSchema),
});
export type ReconciliationSources = z.infer<typeof ReconciliationSourcesSchema>;
export type ReconDocumentSources = z.infer<typeof ReconDocumentSourcesSchema>;
