/**
 * Два этапа диспетчера у приёмки (0166).
 *
 *   ① «УПД есть»   — колонки dispatcher_checked_* (0142; до двух этапов —
 *                    отметка «Диспетчер»). Ставится на «Оформлена» и
 *                    «Подтверждено МОЛ». Снять нельзя, пока стоит ②.
 *   ② «Проверено»  — снимок того, что уйдёт в 1С (тело версии 3), его хеш и
 *                    отпечаток. Действительна, пока живой отпечаток равен
 *                    сохранённому (verified-body.ts).
 *
 * Здесь — состояние для карточки (причины, по которым ② недоступна,
 * предупреждения), свежесть ② для списка и запись ② в транзакции.
 */
import { sql } from 'drizzle-orm';
import {
  isOnecExcludedPurpose,
  type DispatcherBlockerCode,
  type DispatcherState,
  type DispatcherWarningCode,
} from '@matcheck/contracts';
import type { Db } from '../../db/client.js';
import { uuidList, type Executor } from '../onec/export-loader.js';
import {
  buildVerifiedBodies,
  onecBody,
  onecExcludedPurposesSql,
  snapshotHash,
  verificationFingerprint,
  VERIFIED_BODY_VERSION,
  type ReadExportLines,
  type VerifiedBodyResult,
} from './verified-body.js';

export type DispatcherHeader = {
  id: string;
  displayId: number;
  siteId: string;
  statusCode: string;
  pendingDeletion: boolean;
  transfer: boolean;
  stage1At: string | null;
  stage1By: string | null;
  stage2At: string | null;
  stage2By: string | null;
  verificationId: string | null;
  verificationFingerprint: string | null;
  verificationSnapshotHash: string | null;
  /**
   * В снимке ② есть УПД с признаком, который в 1С не уходит: снимок сделан до
   * исключения (04.12.2026). Такая ② устарела — до повторной проверки.
   */
  verificationSnapshotExcluded: boolean;
};

type HeaderRow = {
  id: string;
  display_id: string | number;
  site_id: string;
  status_code: string;
  pending_deletion: boolean;
  transfer: boolean;
  stage1_at: string | null;
  stage1_by: string | null;
  stage2_at: string | null;
  stage2_by: string | null;
  verification_id: string | null;
  fingerprint: string | null;
  snapshot_hash: string | null;
  snapshot_excluded: boolean;
};

/** Состояние этапов приёмок. `forUpdate` — под блокировкой строки приёмки. */
export async function loadDispatcherHeaders(
  ex: Executor,
  ids: readonly string[],
  opts: { forUpdate?: boolean } = {},
): Promise<Map<string, DispatcherHeader>> {
  const out = new Map<string, DispatcherHeader>();
  if (!ids.length) return out;
  const rows = [
    ...(await ex.execute(sql`
      select d.id::text as id, d.display_id, d.site_id::text as site_id, s.code as status_code,
             (d.pending_deletion_at is not null) as pending_deletion,
             (d.source_shipment_id is not null or d.transfer_id is not null) as transfer,
             to_char(d.dispatcher_checked_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as stage1_at,
             u1.email as stage1_by,
             to_char(d.dispatcher_verified_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as stage2_at,
             u2.email as stage2_by,
             d.dispatcher_verification_id::text as verification_id,
             v.fingerprint, v.snapshot_hash,
             exists (
               select 1 from jsonb_array_elements(coalesce(v.snapshot->'documents', '[]'::jsonb)) x
                where x->>'purpose' = any(${onecExcludedPurposesSql()})
             ) as snapshot_excluded
        from deliveries d
        join statuses s on s.id = d.status_id
        left join users u1 on u1.id = d.dispatcher_checked_by_user_id
        left join users u2 on u2.id = d.dispatcher_verified_by_user_id
        left join delivery_dispatcher_verifications v on v.id = d.dispatcher_verification_id
       where d.id = any(${uuidList(ids)})
       ${opts.forUpdate ? sql`for update of d` : sql``}`)),
  ] as unknown as HeaderRow[];
  for (const r of rows) {
    out.set(r.id, {
      id: r.id,
      displayId: Number(r.display_id),
      siteId: r.site_id,
      statusCode: r.status_code,
      pendingDeletion: r.pending_deletion,
      transfer: r.transfer,
      stage1At: r.stage1_at,
      stage1By: r.stage1_by,
      stage2At: r.stage2_at,
      stage2By: r.stage2_by,
      verificationId: r.verification_id,
      verificationFingerprint: r.fingerprint,
      verificationSnapshotHash: r.snapshot_hash,
      verificationSnapshotExcluded: r.snapshot_excluded,
    });
  }
  return out;
}

