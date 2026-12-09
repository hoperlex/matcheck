/**
 * УПД, загруженная диспетчером в карточке приёмки, когда её нет в ЭДО.
 *
 * Кнопка «Загрузить УПД» в окне «+ ЭДО». Файл становится юридической УПД
 * приёмки — тем же, чем для неё была бы УПД из ЭДО: связь `delivery_edo_matches`
 * (с блоком материалов или с приёмкой целиком), строки показываются сверху
 * блока только для чтения, факт со скана сворачивается. Позиции приёмки
 * (`delivery_items`) не меняются.
 *
 * Документ помечен `legal_upload_delivery_id` (0165) и потому не обычный скан:
 * не уезжает на планшет, не привязывается через «Привязать УПД», не
 * проверяется на дубликаты в воркере (иначе совпал бы со сканом той же УПД).
 *
 * XML разбирается сразу, без модели. PDF, фото и Excel — общим распознаванием
 * воркера (`handleJob`), как «Загрузить УПД» в «Документах».
 */
import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { and, eq, isNotNull, ne } from 'drizzle-orm';
import { z } from 'zod';
import { asZod } from '../lib/fastify.js';
import {
  deliveries,
  deliveryEdoMatches,
  sites,
  sourceDocumentAttachments,
  sourceDocumentItems,
  sourceDocuments,
  suppliers,
} from '../db/schema.js';
import { ErrorResponseSchema } from '@matcheck/contracts';
import { sectionLinked } from '../domain/operations/edo-share.js';
import { detectEdoFile } from '../domain/edo/edo-file-kind.js';
import { decodeXmlBuffer } from '../domain/edo/upd-xml-decode.js';
import { parseUpdXml, type UpdParsed } from '../domain/edo/upd.parser.js';
import { invoiceMetaOf } from '../domain/edo/invoice-meta.js';
import { validateUpdTotals } from '../domain/edo/upd-validation.js';
import { deriveUpdParseOutcome } from '../domain/edo/upd-outcome.js';
import { buildS3Key } from '../domain/storage/s3.path.js';
import { deleteObject, putObject } from '../domain/storage/s3.signer.js';
import { detectUpdFileFormat } from './source-documents.js';
import { publishEvent } from './events.js';

const XML_MIME = 'application/xml';

/** Формат загруженного файла: XML УПД или файл для распознавания. */
export type LegalUpdFormat =
  | { kind: 'xml'; ext: 'xml'; mimeType: typeof XML_MIME }
  | { kind: 'recognize'; ext: string; mimeType: string };

export function detectLegalUpdFormat(
  mime: string,
  filename: string,
  buffer: Buffer,
): LegalUpdFormat | null {
  const lower = (filename || '').toLowerCase();
  const sniffed = detectEdoFile(buffer, filename || null);
  if (lower.endsWith('.xml') || /xml/i.test(mime) || sniffed.ext === 'xml') {
    return { kind: 'xml', ext: 'xml', mimeType: XML_MIME };
  }
  const format = detectUpdFileFormat(mime, filename);
  return format ? { kind: 'recognize', ext: format.ext, mimeType: format.mimeType } : null;
}

const FieldsSchema = z.object({
  /** Блок материалов: документ приёмки. Нет — УПД ко всей приёмке. */
  sectionDocumentId: z.string().uuid().optional(),
});

const LegalUpdUploadResponseSchema = z.object({
  matchId: z.string().uuid(),
  documentId: z.string().uuid(),
  /** queued — ждёт распознавания; parsed / needs_resolution — XML разобран сразу. */
  status: z.string(),
});

type Outcome =
  | { kind: 'ok'; matchId: string; siteId: string }
  | { kind: 'not_found' }
  | { kind: 'pending_deletion' }
  | { kind: 'section_not_linked' }
  | { kind: 'already_uploaded' };

const MESSAGES: Record<Exclude<Outcome['kind'], 'ok'>, string> = {
  not_found: 'Приёмка не найдена',
  pending_deletion: 'Приёмка помечена на удаление',
  section_not_linked: 'Документ блока больше не привязан к приёмке — обновите карточку',
  already_uploaded: 'Этот файл уже загружен в приёмку как УПД',
};

/** Поставщик справочника по ИНН — только если он однозначен; новых записей не создаём. */
async function directorySupplierByInn(
  db: FastifyInstance['db'],
  inn: string | null | undefined,
): Promise<string | null> {
  const value = inn?.trim();
  if (!value) return null;
  const rows = await db
    .select({ id: suppliers.id })
    .from(suppliers)
    .where(eq(suppliers.inn, value))
    .limit(2);
  return rows.length === 1 ? rows[0]!.id : null;
}

