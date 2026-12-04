/**
 * Опись по списку CSV из веба Диадока — вместо описи за период.
 *
 * Снимок того же вида, что у описи договоров (snapshot.ts), поэтому скачивание,
 * докачка и проверка — те же (`--download`, `--verify`). Отличие только в том,
 * откуда строки: документы из списка (категория «письмо») и прочие документы тех
 * же писем (категория «вложение письма»). Документы того же пакета, пришедшие
 * другим письмом, не подтягиваются — берётся состав самого письма.
 *
 * Шлюз полноты тот же: опись полная, только если список из ящика учётки, каждое
 * письмо прочитано и каждый документ списка в своём письме найден. Иначе
 * выгрузка по описи не запустится — обхода нет: архив не должен молча оказаться
 * неполным. Отказ `GetOrganization` шлюз не трогает (как у описи договоров).
 */
import type { DiadocClient } from '../diadoc.client.js';
import type { DiadocEntity, DiadocMessage } from '../diadoc.types.js';
import { EdoLeaseLost } from '../inventory.js';
import type { RowCategory } from './classify.js';
import { boxGuidKey, type ListEntry, type ParsedList } from './csv-list.js';
import { isAccountLevelFailure } from './download.js';
import {
  emptySnapshot,
  isDocumentEntity,
  isSignatureEntity,
  messageInfo,
  resolveCounterparties,
  summarize,
} from './inventory.js';
import type { Direction, InventorySnapshot, SnapshotRow } from './snapshot.js';

export const LIST_RULES_VERSION = 'csv-list-v1';

export type ListInventorySession = {
  account: { id: string; name: string };
  boxId: string;
  client: Pick<DiadocClient, 'getMessage' | 'getOrganization'>;
  /** Продлевает лиз; потерян — бросает EdoLeaseLost. */
  ensureLease: () => Promise<void>;
};

export type ListInventoryOptions = {
  /** Пауза перед каждым запросом к Диадоку. */
  pauseMs?: number;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
};

function errorText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

type Draft = Omit<SnapshotRow, 'row'> & { entry: ListEntry | null };

export async function runListInventory(
  session: ListInventorySession,
  list: ParsedList,
  opts: ListInventoryOptions = {},
): Promise<InventorySnapshot> {
  const now = opts.now ?? (() => new Date());
  const createdAt = now();
  const snap = emptySnapshot(session, { since: createdAt, until: createdAt }, createdAt);
  snap.rulesVersion = LIST_RULES_VERSION;
  snap.notes.push(
    `опись по списку ${list.source}: строк ${list.entries.length}, писем ${list.letters}, sha256 ${list.sha256.slice(0, 12)}`,
    ...list.notes,
  );
  try {
    await collect(session, list, snap, opts);
  } catch (err) {
    if (err instanceof EdoLeaseLost) snap.reasons.push('лиз учётки потерян — опись прервана');
    else if (isAccountLevelFailure(err)) snap.reasons.push(`Диадок отказал на уровне учётки или связи — опись прервана: ${errorText(err)}`);
    else throw err;
  }
  snap.complete = snap.reasons.length === 0;
  snap.finishedAt = now().toISOString();
  return snap;
}

