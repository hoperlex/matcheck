/**
 * Автокатегоризация УПД, этап Э1 (часть 2): чтение строк документа, исполнитель, такт и цикл
 * воркера, обход подписей строк ручных УПД, SSE, освобождение аренд — на настоящем PostgreSQL.
 *
 * Обещания, которые проверяются базой, а не чтением кода:
 *   - функция выключена — такт не ставит и не берёт документы, таблицы пусты, модель не вызвана;
 *   - включена — новый привязанный документ проходит `pending → done`, строки-услуги получают
 *     `service` без модели, остальные уходят в модель по одному разу, SSE — всем приёмкам;
 *   - документы, полученные за паузу, обрабатываются после включения; старый документ,
 *     привязанный после включения, не обрабатывается;
 *   - сбой вызова — повторы по расписанию, пятая неудача — `failed`, строки без итога `failed`;
 *   - ручная УПД, которая ещё распознаётся, откладывается без счёта попытки;
 *   - правка строк ручной УПД: обход подписей возвращает документ, в модель идут только новые
 *     ключи; закрытая без строк (не распознана) — когда строки появятся; архивная с позициями —
 *     не возвращается;
 *   - отвязка и повторная привязка результатов не трогают, модель не вызывается;
 *   - мёртвая аренда перехватывается, запись по старому токену отклоняется; остановка воркера
 *     возвращает документы без счёта попытки;
 *   - сквозной проход через настоящий `runSorting` (подставной Decisions) сохраняет вывод
 *     сортировщика.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<своя база>
 * Без переменной набор пропускается. Живых вызовов нет: сортировщик — поддельный (или
 * настоящий поверх подставного `fetch`), хранилище S3 — в памяти, SSE — подмена.
 */
import { vi, afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// Настройки (domain/settings/app-settings.ts) читают модульный db, он создаётся на импорте —
// до любого beforeAll, поэтому подменяем DATABASE_URL заранее (как в app-settings.int.test.ts).
vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
});

/** Файлы «хранилища» по ключу; нет ключа — чтение падает, как 404 у S3. */
const s3 = vi.hoisted(() => ({ files: new Map<string, Buffer>() }));
const creds = vi.hoisted(() => ({ ok: true }));

vi.mock('../../src/domain/storage/s3.signer.js', () => ({
  getObject: vi.fn(async (key: string) => {
    const file = s3.files.get(key);
    if (!file) throw new Error(`S3 GET ${key} failed: HTTP 404`);
    return file;
  }),
  deleteObject: vi.fn(),
  presign: vi.fn().mockResolvedValue('https://s3.example/signed'),
}));
vi.mock('../../src/domain/sse/redis-bridge.js', () => ({
  publishSseEvent: vi.fn(async () => undefined),
}));
vi.mock('../../src/domain/sorting/credentials.js', () => ({
  loadOpenRouterEndpoint: vi.fn(async () => {
    if (!creds.ok) throw new Error('Нет ключа OpenRouter');
    return { apiBaseUrl: 'https://openrouter.test/api/v1', apiKey: 'sk-or-test-RUNNER-SECRET-42' };
  }),
}));