type Note<C> = { code: C; message: string };

/**
 * ② устарела: живой отпечаток не равен сохранённому, или в снимке есть УПД,
 * которая в 1С не уходит (снимок до исключения «Материалов подрядчика»).
 */
function isStale(header: DispatcherHeader, liveFingerprint: string): boolean {
  return header.verificationFingerprint !== liveFingerprint || header.verificationSnapshotExcluded;
}

/** Причины, по которым ② недоступна. Пусто — можно ставить. */
export function dispatcherBlockers(
  header: DispatcherHeader,
  result: VerifiedBodyResult,
): Note<DispatcherBlockerCode>[] {
  const out: Note<DispatcherBlockerCode>[] = [];
  if (header.pendingDeletion) {
    out.push({ code: 'pending_deletion', message: 'Приёмка помечена на удаление' });
  }
  if (header.transfer) {
    out.push({ code: 'transfer', message: 'Перемещение между объектами в 1С не выгружается' });
  }
  if (header.statusCode !== 'confirmed_mol') {
    out.push({
      code: 'not_confirmed',
      message: 'Приёмка не подтверждена МОЛ — в 1С уходят только подтверждённые',
    });
  }
  if (!header.stage1At) out.push({ code: 'no_stage1', message: 'Сначала отметьте ① «УПД есть»' });
  if (result.body.documents.length === 0) {
    out.push({
      code: 'no_legal_upd',
      message: 'Нет УПД из ЭДО или загруженной вручную — привяжите её через «+ ЭДО»',
    });
  }
  for (const upd of result.upds) {
    if (upd.state === 'processing') {
      out.push({ code: 'upd_not_ready', message: `${upd.label} ещё распознаётся — дождитесь строк` });
    } else if (upd.state === 'failed') {
      out.push({
        code: 'upd_not_ready',
        message: `${upd.label} не прочитана — отвяжите и загрузите заново`,
      });
    }
  }
  const labelOf = (d: VerifiedBodyResult['body']['documents'][number]) =>
    result.upds.find((u) => u.key === d.key)?.label ?? `УПД № ${d.number ?? 'без номера'}`;
  const noPurpose = result.body.documents.filter((d) => !d.purpose);
  if (noPurpose.length > 0) {
    out.push({ code: 'no_purpose', message: `Укажите признак (${noPurpose.map(labelOf).join(', ')})` });
  }
  // Получатель нужен только УПД, которые уходят в 1С: у «Материалов
  // подрядчика» его может и не быть.
  const noRecipient = result.body.documents.filter(
    (d) => !isOnecExcludedPurpose(d.purpose) && d.recipient.kind === 'none',
  );
  if (noRecipient.length > 0) {
    out.push({
      code: 'no_recipient',
      message: `Укажите получателя — подрядчика или МОЛ (${noRecipient.map(labelOf).join(', ')})`,
    });
  }
  // Только доп. услуги: среди УПД, которые уходят в 1С, есть УПД целиком из доп. услуг
  // (доставка, работы, услуги), а материалов нет ни в одной — в 1С ушла бы «доставка без материалов».
  // `unknown` (строки не прочитаны, не индексированы, ручная УПД ещё распознаётся) и `empty` не
  // блокируют: по ним решать нельзя. Состав считается только в карточке и на ②.
  const toOnec = result.body.documents.filter((d) => !isOnecExcludedPurpose(d.purpose));
  const compositionOfDoc = (d: (typeof toOnec)[number]) =>
    result.upds.find((u) => u.key === d.key)?.composition ?? 'unknown';
  if (toOnec.length > 0 && toOnec.every((d) => compositionOfDoc(d) === 'expenses_only')) {
    out.push({
      code: 'only_expenses',
      message:
        toOnec.length === result.body.documents.length
          ? 'У приёмки только УПД с доп. услугами (доставка, работы, услуги) — привяжите УПД на материалы; если это материалы — отметьте строки «Это материал»'
          : 'В 1С ушла бы только УПД доп. услуг — если она к материалам подрядчика, поставьте и ей признак «Материалы подрядчика»',
    });
  }
  // Категории строк ещё определяются: причина действует, пока функция включена (выключенная
  // категоризация документы не берёт — причина висела бы вечно). Только УПД, которые уходят в 1С.
  // Снимается сама, когда документ закрылся: ② перечитывается по SSE `delivery_updated`, а у ролей
  // без SSE (например `monitor`) веб опрашивает состояние ②, пока причина действует (этап S2).
  if (result.autoUpdEnabled === true) {
    for (const d of result.body.documents) {
      if (isOnecExcludedPurpose(d.purpose) || d.categorization?.state !== 'pending') continue;
      out.push({
        code: 'categories_pending',
        message: `Категории строк ${labelOf(d)} ещё определяются — обычно до минуты`,
      });
    }
  }
  return out;
}