async function collect(
  session: ListInventorySession,
  list: ParsedList,
  snap: InventorySnapshot,
  opts: ListInventoryOptions,
): Promise<void> {
  const { client, boxId } = session;
  const log = opts.log ?? (() => {});
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  if (boxGuidKey(list.boxGuid) !== boxGuidKey(boxId)) {
    snap.reasons.push(`список из другого ящика (${list.boxGuid}), а у учётки «${session.account.name}» ящик ${boxId}`);
    return;
  }
  const call = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (opts.pauseMs) await sleep(opts.pauseMs);
    await session.ensureLease();
    snap.requests += 1;
    return fn();
  };

  const byMessage = new Map<string, ListEntry[]>();
  for (const e of list.entries) {
    const group = byMessage.get(e.messageId) ?? [];
    group.push(e);
    byMessage.set(e.messageId, group);
  }

  const drafts: Draft[] = [];
  let read = 0;
  for (const [messageId, entries] of byMessage) {
    let message: DiadocMessage;
    try {
      message = await call(() => client.getMessage(boxId, messageId));
    } catch (err) {
      // Отказ учётки или связи — не про письмо: опись прерывается целиком.
      if (err instanceof EdoLeaseLost || isAccountLevelFailure(err)) throw err;
      snap.reasons.push(`письмо ${messageId} (строки CSV ${entries.map((e) => e.csvLine).join(', ')}): ${errorText(err)}`);
      continue;
    }
    snap.messages.push(messageInfo(message, 'anchor'));
    const docs = message.Entities.filter(isDocumentEntity);
    const listed = new Set(entries.map((e) => e.entityId.toLowerCase()));
    for (const entry of entries) {
      const doc = docs.find((d) => d.EntityId.toLowerCase() === entry.entityId.toLowerCase());
      if (!doc) {
        snap.reasons.push(`строка CSV ${entry.csvLine}: документа ${entry.entityId} нет в письме ${messageId}`);
        continue;
      }
      drafts.push(draftOf(message, doc, 'letter', entry));
    }
    for (const doc of docs) {
      if (listed.has(doc.EntityId.toLowerCase())) continue;
      if (doc.DocumentInfo?.IsDeleted) {
        snap.skipped.deletedInPackages += 1;
        continue;
      }
      drafts.push(draftOf(message, doc, 'letter_extra', null));
    }
    read += 1;
    if (read % 10 === 0) log(`Прочитано писем ${read} из ${byMessage.size}`);
  }

  const boxes = new Set<string>();
  for (const d of drafts) if (d.counteragentBoxId) boxes.add(d.counteragentBoxId);
  log(`Контрагенты: ящиков ${boxes.size}`);
  await resolveCounterparties(call, client, boxes, snap, boxId);

  // Название и ИНН из CSV — справочные; расхождение с ящиком видно в «Почему».
  const cps = new Map(snap.counterparties.map((c) => [c.boxId, c]));
  let mismatched = 0;
  for (const d of drafts) {
    const cp = d.counteragentBoxId ? cps.get(d.counteragentBoxId) : undefined;
    if (d.entry?.inn && cp?.inn && d.entry.inn !== cp.inn) {
      d.reason += `; в CSV другой контрагент: ${d.entry.orgName ?? '—'} (${d.entry.inn})`;
      mismatched += 1;
    }
  }
  if (mismatched > 0) snap.notes.push(`у ${mismatched} строк ИНН из CSV не совпал с ИНН ящика контрагента — папка по ящику`);

  const dates = drafts.map((d) => d.at).filter((v): v is string => Boolean(v)).sort();
  if (dates.length > 0) {
    snap.since = dates[0]!;
    snap.until = dates[dates.length - 1]!;
  }
  // Номера строк — по времени, затем по идентификаторам, как у описи договоров.
  const ordered = drafts.sort(
    (a, b) =>
      (a.at ?? '').localeCompare(b.at ?? '') ||
      a.messageId.localeCompare(b.messageId) ||
      a.entityId.localeCompare(b.entityId),
  );
  snap.rows = ordered.map(({ entry: _entry, ...d }, i) => ({ row: i + 1, ...d }));
  log(`Писем ${byMessage.size}, документов из списка ${list.entries.length}, прочих документов тех же писем ${drafts.length - drafts.filter((d) => d.entry).length}`);

  function draftOf(message: DiadocMessage, doc: DiadocEntity, category: Extract<RowCategory, 'letter' | 'letter_extra'>, entry: ListEntry | null): Draft {
    const direction: Direction = /outbound/i.test(doc.DocumentInfo?.DocumentDirection ?? '')
      ? 'outbound'
      : message.FromBoxId === boxId
        ? 'outbound'
        : 'inbound';
    const s = summarize(doc.DocumentInfo!, { messageId: message.MessageId, entityId: doc.EntityId }, direction, doc.FileName ?? null);
    const otherSide = message.FromBoxId === boxId ? message.ToBoxId : message.FromBoxId;
    const reason = entry
      ? [
          `из списка (строка CSV ${entry.csvLine})${entry.title ? `: ${entry.title}` : ''}`,
          ...(doc.DocumentInfo?.IsDeleted || entry.deletedMark ? ['в Диадоке помечен удалённым'] : []),
        ].join('; ')
      : 'в одном письме с документом из списка';
    return {
      ...s,
      // Идентификатор письма — в том виде, в каком его отдал Диадок, а не из ссылки.
      messageId: message.MessageId,
      number: s.number ?? entry?.number ?? null,
      date: s.date ?? entry?.date ?? null,
      counteragentBoxId: s.counteragentBoxId ?? otherSide ?? null,
      category,
      nameCategory: null,
      selection: 'auto',
      reason,
      contractRef: null,
      packageVia: category === 'letter_extra' ? 'message' : null,
      needRecipientSignature: typeof doc.NeedRecipientSignature === 'boolean' ? doc.NeedRecipientSignature : null,
      inventorySignatures: message.Entities.filter((x) => isSignatureEntity(x) && x.ParentEntityId === doc.EntityId).length,
      entry,
    };
  }
}