import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { sql as drSql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { FastifyBaseLogger } from 'fastify';
import { pino } from 'pino';
import postgres from 'postgres';
import {
  CLASSIFICATION_NONE_KEY,
  type Classification,
  type ClassificationItem,
} from '@matcheck/contracts';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import { publishSseEvent } from '../../src/domain/sse/redis-bridge.js';
import {
  AUTO_UPD_ENABLED_KEY,
  AUTO_UPD_SINCE_KEY,
} from '../../src/domain/settings/app-settings.js';
import { UPD_PDF_MAX_XML_BYTES } from '../../src/domain/edo/upd-review-pdf.js';
import { readDocumentLines } from '../../src/domain/upd-categorization/lines.js';
import { currentLinesSignatureSql } from '../../src/domain/upd-categorization/signature.js';
import {
  processClaimed,
  releaseHeldLeases,
  requeueChangedSourceDocs,
  runSignatureSweep,
  runCategorizationTick,
  singleFlight,
  startCategorizationLoop,
  type ClassifyFn,
} from '../../src/domain/upd-categorization/runner.js';
import { categorizationRowKey } from '../../src/domain/upd-categorization/row-key.js';
import {
  claimNext,
  closeExpiredLeases,
  commitRun,
  enrollNewDocuments,
  MAX_ATTEMPTS,
  type LineResult,
} from '../../src/domain/upd-categorization/store.js';
import { forbidLiveFetch } from '../helpers/sorting-fakes.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const RUN = String(Date.now()).slice(-8);
/** Далёкое будущее: чужие документы тестовой базы в набор не попадают. */
const SINCE = '2090-06-01T00:00:00.000Z';
const BEFORE_SINCE = '2090-05-01T00:00:00.000Z';
const AFTER_SINCE = '2090-07-01T00:00:00.000Z';

const SORTING_KEYS = [
  'sorting.enabled',
  'sorting.decision_model',
  'sorting.category_floor',
  'sorting.category_threshold',
  'sorting.subcategory_floor',
  'sorting.subcategory_threshold',
  'sorting.concurrency',
];

const silentLog = pino({ level: 'silent' }) as unknown as FastifyBaseLogger;

/** Строка товара УПД; `kind` — ПрТовРаб (1 — имущество, 2 — работа, 3 — услуга). */
const xmlRow = (n: number, name: string, unit = 'шт', kind = 1) =>
  `      <СведТов НомСтр="${n}" НаимТов="${name}" НаимЕдИзм="${unit}" КолТов="1" ЦенаТов="100"
               СтТовБезНДС="100" НалСт="22%" СтТовУчНал="122">
        <СумНал><СумНал>22</СумНал></СумНал>
        <ДопСведТов ПрТовРаб="${kind}"/>
      </СведТов>`;

function utd(rows: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Файл ИдФайл="ON_NSCHFDOPPR_${RUN}" ВерсФорм="5.03">
  <Документ КНД="1115131" Функция="СЧФДОП">
    <СвСчФакт НомерДок="Р-${RUN}" ДатаДок="23.10.2031">
      <СвПрод><ИдСв><СвЮЛУч НаимОрг="ООО «Поставщик»" ИННЮЛ="7701677700" КПП="770101001"/></ИдСв></СвПрод>
    </СвСчФакт>
    <ТаблСчФакт>
${rows}
      <ВсегоОпл СтТовБезНДСВсего="100" СтТовУчНалВсего="122"><СумНалВсего><СумНал>22</СумНал></СумНалВсего></ВсегоОпл>
    </ТаблСчФакт>
  </Документ>
</Файл>`;
}

/** Три строки: материал, услуга (ПрТовРаб 3) и ещё один материал. */
const MIXED_XML = utd(
  [
    xmlRow(1, 'Бетон товарный В25', 'м3'),
    xmlRow(2, 'Доставка', 'усл', 3),
    xmlRow(3, 'Арматура А500С d12', 'т'),
  ].join('\n'),
);

type Call = { rows: { rowKey: string; name: string; unit: string | null }[]; source: string };

suite('автокатегоризация УПД: исполнитель и цикл воркера (PostgreSQL)', { timeout: 60_000 }, () => {
  let sql: ReturnType<typeof postgres>;
  let db: Db;

  const siteId = randomUUID();
  const userId = randomUUID();
  const accountId = randomUUID();
  let statusId = '';
  let savedSettings: { key: string; value: unknown }[] = [];

  // ── поддельный сортировщик ────────────────────────────────────────────────

  let calls: Call[] = [];
  /** Что отвечает поддельный сортировщик по строке: итог, сбой или не определена. */
  let behave: (row: { rowKey: string; name: string }) => 'ok' | 'error' | 'none' = () => 'ok';
  /** Если задано — вызов ждёт этого обещания (держит аренду документа). */
  let gate: Promise<void> | null = null;
  let entered: (() => void) | null = null;

  function fakeClassification(
    rows: readonly { rowKey: string; name: string; unit: string | null }[],
  ): Classification {
    const items: ClassificationItem[] = rows.map((r, i) => {
      const how = behave(r);
      const base = { rowKey: r.rowKey, n: i + 1, text: r.name, unit: r.unit };
      if (how === 'error') {
        return {
          ...base,
          status: 'error',
          reason: 'call_failed',
          group: null,
          subgroup: null,
          category: {
            status: 'error',
            choice: null,
            confidence: null,
            candidate: null,
            alternatives: [],
            noneConfidence: null,
            reason: 'call_failed',
          },
          subcategory: null,
          subcategorySkipped: 'category_not_assigned',
        };
      }
      if (how === 'none') {
        return {
          ...base,
          status: 'unclassified',
          reason: 'none',
          group: null,
          subgroup: null,
          category: {
            status: 'unclassified',
            choice: null,
            confidence: null,
            candidate: null,
            alternatives: [],
            noneConfidence: 0.7,
            reason: 'none',
          },
          subcategory: null,
          subcategorySkipped: 'category_not_assigned',
        };
      }
      const step = (code: string, confidence: number) => ({
        status: 'classified' as const,
        choice: { code, name: code.toUpperCase() },
        confidence,
        candidate: null,
        alternatives: [{ code: `${code}_alt`, confidence: 0.05 }],
        noneConfidence: 0.01,
        reason: null,
      });
      return {
        ...base,
        status: 'classified',
        reason: null,
        group: { code: 'cat_a', name: 'CAT_A' },
        subgroup: { code: 'sub_a', name: 'SUB_A' },
        category: step('cat_a', 0.9),
        subcategory: step('sub_a', 0.8),
        subcategorySkipped: null,
      };
    });
    const errors = items.filter((i) => i.status === 'error').length;
    const unclassified = items.filter((i) => i.status === 'unclassified').length;
    return {
      status: errors === 0 ? 'ok' : errors === items.length ? 'error' : 'partial',
      classifier: {
        service: 'openrouter_decisions',
        decisionModel: 'fake/decider-1',
        directoryVersion: 'sha256:fake-dir',
        categories: 31,
        subcategories: 80,
        thresholds: {
          category: { floor: 0.02, lowConfidence: 0.6 },
          subcategory: { floor: 0.02, lowConfidence: 0.6 },
        },
      },
      summary: {
        total: items.length,
        classified: items.length - errors - unclassified,
        lowConfidence: 0,
        unclassified,
        errors,
      },
      items,
      usage: {
        calls: 2,
        inputTokens: 100,
        costUsd: 0.000002,
        callsByPass: { category: 1, subcategory: 1 },
      },
      durationMs: 1,
      error: errors > 0 ? { code: 'call_failed', message: 'вызов не удался' } : null,
    };
  }

  const defaultFake: ClassifyFn = async ({ rows, source }) => {
    calls.push({ rows: rows.map((r) => ({ ...r })), source });
    entered?.();
    if (gate) await gate;
    return fakeClassification(rows);
  };
  const fakeClassify = vi.fn<ClassifyFn>(defaultFake);

  // ── посев ─────────────────────────────────────────────────────────────────

  /** Строка реестра ЭДО с файлом в «хранилище»; `xml` null — файла нет (чтение падает). */
  async function edoDoc(
    receivedAt: string | null,
    xml: string | null = MIXED_XML,
    over: { sizeBytes?: number } = {},
  ): Promise<string> {
    const id = randomUUID();
    const key = `edo-export/runner/${id}.xml`;
    const body = xml === null ? null : Buffer.from(xml, 'utf8');
    if (body) s3.files.set(key, body);
    await sql`INSERT INTO edo_export_documents
        (id, edo_account_id, message_id, entity_id, document_type, document_number, status,
         s3_key, content_sha256, size_bytes, received_at)
      VALUES (${id}, ${accountId}, ${`m-${id}`}, ${`e-${id}`}, 'UniversalTransferDocument',
              ${`К-${RUN}`}, 'stored', ${key}, ${id.replace(/-/g, '').padEnd(64, '0')},
              ${over.sizeBytes ?? body?.length ?? 1000}, ${receivedAt})`;
    return id;
  }

  async function srcDoc(
    createdAt: string,
    status = 'parsed',
    items: { name: string; unit?: string; kind?: number | null }[] = [],
  ): Promise<string> {
    const id = randomUUID();
    await sql`INSERT INTO source_documents
        (id, kind, direction, status, origin, site_id, doc_number, doc_date, created_at)
      VALUES (${id}, 'upd', 'inbound', ${status}, 'manual_xml', ${siteId}, ${`К-${RUN}`},
              '2090-06-10', ${createdAt})`;
    await addItems(id, items);
    return id;
  }

  let lineSeq = 0;
  /** `kind` — ПрТовРаб позиции (`item_kind`, 0170): у ручной XML-УПД и карточки Диадока; нет — NULL. */
  async function addItems(
    docId: string,
    items: { name: string; unit?: string; kind?: number | null }[],
  ) {
    for (const it of items) {
      lineSeq += 1;
      await sql`INSERT INTO source_document_items (id, source_document_id, name_raw, qty, unit, line_no, item_kind)
                VALUES (${randomUUID()}, ${docId}, ${it.name}, 1, ${it.unit ?? 'шт'}, ${lineSeq}, ${it.kind ?? null})`;
    }
  }

  async function newDelivery(): Promise<string> {
    const id = randomUUID();
    await sql`INSERT INTO deliveries (id, site_id, inspector_id, status_id, arrived_at, version)
              VALUES (${id}, ${siteId}, ${userId}, ${statusId}, '2090-06-10T07:00:00Z', 3)`;
    return id;
  }

  /**
   * Привязка документа к приёмке; возвращает id приёмки. `linkedAt` по умолчанию — после
   * `since` (новая привязка): `since` в тестах в будущем, `now()` был бы старой привязкой.
   */
  async function link(
    doc: { export?: string; source?: string },
    opts: { deliveryId?: string; linkedAt?: string } = {},
  ): Promise<string> {
    const deliveryId = opts.deliveryId ?? (await newDelivery());
    await sql`INSERT INTO delivery_edo_matches
                (delivery_id, export_document_id, source_document_id, linked_at)
              VALUES (${deliveryId}, ${doc.export ?? null}, ${doc.source ?? null},
                      ${opts.linkedAt ?? AFTER_SINCE}::timestamptz)`;
    return deliveryId;
  }

  async function setFeature(enabled: boolean, since: string | null = SINCE) {
    await putSetting(AUTO_UPD_ENABLED_KEY, enabled);
    if (since === null) await sql`DELETE FROM settings WHERE key = ${AUTO_UPD_SINCE_KEY}`;
    else await putSetting(AUTO_UPD_SINCE_KEY, since);
  }

  async function putSetting(key: string, value: unknown) {
    await sql`INSERT INTO settings (key, value) VALUES (${key}, ${JSON.stringify(value)}::jsonb)
              ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  }

  // ── чтение ────────────────────────────────────────────────────────────────

  /** Строка очереди по документу (`edo:` / `src:`). */
  async function row(docKey: string) {
    const [r] = await sql<
      {
        id: string;
        status: string;
        revision: number;
        attempts: number;
        lease_token: string | null;
        last_error_code: string | null;
        lines_signature: string | null;
        directory_version: string | null;
        decision_model: string | null;
        thresholds: unknown;
        calls: number;
        input_tokens: number;
        secs_to_next: number;
      }[]
    >`SELECT id, status, revision, attempts, lease_token, last_error_code, lines_signature,
             directory_version, decision_model, thresholds, calls, input_tokens,
             extract(epoch FROM next_attempt_at - now())::float8 AS secs_to_next
        FROM upd_categorizations WHERE doc_key = ${docKey}`;
    return r;
  }

  async function lineRows(id: string) {
    return sql<
      {
        row_key: string;
        status: string;
        reason: string | null;
        category_code: string | null;
        category_confidence: string | null;
        subcategory_code: string | null;
        subcategory_confidence: string | null;
        subcategory_skipped: string | null;
        steps: { category: unknown; subcategory: unknown } | null;
        directory_version: string | null;
        revision: number;
      }[]
    >`SELECT row_key, status, reason, category_code, category_confidence, subcategory_code,
             subcategory_confidence, subcategory_skipped, steps, directory_version, revision
        FROM upd_categorization_lines WHERE categorization_id = ${id} ORDER BY status, row_key`;
  }

  async function countRows(): Promise<{ docs: number; lines: number }> {
    const [d] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM upd_categorizations
       WHERE export_document_id IN (SELECT id FROM edo_export_documents WHERE edo_account_id = ${accountId})
          OR source_document_id IN (SELECT id FROM source_documents WHERE site_id = ${siteId})`;
    const [l] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM upd_categorization_lines
       WHERE categorization_id IN (
         SELECT id FROM upd_categorizations
          WHERE export_document_id IN (SELECT id FROM edo_export_documents WHERE edo_account_id = ${accountId})
             OR source_document_id IN (SELECT id FROM source_documents WHERE site_id = ${siteId}))`;
    return { docs: d!.n, lines: l!.n };
  }

  /** Приёмки, которым ушло `delivery_updated` (по порядку вызовов). */
  function sseDeliveries(): string[] {
    return vi
      .mocked(publishSseEvent)
      .mock.calls.map((c) => c[0])
      .filter((e) => e.type === 'delivery_updated')
      .map((e) => e.entityId!);
  }

  const makeDue = (docKey: string) =>
    sql`UPDATE upd_categorizations SET next_attempt_at = '2000-01-01T00:00:00Z' WHERE doc_key = ${docKey}`;

  /** Сколько документов вернул обход подписей. */
  const sweepCount = async () => (await requeueChangedSourceDocs(db)).length;

  const tick = (over: Partial<Parameters<typeof runCategorizationTick>[0]> = {}) =>
    runCategorizationTick({ db, log: silentLog, classify: fakeClassify, ...over });

  const keyOf = (name: string, unit: string | null = 'шт', service = false) =>
    categorizationRowKey({ name, unit, service });

  async function waitFor(cond: () => Promise<boolean>, ms = 8000): Promise<void> {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await cond()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('waitFor: условие не выполнилось за отведённое время');
  }

  async function cleanFixtures() {
    await sql`DELETE FROM upd_categorizations
               WHERE export_document_id IN (SELECT id FROM edo_export_documents WHERE edo_account_id = ${accountId})
                  OR source_document_id IN (SELECT id FROM source_documents WHERE site_id = ${siteId})`;
    await sql`DELETE FROM delivery_edo_matches
               WHERE delivery_id IN (SELECT id FROM deliveries WHERE site_id = ${siteId})`;
    await sql`DELETE FROM deliveries WHERE site_id = ${siteId}`;
    await sql`DELETE FROM edo_export_documents WHERE edo_account_id = ${accountId}`;
    await sql`DELETE FROM source_documents WHERE site_id = ${siteId}`;
  }

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 8 });
    db = drizzle(sql, { schema, casing: 'snake_case' }) as unknown as Db;
    await sql`INSERT INTO sites (id, code, name) VALUES (${siteId}, ${`RN${RUN}`}, 'Исполнитель УПД')`;
    await sql`INSERT INTO users (id, email, password_hash, role, site_id)
              VALUES (${userId}, ${`run-${userId}@test`}, 'x', 'manager', NULL)`;
    await sql`INSERT INTO edo_accounts (id, name, credentials_encrypted, box_id, org_inn)
              VALUES (${accountId}, ${`ЭДО ${RUN}`}, '{}', ${`box-${RUN}`}, '7700000000')`;
    statusId = (
      await sql<{ id: string }[]>`
        SELECT id FROM statuses WHERE entity_type = 'delivery' AND code = 'not_filled' LIMIT 1`
    )[0]!.id;
    savedSettings = await sql<{ key: string; value: unknown }[]>`
      SELECT key, value FROM settings
       WHERE key IN (${AUTO_UPD_ENABLED_KEY}, ${AUTO_UPD_SINCE_KEY}) OR key IN ${sql(SORTING_KEYS)}`;
    await sql`DELETE FROM settings
               WHERE key IN (${AUTO_UPD_ENABLED_KEY}, ${AUTO_UPD_SINCE_KEY}) OR key IN ${sql(SORTING_KEYS)}`;
  });

  beforeEach(async () => {
    await cleanFixtures();
    s3.files.clear();
    calls = [];
    behave = () => 'ok';
    gate = null;
    entered = null;
    creds.ok = true;
    fakeClassify.mockReset();
    fakeClassify.mockImplementation(defaultFake);
    vi.mocked(publishSseEvent).mockClear();
    forbidLiveFetch();
    await setFeature(true);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await releaseHeldLeases(db);
  });

  afterAll(async () => {
    if (!sql) return;
    await cleanFixtures();
    await sql`DELETE FROM edo_accounts WHERE id = ${accountId}`;
    await sql`DELETE FROM users WHERE id = ${userId}`;
    await sql`DELETE FROM sites WHERE id = ${siteId}`;
    await sql`DELETE FROM settings
               WHERE key IN (${AUTO_UPD_ENABLED_KEY}, ${AUTO_UPD_SINCE_KEY}) OR key IN ${sql(SORTING_KEYS)}`;
    for (const s of savedSettings) await putSetting(s.key, s.value);
    await sql.end({ timeout: 5 });
  });

  // ── переключатель ─────────────────────────────────────────────────────────

  describe('функция выключена', () => {
    it('такт не ставит и не берёт документы: таблицы пусты, модель не вызвана (приёмка)', async () => {
      await setFeature(false);
      const doc = await edoDoc(AFTER_SINCE);
      const src = await srcDoc(AFTER_SINCE, 'parsed', [{ name: 'Песок' }]);
      await link({ export: doc });
      await link({ source: src });

      const result = await tick();
      expect(result).toEqual({ active: false, enrolled: 0, expired: 0, processed: 0 });
      expect(await countRows()).toEqual({ docs: 0, lines: 0 });
      expect(fakeClassify).not.toHaveBeenCalled();
      expect(publishSseEvent).not.toHaveBeenCalled();
      expect(await sweepCount()).toBe(0);
    });

    it('уже стоящий в очереди документ при выключенной функции не берётся', async () => {
      const doc = await edoDoc(AFTER_SINCE);
      await link({ export: doc });
      expect(await enrollNewDocuments(db, { since: SINCE })).toBe(1);
      await setFeature(false);

      await tick();
      expect(fakeClassify).not.toHaveBeenCalled();
      expect((await row(`edo:${doc}`))!.status).toBe('pending');
    });

    it('включена, но момента since нет (не задан или испорчен) — такт ничего не делает', async () => {
      const doc = await edoDoc(AFTER_SINCE);
      await link({ export: doc });
      await setFeature(true, null);
      expect((await tick()).active).toBe(false);
      await putSetting(AUTO_UPD_SINCE_KEY, '2090-06-01');
      expect((await tick()).active).toBe(false);
      expect(await countRows()).toEqual({ docs: 0, lines: 0 });
      expect(fakeClassify).not.toHaveBeenCalled();
    });

    it('документы, привязанные за паузу, обрабатываются после включения', async () => {
      await setFeature(false);
      const doc = await edoDoc(AFTER_SINCE);
      await link({ export: doc });
      await tick();
      expect(await countRows()).toEqual({ docs: 0, lines: 0 });

      await setFeature(true);
      const result = await tick();
      expect(result).toMatchObject({ active: true, enrolled: 1, processed: 1 });
      expect((await row(`edo:${doc}`))!.status).toBe('done');
    });

    it('УПД, полученная до since и привязанная после включения, обрабатывается', async () => {
      await setFeature(true);
      const doc = await edoDoc(BEFORE_SINCE);
      await link({ export: doc });
      const result = await tick();
      expect(result).toMatchObject({ active: true, enrolled: 1, processed: 1 });
      expect((await row(`edo:${doc}`))!.status).toBe('done');
    });

    it('УПД, привязанная до включения, не обрабатывается, даже если получена после since', async () => {
      await setFeature(true);
      const old = await edoDoc(AFTER_SINCE);
      await link({ export: old }, { linkedAt: BEFORE_SINCE });
      const result = await tick();
      expect(result).toMatchObject({ active: true, enrolled: 0, processed: 0 });
      expect(await countRows()).toEqual({ docs: 0, lines: 0 });
      expect(fakeClassify).not.toHaveBeenCalled();
      expect(publishSseEvent).not.toHaveBeenCalled();
    });
  });

  // ── основной путь ─────────────────────────────────────────────────────────

  describe('новый документ ЭДО: pending → done', () => {
    it('строки сохранены, услуга — service без модели, учёт и ревизия записаны (приёмка)', async () => {
      const doc = await edoDoc(AFTER_SINCE);
      await link({ export: doc });

      const result = await tick();
      expect(result).toEqual({ active: true, enrolled: 1, expired: 0, processed: 1 });

      // В модель ушли только материалы, с источником upd_auto.
      expect(calls).toHaveLength(1);
      expect(calls[0]!.source).toBe('upd_auto');
      expect(calls[0]!.rows.map((r) => r.name)).toEqual([
        'Бетон товарный В25',
        'Арматура А500С d12',
      ]);
      expect(calls[0]!.rows.map((r) => r.rowKey)).toEqual([
        keyOf('Бетон товарный В25', 'м3'),
        keyOf('Арматура А500С d12', 'т'),
      ]);

      const doc1 = (await row(`edo:${doc}`))!;
      expect(doc1).toMatchObject({
        status: 'done',
        revision: 1,
        attempts: 0,
        lease_token: null,
        last_error_code: null,
        lines_signature: null,
        directory_version: 'sha256:fake-dir',
        decision_model: 'fake/decider-1',
        calls: 2,
        input_tokens: 100,
      });
      expect(doc1.thresholds).toEqual({
        category: { floor: 0.02, lowConfidence: 0.6 },
        subcategory: { floor: 0.02, lowConfidence: 0.6 },
      });

      const lines = await lineRows(doc1.id);
      expect(lines).toHaveLength(3);
      const byKey = new Map(lines.map((l) => [l.row_key, l]));
      expect(byKey.get(keyOf('Бетон товарный В25', 'м3'))).toMatchObject({
        status: 'classified',
        reason: null,
        category_code: 'cat_a',
        subcategory_code: 'sub_a',
        subcategory_skipped: null,
        directory_version: 'sha256:fake-dir',
        revision: 1,
      });
      expect(Number(byKey.get(keyOf('Бетон товарный В25', 'м3'))!.category_confidence)).toBe(0.9);
      expect(Number(byKey.get(keyOf('Бетон товарный В25', 'м3'))!.subcategory_confidence)).toBe(
        0.8,
      );
      expect(byKey.get(keyOf('Бетон товарный В25', 'м3'))!.steps).toMatchObject({
        category: { choice: { code: 'cat_a' }, confidence: 0.9 },
        subcategory: { choice: { code: 'sub_a' }, confidence: 0.8 },
      });
      // Услуга: ключ с признаком service, статус и причина service, модель не вызывалась.
      expect(byKey.get(keyOf('Доставка', 'усл', true))).toMatchObject({
        status: 'service',
        reason: 'service',
        category_code: null,
        subcategory_code: null,
        steps: null,
        directory_version: null,
      });
    });

    it('SSE delivery_updated уходит всем приёмкам документа, один оборот — одна категоризация', async () => {
      const doc = await edoDoc(AFTER_SINCE);
      const deliveries = [];
      for (let i = 0; i < 5; i++) deliveries.push(await link({ export: doc }));

      await tick();
      const [{ n }] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM upd_categorizations WHERE export_document_id = ${doc}`;
      expect(n).toBe(1);
      expect(fakeClassify).toHaveBeenCalledTimes(1);
      expect(sseDeliveries().sort()).toEqual([...deliveries].sort());
      for (const call of vi.mocked(publishSseEvent).mock.calls) {
        expect(call[0]).toMatchObject({ type: 'delivery_updated', siteId });
      }
    });

    it('одинаковые строки документа уходят в модель один раз', async () => {
      const xml = utd(
        [xmlRow(1, 'Песок', 'м3'), xmlRow(2, 'Песок', 'м3'), xmlRow(3, '  Песок ', ' м3 ')].join(
          '\n',
        ),
      );
      const doc = await edoDoc(AFTER_SINCE, xml);
      await link({ export: doc });
      await tick();
      expect(calls).toHaveLength(1);
      expect(calls[0]!.rows).toHaveLength(1);
      const lines = await lineRows((await row(`edo:${doc}`))!.id);
      expect(lines).toHaveLength(1);
    });

    it('строка, которую модель не определила, — unclassified, документ всё равно done', async () => {
      behave = (r) => (/Арматура/.test(r.name) ? 'none' : 'ok');
      const doc = await edoDoc(AFTER_SINCE);
      await link({ export: doc });
      await tick();
      const d = (await row(`edo:${doc}`))!;
      expect(d.status).toBe('done');
      const lines = await lineRows(d.id);
      expect(lines.map((l) => l.status).sort()).toEqual(['classified', 'service', 'unclassified']);
      const none = lines.find((l) => l.status === 'unclassified')!;
      expect(none).toMatchObject({ reason: 'none', category_code: null });
    });

    it('такт берёт не больше maxDocs документов, остальные — в следующем такте', async () => {
      const docs = [];
      for (let i = 0; i < 3; i++) {
        const d = await edoDoc(AFTER_SINCE);
        await link({ export: d });
        docs.push(d);
      }
      expect(await tick({ maxDocs: 2 })).toMatchObject({ enrolled: 3, processed: 2 });
      expect(await tick({ maxDocs: 2 })).toMatchObject({ enrolled: 0, processed: 1 });
      for (const d of docs) expect((await row(`edo:${d}`))!.status).toBe('done');
    });
  });

  describe('документ без строк и сбой хранилища', () => {
    it('XML не разобран — skipped parse_failed, строк нет, SSE приёмкам, ревизия не растёт', async () => {
      const doc = await edoDoc(AFTER_SINCE, 'это не XML');
      const d1 = await link({ export: doc });
      await tick();
      expect(await row(`edo:${doc}`)).toMatchObject({
        status: 'skipped',
        last_error_code: 'parse_failed',
        revision: 0,
        attempts: 0,
      });
      expect(fakeClassify).not.toHaveBeenCalled();
      expect(sseDeliveries()).toEqual([d1]);
    });

    it('файл больше предела — skipped too_large; УПД без позиций — skipped no_lines', async () => {
      const big = await edoDoc(AFTER_SINCE, MIXED_XML, { sizeBytes: UPD_PDF_MAX_XML_BYTES + 1 });
      const empty = await edoDoc(AFTER_SINCE, utd(''));
      await link({ export: big });
      await link({ export: empty });
      await tick();
      expect((await row(`edo:${big}`))!).toMatchObject({
        status: 'skipped',
        last_error_code: 'too_large',
      });
      expect((await row(`edo:${empty}`))!).toMatchObject({
        status: 'skipped',
        last_error_code: 'no_lines',
      });
      expect(fakeClassify).not.toHaveBeenCalled();
    });

    it('incomplete (в позициях нет ни количества, ни суммы) строки несёт — документ категоризуется', async () => {
      const xml = utd(`      <СведТов НомСтр="1" НаимТов="Что-то без количества" НаимЕдИзм="шт"/>`);
      const doc = await edoDoc(AFTER_SINCE, xml);
      await link({ export: doc });
      await tick();
      expect((await row(`edo:${doc}`))!.status).toBe('done');
      expect(calls[0]!.rows.map((r) => r.name)).toEqual(['Что-то без количества']);
    });

    it('S3 не отдал файл — повтор storage_failed: pending, попытка засчитана, SSE нет', async () => {
      const doc = await edoDoc(AFTER_SINCE, null);
      await link({ export: doc });
      await tick();
      const d = (await row(`edo:${doc}`))!;
      expect(d).toMatchObject({
        status: 'pending',
        attempts: 1,
        last_error_code: 'storage_failed',
      });
      expect(d.secs_to_next).toBeGreaterThan(30);
      expect(d.secs_to_next).toBeLessThan(90);
      expect(fakeClassify).not.toHaveBeenCalled();
      expect(publishSseEvent).not.toHaveBeenCalled();
    });
  });

  // ── сбои сортировщика ────────────────────────────────────────────────────

  describe('сбой вызова', () => {
    it('пять неудач подряд: повторы по расписанию, потом failed, строки без итога failed, SSE (приёмка)', async () => {
      behave = () => 'error';
      const doc = await edoDoc(AFTER_SINCE);
      const delivery = await link({ export: doc });
      const key = `edo:${doc}`;

      const expectedDelay = [60, 120, 300, 600];
      for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
        await tick();
        const d = (await row(key))!;
        expect(d).toMatchObject({
          status: 'pending',
          attempts: attempt,
          last_error_code: 'call_failed',
        });
        expect(d.secs_to_next).toBeGreaterThan(expectedDelay[attempt - 1]! - 15);
        expect(d.secs_to_next).toBeLessThanOrEqual(expectedDelay[attempt - 1]!);
        // Пока попытки есть, итогов строк нет, SSE нет, ревизия прежняя.
        expect(d.revision).toBe(0);
        expect(publishSseEvent).not.toHaveBeenCalled();
        // Пауза ещё не прошла — такт документ не берёт.
        const calm = await tick();
        expect(calm.processed).toBe(0);
        await makeDue(key);
      }
      await tick();
      const failed = (await row(key))!;
      expect(failed).toMatchObject({
        status: 'failed',
        attempts: MAX_ATTEMPTS,
        last_error_code: 'call_failed',
        revision: 1,
      });
      expect(fakeClassify).toHaveBeenCalledTimes(MAX_ATTEMPTS);
      const lines = await lineRows(failed.id);
      // Услуга получила итог на первой попытке, два материала — failed с кодом сбоя.
      expect(lines.map((l) => [l.status, l.reason]).sort()).toEqual([
        ['failed', 'call_failed'],
        ['failed', 'call_failed'],
        ['service', 'service'],
      ]);
      expect(sseDeliveries()).toEqual([delivery]);
    });

    it('частичный сбой: успешные строки сохранены, повтор шлёт только неудавшиеся', async () => {
      behave = (r) => (/Арматура/.test(r.name) ? 'error' : 'ok');
      const doc = await edoDoc(AFTER_SINCE);
      await link({ export: doc });
      await tick();
      const first = (await row(`edo:${doc}`))!;
      expect(first).toMatchObject({ status: 'pending', attempts: 1 });
      expect((await lineRows(first.id)).map((l) => l.status).sort()).toEqual([
        'classified',
        'service',
      ]);
      expect(publishSseEvent).not.toHaveBeenCalled();

      behave = () => 'ok';
      await makeDue(`edo:${doc}`);
      await tick();
      expect(calls).toHaveLength(2);
      expect(calls[1]!.rows.map((r) => r.name)).toEqual(['Арматура А500С d12']);
      const done = (await row(`edo:${doc}`))!;
      expect(done).toMatchObject({ status: 'done', attempts: 0, revision: 1 });
      expect((await lineRows(done.id)).map((l) => l.status).sort()).toEqual([
        'classified',
        'classified',
        'service',
      ]);
      expect(sseDeliveries()).toHaveLength(1);
    });

    it('исключение сортировщика — повтор с кодом runner_failed, прогон не падает', async () => {
      const doc = await edoDoc(AFTER_SINCE);
      await link({ export: doc });
      fakeClassify.mockRejectedValueOnce(new Error('БД недоступна'));
      const result = await tick();
      expect(result.processed).toBe(1);
      expect(await row(`edo:${doc}`)).toMatchObject({
        status: 'pending',
        attempts: 1,
        last_error_code: 'runner_failed',
      });
    });

    it('нет ключа OpenRouter (sorting_not_configured) — тоже попытка, код сохраняется', async () => {
      const doc = await edoDoc(AFTER_SINCE);
      await link({ export: doc });
      fakeClassify.mockImplementationOnce(async ({ rows }) => {
        const c = fakeClassification(rows);
        c.items = c.items.map((i) => ({ ...i, status: 'error', reason: 'call_failed' }));
        c.status = 'error';
        c.error = { code: 'sorting_not_configured', message: 'нет ключа' };
        return c;
      });
      await tick();
      expect(await row(`edo:${doc}`)).toMatchObject({
        status: 'pending',
        attempts: 1,
        last_error_code: 'sorting_not_configured',
      });
    });
  });

  // ── ручная УПД ───────────────────────────────────────────────────────────

  describe('ручная УПД (src:)', () => {
    it('processing — отложена на минуту без счёта попытки; после parsed — done с подписью', async () => {
      const src = await srcDoc(AFTER_SINCE, 'processing');
      await link({ source: src });
      const key = `src:${src}`;

      await tick();
      const waiting = (await row(key))!;
      expect(waiting).toMatchObject({ status: 'pending', attempts: 0, last_error_code: null });
      expect(waiting.secs_to_next).toBeGreaterThan(30);
      expect(waiting.secs_to_next).toBeLessThan(90);
      expect(fakeClassify).not.toHaveBeenCalled();
      expect(publishSseEvent).not.toHaveBeenCalled();

      // queued — то же самое.
      await sql`UPDATE source_documents SET status = 'queued' WHERE id = ${src}`;
      await makeDue(key);
      await tick();
      expect((await row(key))!).toMatchObject({ status: 'pending', attempts: 0 });

      // Распознана.
      await sql`UPDATE source_documents SET status = 'parsed' WHERE id = ${src}`;
      await addItems(src, [
        { name: 'Песок карьерный', unit: 'м3' },
        { name: 'Щебень 5-20', unit: 'м3' },
      ]);
      await makeDue(key);
      await tick();
      const done = (await row(key))!;
      expect(done).toMatchObject({ status: 'done', attempts: 0, revision: 1 });
      expect(done.lines_signature).toMatch(/^[0-9a-f]{32}$/);
      expect(calls[0]!.rows.map((r) => r.name).sort()).toEqual(['Песок карьерный', 'Щебень 5-20']);
      // Позиции ручной УПД признака «услуга» не имеют — все идут в модель.
      expect((await lineRows(done.id)).map((l) => l.status)).toEqual(['classified', 'classified']);
      expect(sseDeliveries()).toHaveLength(1);
    });

    it('строки правили: обход подписей возвращает документ, в модель идёт только новый ключ', async () => {
      const src = await srcDoc(AFTER_SINCE, 'parsed', [
        { name: 'Песок', unit: 'м3' },
        { name: 'Щебень', unit: 'м3' },
      ]);
      await link({ source: src });
      const key = `src:${src}`;
      await tick();
      const before = (await row(key))!;
      expect(before.status).toBe('done');
      const oldLines = await lineRows(before.id);

      // Ничего не менялось — обход ничего не возвращает.
      expect(await sweepCount()).toBe(0);

      // Добавили позицию.
      await addItems(src, [{ name: 'Цемент М500', unit: 'т' }]);
      expect(await sweepCount()).toBe(1);
      expect((await row(key))!).toMatchObject({
        status: 'pending',
        attempts: 0,
        last_error_code: null,
      });

      calls = [];
      vi.mocked(publishSseEvent).mockClear();
      await tick();
      expect(calls).toHaveLength(1);
      expect(calls[0]!.rows.map((r) => r.name)).toEqual(['Цемент М500']);
      const after = (await row(key))!;
      expect(after).toMatchObject({ status: 'done', revision: 2 });
      expect(after.lines_signature).not.toBe(before.lines_signature);
      const newLines = await lineRows(after.id);
      expect(newLines).toHaveLength(3);
      // Старые итоги не тронуты (ревизия строки прежняя).
      for (const old of oldLines) {
        expect(newLines.find((l) => l.row_key === old.row_key)).toMatchObject({ revision: 1 });
      }
      expect(sseDeliveries()).toHaveLength(1);
      // Подпись записана — следующий обход документ не трогает.
      expect(await sweepCount()).toBe(0);
    });

    it('ПрТовРаб позиции 2 / 3 — услуга: в модель не уходит, итог service под ключом с признаком; NULL — в модель', async () => {
      const src = await srcDoc(AFTER_SINCE, 'parsed', [
        { name: 'Монтаж перегородок', unit: 'усл', kind: 2 },
        { name: 'Доставка', unit: 'усл', kind: 3 },
        { name: 'Кирпич М150', unit: 'шт', kind: 1 },
        { name: 'Цемент М500', unit: 'т', kind: null },
      ]);
      await link({ source: src });
      const key = `src:${src}`;
      await tick();

      // В сортировщик ушли только строки без признака услуги.
      expect(calls).toHaveLength(1);
      expect(calls[0]!.rows.map((r) => r.name).sort()).toEqual(['Кирпич М150', 'Цемент М500']);
      const done = (await row(key))!;
      expect(done).toMatchObject({ status: 'done', revision: 1 });
      const lines = await lineRows(done.id);
      const byKey = new Map(lines.map((l) => [l.row_key, l.status]));
      // Услуги записаны под ключом «услуга» (его считают портал и ②), а не под ключом товара.
      expect(byKey.get(keyOf('Монтаж перегородок', 'усл', true))).toBe('service');
      expect(byKey.get(keyOf('Доставка', 'усл', true))).toBe('service');
      expect(byKey.has(keyOf('Доставка', 'усл', false))).toBe(false);
      expect(byKey.get(keyOf('Кирпич М150', 'шт'))).toBe('classified');
      expect(byKey.get(keyOf('Цемент М500', 'т'))).toBe('classified');
      expect(lines).toHaveLength(4);
    });

    it('смена только ПрТовРаб позиции — другая подпись: обход возвращает закрытый документ', async () => {
      const src = await srcDoc(AFTER_SINCE, 'parsed', [
        { name: 'Доставка', unit: 'усл', kind: null },
      ]);
      await link({ source: src });
      const key = `src:${src}`;
      await tick();
      const before = (await row(key))!;
      expect(before).toMatchObject({ status: 'done', revision: 1 });
      expect(calls[0]!.rows.map((r) => r.name)).toEqual(['Доставка']);
      expect(await sweepCount()).toBe(0);

      // Позиции не добавляли и не переименовывали — поменялся только признак: теперь это услуга.
      await sql`UPDATE source_document_items SET item_kind = 3 WHERE source_document_id = ${src}`;
      expect(await sweepCount()).toBe(1);
      expect((await row(key))!).toMatchObject({ status: 'pending', attempts: 0 });

      calls = [];
      await tick();
      // Ключ с признаком «услуга» — новый: итог service без вызова модели, старый итог остаётся.
      expect(calls).toHaveLength(0);
      const after = (await row(key))!;
      expect(after).toMatchObject({ status: 'done', revision: 2 });
      expect(after.lines_signature).not.toBe(before.lines_signature);
      const byKey = new Map((await lineRows(after.id)).map((l) => [l.row_key, l.status]));
      expect(byKey.get(keyOf('Доставка', 'усл', true))).toBe('service');
      expect(await sweepCount()).toBe(0);
    });

    it('parse_failed с позициями закрывается skipped с подписью; после распознавания с теми же позициями обход возвращает документ', async () => {
      const src = await srcDoc(AFTER_SINCE, 'parse_failed', [{ name: 'Кирпич М150', unit: 'шт' }]);
      await link({ source: src });
      const key = `src:${src}`;
      await tick();
      const closed = (await row(key))!;
      expect(closed).toMatchObject({ status: 'skipped', last_error_code: 'parse_failed' });
      expect(closed.lines_signature).toMatch(/^[0-9a-f]{32}$/);
      expect(fakeClassify).not.toHaveBeenCalled();
      // Статус не менялся — документ в очередь каждую минуту не возвращается.
      expect(await sweepCount()).toBe(0);
      expect(await sweepCount()).toBe(0);

      // Источник стал читаемым, позиции те же: набор строк прежний, но класс статуса другой.
      await sql`UPDATE source_documents SET status = 'parsed' WHERE id = ${src}`;
      expect(await sweepCount()).toBe(1);
      expect((await row(key))!).toMatchObject({ status: 'pending', attempts: 0 });
      await tick();
      const done = (await row(key))!;
      expect(done).toMatchObject({ status: 'done', revision: 1 });
      expect(done.lines_signature).not.toBe(closed.lines_signature);
      expect(calls[0]!.rows.map((r) => r.name)).toEqual(['Кирпич М150']);
      expect((await lineRows(done.id)).map((l) => l.status)).toEqual(['classified']);
      expect(await sweepCount()).toBe(0);
    });

    it('распознавание закончилось между решением и чтением строк: подпись по статусу решения устарела — обход вернёт документ', async () => {
      const src = await srcDoc(AFTER_SINCE, 'parse_failed', [{ name: 'Кирпич М150', unit: 'шт' }]);
      await link({ source: src });
      // Подключение, у которого запрос строк и подписи идёт сразу после конца распознавания:
      // статус (первый запрос) уже прочитан как parse_failed, а при чтении строк он parsed.
      const racing = new Proxy(db, {
        get(target, prop) {
          if (prop === 'execute') {
            return async (...args: Parameters<Db['execute']>) => {
              await sql`UPDATE source_documents SET status = 'parsed' WHERE id = ${src}`;
              return target.execute(...args);
            };
          }
          const value = Reflect.get(target, prop) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as Db;
      const read = await readDocumentLines(
        racing,
        { exportDocumentId: null, sourceDocumentId: src },
        silentLog,
      );
      expect(read).toMatchObject({ kind: 'skipped', reason: 'parse_failed' });
      const closedSignature = (read as { linesSignature: string | null }).linesSignature;
      expect(closedSignature).toMatch(/^[0-9a-f]{32}$/);

      // Живая подпись — по статусу parsed: подпись закрытия ей не равна.
      const [live] = Array.from(
        await db.execute<{ sig: string }>(
          drSql`SELECT ${currentLinesSignatureSql(drSql`${src}::uuid`)} AS sig`,
        ),
      );
      expect(closedSignature).not.toBe(live!.sig);
      // Документ закрыт с такой подписью — предикат обхода его видит, обход возвращает.
      await sql`INSERT INTO upd_categorizations (doc_key, source_document_id, status, lines_signature)
                VALUES (${`src:${src}`}, ${src}, 'skipped', ${closedSignature})`;
      expect(await sweepCount()).toBe(1);
      expect((await row(`src:${src}`))!.status).toBe('pending');
    });

    it('смена статуса внутри читаемого класса (parsed ↔ needs_resolution) документ не возвращает', async () => {
      const src = await srcDoc(AFTER_SINCE, 'parsed', [{ name: 'Песок', unit: 'м3' }]);
      await link({ source: src });
      await tick();
      expect((await row(`src:${src}`))!.status).toBe('done');
      await sql`UPDATE source_documents SET status = 'needs_resolution' WHERE id = ${src}`;
      expect(await sweepCount()).toBe(0);
    });

    it('закрытая как не распознанная (parse_failed) возвращается, когда появились строки', async () => {
      const src = await srcDoc(AFTER_SINCE, 'parse_failed');
      const delivery = await link({ source: src });
      const key = `src:${src}`;
      await tick();
      expect(await row(key)).toMatchObject({
        status: 'skipped',
        last_error_code: 'parse_failed',
        revision: 0,
        lines_signature: null,
      });
      // SSE и при skipped: у приёмки снимается причина «категории определяются».
      expect(sseDeliveries()).toEqual([delivery]);
      expect(await sweepCount()).toBe(0);
      expect(fakeClassify).not.toHaveBeenCalled();

      // Повторное распознавание дало строки.
      await sql`UPDATE source_documents SET status = 'parsed' WHERE id = ${src}`;
      await addItems(src, [{ name: 'Кирпич М150', unit: 'шт' }]);
      expect(await sweepCount()).toBe(1);
      await tick();
      expect(await row(key)).toMatchObject({ status: 'done', revision: 1, attempts: 0 });
      expect(calls[0]!.rows.map((r) => r.name)).toEqual(['Кирпич М150']);
    });

    it('архивная с позициями закрывается skipped с подписью и обходом не возвращается', async () => {
      const src = await srcDoc(AFTER_SINCE, 'archived', [{ name: 'Песок', unit: 'м3' }]);
      await link({ source: src });
      const key = `src:${src}`;
      await tick();
      const closed = (await row(key))!;
      expect(closed).toMatchObject({ status: 'skipped', last_error_code: 'archived' });
      expect(closed.lines_signature).toMatch(/^[0-9a-f]{32}$/);
      expect(fakeClassify).not.toHaveBeenCalled();

      expect(await sweepCount()).toBe(0);
      expect(await sweepCount()).toBe(0);
      expect((await row(key))!.status).toBe('skipped');
      // Но если позиции правят — документ возвращается и снова закрывается с новой подписью.
      await addItems(src, [{ name: 'Щебень', unit: 'м3' }]);
      expect(await sweepCount()).toBe(1);
      await tick();
      const again = (await row(key))!;
      expect(again.status).toBe('skipped');
      expect(again.lines_signature).not.toBe(closed.lines_signature);
      expect(await sweepCount()).toBe(0);
    });

    it('обход возвращает и failed, но не pending, running и документы реестра ЭДО', async () => {
      const src = await srcDoc(AFTER_SINCE, 'parsed', [{ name: 'Песок', unit: 'м3' }]);
      const edo = await edoDoc(AFTER_SINCE);
      await link({ source: src });
      await link({ export: edo });
      await tick();
      // failed ручной УПД, у которой после закрытия изменились строки.
      await sql`UPDATE upd_categorizations SET status = 'failed', attempts = 5 WHERE doc_key = ${`src:${src}`}`;
      await addItems(src, [{ name: 'Щебень', unit: 'м3' }]);
      // Документ реестра с «неверной» подписью обходом не трогается.
      await sql`UPDATE upd_categorizations SET lines_signature = 'x' WHERE doc_key = ${`edo:${edo}`}`;
      expect(await sweepCount()).toBe(1);
      expect((await row(`src:${src}`))!).toMatchObject({ status: 'pending', attempts: 0 });
      expect((await row(`edo:${edo}`))!.status).toBe('done');
      // Уже pending — повторно не считается.
      await addItems(src, [{ name: 'Цемент', unit: 'т' }]);
      expect(await sweepCount()).toBe(0);
    });

    it('подпись не зависит от порядка и номеров строк, а читает её тот же запрос, что и обход', async () => {
      const a = await srcDoc(AFTER_SINCE, 'parsed', [
        { name: 'Песок', unit: 'м3' },
        { name: 'Щебень', unit: 'м3' },
        { name: 'Цемент', unit: 'т' },
      ]);
      const b = await srcDoc(AFTER_SINCE, 'parsed', [
        { name: 'Цемент', unit: 'т' },
        { name: 'Песок', unit: 'м3' },
        { name: 'Щебень', unit: 'м3' },
      ]);
      const ra = await readDocumentLines(
        db,
        { exportDocumentId: null, sourceDocumentId: a },
        silentLog,
      );
      const rb = await readDocumentLines(
        db,
        { exportDocumentId: null, sourceDocumentId: b },
        silentLog,
      );
      expect(ra.kind).toBe('lines');
      expect(rb.kind).toBe('lines');
      if (ra.kind !== 'lines' || rb.kind !== 'lines') return;
      expect(ra.linesSignature).toBe(rb.linesSignature);
      // Строки — в порядке документа, а не подписи.
      expect(ra.lines.map((l) => l.name)).toEqual(['Песок', 'Щебень', 'Цемент']);
      expect(rb.lines.map((l) => l.name)).toEqual(['Цемент', 'Песок', 'Щебень']);
      // Та же формула, посчитанная напрямую.
      const [direct] = Array.from(
        await db.execute<{ sig: string }>(
          drSql`SELECT ${currentLinesSignatureSql(drSql`${a}::uuid`)} AS sig`,
        ),
      );
      expect(direct!.sig).toBe(ra.linesSignature);
    });
  });

  // ── отвязка и повторная привязка ──────────────────────────────────────────

  describe('отвязка и повторная привязка', () => {
    it('результаты те же, модель не вызывается, строка очереди не пересоздаётся', async () => {
      const doc = await edoDoc(AFTER_SINCE);
      const first = await link({ export: doc });
      await tick();
      const before = (await row(`edo:${doc}`))!;
      const linesBefore = await lineRows(before.id);
      expect(fakeClassify).toHaveBeenCalledTimes(1);

      // Отвязали.
      await sql`DELETE FROM delivery_edo_matches WHERE delivery_id = ${first}`;
      expect((await tick()).enrolled).toBe(0);
      // Привязали заново — к другой приёмке.
      await link({ export: doc });
      const result = await tick();
      expect(result).toMatchObject({ enrolled: 0, processed: 0 });

      expect(fakeClassify).toHaveBeenCalledTimes(1);
      const after = (await row(`edo:${doc}`))!;
      expect(after).toMatchObject({ id: before.id, status: 'done', revision: before.revision });
      expect(await lineRows(after.id)).toEqual(linesBefore);
    });
  });

  // ── аренда ────────────────────────────────────────────────────────────────

  describe('аренда документа', () => {
    it('мёртвая аренда перехватывается и документ обрабатывается; запись по старому токену отклонена', async () => {
      const doc = await edoDoc(AFTER_SINCE);
      await link({ export: doc });
      expect(await enrollNewDocuments(db, { since: SINCE })).toBe(1);
      // «Воркер A» взял документ и пропал.
      const dead = await claimNext(db);
      expect(dead?.docKey).toBe(`edo:${doc}`);
      await sql`UPDATE upd_categorizations SET lease_until = now() - interval '1 minute' WHERE id = ${dead!.id}`;

      const result = await tick();
      expect(result.processed).toBe(1);
      const done = (await row(`edo:${doc}`))!;
      expect(done).toMatchObject({ status: 'done', revision: 1, attempts: 0 });
      const linesBefore = await lineRows(done.id);

      // Запоздавший исполнитель A пытается записать свой итог.
      const stale: LineResult = {
        rowKey: keyOf('Бетон товарный В25', 'м3'),
        status: 'classified',
        reason: null,
        categoryCode: 'stale_cat',
        categoryConfidence: 0.5,
        subcategoryCode: null,
        subcategoryConfidence: null,
        subcategorySkipped: null,
        steps: null,
        directoryVersion: 'stale',
      };
      const ok = await commitRun(db, {
        id: dead!.id,
        leaseToken: dead!.leaseToken,
        results: [stale],
        unresolvedRowKeys: [],
        outcome: 'done',
        usage: { calls: 9, inputTokens: 9, costUsd: 9 },
        meta: null,
      });
      expect(ok).toBe(false);
      expect(await lineRows(done.id)).toEqual(linesBefore);
      expect((await row(`edo:${doc}`))!).toMatchObject({ revision: 1, calls: 2 });
    });

    it('исполнитель пять раз пропал: такт закрывает документ failed и оповещает приёмки (SSE)', async () => {
      const doc = await edoDoc(AFTER_SINCE);
      const d1 = await link({ export: doc });
      const d2 = await link({ export: doc });
      await enrollNewDocuments(db, { since: SINCE });
      await sql`UPDATE upd_categorizations
                   SET status = 'running', attempts = ${MAX_ATTEMPTS - 1}, lease_token = gen_random_uuid(),
                       lease_until = now() - interval '1 minute'
                 WHERE doc_key = ${`edo:${doc}`}`;

      const result = await tick();
      expect(result).toMatchObject({ expired: 1, processed: 0 });
      expect(await row(`edo:${doc}`)).toMatchObject({
        status: 'failed',
        last_error_code: 'lease_expired',
        revision: 1,
      });
      expect(fakeClassify).not.toHaveBeenCalled();
      expect(sseDeliveries().sort()).toEqual([d1, d2].sort());
    });

    it('releaseHeldLeases возвращает удерживаемые документы в pending без счёта попытки', async () => {
      const doc = await edoDoc(AFTER_SINCE);
      await link({ export: doc });
      let open!: () => void;
      gate = new Promise<void>((resolve) => (open = resolve));
      const reached = new Promise<void>((resolve) => (entered = resolve));
      let stopping = false;

      const running = tick({ shouldStop: () => stopping });
      await reached;
      const key = `edo:${doc}`;
      expect((await row(key))!.status).toBe('running');

      // Остановка воркера: флаг и освобождение — как у `stop()` цикла.
      stopping = true;
      expect(await releaseHeldLeases(db)).toBe(1);
      expect(await releaseHeldLeases(db)).toBe(0);
      const released = (await row(key))!;
      expect(released).toMatchObject({ status: 'pending', attempts: 0, lease_token: null });
      expect(released.secs_to_next).toBeLessThanOrEqual(1);

      // Исполнитель дочитал ответ, но запись не проходит: аренды у него уже нет.
      open();
      expect(await running).toMatchObject({ processed: 1 });
      expect((await row(key))!).toMatchObject({ status: 'pending', attempts: 0, revision: 0 });
      expect(await lineRows(released.id)).toHaveLength(0);
      expect(publishSseEvent).not.toHaveBeenCalled();
      expect(fakeClassify).toHaveBeenCalledTimes(1);

      // Следующий воркер обрабатывает документ как обычно.
      await tick();
      expect((await row(key))!).toMatchObject({ status: 'done', attempts: 0 });
    });

    it('processClaimed: запись с потерянной арендой — lease_lost, строк и SSE нет', async () => {
      const doc = await edoDoc(AFTER_SINCE);
      await link({ export: doc });
      await enrollNewDocuments(db, { since: SINCE });
      const claimed = (await claimNext(db))!;
      // Аренду забрали (перехват другим исполнителем).
      await sql`UPDATE upd_categorizations SET lease_token = gen_random_uuid() WHERE id = ${claimed.id}`;
      const result = await processClaimed({ db, log: silentLog, claimed, classify: fakeClassify });
      expect(result).toBe('lease_lost');
      expect(await lineRows(claimed.id)).toHaveLength(0);
      expect(publishSseEvent).not.toHaveBeenCalled();
    });
  });

  // ── закрытие документа src: и обход подписей (предел попыток) ─────────────────

  describe('закрытие документа src: хранит подпись строк — обход не обходит предел попыток', () => {
    const SIG = /^[0-9a-f]{32}$/;

    /** Исполнитель «пропал» на последней попытке: аренда истекла, у перехвата была бы пятая неудача. */
    const makeDead = (docKey: string) =>
      sql`UPDATE upd_categorizations
             SET status = 'running', attempts = ${MAX_ATTEMPTS - 1},
                 lease_token = gen_random_uuid(), lease_until = now() - interval '1 minute'
           WHERE doc_key = ${docKey}`;

    /** БД «обрывается» на чтении строк документа: прогон падает до записи, как исключение. */
    const flakyDb = new Proxy({} as Db, {
      get: (_t, prop) => {
        if (prop === 'execute') {
          return () => {
            throw new Error('соединение с БД оборвалось');
          };
        }
        const value = Reflect.get(db, prop, db);
        return typeof value === 'function' ? value.bind(db) : value;
      },
    });

    it('closeExpiredLeases закрывает src: как failed с текущей подписью; обход не возвращает, правка строк — возвращает', async () => {
      const src = await srcDoc(AFTER_SINCE, 'parsed', [{ name: 'Песок', unit: 'м3' }]);
      await link({ source: src });
      const key = `src:${src}`;
      await enrollNewDocuments(db, { since: SINCE });
      await makeDead(key);

      const closed = await closeExpiredLeases(db);
      expect(closed.map((d) => d.docKey)).toEqual([key]);
      const failed = (await row(key))!;
      expect(failed).toMatchObject({
        status: 'failed',
        last_error_code: 'lease_expired',
        attempts: MAX_ATTEMPTS,
        revision: 1,
      });
      expect(failed.lines_signature).toMatch(SIG);

      // Обход подписей poison-документ не трогает — стабильное `failed`.
      expect(await sweepCount()).toBe(0);
      expect(await sweepCount()).toBe(0);
      expect((await row(key))!.status).toBe('failed');

      // Строки правили — документ получает новую попытку.
      await addItems(src, [{ name: 'Щебень', unit: 'м3' }]);
      expect(await sweepCount()).toBe(1);
      expect(await row(key)).toMatchObject({ status: 'pending', attempts: 0 });
    });

    it('closeExpiredLeases документу реестра ЭДО подпись не пишет', async () => {
      const doc = await edoDoc(AFTER_SINCE);
      await link({ export: doc });
      await enrollNewDocuments(db, { since: SINCE });
      await makeDead(`edo:${doc}`);
      expect(await closeExpiredLeases(db)).toHaveLength(1);
      expect(await row(`edo:${doc}`)).toMatchObject({ status: 'failed', lines_signature: null });
    });

    it('пять сбоев исполнителя до записи (runner_failed): failed, подпись записана хранилищем, обход не возвращает', async () => {
      const src = await srcDoc(AFTER_SINCE, 'parsed', [{ name: 'Песок', unit: 'м3' }]);
      await link({ source: src });
      const key = `src:${src}`;
      await enrollNewDocuments(db, { since: SINCE });

      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const claimed = (await claimNext(db))!;
        expect(claimed.docKey).toBe(key);
        const result = await processClaimed({
          db: flakyDb,
          log: silentLog,
          claimed,
          classify: fakeClassify,
        });
        expect(result).toBe(attempt < MAX_ATTEMPTS ? 'retry' : 'failed');
        await makeDue(key);
      }
      const failed = (await row(key))!;
      expect(failed).toMatchObject({
        status: 'failed',
        attempts: MAX_ATTEMPTS,
        last_error_code: 'runner_failed',
        revision: 1,
      });
      expect(failed.lines_signature).toMatch(SIG);
      expect(fakeClassify).not.toHaveBeenCalled();
      expect(await sweepCount()).toBe(0);
      expect((await row(key))!.status).toBe('failed');

      await addItems(src, [{ name: 'Цемент', unit: 'т' }]);
      expect(await sweepCount()).toBe(1);
    });

    it('пять исключений сортировщика (runner_failed): failed с подписью, обход не возвращает', async () => {
      const src = await srcDoc(AFTER_SINCE, 'parsed', [{ name: 'Песок', unit: 'м3' }]);
      await link({ source: src });
      const key = `src:${src}`;
      fakeClassify.mockRejectedValue(new Error('сбой'));
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        await tick();
        await makeDue(key);
      }
      const failed = (await row(key))!;
      expect(failed).toMatchObject({ status: 'failed', last_error_code: 'runner_failed' });
      expect(failed.lines_signature).toMatch(SIG);
      expect(await sweepCount()).toBe(0);
    });

    it('commitRun: закрытие src без подписи от вызывающего пишет текущую; пока документ не закрыт — подпись не трогает', async () => {
      const src = await srcDoc(AFTER_SINCE, 'parsed', [{ name: 'Песок', unit: 'м3' }]);
      await link({ source: src });
      const key = `src:${src}`;
      await enrollNewDocuments(db, { since: SINCE });
      const usage = { calls: 0, inputTokens: 0, costUsd: 0 };

      // Повтор с остающимися попытками: документ ещё `pending`, подпись не пишется.
      const first = (await claimNext(db))!;
      await commitRun(db, {
        id: first.id,
        leaseToken: first.leaseToken,
        results: [],
        unresolvedRowKeys: [],
        outcome: { kind: 'retry', errorCode: 'call_failed' },
        usage,
        meta: null,
      });
      expect(await row(key)).toMatchObject({ status: 'pending', lines_signature: null });

      // Закрытие без подписи (skipped): текущая подпись записана.
      await makeDue(key);
      const second = (await claimNext(db))!;
      await commitRun(db, {
        id: second.id,
        leaseToken: second.leaseToken,
        results: [],
        unresolvedRowKeys: [],
        outcome: { kind: 'skipped', reason: 'archived' },
        usage,
        meta: null,
      });
      const closed = (await row(key))!;
      expect(closed.status).toBe('skipped');
      expect(closed.lines_signature).toMatch(SIG);
      expect(await sweepCount()).toBe(0);

      // Явная подпись вызывающего побеждает (как у чтения строк).
      await addItems(src, [{ name: 'Щебень', unit: 'м3' }]);
      expect(await sweepCount()).toBe(1);
      await makeDue(key);
      const third = (await claimNext(db))!;
      await commitRun(db, {
        id: third.id,
        leaseToken: third.leaseToken,
        results: [],
        unresolvedRowKeys: [],
        outcome: { kind: 'skipped', reason: 'archived' },
        usage,
        meta: null,
        linesSignature: 'явная',
      });
      expect((await row(key))!.lines_signature).toBe('явная');
    });
  });

  describe('сбой на последней попытке: что известно о строке сохраняется', () => {
    /** Ответ сортировщика: «Бетон» — категория назначена, заход 2 упал; «Арматура» — шагов нет. */
    function failingAnswer(rows: readonly { rowKey: string; name: string; unit: string | null }[]) {
      const errStep = (reason: 'invalid_choice' | 'call_failed') => ({
        status: 'error' as const,
        choice: null,
        confidence: null,
        candidate: null,
        alternatives: [],
        noneConfidence: null,
        reason,
      });
      const items: ClassificationItem[] = rows.map((r, i) => {
        const base = { rowKey: r.rowKey, n: i + 1, text: r.name, unit: r.unit };
        if (/Бетон/.test(r.name)) {
          return {
            ...base,
            status: 'error',
            reason: 'invalid_choice',
            group: { code: 'cat_a', name: 'CAT_A' },
            subgroup: null,
            category: {
              status: 'classified',
              choice: { code: 'cat_a', name: 'CAT_A' },
              confidence: 0.9,
              candidate: null,
              alternatives: [],
              noneConfidence: null,
              reason: null,
            },
            subcategory: errStep('invalid_choice'),
            subcategorySkipped: null,
          };
        }
        return {
          ...base,
          status: 'error',
          reason: 'call_failed',
          group: null,
          subgroup: null,
          category: null,
          subcategory: null,
          subcategorySkipped: null,
        };
      });
      const base = fakeClassification(rows);
      return {
        ...base,
        status: 'partial' as const,
        items,
        error: { code: 'call_failed', message: 'вызов не удался' },
      };
    }

    it('на пятой неудаче failed-строка с категорией и шагами последней попытки; на остальных — не пишется', async () => {
      fakeClassify.mockImplementation(async ({ rows }) => failingAnswer(rows));
      const doc = await edoDoc(AFTER_SINCE);
      await link({ export: doc });
      const key = `edo:${doc}`;
      const betonKey = keyOf('Бетон товарный В25', 'м3');
      const armaturaKey = keyOf('Арматура А500С d12', 'т');

      for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
        await tick();
        await makeDue(key);
        // Пока попытки есть: только услуга, строки без итога не пишутся и уходят снова.
        expect((await lineRows((await row(key))!.id)).map((l) => l.status)).toEqual(['service']);
      }
      await tick();
      const failed = (await row(key))!;
      expect(failed.status).toBe('failed');
      const byKey = new Map((await lineRows(failed.id)).map((l) => [l.row_key, l]));

      const beton = byKey.get(betonKey)!;
      expect(beton).toMatchObject({
        status: 'failed',
        reason: 'invalid_choice',
        category_code: 'cat_a',
        subcategory_code: null,
        directory_version: 'sha256:fake-dir',
        revision: 1,
      });
      expect(Number(beton.category_confidence)).toBe(0.9);
      expect(beton.steps).toMatchObject({
        category: { status: 'classified', choice: { code: 'cat_a' } },
        subcategory: { status: 'error', reason: 'invalid_choice' },
      });

      // Строка без шагов — голая failed с кодом сбоя документа.
      expect(byKey.get(armaturaKey)).toMatchObject({
        status: 'failed',
        reason: 'call_failed',
        category_code: null,
        steps: null,
        directory_version: null,
      });
    });

    it('«Повторить» после failed: строка с сохранённой категорией считается без итога и уходит в модель снова', async () => {
      fakeClassify.mockImplementation(async ({ rows }) => failingAnswer(rows));
      const doc = await edoDoc(AFTER_SINCE);
      await link({ export: doc });
      const key = `edo:${doc}`;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        await tick();
        await makeDue(key);
      }
      expect((await row(key))!.status).toBe('failed');

      // Администратор повторяет: документ снова в очереди, модель теперь отвечает.
      fakeClassify.mockImplementation(defaultFake);
      calls = [];
      await sql`UPDATE upd_categorizations SET status = 'pending', attempts = 0, next_attempt_at = now()
                 WHERE doc_key = ${key}`;
      await tick();
      expect(calls[0]!.rows.map((r) => r.name).sort()).toEqual([
        'Арматура А500С d12',
        'Бетон товарный В25',
      ]);
      const done = (await row(key))!;
      expect(done.status).toBe('done');
      expect((await lineRows(done.id)).map((l) => l.status).sort()).toEqual([
        'classified',
        'classified',
        'service',
      ]);
    });
  });

  describe('вызовы удались, но ответ модели не годится: код сбоя — причина строки', () => {
    /**
     * Ответ сортировщика БЕЗ ошибки вызова (`status: 'ok'`, `error: null`): у «Бетона» неверный ответ
     * (`reason`), прочие строки определены. `withStep` — есть ли у строки шаг захода 1.
     */
    function invalidAnswer(
      rows: readonly { rowKey: string; name: string; unit: string | null }[],
      reason: 'invalid_choice' | 'missing_answer' | 'unexpected_answer',
      withStep: boolean,
    ): Classification {
      const base = fakeClassification(rows);
      const items = base.items.map((i): ClassificationItem => {
        if (!/Бетон/.test(i.text)) return i;
        return {
          ...i,
          status: 'error',
          reason,
          group: null,
          subgroup: null,
          category: withStep
            ? {
                status: 'error',
                choice: null,
                confidence: null,
                candidate: null,
                alternatives: [],
                noneConfidence: null,
                reason,
              }
            : null,
          subcategory: null,
          subcategorySkipped: withStep ? 'category_not_assigned' : null,
        };
      });
      return { ...base, status: 'ok', items, error: null };
    }

    for (const variant of [
      { reason: 'invalid_choice', withStep: true },
      { reason: 'missing_answer', withStep: false },
    ] as const) {
      it(`${variant.reason}: повтор и пятая неудача пишут эту причину, а не call_failed (шаг у строки: ${variant.withStep})`, async () => {
        fakeClassify.mockImplementation(async ({ rows }) =>
          invalidAnswer(rows, variant.reason, variant.withStep),
        );
        const doc = await edoDoc(AFTER_SINCE);
        await link({ export: doc });
        const key = `edo:${doc}`;

        await tick();
        expect(await row(key)).toMatchObject({
          status: 'pending',
          attempts: 1,
          last_error_code: variant.reason,
        });
        for (let attempt = 2; attempt <= MAX_ATTEMPTS; attempt++) {
          await makeDue(key);
          await tick();
        }
        const failed = (await row(key))!;
        expect(failed).toMatchObject({
          status: 'failed',
          attempts: MAX_ATTEMPTS,
          last_error_code: variant.reason,
        });
        const beton = (await lineRows(failed.id)).find(
          (l) => l.row_key === keyOf('Бетон товарный В25', 'м3'),
        )!;
        expect(beton).toMatchObject({ status: 'failed', reason: variant.reason });
        // Остальные строки определены и сохранены с первой же попытки.
        expect((await lineRows(failed.id)).filter((l) => l.status === 'classified')).toHaveLength(
          1,
        );
      });
    }

    it('ошибка вызова (error не пуст) по-прежнему даёт её код', async () => {
      fakeClassify.mockImplementation(async ({ rows }) => ({
        ...invalidAnswer(rows, 'invalid_choice', true),
        status: 'partial',
        error: { code: 'http_429', message: 'лимит' },
      }));
      const doc = await edoDoc(AFTER_SINCE);
      await link({ export: doc });
      await tick();
      expect(await row(`edo:${doc}`)).toMatchObject({
        status: 'pending',
        last_error_code: 'http_429',
      });
    });
  });

  describe('такт: закрытия, переключатель и остановка', () => {
    it('закрытие, случившееся между двумя захватами одного такта, тоже оповещает приёмки', async () => {
      const first = await edoDoc(AFTER_SINCE);
      const dFirst = await link({ export: first });
      const victim = await edoDoc(AFTER_SINCE);
      const dVictim1 = await link({ export: victim });
      const dVictim2 = await link({ export: victim });
      // Документ «жертвы» уже есть в очереди и закрыт: такт его не берёт.
      await sql`INSERT INTO upd_categorizations (doc_key, export_document_id, status)
                VALUES (${`edo:${victim}`}, ${victim}, 'done')`;

      // Пока обрабатывается первый документ, у «жертвы» истекает аренда пятого исполнителя.
      fakeClassify.mockImplementation(async (args) => {
        await sql`UPDATE upd_categorizations
                     SET status = 'running', attempts = ${MAX_ATTEMPTS - 1},
                         lease_token = gen_random_uuid(), lease_until = now() - interval '1 minute'
                   WHERE doc_key = ${`edo:${victim}`}`;
        return defaultFake(args);
      });

      const result = await tick();
      expect(result).toMatchObject({ processed: 1, expired: 1 });
      expect(await row(`edo:${victim}`)).toMatchObject({
        status: 'failed',
        last_error_code: 'lease_expired',
      });
      // Сначала приёмка первого документа (done), затем — обе приёмки закрытого.
      const sse = sseDeliveries();
      expect(sse[0]).toBe(dFirst);
      expect(sse.slice(1).sort()).toEqual([dVictim1, dVictim2].sort());
    });

    it('выключили функцию, пока шёл первый документ, — остальные документы такта не берутся', async () => {
      const docs = [
        await edoDoc(AFTER_SINCE),
        await edoDoc(AFTER_SINCE),
        await edoDoc(AFTER_SINCE),
      ];
      for (const d of docs) await link({ export: d });
      fakeClassify.mockImplementation(async (args) => {
        await setFeature(false);
        return defaultFake(args);
      });

      const result = await tick();
      expect(result).toMatchObject({ active: true, enrolled: 3, processed: 1 });
      expect(fakeClassify).toHaveBeenCalledTimes(1);
      const statuses = await Promise.all(docs.map(async (d) => (await row(`edo:${d}`))!.status));
      expect(statuses.sort()).toEqual(['done', 'pending', 'pending']);
    });

    it('обход подписей: при выключенной функции документ не возвращается, после включения — возвращается', async () => {
      const src = await srcDoc(AFTER_SINCE, 'parsed', [{ name: 'Песок', unit: 'м3' }]);
      await link({ source: src });
      const key = `src:${src}`;
      await tick();
      expect((await row(key))!.status).toBe('done');
      await addItems(src, [{ name: 'Щебень', unit: 'м3' }]);

      await setFeature(false);
      expect(await requeueChangedSourceDocs(db)).toEqual([]);
      expect((await row(key))!.status).toBe('done');
      await setFeature(true, null);
      expect(await requeueChangedSourceDocs(db)).toEqual([]);

      await setFeature(true);
      const requeued = await requeueChangedSourceDocs(db);
      expect(requeued).toEqual([
        { id: expect.any(String), docKey: key, exportDocumentId: null, sourceDocumentId: src },
      ]);
      expect((await row(key))!.status).toBe('pending');
    });

    it('обход возвращает только документы, ещё привязанные к приёмке: отвязанная карточка ждёт, после привязки — возвращается', async () => {
      const src = await srcDoc(AFTER_SINCE, 'parsed', [{ name: 'Песок', unit: 'м3' }]);
      const delivery = await link({ source: src });
      const key = `src:${src}`;
      await tick();
      expect((await row(key))!.status).toBe('done');

      // Карточку отвязали (в архив уходит только ручная УПД) и отредактировали.
      await sql`DELETE FROM delivery_edo_matches WHERE delivery_id = ${delivery}`;
      await addItems(src, [{ name: 'Щебень', unit: 'м3' }]);
      vi.mocked(publishSseEvent).mockClear();
      expect(await sweepCount()).toBe(0);
      expect(await runSignatureSweep({ db, log: silentLog })).toBe(0);
      expect((await row(key))!.status).toBe('done');
      expect(publishSseEvent).not.toHaveBeenCalled();

      // Привязали снова — следующий обход возвращает документ, модель получает только новую строку.
      const relinked = await link({ source: src });
      expect(await runSignatureSweep({ db, log: silentLog })).toBe(1);
      expect(sseDeliveries()).toEqual([relinked]);
      expect((await row(key))!).toMatchObject({ status: 'pending', attempts: 0 });
      calls = [];
      await tick();
      expect(calls[0]!.rows.map((r) => r.name)).toEqual(['Щебень']);
      expect((await row(key))!.status).toBe('done');
    });

    it('документ, отвязанный ДО захвата, всё равно обрабатывается (проверки привязки при захвате нет)', async () => {
      const src = await srcDoc(AFTER_SINCE, 'parsed', [{ name: 'Песок', unit: 'м3' }]);
      const delivery = await link({ source: src });
      await enrollNewDocuments(db, { since: SINCE });
      await sql`DELETE FROM delivery_edo_matches WHERE delivery_id = ${delivery}`;
      await tick();
      expect((await row(`src:${src}`))!.status).toBe('done');
      expect(calls).toHaveLength(1);
    });

    it('возврат документа обходом оповещает все приёмки документа; без изменений — тишина', async () => {
      const src = await srcDoc(AFTER_SINCE, 'parsed', [{ name: 'Песок', unit: 'м3' }]);
      const d1 = await link({ source: src });
      const d2 = await link({ source: src });
      const d3 = await link({ source: src });
      await tick();
      expect((await row(`src:${src}`))!.status).toBe('done');

      // Ничего не менялось: обход ничего не возвращает и никого не оповещает.
      vi.mocked(publishSseEvent).mockClear();
      expect(await runSignatureSweep({ db, log: silentLog })).toBe(0);
      expect(publishSseEvent).not.toHaveBeenCalled();

      // Строки правили: документ снова `pending` — SSE каждой приёмке.
      await addItems(src, [{ name: 'Щебень', unit: 'м3' }]);
      expect(await runSignatureSweep({ db, log: silentLog })).toBe(1);
      expect(sseDeliveries().sort()).toEqual([d1, d2, d3].sort());
      for (const call of vi.mocked(publishSseEvent).mock.calls) {
        expect(call[0]).toMatchObject({ type: 'delivery_updated', siteId });
      }

      // Повторный обход: документ уже `pending` — тишина.
      vi.mocked(publishSseEvent).mockClear();
      expect(await runSignatureSweep({ db, log: silentLog })).toBe(0);
      expect(publishSseEvent).not.toHaveBeenCalled();
    });

    it('stop() цикла с настоящей удерживаемой арендой: возвращает 1, документ pending без счёта попытки, запоздавшая запись отклонена', async () => {
      const doc = await edoDoc(AFTER_SINCE);
      await link({ export: doc });
      const key = `edo:${doc}`;
      let open!: () => void;
      gate = new Promise<void>((resolve) => (open = resolve));
      const reached = new Promise<void>((resolve) => (entered = resolve));

      const loop = startCategorizationLoop({
        db,
        log: silentLog,
        classify: fakeClassify,
        firstDelayMs: 5,
        tickMs: 30,
        sweepMs: 1000,
      });
      let stopped = false;
      try {
        await reached;
        await waitFor(async () => (await row(key))?.status === 'running');

        expect(await loop.stop()).toBe(1);
        stopped = true;
        const released = (await row(key))!;
        expect(released).toMatchObject({ status: 'pending', attempts: 0, lease_token: null });

        // Исполнитель дочитал ответ — запись не проходит, новых захватов цикл не делает.
        open();
        await new Promise((r) => setTimeout(r, 250));
        expect(await row(key)).toMatchObject({ status: 'pending', attempts: 0, revision: 0 });
        expect(await lineRows(released.id)).toHaveLength(0);
        expect(fakeClassify).toHaveBeenCalledTimes(1);
        expect(publishSseEvent).not.toHaveBeenCalled();
      } finally {
        open();
        if (!stopped) await loop.stop();
      }
    });
  });

  // ── цикл воркера ─────────────────────────────────────────────────────────

  describe('цикл воркера', () => {
    it('singleFlight: пока запуск идёт, следующий пропускается', async () => {
      let open!: () => void;
      const barrier = new Promise<void>((resolve) => (open = resolve));
      let runs = 0;
      const guarded = singleFlight(async () => {
        runs += 1;
        await barrier;
      });
      const first = guarded();
      expect(await guarded()).toBe(false);
      expect(await guarded()).toBe(false);
      open();
      expect(await first).toBe(true);
      expect(runs).toBe(1);
      expect(await guarded()).toBe(true);
      expect(runs).toBe(2);
    });

    it('singleFlight: после ошибки задачи следующий запуск возможен', async () => {
      let n = 0;
      const guarded = singleFlight(async () => {
        n += 1;
        if (n === 1) throw new Error('сбой');
      });
      await expect(guarded()).rejects.toThrow('сбой');
      expect(await guarded()).toBe(true);
    });

    it('цикл сам доводит документ до done и подхватывает правку строк; stop() освобождает аренды', async () => {
      const src = await srcDoc(AFTER_SINCE, 'parsed', [{ name: 'Песок', unit: 'м3' }]);
      await link({ source: src });
      const key = `src:${src}`;
      const loop = startCategorizationLoop({
        db,
        log: silentLog,
        classify: fakeClassify,
        firstDelayMs: 10,
        tickMs: 40,
        sweepMs: 40,
      });
      try {
        await waitFor(async () => (await row(key))?.status === 'done');
        await addItems(src, [{ name: 'Щебень', unit: 'м3' }]);
        await waitFor(async () => (await row(key))?.revision === 2);
        expect(calls.map((c) => c.rows.map((r) => r.name))).toEqual([['Песок'], ['Щебень']]);
      } finally {
        expect(await loop.stop()).toBe(0);
      }
      // После stop() новые документы цикл не берёт (даём дойти такту, который уже шёл).
      await new Promise((r) => setTimeout(r, 150));
      const late = await edoDoc(AFTER_SINCE);
      await link({ export: late });
      await new Promise((r) => setTimeout(r, 200));
      expect(await row(`edo:${late}`)).toBeUndefined();
    });
  });

  // ── сквозной проход через настоящий сортировщик ──────────────────────────

  describe('сквозной проход через настоящий runSorting', () => {
    const DECISIONS_URL = 'https://openrouter.test/api/alpha/decisions';
    const BETON = 'beton_rastvor_puskovaya_smes';
    let fetched: { url: string; body: Record<string, unknown> }[] = [];

    /** Подставной OpenRouter Decisions: «Бетон» — категория BETON, прочее — первая в вопросе. */
    const fakeFetch = vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      fetched.push({ url, body });
      if (url !== DECISIONS_URL)
        throw new Error(`fetch вне подставного OpenRouter: ${url.slice(0, 60)}`);
      const rows = (body.state as { rows: { n: number; name: string }[] }).rows;
      const questions = body.questions as Record<string, { criteria: Record<string, string> }>;
      const answers = Object.fromEntries(
        Object.entries(questions).map(([key, q]) => {
          const codes = Object.keys(q.criteria).filter((c) => c !== CLASSIFICATION_NONE_KEY);
          const name = rows.find((r) => `r${r.n}` === key)?.name ?? '';
          const choice = codes.includes(BETON) && /Бетон/.test(name) ? BETON : codes[0]!;
          const probabilities = Object.fromEntries(
            Object.keys(q.criteria).map((c) => [c, c === choice ? 0.9 : 0.001]),
          );
          return [key, { type: 'choice', choice, probabilities }];
        }),
      );
      return Response.json({
        id: `gen-dec-${fetched.length}`,
        model: body.model,
        provider: 'Fake',
        answers,
        usage: { input_tokens: 100, output_tokens: 0, cost: 0.000002 },
      });
    });

    it('вывод сортировщика сохраняется: коды, уверенности, шаги, версия справочника, учёт; журнал — upd_auto', async () => {
      fetched = [];
      vi.stubGlobal('fetch', fakeFetch);
      const lines: string[] = [];
      const capture = pino(
        { level: 'info' },
        new Writable({
          write(chunk, _enc, cb) {
            lines.push(String(chunk));
            cb();
          },
        }),
      ) as unknown as FastifyBaseLogger;

      const doc = await edoDoc(AFTER_SINCE);
      const delivery = await link({ export: doc });
      // Без injected classify — настоящий runSorting.
      const result = await runCategorizationTick({ db, log: capture });
      expect(result).toMatchObject({ enrolled: 1, processed: 1 });

      // Два захода только у «Бетона» (у категории есть подкатегории): 1 + 1 вызов; услуга — не в модель.
      expect(fetched.map((f) => f.url)).toEqual([DECISIONS_URL, DECISIONS_URL]);
      const askedNames = fetched.flatMap((f) =>
        (f.body.state as { rows: { name: string }[] }).rows.map((r) => r.name),
      );
      expect(askedNames).not.toContain('Доставка');
      expect(askedNames).toContain('Бетон товарный В25');

      const d = (await row(`edo:${doc}`))!;
      expect(d).toMatchObject({
        status: 'done',
        revision: 1,
        decision_model: 'perplexity/pplx-decider-v1.2',
        calls: 2,
        input_tokens: 200,
      });
      expect(d.directory_version).toBeTruthy();
      expect(d.thresholds).toEqual({
        category: { floor: 0.02, lowConfidence: 0.6 },
        subcategory: { floor: 0.02, lowConfidence: 0.6 },
      });

      const stored = await lineRows(d.id);
      const byKey = new Map(stored.map((l) => [l.row_key, l]));
      const beton = byKey.get(keyOf('Бетон товарный В25', 'м3'))!;
      expect(beton).toMatchObject({
        status: 'classified',
        reason: null,
        category_code: BETON,
        subcategory_skipped: null,
        directory_version: d.directory_version,
      });
      expect(beton.subcategory_code).toEqual(expect.any(String));
      expect(Number(beton.category_confidence)).toBe(0.9);
      expect(Number(beton.subcategory_confidence)).toBe(0.9);
      expect(beton.steps).toMatchObject({
        category: { status: 'classified', choice: { code: BETON } },
        subcategory: { status: 'classified' },
      });
      // Первая категория вопроса — без подкатегорий: заход 2 не шёл.
      const armatura = byKey.get(keyOf('Арматура А500С d12', 'т'))!;
      expect(armatura).toMatchObject({
        status: 'classified',
        category_code: 'armatura',
        subcategory_code: null,
        subcategory_confidence: null,
        subcategory_skipped: 'no_subcategories',
      });
      expect(byKey.get(keyOf('Доставка', 'усл', true))).toMatchObject({ status: 'service' });
      expect(sseDeliveries()).toEqual([delivery]);

      // Журнал сортировщика — с источником upd_auto, без наименований и ключа.
      const run = lines.map((l) => JSON.parse(l)).find((l) => l.msg === 'sorting: прогон');
      expect(run.sorting).toMatchObject({ source: 'upd_auto', rows: 2, status: 'ok' });
      const logText = lines.join('');
      expect(logText).not.toContain('Бетон товарный');
      expect(logText).not.toContain('sk-or-test-RUNNER-SECRET-42');
    });

    it('нет ключа OpenRouter — документ в повторе sorting_not_configured, сети нет', async () => {
      fetched = [];
      vi.stubGlobal('fetch', fakeFetch);
      creds.ok = false;
      const doc = await edoDoc(AFTER_SINCE);
      await link({ export: doc });
      await runCategorizationTick({ db, log: silentLog });
      expect(fetched).toEqual([]);
      expect(await row(`edo:${doc}`)).toMatchObject({
        status: 'pending',
        attempts: 1,
        last_error_code: 'sorting_not_configured',
      });
    });
  });
});