type ScanBlock = { id: string; number: string | null };

/** Предупреждения окна подтверждения ②: не запрещают, но называют риск. */
export function dispatcherWarnings(
  result: VerifiedBodyResult,
  scanBlocks: readonly ScanBlock[],
): Note<DispatcherWarningCode>[] {
  const out: Note<DispatcherWarningCode>[] = [];
  // УПД доп. услуг («Доставка» отдельной УПД) блок скана материалов не закрывает: материалов в ней нет.
  const covering = result.upds.filter((u) => u.composition !== 'expenses_only');
  const wholeNumbers = new Set(
    covering.filter((u) => !u.sectionDocumentId && u.number).map((u) => u.number!.trim()),
  );
  for (const block of scanBlocks) {
    const covered =
      covering.some((u) => u.sectionDocumentId === block.id) ||
      (block.number !== null && wholeNumbers.has(block.number.trim()));
    if (!covered) {
      out.push({
        code: 'uncovered_block',
        message: `Блок «УПД № ${block.number ?? 'без номера'}» без УПД из ЭДО или загруженной вручную — его материалы в 1С не уйдут`,
      });
    }
  }
  const byNumber = new Map<string, number>();
  for (const u of result.upds) {
    if (u.number) byNumber.set(u.number.trim(), (byNumber.get(u.number.trim()) ?? 0) + 1);
  }
  for (const [number, count] of byNumber) {
    if (count > 1) {
      out.push({
        code: 'same_number',
        message: `${count} УПД с номером ${number} — исправление вместе с исходной уйдут в 1С обе`,
      });
    }
  }
  for (const u of result.upds) {
    if (u.state === 'incomplete') {
      out.push({ code: 'upd_incomplete', message: `${u.label}: распознана с замечаниями — проверьте строки` });
    }
  }
  // Счёт-фактура в УПД (09.12.2026): статус 2 (ДОП) — без СФ; не определён — ручная
  // PDF/фото. Только УПД, которые уходят в 1С и готовы (неготовые блокирует upd_not_ready).
  for (const d of result.body.documents) {
    if (isOnecExcludedPurpose(d.purpose) || !d.invoice) continue;
    const upd = result.upds.find((u) => u.key === d.key);
    if (upd && (upd.state === 'processing' || upd.state === 'failed')) continue;
    const label = upd?.label ?? `УПД № ${d.number ?? 'без номера'}`;
    if (d.invoice.status === 2) {
      out.push({
        code: 'upd_not_invoice',
        message: `${label}: без счёта-фактуры (статус 2) — НДС к вычету не принять без отдельного счёта-фактуры`,
      });
    } else if (d.invoice.status === null) {
      out.push({
        code: 'upd_invoice_unknown',
        message: `${label}: статус УПД не определён — есть ли счёт-фактура, проверьте по документу`,
      });
    }
  }
  // Сбой автокатегоризации не запрещает ②: строки уйдут в 1С без категорий (только УПД для 1С).
  for (const d of result.body.documents) {
    if (isOnecExcludedPurpose(d.purpose) || d.categorization?.state !== 'failed') continue;
    const label =
      result.upds.find((u) => u.key === d.key)?.label ?? `УПД № ${d.number ?? 'без номера'}`;
    out.push({
      code: 'categories_failed',
      message: `${label}: категории не получены — строки уйдут в 1С без категорий`,
    });
  }
  return out;
}

/** Блоки сканов УПД приёмки (документы «Привязать УПД»), для предупреждения. */
export async function loadScanBlocks(ex: Executor, deliveryId: string): Promise<ScanBlock[]> {
  const rows = [
    ...(await ex.execute(sql`
      select sd.id::text as id, sd.doc_number as number
        from delivery_sources ds
        join source_documents sd on sd.id = ds.source_document_id
       where ds.delivery_id = ${deliveryId} and sd.kind = 'upd'
       order by sd.doc_number nulls last, sd.id`)),
  ] as unknown as ScanBlock[];
  return rows;
}