export function registerDeliveryLegalUpdRoutes(rawApp: FastifyInstance): void {
  const app = asZod(rawApp);

  app.post(
    '/api/v1/deliveries/:id/legal-upd',
    {
      preHandler: [app.authenticate, app.authorize('admin', 'manager')],
      schema: {
        params: z.object({ id: z.string().uuid() }),
        response: {
          201: LegalUpdUploadResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const mp = req as unknown as {
        file: () => Promise<
          | {
              filename: string;
              mimetype: string;
              toBuffer: () => Promise<Buffer>;
              fields: Record<string, { value?: unknown } | undefined>;
            }
          | undefined
        >;
      };
      const fileData = await mp.file();
      if (!fileData) return reply.code(400).send({ error: 'no_file', message: 'Файл не приложен' });

      const rawFields: Record<string, string> = {};
      for (const [key, field] of Object.entries(fileData.fields)) {
        if (field && typeof field === 'object' && typeof field.value === 'string' && field.value) {
          rawFields[key] = field.value;
        }
      }
      const fields = FieldsSchema.safeParse(rawFields);
      if (!fields.success) {
        return reply.code(400).send({ error: 'bad_request', message: 'Неверный блок материалов' });
      }
      const sectionDocumentId = fields.data.sectionDocumentId ?? null;

      const buffer = await fileData.toBuffer();
      if (buffer.length === 0) {
        return reply.code(400).send({ error: 'empty_file', message: 'Файл пустой' });
      }
      const format = detectLegalUpdFormat(fileData.mimetype, fileData.filename, buffer);
      if (!format) {
        return reply.code(400).send({
          error: 'bad_mime',
          message: 'Ожидается УПД: PDF, фото (JPG, PNG, WEBP), Excel или XML',
        });
      }

      // Приёмка и блок — до записи в хранилище: на заведомый отказ файл не грузим.
      const [delivery] = await app.db
        .select({
          id: deliveries.id,
          siteId: deliveries.siteId,
          pendingDeletionAt: deliveries.pendingDeletionAt,
        })
        .from(deliveries)
        .where(eq(deliveries.id, req.params.id))
        .limit(1);
      if (!delivery) return reply.code(404).send({ error: 'not_found', message: MESSAGES.not_found });
      if (delivery.pendingDeletionAt) {
        return reply
          .code(409)
          .send({ error: 'pending_deletion', message: MESSAGES.pending_deletion });
      }
      if (sectionDocumentId && !(await sectionLinked(app.db, delivery.id, sectionDocumentId))) {
        return reply
          .code(409)
          .send({ error: 'section_not_linked', message: MESSAGES.section_not_linked });
      }

      // XML разбирается до хранилища: нечитаемый файл — сразу 400, без мусора в S3.
      let parsed: UpdParsed | null = null;
      if (format.kind === 'xml') {
        try {
          parsed = parseUpdXml(decodeXmlBuffer(buffer));
        } catch (err) {
          req.log.info({ err }, 'legal upd: xml parse failed');
          return reply.code(400).send({
            error: 'upd_parse_failed',
            message: 'Не удалось прочитать XML как УПД. Загрузите PDF или скан',
          });
        }
      }

      const contentHash = createHash('sha256').update(buffer).digest('hex');
      const documentId = randomUUID();
      const [site] = await app.db
        .select({ code: sites.code })
        .from(sites)
        .where(eq(sites.id, delivery.siteId))
        .limit(1);
      const s3Key = buildS3Key({
        site: site ?? null,
        counterparty: null,
        entityType: 'source-documents',
        entityId: documentId,
        filename: `source.${format.ext}`,
      });
      try {
        await putObject(s3Key, buffer, format.mimeType);
      } catch (err) {
        req.log.error({ err }, 'legal upd: s3 putObject failed');
        return reply.code(503).send({ error: 's3_unavailable', message: 'Хранилище недоступно, повторите' });
      }

      const supplierDirectoryId = parsed
        ? await directorySupplierByInn(app.db, parsed.supplier.inn)
        : null;
      const now = new Date();

      const outcome: Outcome = await app.db.transaction(async (tx) => {
        // Порядок блокировок тот же, что у «+ ЭДО»: сначала приёмка.
        const [locked] = await tx
          .select({ id: deliveries.id, pendingDeletionAt: deliveries.pendingDeletionAt })
          .from(deliveries)
          .where(eq(deliveries.id, delivery.id))
          .for('update')
          .limit(1);
        if (!locked) return { kind: 'not_found' };
        if (locked.pendingDeletionAt) return { kind: 'pending_deletion' };
        if (sectionDocumentId && !(await sectionLinked(tx, delivery.id, sectionDocumentId))) {
          return { kind: 'section_not_linked' };
        }
        const [same] = await tx
          .select({ id: sourceDocuments.id })
          .from(deliveryEdoMatches)
          .innerJoin(sourceDocuments, eq(sourceDocuments.id, deliveryEdoMatches.sourceDocumentId))
          .where(
            and(
              eq(deliveryEdoMatches.deliveryId, delivery.id),
              isNotNull(sourceDocuments.legalUploadDeliveryId),
              eq(sourceDocuments.contentHash, contentHash),
              ne(sourceDocuments.status, 'archived'),
            ),
          )
          .limit(1);
        if (same) return { kind: 'already_uploaded' };

        const xml = parsed
          ? (() => {
              const validation = validateUpdTotals({
                totalSum: parsed.totalSum,
                vatSum: parsed.vatSum,
                items: parsed.items,
              });
              return { validation, outcome: deriveUpdParseOutcome(parsed, validation) };
            })()
          : null;

        await tx.insert(sourceDocuments).values({
          id: documentId,
          kind: 'upd',
          direction: 'inbound',
          origin: parsed ? 'manual_xml' : 'manual_pdf',
          // Реквизиты счёта-фактуры из XML (0171): функция, исправление, КПП продавца.
          invoiceMeta: parsed ? invoiceMetaOf(parsed) : null,
          siteId: delivery.siteId,
          status: xml ? xml.outcome.status : 'queued',
          contentHash,
          originalFilename: fileData.filename || null,
          queuedAt: now,
          parsedAt: now,
          createdByUserId: req.user?.id ?? null,
          legalUploadDeliveryId: delivery.id,
          ...(parsed && xml
            ? {
                docNumber: parsed.docNumber || null,
                docDate: parsed.docDate ? new Date(parsed.docDate) : null,
                totalSum: xml.outcome.totalSum?.toString() ?? null,
                vatSum: parsed.vatSum?.toString() ?? null,
                supplierInnRaw: parsed.supplier.inn || null,
                supplierDirectoryId,
                buyerNameRaw: parsed.recipient?.name ?? null,
                buyerInnRaw: parsed.recipient?.inn ?? null,
                validation: xml.validation,
                parseErrorCode: xml.outcome.parseErrorCode,
                parseErrorDetails: xml.outcome.parseErrorDetails,
              }
            : {}),
        });
        await tx.insert(sourceDocumentAttachments).values({
          sourceDocumentId: documentId,
          s3Key,
          filename: fileData.filename || `source.${format.ext}`,
          mimeType: format.mimeType,
          sizeBytes: buffer.length,
          role: 'original',
        });
        if (parsed?.items.length) {
          await tx.insert(sourceDocumentItems).values(
            parsed.items.map((item) => ({
              sourceDocumentId: documentId,
              nameRaw: item.nameRaw,
              qty: item.qty.toString(),
              unit: item.unit,
              price: item.price?.toString() ?? null,
              sum: item.sum?.toString() ?? null,
              vatRate: item.vatRate?.toString() ?? null,
              vatSum: item.vatSum?.toString() ?? null,
              lineNo: item.lineNo,
              // ПрТовРаб: доп. расходы (доставка, работы) — признак продавца (0170).
              itemKind: item.kind,
            })),
          );
        }
        const [match] = await tx
          .insert(deliveryEdoMatches)
          .values({
            deliveryId: delivery.id,
            sourceDocumentId: documentId,
            exportDocumentId: null,
            sectionDocumentId,
            linkedByUserId: req.user?.id ?? null,
          })
          .returning({ id: deliveryEdoMatches.id });
        if (!match) throw new Error('legal upd: match insert returned nothing');
        return { kind: 'ok', matchId: match.id, siteId: delivery.siteId };
      });

      if (outcome.kind !== 'ok') {
        // Документа нет — файл в хранилище никому не нужен.
        await deleteObject(s3Key).catch((err: unknown) =>
          req.log.warn({ err, s3Key }, 'legal upd: orphan s3 object not deleted'),
        );
        const code = outcome.kind === 'not_found' ? 404 : 409;
        return reply.code(code).send({ error: outcome.kind, message: MESSAGES[outcome.kind] });
      }

      let status = 'queued';
      if (format.kind === 'recognize') {
        const job = await app.queues.updParse.add('parse', { sourceDocumentId: documentId, s3Key });
        if (job.id) {
          await app.db
            .update(sourceDocuments)
            .set({ jobId: job.id })
            .where(eq(sourceDocuments.id, documentId));
        }
      } else {
        const [row] = await app.db
          .select({ status: sourceDocuments.status })
          .from(sourceDocuments)
          .where(eq(sourceDocuments.id, documentId))
          .limit(1);
        status = row?.status ?? 'parsed';
      }

      publishEvent(app, {
        type: 'delivery_updated',
        entityId: delivery.id,
        siteId: outcome.siteId,
        ts: new Date().toISOString(),
      });
      reply.code(201);
      return { matchId: outcome.matchId, documentId, status };
    },
  );
}
