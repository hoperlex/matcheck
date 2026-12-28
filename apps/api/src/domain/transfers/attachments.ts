// Вложения к заявке на перемещение (этап 1c): накладная, ОС-2, ведомость — PDF,
// фото, Excel. Необязательны; видны в карточке (и на планшете — этап 2a).
//
// Загрузка — одним запросом через API (браузер → наш домен → S3): у бакета нет
// CORS для портала, presigned PUT из браузера не доходит (см. routes/photos.ts).
// Повтор того же файла (тот же sha256 в этой заявке) — та же запись: двойное
// нажатие или обрыв связи не плодят копий. Ключ в S3 — по uuid, имя файла хранится
// отдельно (плюс и пробелы в ключ не попадают). Удаление — мягкое, событие в
// истории; файл в S3 остаётся (история ссылается на запись).

import { createHash, randomUUID } from 'node:crypto';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import {
  TRANSFER_ATTACHMENT_EXTENSIONS,
  TRANSFER_ATTACHMENT_MAX_BYTES,
  TRANSFER_ATTACHMENT_MAX_COUNT,
} from '@matcheck/contracts';
import { s3CleanupOutbox, transferAttachments } from '../../db/schema.js';
import type { Db } from '../../db/client.js';
import { getObject, putObject } from '../storage/s3.signer.js';
import { appendTransferEvent } from './events.js';
import {
  DECIDERS,
  TransferError,
  isSelfApproved,
  lockTransfer,
  type CommandResult,
  type DbOrTx,
  type TransferActor,
  type TransferRow,
} from './service.js';

type Ext = (typeof TRANSFER_ATTACHMENT_EXTENSIONS)[number];

const MIME_BY_EXT: Record<Ext, string> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  heic: 'image/heic',
  heif: 'image/heif',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
};

/** Сигнатура содержимого должна совпадать с расширением — не только заявленный MIME. */
function signatureMatches(ext: Ext, buf: Buffer): boolean {
  const head = (n: number) => buf.subarray(0, n);
  switch (ext) {
    case 'pdf':
      return head(5).toString('latin1') === '%PDF-';
    case 'jpg':
    case 'jpeg':
      return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    case 'png':
      return head(8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case 'heic':
    case 'heif':
      return buf.subarray(4, 8).toString('latin1') === 'ftyp';
    case 'xlsx':
      return buf[0] === 0x50 && buf[1] === 0x4b; // zip
    case 'xls':
      return head(4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0])); // OLE2
  }
}

function extOf(fileName: string): Ext | null {
  const m = /\.([A-Za-z0-9]+)$/.exec(fileName.trim());
  const ext = m?.[1]?.toLowerCase();
  return ext && (TRANSFER_ATTACHMENT_EXTENSIONS as readonly string[]).includes(ext)
    ? (ext as Ext)
    : null;
}

/** Имя файла для хранения: без пути и управляющих символов, не длиннее 255. */
export function cleanFileName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return (cleaned || 'файл').slice(-255);
}

/** Кто может добавлять и удалять: автор заявки, менеджер, админ. Заявка не закрыта. */
function assertCanManage(t: TransferRow, actor: TransferActor): void {
  if (t.createdByUserId !== actor.id && !DECIDERS.has(actor.role)) {
    throw new TransferError(403, 'forbidden', 'Документы к заявке прикладывает автор или менеджер');
  }
  if (t.rejectedAt || t.cancelledAt) {
    throw new TransferError(409, 'transfer_closed', 'Заявка отклонена или отменена');
  }
}

export type IncomingFile = { fileName: string; buffer: Buffer };