/** Состояние этапов для карточки. Только база: строки УПД реестра не читаются. */
export async function dispatcherState(db: Db, deliveryId: string): Promise<DispatcherState | null> {
  const header = (await loadDispatcherHeaders(db, [deliveryId])).get(deliveryId);
  if (!header) return null;
  // Состав УПД нужен причине `only_expenses` и предупреждению о блоках; в отпечаток он не входит.
  const result = (await buildVerifiedBodies(db, [deliveryId], { withComposition: true })).get(
    deliveryId,
  );
  if (!result) return null;
  const fingerprint = verificationFingerprint(result.body);
  const blockers = dispatcherBlockers(header, result);
  const warnings = dispatcherWarnings(result, await loadScanBlocks(db, deliveryId));
  return {
    stage1: header.stage1At ? { at: header.stage1At, byEmail: header.stage1By } : null,
    stage2: header.stage2At
      ? {
          at: header.stage2At,
          byEmail: header.stage2By,
          stale: isStale(header, fingerprint),
        }
      : null,
    fingerprint,
    blockers,
    warnings,
    legalUpds: result.upds.map((u) => ({
      key: u.key,
      matchId: u.matchId,
      marksVersion: u.marksVersion ?? '',
      label: u.label,
      operator: u.operator,
      state: u.state === 'processing' ? 'processing' : u.state === 'failed' ? 'failed' : 'ready',
    })),
  };
}

/**
 * Устарела ли ② у приёмок (для списка и очереди 1С) — `isStale`. В ответе
 * только приёмки, где ② стоит.
 */
export async function verificationStaleness(
  db: Executor,
  ids: readonly string[],
): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  if (!ids.length) return out;
  const headers = await loadDispatcherHeaders(db, ids);
  const verified = [...headers.values()].filter((h) => h.verificationFingerprint);
  if (!verified.length) return out;
  const bodies = await buildVerifiedBodies(
    db,
    verified.map((h) => h.id),
  );
  for (const h of verified) {
    const result = bodies.get(h.id);
    out.set(h.id, !result || isStale(h, verificationFingerprint(result.body)));
  }
  return out;
}

