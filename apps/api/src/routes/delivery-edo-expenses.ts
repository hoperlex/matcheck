/**
 * Правка вида строк юридической УПД приёмки: доп. услуга или материал
 * (domain/expenses/marks.ts, план temp/upd-additional-expenses — Э2).
 *
 *   PUT …/edo-matches/:matchId/items/:key/expense — одна строка;
 *   PUT …/edo-matches/:matchId/expense-all        — вся УПД («Тип УПД»).
 *
 * Права — как у «② Проверено» (admin, manager, monitor; ячейка
 * operations.deliveries:review): разметка — часть проверки диспетчера.
 *
 * Правка — свойство документа: общая УПД размечается одинаково во всех
 * приёмках. Запись идёт под блокировкой строк ВСЕХ приёмок с этим документом
 * (по id, как у ② — `for update`), поэтому правка и ② не проходят «тихо» друг
 * мимо друга. Версия документа сверяется под блокировкой: документ
 * перераспознали или правили между открытием и записью — 409
 * `document_changed`, карточку нужно обновить.
 */
import type { FastifyInstance } from 'fastify';
import { and, eq, notInArray, sql as drSql } from 'drizzle-orm';
import { z } from 'zod';
import {
  DocumentExpensesResponseSchema,
  ErrorResponseSchema,
  SetDocumentExpenseRequestSchema,
  SetLineExpenseRequestSchema,
  type ExpenseMark,
} from '@matcheck/contracts';
import type { Db } from '../db/client.js';
import {
  deliveryEdoMatches,
  edoExportDocuments,
  sourceDocuments,
  updLineExpenseMarks,
} from '../db/schema.js';
import { readExportItems } from '../domain/edo/linked-edo-items.js';
import { isIndexable, writeExportLineIndex } from '../domain/edo/export-line-index.js';
import {
  bulkMarks,
  clearExpenseMarks,
  compositionOf,
  loadExpenseLines,
  loadExpenseMarks,
  marksVersionOf,
  sourceDocumentVersion,
  viewExpenseLines,
  writeExpenseMark,
  type ExpenseDocRef,
  type ExpenseLineInput,
} from '../domain/expenses/marks.js';
import { SOURCE_LINES_NOT_READY } from '../domain/expenses/composition.js';
import { asZod } from '../lib/fastify.js';
import { publishEvent } from './events.js';

