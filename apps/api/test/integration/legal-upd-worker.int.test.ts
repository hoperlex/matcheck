/**
 * Воркер и УПД, загруженная диспетчером вместо ЭДО (0165), — на настоящем
 * PostgreSQL.
 *
 * Ручная УПД почти всегда повторяет скан той же УПД, уже лежащий в
 * «Документах». Обычный документ с теми же поставщиком, номером и датой воркер
 * помечает копией (needs_resolution / duplicate_upd); ручную УПД — нет: она не
 * новая загрузка, а юридическая УПД приёмки. После разбора карточка приёмки
 * получает delivery_updated — иначе «Распознаём УПД…» не сменилось бы строками.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/matcheck_test
 */
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EnvModule from '../../src/lib/env.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const sql = TEST_DATABASE_URL ? postgres(TEST_DATABASE_URL, { max: 4 }) : null;

vi.mock('../../src/lib/env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof EnvModule>();
  return {
    ...actual,
    loadEnv: () => ({ ...actual.loadEnv(), SUPPLIER_INN_CHECK: 'off', PARTY_RESOLUTION_V1: 'off' }),
  };
});
const publishSseEvent = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('../../src/domain/sse/redis-bridge.js', () => ({ publishSseEvent }));
vi.mock('../../src/instrument.js', () => ({}));
vi.mock('bullmq', () => ({
  Queue: class {
    async add() {
      return { id: 'job-1' };
    }
    async close() {}
  },
  Worker: class {
    on() {}
    async close() {}
  },
}));
vi.mock('../../src/db/client.js', () => ({ db: sql ? drizzle(sql) : {} }));
vi.mock('../../src/domain/storage/s3.signer.js', () => ({
  getObject: vi.fn().mockResolvedValue(Buffer.from('%PDF-1.4\n%%EOF\n')),
  deleteObject: vi.fn().mockResolvedValue(undefined),
  presign: vi.fn().mockResolvedValue('https://s3.example/signed'),
}));
const parseUpdPdf = vi.fn();
vi.mock('../../src/domain/edo/upd-pdf.parser.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../src/domain/edo/upd-pdf.parser.js');
  return { ...actual, parseUpdPdf: (...args: unknown[]) => parseUpdPdf(...args) };
});

const { handleJob } = await import('../../src/worker.js');

suite('воркер: УПД вручную вместо ЭДО не помечается копией (реальный PostgreSQL)', () => {
  const db = sql!;
  const run = String(Date.now()).slice(-6);
  const siteId = randomUUID();
  const deliveryId = randomUUID();
  const supplierName = `ООО «Ручная ${run}»`;
  let supplierId = '';

  beforeAll(async () => {
    await db`INSERT INTO sites (id, code, name) VALUES (${siteId}, ${`LW${run.slice(-4)}`}, 'Ручная УПД, воркер')`;
    const [status] = await db<{ id: string }[]>`
      SELECT id FROM statuses WHERE entity_type = 'delivery' AND code = 'not_filled' LIMIT 1`;
    await db`INSERT INTO deliveries (id, site_id, status_id, version) VALUES (${deliveryId}, ${siteId}, ${status!.id}, 1)`;
    // Поставщик справочника — опора проверки дублей (поставщик, номер, дата).
    const [s] = await db<{ id: string }[]>`
      INSERT INTO suppliers (inn, name) VALUES ('7716965027', ${supplierName}) RETURNING id`;
    supplierId = s!.id;
  });

  afterAll(async () => {
    if (!db) return;
    await db`DELETE FROM delivery_edo_matches WHERE delivery_id = ${deliveryId}`;
    await db`DELETE FROM source_document_items WHERE source_document_id IN (
      SELECT id FROM source_documents WHERE site_id = ${siteId})`;
    await db`DELETE FROM source_documents WHERE site_id = ${siteId}`;
    await db`DELETE FROM deliveries WHERE id = ${deliveryId}`;
    await db`DELETE FROM suppliers WHERE id = ${supplierId}`;
    await db`DELETE FROM sites WHERE id = ${siteId}`;
    await db.end({ timeout: 5 });
  });

  beforeEach(() => {
    parseUpdPdf.mockReset();
    publishSseEvent.mockClear();
    parseUpdPdf.mockResolvedValue({
      parsed: {
        docNumber: `153-${run}`,
        docDate: '2031-12-02',
        totalSum: 1200,
        vatSum: 200,
        itemsCount: 1,
        supplier: { inn: '7716965027', kpp: null, name: supplierName },
        recipient: { inn: '7736255508', kpp: '774550001', name: 'ООО «СУ-10»' },
        consignee: null,
        items: [{ nameRaw: 'Газобетон', qty: 10, unit: 'м3', price: 100, sum: 1200, vatRate: 20, vatSum: 200 }],
        confidence: 0.95,
      },
      textLength: 5000,
      llmProviderId: null,
    });
  });

  async function recognize(legal: boolean): Promise<{ status: string; parse_error_code: string | null }> {
    const docId = randomUUID();
    await db`INSERT INTO source_documents (id, kind, direction, status, origin, site_id, legal_upload_delivery_id)
             VALUES (${docId}, 'upd', 'inbound', 'queued', 'manual_pdf', ${siteId}, ${legal ? deliveryId : null})`;
    if (legal) {
      await db`INSERT INTO delivery_edo_matches (delivery_id, source_document_id) VALUES (${deliveryId}, ${docId})`;
    }
    await handleJob({ id: `j-${docId}`, data: { sourceDocumentId: docId, s3Key: `test/${docId}/source.pdf` } } as never);
    const [row] = await db<{ status: string; parse_error_code: string | null }[]>`
      SELECT status, parse_error_code FROM source_documents WHERE id = ${docId}`;
    return row!;
  }

  it('скан той же УПД уже есть: обычная повторная загрузка — копия, ручная УПД — нет', async () => {
    const scan = await recognize(false);
    expect(scan.parse_error_code).toBeNull();

    const again = await recognize(false);
    expect(again.parse_error_code).toBe('duplicate_upd');

    const legal = await recognize(true);
    expect(legal.parse_error_code).toBeNull();
    expect(legal.status).toBe('parsed');
  });

  it('после разбора ручной УПД карточка приёмки получает delivery_updated', async () => {
    await recognize(true);
    expect(publishSseEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'delivery_updated', entityId: deliveryId, siteId }),
    );
  });
});