export class DispatcherVerifyError extends Error {
  constructor(
    readonly status: 404 | 409 | 422 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * ② «Проверено». Строки УПД реестра читаются из хранилища ДО транзакции (до
 * 15 с на файл) — под блокировкой приёмки хранилище не ждём. В транзакции
 * приёмка блокируется, причины и отпечаток пересчитываются по базе: если между
 * просмотром карточки, чтением и записью что-то поменялось — 409 `changed`.
 * Повтор при свежей ② ничего не меняет.
 */
export async function verifyDelivery(
  db: Db,
  input: {
    deliveryId: string;
    expectedFingerprint: string;
    actorUserId: string | null;
    readExport: ReadExportLines;
  },
): Promise<{ changed: boolean; siteId: string }> {
  const header = (await loadDispatcherHeaders(db, [input.deliveryId])).get(input.deliveryId);
  if (!header) throw new DispatcherVerifyError(404, 'not_found', 'Приёмка не найдена');
  // Полный проход: состав УПД реестра — по только что прочитанным строкам XML (индекс мог не
  // записаться: сбой записи только в лог), поэтому «только доп. услуги» ловится и без индекса.
  const full = (
    await buildVerifiedBodies(db, [input.deliveryId], {
      readExport: input.readExport,
      withComposition: true,
    })
  ).get(input.deliveryId);
  if (!full) throw new DispatcherVerifyError(404, 'not_found', 'Приёмка не найдена');
  const storage = full.upds.find((u) => u.state === 'storage_failed');
  if (storage) {
    throw new DispatcherVerifyError(
      503,
      'storage_unavailable',
      `${storage.label}: файл не получен из хранилища — повторите`,
    );
  }
  const blocker = dispatcherBlockers(header, full)[0];
  if (blocker) {
    throw new DispatcherVerifyError(blocker.code === 'pending_deletion' ? 409 : 422, blocker.code, blocker.message);
  }
  const fingerprint = verificationFingerprint(full.body);
  if (fingerprint !== input.expectedFingerprint) {
    throw new DispatcherVerifyError(409, 'changed', 'Приёмка изменилась — обновите карточку и проверьте снова');
  }
  // Снимок — то, что уходит в 1С (без «Материалов подрядчика»); отпечаток и
  // причины — по полному телу, которое видит диспетчер.
  const snapshot = onecBody(full.body);
  const hash = snapshotHash(snapshot);

  return db.transaction(async (tx) => {
    const locked = (await loadDispatcherHeaders(tx, [input.deliveryId], { forUpdate: true })).get(
      input.deliveryId,
    );
    if (!locked) throw new DispatcherVerifyError(404, 'not_found', 'Приёмка не найдена');
    // Правки диспетчера читаются здесь, под блокировкой приёмок документа (их же берёт запись
    // правки): либо правка уже видна и `only_expenses` откажет, либо ② встала раньше правки.
    // Строки реестра — те, что прочитал полный проход (XML неизменяем).
    const live = (
      await buildVerifiedBodies(tx, [input.deliveryId], {
        withComposition: true,
        knownExportLines: full.exportLines,
      })
    ).get(input.deliveryId)!;
    const lockedBlocker = dispatcherBlockers(locked, live)[0];
    if (lockedBlocker) {
      throw new DispatcherVerifyError(
        lockedBlocker.code === 'pending_deletion' ? 409 : 422,
        lockedBlocker.code,
        lockedBlocker.message,
      );
    }
    if (verificationFingerprint(live.body) !== fingerprint) {
      throw new DispatcherVerifyError(409, 'changed', 'Приёмка изменилась — обновите карточку и проверьте снова');
    }
    if (locked.verificationId && locked.verificationFingerprint === fingerprint && locked.verificationSnapshotHash === hash) {
      return { changed: false, siteId: locked.siteId };
    }
    if (locked.verificationId) {
      await tx.execute(sql`
        update delivery_dispatcher_verifications
           set revoked_at = clock_timestamp(), revoked_by_user_id = ${input.actorUserId}
         where id = ${locked.verificationId} and revoked_at is null`);
    }
    const [inserted] = [
      ...(await tx.execute(sql`
        insert into delivery_dispatcher_verifications
          (delivery_id, created_by_user_id, fingerprint, snapshot, snapshot_hash, body_version)
        values (${input.deliveryId}, ${input.actorUserId}, ${fingerprint},
                ${JSON.stringify(snapshot)}::jsonb, ${hash}, ${VERIFIED_BODY_VERSION})
        returning id::text as id`)),
    ] as unknown as { id: string }[];
    await tx.execute(sql`
      update deliveries
         set dispatcher_verified_at = clock_timestamp(),
             dispatcher_verified_by_user_id = ${input.actorUserId},
             dispatcher_verification_id = ${inserted!.id}
       where id = ${input.deliveryId}`);
    await recordDispatcherEvent(tx, input.deliveryId, 'verified', 'set', input.actorUserId);
    return { changed: true, siteId: locked.siteId };
  });
}

/** Снять ②. Нет ② — ничего не меняется. */
export async function revokeVerification(
  db: Db,
  input: { deliveryId: string; actorUserId: string | null },
): Promise<{ changed: boolean; siteId: string } | null> {
  return db.transaction(async (tx) => {
    const locked = (await loadDispatcherHeaders(tx, [input.deliveryId], { forUpdate: true })).get(
      input.deliveryId,
    );
    if (!locked) return null;
    if (!locked.verificationId) return { changed: false, siteId: locked.siteId };
    await tx.execute(sql`
      update delivery_dispatcher_verifications
         set revoked_at = clock_timestamp(), revoked_by_user_id = ${input.actorUserId}
       where id = ${locked.verificationId} and revoked_at is null`);
    await tx.execute(sql`
      update deliveries
         set dispatcher_verified_at = null, dispatcher_verified_by_user_id = null,
             dispatcher_verification_id = null
       where id = ${input.deliveryId}`);
    await recordDispatcherEvent(tx, input.deliveryId, 'verified', 'unset', input.actorUserId);
    return { changed: true, siteId: locked.siteId };
  });
}

export async function recordDispatcherEvent(
  ex: Executor,
  deliveryId: string,
  stage: 'upd_present' | 'verified',
  action: 'set' | 'unset',
  actorUserId: string | null,
): Promise<void> {
  await ex.execute(sql`
    insert into delivery_dispatcher_events (delivery_id, stage, action, actor_user_id)
    values (${deliveryId}, ${stage}, ${action}, ${actorUserId})`);
}
