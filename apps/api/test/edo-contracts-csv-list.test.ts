/**
 * Опись по списку CSV из веба Диадока и выгрузка по ней на фейковом Диадоке.
 *
 * Закреплено: список определяет документы только ссылкой; битый список (строка
 * без ссылки, разные ящики) — отказ целиком; опись неполная, если список из
 * чужого ящика, письмо не прочитано или документа нет в письме; прочие
 * документы тех же писем берутся, удалённые — нет; дальше обычная выгрузка.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DiadocPrintFormResult } from '../src/domain/edo/diadoc.client.js';
import type { DiadocDocumentInfo, DiadocEntity, DiadocMessage } from '../src/domain/edo/diadoc.types.js';
import { DiadocGone, DiadocSubscriptionExpired } from '../src/domain/edo/diadoc.http.js';
import { EdoLeaseLost } from '../src/domain/edo/inventory.js';
import { dateToTicks } from '../src/domain/edo/list-windows.js';
import { ListCsvInvalid, parseDiadocListCsv, type ParsedList } from '../src/domain/edo/contracts/csv-list.js';
import { collectDownloadState, runContractDownload } from '../src/domain/edo/contracts/download.js';
import { writeContractsXlsx } from '../src/domain/edo/contracts/inventory-xlsx.js';
import { runListInventory } from '../src/domain/edo/contracts/list-inventory.js';
import type { InventorySnapshot } from '../src/domain/edo/contracts/snapshot.js';

const BOX_GUID = '51bfc39e-e90f-4b89-b590-f3c3bc5f53d0';
const BOX = '51bfc39ee90f4b89b590f3c3bc5f53d0@diadoc.ru';
const g = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const M1 = g(1);
const M2 = g(2);
const M3 = g(3);
const D1 = g(11);
const D2 = g(12);
const D3 = g(13);
const D4 = g(14);
const D5 = g(15);

const link = (messageId: string, entityId: string, box = BOX_GUID) =>
  `https://diadoc.kontur.ru/${box}/Document/Show?letterId=${messageId}&documentId=${entityId}`;

const HEADER = 'ИНН;КПП;Название организации;Имя файла;Номер документа;Дата документа;Статус документа;Комментарий;Ссылка;Удален';
const row = (inn: string, org: string, title: string, messageId: string, entityId: string, extra: { comment?: string; box?: string } = {}) =>
  [inn, '770001001', org, title, '1', '11.07.2025', 'Документооборот завершен', extra.comment ?? '', link(messageId, entityId, extra.box), ''].join(';');

/** Как сохраняет Excel: cp1251. Кириллица А–я → 0xC0–0xFF, Ё/ё, №. */
function cp1251(text: string): Buffer {
  const bytes: number[] = [];
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (c < 0x80) bytes.push(c);
    else if (c >= 0x410 && c <= 0x44f) bytes.push(c - 0x410 + 0xc0);
    else if (c === 0x401) bytes.push(0xa8);
    else if (c === 0x451) bytes.push(0xb8);
    else if (c === 0x2116) bytes.push(0xb9);
    else throw new Error(`нет в cp1251: ${ch}`);
  }
  return Buffer.from(bytes);
}

/** Список: письмо M1 (документ D1), M2 (D4), M3 (D5); у D5 в CSV чужой ИНН. */
function listCsv(): string {
  return [
    HEADER,
    row('7700000001', '"ООО ""Альфа"""', 'Письмо №1 от 11.07.25', M1, D1),
    row('7700000002', 'ООО Бета', 'Письмо №2 от 12.07.25', M2, D4),
    row('7700000009', 'ООО Другое', 'Письмо №3 от 13.07.25', M3, D5),
  ].join('\r\n');
}

const ticks = (day: string) => dateToTicks(new Date(`${day}T09:00:00Z`)).toString();
const att = (id: string, fileName: string, info: Partial<DiadocDocumentInfo> = {}, extra: Partial<DiadocEntity> = {}): DiadocEntity =>
  ({
    EntityId: id,
    EntityType: 'Attachment',
    FileName: fileName,
    DocumentInfo: { TypeNamedId: 'Nonformalized', DeliveryTimestampTicks: ticks('2025-07-11'), ...info },
    ...extra,
  }) as DiadocEntity;
const sig = (id: string, parent: string, signer: string): DiadocEntity =>
  ({ EntityId: id, EntityType: 'Signature', ParentEntityId: parent, SignerBoxId: signer }) as DiadocEntity;