export async function addAttachment(
  db: Db,
  transferId: string,
  file: IncomingFile,
  actor: TransferActor,
): Promise<CommandResult & { attachmentId: string }> {
  const fileName = cleanFileName(file.fileName);
  const ext = extOf(fileName);
  if (!ext) {
    throw new TransferError(
      400,
      'unsupported_type',
      'Можно приложить PDF, фото (JPG, PNG, HEIC) или Excel (XLSX, XLS)',
    );
  }
  if (file.buffer.length === 0) throw new TransferError(400, 'empty_file', 'Файл пуст');
  if (file.buffer.length > TRANSFER_ATTACHMENT_MAX_BYTES) {
    throw new TransferError(400, 'file_too_large', 'Файл больше 20 МБ');
  }
  if (!signatureMatches(ext, file.buffer)) {
    throw new TransferError(400, 'type_mismatch', 'Содержимое файла не совпадает с его расширением');
  }
  const contentHash = createHash('sha256').update(file.buffer).digest('hex');
  const mime = MIME_BY_EXT[ext];

  // Проверка прав и повтора — до загрузки в S3, под блокировкой заявки.
  const pre = await db.transaction(async (tx) => {
    const t = await lockTransfer(tx, transferId, actor);
    assertCanManage(t, actor);
    const [same] = await tx
      .select({ id: transferAttachments.id })
      .from(transferAttachments)
      .where(
        and(
          eq(transferAttachments.transferId, transferId),
          eq(transferAttachments.contentHash, contentHash),
          isNull(transferAttachments.deletedAt),
        ),
      );
    if (same) return { existing: same.id };
    const [{ n } = { n: 0 }] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(transferAttachments)
      .where(and(eq(transferAttachments.transferId, transferId), isNull(transferAttachments.deletedAt)));
    if (n >= TRANSFER_ATTACHMENT_MAX_COUNT) {
      throw new TransferError(409, 'too_many_files', 'К заявке приложено 20 файлов — больше нельзя');
    }
    return { existing: null };
  });
  if (pre.existing) return { id: transferId, changed: false, attachmentId: pre.existing };

  const attachmentId = randomUUID();
  const s3Key = `transfers/${transferId}/${attachmentId}`;
  await putObject(s3Key, file.buffer, mime, { 'content-sha256': contentHash });

  return db.transaction(async (tx) => {
    const t = await lockTransfer(tx, transferId, actor);
    assertCanManage(t, actor);
    const now = new Date();
    const inserted = await tx
      .insert(transferAttachments)
      .values({
        id: attachmentId,
        transferId,
        s3Key,
        fileName,
        mime,
        sizeBytes: file.buffer.length,
        contentHash,
        uploadedByUserId: actor.id,
        uploadedAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: transferAttachments.id });
    if (inserted.length === 0) {
      // Тот же файл успели приложить параллельно: наш объект в S3 — лишний.
      await tx
        .insert(s3CleanupOutbox)
        .values({ s3Key, entityType: 'transfer_attachment', entityId: attachmentId });
      const [same] = await tx
        .select({ id: transferAttachments.id })
        .from(transferAttachments)
        .where(
          and(
            eq(transferAttachments.transferId, transferId),
            eq(transferAttachments.contentHash, contentHash),
            isNull(transferAttachments.deletedAt),
          ),
        );
      return { id: transferId, changed: false, attachmentId: same?.id ?? attachmentId };
    }
    await appendTransferEvent(tx, {
      transferId,
      eventKey: `attachment:${attachmentId}:added`,
      event: 'attachment_added',
      source: 'portal',
      actorUserId: actor.id,
      details: { attachmentId, fileName, sizeBytes: file.buffer.length },
    });
    return { id: t.id, changed: true, attachmentId };
  });
}

export async function removeAttachment(
  db: Db,
  transferId: string,
  attachmentId: string,
  actor: TransferActor,
): Promise<CommandResult> {
  return db.transaction(async (tx) => {
    const t = await lockTransfer(tx, transferId, actor);
    assertCanManage(t, actor);
    const [a] = await tx
      .select()
      .from(transferAttachments)
      .where(and(eq(transferAttachments.id, attachmentId), eq(transferAttachments.transferId, transferId)))
      .for('update');
    if (!a) throw new TransferError(404, 'attachment_not_found', 'Файл не найден');
    if (a.deletedAt) return { id: transferId, changed: false };
    // Пользователь удаляет только свой файл и только пока заявку не согласовали.
    if (actor.role === 'member') {
      if (a.uploadedByUserId !== actor.id) {
        throw new TransferError(403, 'forbidden', 'Удалить можно только свой файл');
      }
      if (t.approvedAt !== null && !isSelfApproved(t)) {
        throw new TransferError(409, 'transfer_approved', 'Заявку уже согласовали — файл не удалить');
      }
    }
    await tx
      .update(transferAttachments)
      .set({ deletedAt: new Date(), deletedByUserId: actor.id })
      .where(eq(transferAttachments.id, attachmentId));
    await appendTransferEvent(tx, {
      transferId,
      eventKey: `attachment:${attachmentId}:removed`,
      event: 'attachment_removed',
      source: 'portal',
      actorUserId: actor.id,
      details: { attachmentId, fileName: a.fileName },
    });
    return { id: transferId, changed: true };
  });
}

/** Действующие вложения заявки — для карточки. */
export async function listAttachments(db: DbOrTx, transferId: string) {
  return db
    .select({
      id: transferAttachments.id,
      fileName: transferAttachments.fileName,
      mime: transferAttachments.mime,
      sizeBytes: transferAttachments.sizeBytes,
      uploadedByUserId: transferAttachments.uploadedByUserId,
      uploadedAt: transferAttachments.uploadedAt,
      createdAt: transferAttachments.createdAt,
    })
    .from(transferAttachments)
    .where(and(eq(transferAttachments.transferId, transferId), isNull(transferAttachments.deletedAt)))
    .orderBy(asc(transferAttachments.createdAt));
}

/** Содержимое файла. Видимость заявки проверяет вызывающий (карточка в скоупе). */
export async function readAttachment(
  db: DbOrTx,
  transferId: string,
  attachmentId: string,
): Promise<{ fileName: string; mime: string; body: Buffer } | null> {
  const [a] = await db
    .select()
    .from(transferAttachments)
    .where(
      and(
        eq(transferAttachments.id, attachmentId),
        eq(transferAttachments.transferId, transferId),
        isNull(transferAttachments.deletedAt),
      ),
    );
  if (!a) return null;
  return { fileName: a.fileName, mime: a.mime, body: await getObject(a.s3Key) };
}