class ExpenseWriteError extends Error {
  constructor(
    readonly status: 404 | 409,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const CHANGED = () =>
  new ExpenseWriteError(409, 'document_changed', 'УПД изменилась — обновите карточку и повторите');

type Resolved = { ref: ExpenseDocRef; exportSha256: string | null };

/** Документ привязки приёмки. null — привязки нет. */
async function resolveDocument(
  db: Db,
  deliveryId: string,
  matchId: string,
): Promise<Resolved | null> {
  const [match] = await db
    .select({
      exportDocumentId: deliveryEdoMatches.exportDocumentId,
      sourceDocumentId: deliveryEdoMatches.sourceDocumentId,
      exportSha256: edoExportDocuments.contentSha256,
    })
    .from(deliveryEdoMatches)
    .leftJoin(edoExportDocuments, eq(edoExportDocuments.id, deliveryEdoMatches.exportDocumentId))
    .where(and(eq(deliveryEdoMatches.id, matchId), eq(deliveryEdoMatches.deliveryId, deliveryId)))
    .limit(1);
  if (!match) return null;
  if (match.exportDocumentId)
    return {
      ref: { kind: 'export', id: match.exportDocumentId },
      exportSha256: match.exportSha256,
    };
  if (match.sourceDocumentId)
    return { ref: { kind: 'source', id: match.sourceDocumentId }, exportSha256: null };
  return null;
}

/**
 * Строки документа для записи. Реестр — из индекса; не индексирован —
 * чтение XML тем же путём, что карточка, и запись индекса. Ручная УПД, которая
 * ещё распознаётся или не распозналась, правке не подлежит.
 */
async function documentLines(
  app: FastifyInstance,
  resolved: Resolved,
  log: FastifyInstance['log'],
): Promise<ExpenseLineInput[]> {
  const { ref } = resolved;
  if (ref.kind === 'source') {
    const [doc] = await app.db
      .select({ status: sourceDocuments.status })
      .from(sourceDocuments)
      .where(eq(sourceDocuments.id, ref.id))
      .limit(1);
    if (!doc) throw new ExpenseWriteError(404, 'not_found', 'УПД не найдена');
    if (SOURCE_LINES_NOT_READY.includes(doc.status)) {
      throw new ExpenseWriteError(409, 'not_ready', 'Строки УПД ещё не готовы');
    }
    return (await loadExpenseLines(app.db, ref)) ?? [];
  }
  const indexed = await loadExpenseLines(app.db, ref);
  if (indexed) return indexed;
  const [doc] = await app.db
    .select({
      id: edoExportDocuments.id,
      status: edoExportDocuments.status,
      s3Key: edoExportDocuments.s3Key,
      sizeBytes: edoExportDocuments.sizeBytes,
    })
    .from(edoExportDocuments)
    .where(eq(edoExportDocuments.id, ref.id))
    .limit(1);
  if (!doc) throw new ExpenseWriteError(404, 'not_found', 'УПД не найдена');
  const result = await readExportItems(doc, { log });
  if (!isIndexable(result))
    throw new ExpenseWriteError(409, 'not_ready', 'Строки УПД не прочитаны — повторите');
  await writeExportLineIndex(app.db, ref.id, result);
  return result.items;
}

/** Заблокировать строки всех приёмок с документом (по id). Возвращает их id и объекты. */
async function lockDeliveriesOf(
  tx: Pick<Db, 'execute'>,
  ref: ExpenseDocRef,
): Promise<{ id: string; site_id: string }[]> {
  const column = ref.kind === 'export' ? drSql`export_document_id` : drSql`source_document_id`;
  return (await tx.execute(drSql`
    select d.id::text as id, d.site_id::text as site_id
      from deliveries d
     where d.id in (select m.delivery_id from delivery_edo_matches m where m.${column} = ${ref.id})
     order by d.id
       for update`)) as unknown as { id: string; site_id: string }[];
}

type WriteInput =
  | { kind: 'line'; key: string; mark: ExpenseMark | null }
  | {
      kind: 'all';
      action: 'expenses' | 'materials' | 'auto';
      expenseKind: Parameters<typeof bulkMarks>[2];
    };

async function writeMarks(
  app: FastifyInstance,
  input: {
    deliveryId: string;
    matchId: string;
    documentVersion: string;
    userId: string | null;
    write: WriteInput;
  },
  log: FastifyInstance['log'],
) {
  const resolved = await resolveDocument(app.db, input.deliveryId, input.matchId);
  if (!resolved) throw new ExpenseWriteError(404, 'not_found', 'Привязка УПД не найдена');
  // Реестр: строки до транзакции (чтение S3 под блокировкой держало бы приёмки).
  const exportLines =
    resolved.ref.kind === 'export' ? await documentLines(app, resolved, log) : null;
  if (resolved.ref.kind === 'source') await documentLines(app, resolved, log); // статус документа

  const outcome = await app.db.transaction(async (tx) => {
    const deliveries = await lockDeliveriesOf(tx, resolved.ref);
    // Позиции ручной УПД — под блокировкой: версия сверяется с тем, что запишем.
    const lines = exportLines ?? (await loadExpenseLines(tx, resolved.ref)) ?? [];
    const before = viewExpenseLines(resolved.ref, lines, await loadExpenseMarks(tx, resolved.ref));
    const version =
      resolved.ref.kind === 'export'
        ? resolved.exportSha256
        : sourceDocumentVersion(before.map((v) => v.key));
    if (!version || version !== input.documentVersion) throw CHANGED();

    const keys = before.map((v) => v.key);
    let changed = false;
    // Правки строк, которых больше нет (документ перераспознан), — убрать.
    const stale = await tx
      .delete(updLineExpenseMarks)
      .where(
        and(
          resolved.ref.kind === 'export'
            ? eq(updLineExpenseMarks.exportDocumentId, resolved.ref.id)
            : eq(updLineExpenseMarks.sourceDocumentId, resolved.ref.id),
          keys.length ? notInArray(updLineExpenseMarks.lineKey, keys) : undefined,
        ),
      )
      .returning({ id: updLineExpenseMarks.id });
    if (stale.length > 0) changed = true;

    const nameOf = new Map(lines.map((l, i) => [before[i]!.key, l.nameRaw]));
    const { write } = input;
    if (write.kind === 'line') {
      const nameRaw = nameOf.get(write.key);
      if (nameRaw === undefined) throw CHANGED();
      const line = { key: write.key, nameRaw };
      if (await writeExpenseMark(tx, resolved.ref, line, write.mark, input.userId)) changed = true;
    } else if (write.action === 'auto') {
      if (await clearExpenseMarks(tx, resolved.ref)) changed = true;
    } else {
      for (const m of bulkMarks(before, write.action, write.expenseKind)) {
        const line = { key: m.key, nameRaw: nameOf.get(m.key)! };
        if (await writeExpenseMark(tx, resolved.ref, line, m.mark, input.userId)) changed = true;
      }
    }
    const afterMarks = await loadExpenseMarks(tx, resolved.ref);
    const after = viewExpenseLines(resolved.ref, lines, afterMarks);
    return { deliveries, version, after, marksVersion: marksVersionOf(afterMarks.values()), changed };
  });

  // Идемпотентность: повтор той же правки ничего не меняет — и карточки не дёргаются.
  if (outcome.changed) {
    for (const d of outcome.deliveries) {
      publishEvent(app, {
        type: 'delivery_updated',
        entityId: d.id,
        siteId: d.site_id,
        ts: new Date().toISOString(),
      });
    }
  }
  return {
    documentVersion: outcome.version,
    composition: compositionOf(outcome.after),
    lines: outcome.after,
    marksVersion: outcome.marksVersion,
  };
}

export function registerDeliveryEdoExpenseRoutes(rawApp: FastifyInstance): void {
  const app = asZod(rawApp);
  const errors = { 404: ErrorResponseSchema, 409: ErrorResponseSchema };

  app.put(
    '/api/v1/deliveries/:id/edo-matches/:matchId/items/:key/expense',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager', 'monitor')],
      schema: {
        params: z.object({
          id: z.string().uuid(),
          matchId: z.string().uuid(),
          key: z.string().min(1).max(80),
        }),
        body: SetLineExpenseRequestSchema,
        response: { 200: DocumentExpensesResponseSchema, ...errors },
      },
    },
    async (req, reply) => {
      try {
        return await writeMarks(
          rawApp,
          {
            deliveryId: req.params.id,
            matchId: req.params.matchId,
            documentVersion: req.body.documentVersion,
            userId: req.user?.id ?? null,
            write: { kind: 'line', key: req.params.key, mark: req.body.mark },
          },
          req.log,
        );
      } catch (err) {
        if (err instanceof ExpenseWriteError)
          return reply.code(err.status).send({ error: err.code, message: err.message });
        throw err;
      }
    },
  );

  app.put(
    '/api/v1/deliveries/:id/edo-matches/:matchId/expense-all',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager', 'monitor')],
      schema: {
        params: z.object({ id: z.string().uuid(), matchId: z.string().uuid() }),
        body: SetDocumentExpenseRequestSchema,
        response: { 200: DocumentExpensesResponseSchema, ...errors },
      },
    },
    async (req, reply) => {
      try {
        return await writeMarks(
          rawApp,
          {
            deliveryId: req.params.id,
            matchId: req.params.matchId,
            documentVersion: req.body.documentVersion,
            userId: req.user?.id ?? null,
            write: {
              kind: 'all',
              action: req.body.action,
              expenseKind: req.body.kind ?? 'delivery',
            },
          },
          req.log,
        );
      } catch (err) {
        if (err instanceof ExpenseWriteError)
          return reply.code(err.status).send({ error: err.code, message: err.message });
        throw err;
      }
    },
  );
}