function messages(): Record<string, DiadocMessage> {
  return {
    [M1]: {
      MessageId: M1,
      FromBoxId: 'box-a',
      FromTitle: 'ООО Альфа',
      ToBoxId: BOX,
      Entities: [
        att(D1, 'Исх 1.pdf', { CounteragentBoxId: 'box-a' }, { NeedRecipientSignature: false }),
        sig('s1', D1, 'box-a'),
        att(D2, 'Приложение.pdf', { CounteragentBoxId: 'box-a' }),
        sig('s2', D2, 'box-a'),
        att(D3, 'Удалённое.pdf', { CounteragentBoxId: 'box-a', IsDeleted: true }),
      ],
    } as DiadocMessage,
    [M2]: {
      MessageId: M2,
      FromBoxId: BOX,
      ToBoxId: 'box-b',
      ToTitle: 'ООО Бета',
      Entities: [
        att(D4, 'Письмо 2.docx', { DocumentDirection: 'Outbound', SendTimestampTicks: ticks('2025-07-12'), DeliveryTimestampTicks: undefined }),
        sig('s3', D4, BOX),
      ],
    } as DiadocMessage,
    [M3]: {
      MessageId: M3,
      FromBoxId: 'box-c',
      ToBoxId: BOX,
      Entities: [att(D5, 'Письмо 3.pdf', { CounteragentBoxId: 'box-c', DeliveryTimestampTicks: ticks('2025-07-13') })],
    } as DiadocMessage,
  };
}

type Hooks = { messageError?: (id: string) => Error | null; leaseLostAfter?: number; dropEntity?: string };

function fakeBox(hooks: Hooks = {}) {
  const msgs = messages();
  if (hooks.dropEntity) for (const m of Object.values(msgs)) m.Entities = m.Entities.filter((e) => e.EntityId !== hooks.dropEntity);
  const calls = { getMessage: 0, getOrganization: 0 };
  const client = {
    getMessage: async (_box: string, messageId: string): Promise<DiadocMessage> => {
      calls.getMessage += 1;
      const err = hooks.messageError?.(messageId);
      if (err) throw err;
      const m = msgs[messageId];
      if (!m) throw new DiadocGone(404);
      return structuredClone(m);
    },
    getOrganization: async (boxId: string) => {
      calls.getOrganization += 1;
      const orgs: Record<string, { inn: string; kpp: string; name: string }> = {
        'box-a': { inn: '7700000001', kpp: '770001001', name: 'ООО Альфа' },
        'box-b': { inn: '7700000002', kpp: '770001001', name: 'ООО Бета' },
        'box-c': { inn: '7700000003', kpp: '770001001', name: 'ООО Гамма' },
      };
      return orgs[boxId] ?? null;
    },
    getEntityContent: async (_box: string, _m: string, entityId: string) =>
      Buffer.from(entityId.startsWith('s') ? `SIG ${entityId}` : `%PDF-1.4 ${entityId}`),
    generatePrintForm: async (_box: string, _m: string, entityId: string): Promise<DiadocPrintFormResult> =>
      entityId === D4
        ? { state: 'unavailable', status: 409, text: 'нельзя для docx' }
        : { state: 'ready', pdf: Buffer.from(`%PDF-1.4 print ${entityId}`) },
  };
  let leaseCalls = 0;
  const session = {
    account: { id: 'acc', name: 'Диадок_СУ10' },
    boxId: BOX,
    client,
    ensureLease: async () => {
      leaseCalls += 1;
      if (hooks.leaseLostAfter !== undefined && leaseCalls > hooks.leaseLostAfter) throw new EdoLeaseLost();
    },
  };
  return { session, calls };
}

const parse = (text: string) => parseDiadocListCsv(cp1251(text), 'letters.csv');
const byEntity = (snap: InventorySnapshot, entityId: string) => snap.rows.find((r) => r.entityId === entityId);

async function inventory(hooks: Hooks = {}, list: ParsedList = parse(listCsv())) {
  const box = fakeBox(hooks);
  const snap = await runListInventory(box.session, list, { sleep: async () => {} });
  return { box, snap };
}

let outDir: string;
beforeEach(async () => {
  outDir = await mkdtemp(path.join(os.tmpdir(), 'edo-letters-'));
});
afterEach(async () => {
  await rm(outDir, { recursive: true, force: true });
});

