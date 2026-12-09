/**
 * Индекс строк УПД реестра (`edo_export_document_lines`, миграция 0170) — на
 * настоящем PostgreSQL:
 *   - приём в реестр сразу пишет строки и отметку, повтор не дублирует;
 *   - запись идемпотентна, не разобранный документ не отмечается;
 *   - ленивое заполнение не пишет второй раз и не роняет вызывающего;
 *   - догрузка: пробный подсчёт ничего не пишет, повтор берёт только оставшиеся,
 *     документ сверх пределов или без файла не отмечается (состав неизвестен).
 *
 * Запуск: см. заголовок test/integration/mail-requests.int.test.ts.
 * Без TEST_DATABASE_URL набор пропускается.
 */
import { randomUUID } from 'node:crypto';
import { asc, eq, inArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../../src/db/client.js';
import { edoAccounts, edoExportDocumentLines, edoExportDocuments } from '../../src/db/schema.js';
import { autoExpense } from '../../src/domain/expenses/line-expense.js';
import {
  backfillExportLineIndex,
  indexExportLinesQuietly,
  writeExportLineIndex,
} from '../../src/domain/edo/export-line-index.js';
import { storeExportXml, type ExportRef } from '../../src/domain/edo/export-upd.js';
import { fromParsed, type LinkedEdoItemsResult } from '../../src/domain/edo/linked-edo-items.js';
import { decodeXmlBuffer } from '../../src/domain/edo/upd-xml-decode.js';
import { parseUpdXml } from '../../src/domain/edo/upd.parser.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const SELLER = '7712345678';

/** УПД 22860 в миниатюре: материал, доставка с признаком «товар», услуга. */
function updXml(number: string): Buffer {
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>
<Файл ИдФайл="ON_NSCHFDOPPR_IDX_${number}" ВерсФорм="5.03">
  <Документ КНД="1115131" Функция="СЧФДОП">
    <СвСчФакт НомерДок="${number}" ДатаДок="29.10.2026">
      <СвПрод><ИдСв><СвЮЛУч НаимОрг="ООО «Стройдвор»" ИННЮЛ="${SELLER}" КПП="771201001"/></ИдСв></СвПрод>
    </СвСчФакт>
    <ТаблСчФакт>
      <СведТов НомСтр="1" НаимТов="Гипсокартон Кнауф 12,5х1200х2500мм" НаимЕдИзм="ЛИСТ" КолТов="517"
               ЦенаТов="446.86" СтТовБезНДС="231026.96" НалСт="22%" СтТовУчНал="281852.89">
        <СумНал><СумНал>50825.93</СумНал></СумНал>
        <ДопСведТов ПрТовРаб="1"/>
      </СведТов>
      <СведТов НомСтр="2" НаимТов="Доставка товара до 20 ТН, Бортовая" НаимЕдИзм="ШТ" КолТов="1"
               ЦенаТов="15573.77" СтТовБезНДС="15573.77" НалСт="22%" СтТовУчНал="19000">
        <СумНал><СумНал>3426.23</СумНал></СумНал>
        <ДопСведТов ПрТовРаб="1"/>
      </СведТов>
      <СведТов НомСтр="3" НаимТов="Транспортные услуги" НаимЕдИзм="шт" КолТов="1"
               ЦенаТов="1065.57" СтТовБезНДС="1065.57" НалСт="22%" СтТовУчНал="1300">
        <СумНал><СумНал>234.43</СумНал></СумНал>
        <ДопСведТов ПрТовРаб="3"/>
      </СведТов>
      <ВсегоОпл СтТовБезНДСВсего="247666.30" СтТовУчНалВсего="302152.89"><СумНалВсего><СумНал>54486.59</СумНал></СумНалВсего></ВсегоОпл>
    </ТаблСчФакт>
  </Документ>
</Файл>`,
    'utf8',
  );
}

const parsedOf = (xml: Buffer): LinkedEdoItemsResult =>
  fromParsed(parseUpdXml(decodeXmlBuffer(xml)));

suite('Индекс строк УПД реестра (реальный PostgreSQL)', { timeout: 60_000 }, () => {
  let sql: ReturnType<typeof postgres>;
  let db: Db;
  let accountId: string;
  const createdAccounts: string[] = [];
  const log = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } as never;

  const ref = (entityId: string, number = entityId): ExportRef => ({
    accountId,
    messageId: `msg-${entityId}`,
    entityId,
    documentType: 'UniversalTransferDocument',
    documentFunction: 'СЧФДОП',
    documentNumber: number,
    documentDate: '2026-10-29',
    fileName: `${entityId}.xml`,
    counteragentBoxId: null,
    receivedAt: new Date(),
    providerRevisionId: null,
  });

  /** Строка реестра «выгружено» без индекса — как принятая до миграции 0170. */
  async function storedRow(entityId: string, receivedAt = new Date()): Promise<string> {
    const [row] = await db
      .insert(edoExportDocuments)
      .values({
        edoAccountId: accountId,
        messageId: `msg-${entityId}`,
        entityId,
        documentType: 'UniversalTransferDocument',
        status: 'stored',
        s3Key: `edo-export/test/${entityId}.xml`,
        contentSha256: 'f'.repeat(64),
        sizeBytes: 1000,
        receivedAt,
      })
      .returning({ id: edoExportDocuments.id });
    return row!.id;
  }

  async function indexOf(id: string) {
    const lines = await db
      .select()
      .from(edoExportDocumentLines)
      .where(eq(edoExportDocumentLines.exportDocumentId, id))
      .orderBy(asc(edoExportDocumentLines.position));
    const [doc] = await db
      .select({ linesIndexedAt: edoExportDocuments.linesIndexedAt })
      .from(edoExportDocuments)
      .where(eq(edoExportDocuments.id, id));
    return { lines, indexedAt: doc?.linesIndexedAt ?? null };
  }

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL as string, { max: 2 });
    db = drizzle(sql) as unknown as Db;
  });

  afterAll(async () => {
    if (createdAccounts.length > 0) {
      await db.delete(edoAccounts).where(inArray(edoAccounts.id, createdAccounts));
    }
    await sql.end({ timeout: 5 });
  });

  beforeEach(async () => {
    accountId = randomUUID();
    createdAccounts.push(accountId);
    await db.insert(edoAccounts).values({
      id: accountId,
      name: `ЭДО ${accountId.slice(0, 8)}`,
      credentialsEncrypted: '{}',
      boxId: `box-${accountId.slice(0, 8)}`,
    });
  });

  it('приём в реестр сразу пишет строки XML и отметку; повтор не дублирует', async () => {
    const put = vi.fn(async () => {});
    expect(await storeExportXml({ db, log, put }, ref('ent-1'), updXml('6600181736'), null)).toBe(
      'stored',
    );
    const [row] = await db
      .select({ id: edoExportDocuments.id })
      .from(edoExportDocuments)
      .where(eq(edoExportDocuments.edoAccountId, accountId));
    const first = await indexOf(row!.id);
    expect(first.indexedAt).not.toBeNull();
    expect(
      first.lines.map((l) => [
        l.position,
        l.lineNo,
        l.nameRaw,
        l.unit,
        l.itemKind,
        l.sumExVat,
        l.vatSum,
        l.sum,
      ]),
    ).toEqual([
      [0, 1, 'Гипсокартон Кнауф 12,5х1200х2500мм', 'ЛИСТ', 1, '231026.96', '50825.93', '281852.89'],
      [1, 2, 'Доставка товара до 20 ТН, Бортовая', 'ШТ', 1, '15573.77', '3426.23', '19000'],
      [2, 3, 'Транспортные услуги', 'шт', 3, '1065.57', '234.43', '1300'],
    ]);
    // Индекс хранит факты XML; правило по ним — то же, что по живым строкам.
    expect(first.lines.map((l) => autoExpense({ name: l.nameRaw, itemKind: l.itemKind }))).toEqual([
      null,
      { kind: 'delivery', source: 'rule' },
      { kind: 'delivery', source: 'xml' },
    ]);

    expect(await storeExportXml({ db, log, put }, ref('ent-1'), updXml('6600181736'), null)).toBe(
      'stored',
    );
    const again = await indexOf(row!.id);
    expect(again.lines).toHaveLength(3);
    expect(again.indexedAt).toEqual(first.indexedAt);
  });

  it('не принятая в реестр (не из списка) не индексируется', async () => {
    const put = vi.fn(async () => {});
    const outcome = await storeExportXml(
      { db, log, put },
      ref('ent-2'),
      updXml('2'),
      new Map([['7700000001', 'Другой']]),
    );
    expect(outcome).toBe('not_in_list');
    const rows = await db
      .select({ id: edoExportDocuments.id, linesIndexedAt: edoExportDocuments.linesIndexedAt })
      .from(edoExportDocuments)
      .where(eq(edoExportDocuments.edoAccountId, accountId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.linesIndexedAt).toBeNull();
    expect((await indexOf(rows[0]!.id)).lines).toHaveLength(0);
  });

  it('запись идемпотентна; не разобранный документ не отмечается', async () => {
    const id = await storedRow('ent-3');
    expect(
      await writeExportLineIndex(db, id, {
        state: 'storage_failed',
        totals: null,
        reasons: [],
        items: [],
      }),
    ).toBe(false);
    expect(await indexOf(id)).toEqual({ lines: [], indexedAt: null });

    expect(await writeExportLineIndex(db, id, parsedOf(updXml('3')))).toBe(true);
    expect(await writeExportLineIndex(db, id, parsedOf(updXml('3')))).toBe(false);
    const after = await indexOf(id);
    expect(after.lines).toHaveLength(3);
    expect(after.indexedAt).not.toBeNull();
  });

  it('документ без строк отмечается: «0 строк» ≠ «не индексирован»', async () => {
    const id = await storedRow('ent-4');
    expect(
      await writeExportLineIndex(db, id, { state: 'ready', totals: null, reasons: [], items: [] }),
    ).toBe(true);
    const after = await indexOf(id);
    expect(after.lines).toHaveLength(0);
    expect(after.indexedAt).not.toBeNull();
  });

  it('ленивое заполнение: уже отмеченный не пишется, сбой записи — только в лог', async () => {
    const id = await storedRow('ent-5');
    const warn = vi.fn();
    await indexExportLinesQuietly(db, { id, linesIndexedAt: new Date() }, parsedOf(updXml('5')), {
      warn,
    });
    expect(await indexOf(id)).toEqual({ lines: [], indexedAt: null });

    await indexExportLinesQuietly(db, { id, linesIndexedAt: null }, parsedOf(updXml('5')), {
      warn,
    });
    expect((await indexOf(id)).lines).toHaveLength(3);

    // Документа нет (FK) — запись падает, вызывающий не падает.
    await expect(
      indexExportLinesQuietly(
        db,
        { id: randomUUID(), linesIndexedAt: null },
        parsedOf(updXml('5')),
        { warn },
      ),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('догрузка: подсчёт без записи, запись, повтор берёт только не разобранные; --days', async () => {
    const ok = await storedRow('ent-ok');
    const big = await storedRow('ent-big');
    const lost = await storedRow('ent-lost');
    const old = await storedRow('ent-old', new Date(Date.now() - 200 * 24 * 3600 * 1000));
    const read = vi.fn(async (doc: { id: string }): Promise<LinkedEdoItemsResult> => {
      if (doc.id === big) return { state: 'too_large', totals: null, reasons: [], items: [] };
      if (doc.id === lost) return { state: 'storage_failed', totals: null, reasons: [], items: [] };
      return parsedOf(updXml(doc.id.slice(0, 8)));
    });
    const base = { db, log, read, accountId, days: 90, pauseMs: 0 };

    const dry = await backfillExportLineIndex({ ...base, apply: false });
    expect(dry).toMatchObject({
      scanned: 3,
      indexed: 1,
      lines: 3,
      skipped: { too_large: 1, storage_failed: 1 },
    });
    expect(dry.failures.map((f) => f.id)).toEqual([lost]);
    expect((await indexOf(ok)).indexedAt).toBeNull();

    const applied = await backfillExportLineIndex({ ...base, apply: true });
    expect(applied).toMatchObject({ scanned: 3, indexed: 1, lines: 3, alreadyIndexed: 0 });
    expect((await indexOf(ok)).lines).toHaveLength(3);
    expect((await indexOf(big)).indexedAt).toBeNull();
    expect((await indexOf(lost)).indexedAt).toBeNull();
    expect((await indexOf(old)).indexedAt).toBeNull();

    const rerun = await backfillExportLineIndex({ ...base, apply: true });
    expect(rerun).toMatchObject({ scanned: 2, indexed: 0 });

    const all = await backfillExportLineIndex({ ...base, days: undefined, apply: true });
    expect(all).toMatchObject({ scanned: 3, indexed: 1 });
    expect((await indexOf(old)).lines).toHaveLength(3);
  });

  it('догрузка: --limit и остановка сигналом', async () => {
    for (const e of ['a', 'b', 'c']) await storedRow(`ent-l-${e}`);
    const read = vi.fn(async (): Promise<LinkedEdoItemsResult> => parsedOf(updXml('L')));
    const limited = await backfillExportLineIndex({
      db,
      log,
      read,
      accountId,
      apply: true,
      limit: 2,
      pauseMs: 0,
    });
    expect(limited).toMatchObject({ scanned: 2, indexed: 2 });

    const controller = new AbortController();
    controller.abort();
    const stopped = await backfillExportLineIndex({
      db,
      log,
      read,
      accountId,
      apply: true,
      pauseMs: 0,
      signal: controller.signal,
    });
    expect(stopped).toMatchObject({ scanned: 0, stopped: true });
  });
});