describe('разбор списка CSV', () => {
  it('cp1251 из Excel: кавычки, CRLF, испорченный ИНН — замечание, а не отказ', () => {
    const text = listCsv().replace('7700000002', '7,45E+11');
    const list = parse(text);
    expect(list).toMatchObject({ boxGuid: BOX_GUID, letters: 3 });
    expect(list.entries).toHaveLength(3);
    expect(list.entries[0]).toMatchObject({
      csvLine: 2,
      messageId: M1,
      entityId: D1,
      title: 'Письмо №1 от 11.07.25',
      orgName: 'ООО "Альфа"',
      inn: '7700000001',
    });
    expect(list.entries[1]!.inn).toBeNull();
    expect(list.notes).toEqual([expect.stringContaining('строка 3: ИНН «7,45E+11» испорчен')]);
    expect(list.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('UTF-8 с BOM, перевод строки и «;» в кавычках, параметры ссылки в другом порядке', () => {
    const swapped = `https://diadoc.kontur.ru/${BOX_GUID}/Document/Show?documentId=${D4}&letterId=${M2}`;
    const text = [
      HEADER,
      row('7700000001', 'ООО Альфа', 'Письмо 1', M1, D1, { comment: '"две\r\nстроки; с разделителем"' }),
      row('7700000002', 'ООО Бета', 'Письмо 2', M2, D4).replace(link(M2, D4), swapped),
    ].join('\r\n');
    const list = parseDiadocListCsv(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf-8')]), 'x.csv');
    expect(list.entries.map((e) => [e.csvLine, e.messageId, e.entityId])).toEqual([
      [2, M1, D1],
      [4, M2, D4],
    ]);
  });

  it('повтор документа — одна строка и замечание', () => {
    const text = [HEADER, row('7700000001', 'А', 'Письмо 1', M1, D1), row('7700000001', 'А', 'Письмо 1', M1, D1)].join('\r\n');
    const list = parse(text);
    expect(list.entries).toHaveLength(1);
    expect(list.notes).toEqual(['строка 3 повторяет строку 2 — документ берётся один раз']);
  });

  it('строка без ссылки, разные ящики, нет колонки «Ссылка» — отказ целиком', () => {
    const noLink = [HEADER, row('7700000001', 'А', 'Письмо 1', M1, D1), 'ИНН;;;Письмо;;;;;https://example.com/x;'].join('\r\n');
    expect(() => parse(noLink)).toThrow(ListCsvInvalid);
    expect(() => parse(noLink)).toThrow('строка 3: нет ссылки');
    const twoBoxes = [HEADER, row('1', 'А', 'П', M1, D1), row('1', 'Б', 'П', M2, D4, { box: g(99) })].join('\r\n');
    expect(() => parse(twoBoxes)).toThrow('разные ящики');
    expect(() => parse('ИНН;Имя файла\r\n7700000001;Письмо')).toThrow('нет колонки «Ссылка»');
  });
});

describe('опись по списку', () => {
  it('полная: письма из списка, прочие документы тех же писем, удалённое не берётся, ИНН сверен', async () => {
    const { box, snap } = await inventory();
    expect(snap.complete).toBe(true);
    expect(snap.reasons).toEqual([]);
    expect(snap.rulesVersion).toBe('csv-list-v1');
    expect(snap.rows.map((r) => [r.entityId, r.category])).toEqual([
      [D1, 'letter'],
      [D2, 'letter_extra'],
      [D4, 'letter'],
      [D5, 'letter'],
    ]);
    expect(snap.rows.every((r) => r.selection === 'auto')).toBe(true);
    expect(snap.skipped.deletedInPackages).toBe(1);
    expect(byEntity(snap, D3)).toBeUndefined();

    expect(byEntity(snap, D1)).toMatchObject({
      direction: 'inbound',
      fileName: 'Исх 1.pdf',
      counteragentBoxId: 'box-a',
      reason: 'из списка (строка CSV 2): Письмо №1 от 11.07.25',
      inventorySignatures: 1,
      needRecipientSignature: false,
      number: '1',
      date: '11.07.2025',
    });
    expect(byEntity(snap, D2)).toMatchObject({ packageVia: 'message', reason: 'в одном письме с документом из списка' });
    // Исходящее: контрагент — получатель сообщения.
    expect(byEntity(snap, D4)).toMatchObject({ direction: 'outbound', counteragentBoxId: 'box-b' });
    expect(byEntity(snap, D5)!.reason).toContain('в CSV другой контрагент: ООО Другое (7700000009)');
    expect(snap.notes).toEqual([
      expect.stringMatching(/^опись по списку letters\.csv: строк 3, писем 3, sha256 [0-9a-f]{12}$/),
      'у 1 строк ИНН из CSV не совпал с ИНН ящика контрагента — папка по ящику',
    ]);
    expect(snap.counterparties.map((c) => [c.boxId, c.inn])).toEqual([
      ['box-a', '7700000001'],
      ['box-b', '7700000002'],
      ['box-c', '7700000003'],
    ]);
    expect(box.calls).toEqual({ getMessage: 3, getOrganization: 3 });
    expect(snap.requests).toBe(6);
  });

  it('список из другого ящика — опись неполная, Диадок не трогается', async () => {
    const other = listCsv().replaceAll(BOX_GUID, g(77));
    const { box, snap } = await inventory({}, parse(other));
    expect(snap.complete).toBe(false);
    expect(snap.reasons[0]).toContain('список из другого ящика');
    expect(box.calls.getMessage).toBe(0);
  });

  it('документа из списка нет в письме — опись неполная', async () => {
    const { snap } = await inventory({ dropEntity: D4 });
    expect(snap.complete).toBe(false);
    expect(snap.reasons).toEqual([`строка CSV 3: документа ${D4} нет в письме ${M2}`]);
  });

  it('письмо не прочитано (404) — опись неполная, остальные письма прочитаны', async () => {
    const { box, snap } = await inventory({ messageError: (id) => (id === M2 ? new DiadocGone(404) : null) });
    expect(snap.complete).toBe(false);
    expect(snap.reasons).toEqual([expect.stringContaining(`письмо ${M2} (строки CSV 3)`)]);
    expect(box.calls.getMessage).toBe(3);
  });

  it('отказ уровня учётки (402) прерывает опись', async () => {
    const { box, snap } = await inventory({ messageError: (id) => (id === M2 ? new DiadocSubscriptionExpired() : null) });
    expect(snap.complete).toBe(false);
    expect(snap.reasons).toEqual([expect.stringContaining('Диадок отказал на уровне учётки или связи')]);
    expect(box.calls.getMessage).toBe(2);
  });

  it('потеря лиза — опись неполная', async () => {
    const { snap } = await inventory({ leaseLostAfter: 1 });
    expect(snap.complete).toBe(false);
    expect(snap.reasons).toEqual(['лиз учётки потерян — опись прервана']);
  });

  it('пауза перед каждым запросом к Диадоку', async () => {
    const box = fakeBox();
    const slept: number[] = [];
    const snap = await runListInventory(box.session, parse(listCsv()), { pauseMs: 150, sleep: async (ms) => void slept.push(ms) });
    expect(slept).toEqual(Array(snap.requests).fill(150));
  });
});

describe('выгрузка по описи из списка', () => {
  it('всё скачано: папки «письмо» и «вложение письма», подписи, PDF и 409; опись в Excel', async () => {
    const { box, snap } = await inventory();
    const run = await runContractDownload(box.session, snap, {
      outDir,
      include: [],
      addRows: [],
      maxFileBytes: 1024 * 1024,
      sleep: async () => {},
    });
    expect(run).toMatchObject({ selected: 4, processed: 4, stoppedBy: null, errors: 0 });
    const state = await collectDownloadState(outDir, snap, { checkHashes: true });
    expect(state.complete).toBe(true);

    const d1 = state.rows.get(byEntity(snap, D1)!.row)!;
    expect(d1.dir).toBe('files/ООО Альфа (7700000001)/2025-07-11 письмо Исх 1');
    const dir = path.join(outDir, d1.dir!);
    expect(await readFile(path.join(dir, 'Исх 1.pdf'), 'utf-8')).toBe(`%PDF-1.4 ${D1}`);
    expect(await readFile(path.join(dir, 'Исх 1 — подпись отправителя s1.sig'), 'utf-8')).toBe('SIG s1');
    expect(await readFile(path.join(dir, 'печатная форма.pdf'), 'utf-8')).toBe(`%PDF-1.4 print ${D1}`);
    expect(state.rows.get(byEntity(snap, D2)!.row)!.dir).toBe('files/ООО Альфа (7700000001)/2025-07-11 вложение письма Приложение');
    expect(state.rows.get(byEntity(snap, D4)!.row)).toMatchObject({
      dir: 'files/ООО Бета (7700000002)/2025-07-12 письмо Письмо 2',
      printForm: 'недоступна',
      complete: true,
    });

    const xlsx = path.join(outDir, 'опись.xlsx');
    await writeContractsXlsx(xlsx, snap, state);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(xlsx);
    expect(wb.getWorksheet('Берём')!.rowCount).toBe(1 + 4);
    const summary: string[] = [];
    wb.getWorksheet('Сводка')!.eachRow((r) => summary.push(`${r.getCell(1).text}=${r.getCell(2).text}`));
    expect(summary).toContain('Берём: письмо=3');
    expect(summary).toContain('Берём: вложение письма=1');
  });
});
