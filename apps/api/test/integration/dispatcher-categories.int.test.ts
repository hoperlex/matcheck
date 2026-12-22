/**
 * Категории строк УПД в ② «Проверено» (автокатегоризация УПД, этап Э3) на настоящем PostgreSQL.
 *
 * Обещания, которые проверяются базой, а не чтением кода:
 *   - новая привязанная УПД без строки очереди — `pending`; при включённой функции причина
 *     `categories_pending` не даёт поставить ②, при выключенной её нет; `running` — тоже `pending`;
 *   - документ `done` (исполнитель на поддельном сортировщике): причины нет, в снимке ② коды и
 *     названия категорий строк — у УПД реестра и у ручной УПД; ключ строки в теле равен ключу
 *     исполнителя (в том числе у строки-услуги); хеш снимка переживает запись в jsonb;
 *   - `failed`: предупреждение `categories_failed`, ② ставится, строки без итога — `failed`;
 *   - «Повторить» после ② делает её устаревшей; категории, дослан­ные после ②, — тоже;
 *   - ручная УПД `done`, у которой правкой появилась строка без итога, — `pending` и причина
 *     (обход подписей вернёт её в очередь в течение минуты); у не распознанной / в архиве — нет;
 *   - УПД «Материалы подрядчика» в 1С не уходит: ни полей, ни причины, итог её категоризации ②
 *     не устаревает;
 *   - старые документы и ② без категорий: после включения функции ② свежа, отпечаток прежний;
 *   - число запросов чтения категорий не растёт с числом приёмок;
 *   - название категории в снимке — на момент ②, переименование ② не устаревает;
 *   - выдача 1С по HTTP (`/deliveries/:id`, `?ids=`, `by-number`) и `readDeliveriesV3` (Э4,
 *     черновик): поля категорий есть всегда — со значениями у документа «в работе», `null` /
 *     `not_categorized` у старого; и из снимка, и из предпросмотра по базе; хеш и ack прежние;
 *     версия 2 категорий не знает.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<своя база>
 * Без переменной набор пропускается. Живых вызовов нет: сортировщик — поддельный, S3 — в памяти.
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import { eq, sql as drSql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Classification, ClassificationItem } from '@matcheck/contracts';
import * as schema from '../../src/db/schema.js';
import { edoExportDocuments } from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import authPlugin from '../../src/plugins/auth.js';
import type { AuthUser } from '../../src/plugins/auth.js';
import { deliveryRoutes } from '../../src/routes/deliveries.js';
import { sourceDocumentRoutes } from '../../src/routes/source-documents.js';
import { integrationTokenRoutes } from '../../src/routes/integration-token.js';
import { integrationOnecRoutes } from '../../src/routes/integration-onec.js';
import { hashClientSecret } from '../../src/domain/auth/service-accounts.js';
import {
  dispatcherState,
  revokeVerification,
  verificationStaleness,
  verifyDelivery,
} from '../../src/domain/dispatcher/stages.js';
import {
  buildVerifiedBodies,
  snapshotHash,
  verificationFingerprint,
  type ReadExportLines,
  type VerifiedBody,
} from '../../src/domain/dispatcher/verified-body.js';
import { readExportItems } from '../../src/domain/edo/linked-edo-items.js';
import { detectChangesV3, readDeliveriesV3 } from '../../src/domain/onec/v3.js';
import {
  AUTO_UPD_ENABLED_KEY,
  AUTO_UPD_SINCE_KEY,
} from '../../src/domain/settings/app-settings.js';
import {
  processClaimed,
  requeueChangedSourceDocs,
  type ClassifyFn,
} from '../../src/domain/upd-categorization/runner.js';
import { currentLinesSignatureSql } from '../../src/domain/upd-categorization/signature.js';
import { retryFailed, type Claimed } from '../../src/domain/upd-categorization/store.js';
import { itemRowKey } from '../../src/domain/upd-categorization/portal.js';
import { effectiveEdoMatchPurpose } from '../../src/domain/upd-categorization/purpose-scope.js';
import { categorizationRowKey } from '../../src/domain/upd-categorization/row-key.js';
import type * as S3Signer from '../../src/domain/storage/s3.signer.js';
import type * as RedisBridge from '../../src/domain/sse/redis-bridge.js';
import { forbidLiveFetch } from '../helpers/sorting-fakes.js';

// Обход подписей читает настройки модульным db (domain/settings/app-settings.ts), он создаётся на
// импорте — до любого beforeAll, поэтому подменяем DATABASE_URL заранее (как в runner.int).
vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
});

/** Файлы «хранилища» по ключу; нет ключа — чтение падает, как 404 у S3. */
const s3 = vi.hoisted(() => ({ files: new Map<string, Buffer>() }));

vi.mock('../../src/domain/storage/s3.signer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof S3Signer>()),
  getObject: vi.fn(async (key: string) => {
    const file = s3.files.get(key);
    if (!file) throw new Error(`S3 GET ${key} failed: HTTP 404`);
    return file;
  }),
}));
vi.mock('../../src/domain/sse/redis-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof RedisBridge>()),
  publishSseEvent: vi.fn(async () => undefined),
}));

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const RUN = String(Date.now()).slice(-8);
const CLIENT_ID = `dcat-${RUN}`;
const SECRET = `mcs_dcat_secret_${RUN}_0123456789abcdef0123456789`;
/** Далёкое будущее: чужие документы тестовой базы в набор не попадают. */
const SINCE = '2095-06-01T00:00:00.000Z';
const NEW_AT = '2095-06-02T09:00:00Z';
const OLD_AT = '2095-05-01T09:00:00Z';

const silentLog = {
  warn: () => undefined,
  error: () => undefined,
  info: () => undefined,
  child: () => silentLog,
} as unknown as FastifyBaseLogger;

/** Строка товара УПД; `kind` — ПрТовРаб (1 — имущество, 3 — услуга). */
const xmlRow = (n: number, name: string, unit: string, kind = 1) =>
  `      <СведТов НомСтр="${n}" НаимТов="${name}" НаимЕдИзм="${unit}" КолТов="1" ЦенаТов="100"
               СтТовБезНДС="100" НалСт="22%" СтТовУчНал="122">
        <СумНал><СумНал>22</СумНал></СумНал>
        <ДопСведТов ПрТовРаб="${kind}"/>
      </СведТов>`;

function utd(rows: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Файл ИдФайл="ON_NSCHFDOPPR_${RUN}" ВерсФорм="5.03">
  <Документ КНД="1115131" Функция="СЧФДОП">
    <СвСчФакт НомерДок="К-${RUN}" ДатаДок="23.10.2095">
      <СвПрод><ИдСв><СвЮЛУч НаимОрг="ООО «Поставщик»" ИННЮЛ="7701677700" КПП="770101001"/></ИдСв></СвПрод>
    </СвСчФакт>
    <ТаблСчФакт>
${rows}
      <ВсегоОпл СтТовБезНДСВсего="100" СтТовУчНалВсего="122"><СумНалВсего><СумНал>22</СумНал></СумНалВсего></ВсегоОпл>
    </ТаблСчФакт>
  </Документ>
</Файл>`;
}

const ARMATURA = { name: 'Арматура А500С d12', unit: 'т' };
const DELIVERY_SERVICE = { name: 'Доставка', unit: 'усл' };
const BLOCK = { name: 'Блок газобетонный D500', unit: 'м3' };
const EDO_XML = utd(
  [
    xmlRow(1, ARMATURA.name, ARMATURA.unit),
    xmlRow(2, DELIVERY_SERVICE.name, DELIVERY_SERVICE.unit, 3),
  ].join('\n'),
);
const keyOf = (row: { name: string; unit: string }, service = false) =>
  categorizationRowKey({ name: row.name, unit: row.unit, service });

type BodyLine = {
  name: string;
  categoryStatus?: string;
  category?: { code: string; name: string } | null;
  subcategory?: { code: string; name: string } | null;
};
type BodyDoc = {
  key: string;
  categorization?: { state: string; revision: number };
  lines: BodyLine[];
};

suite('категории строк УПД в ② «Проверено» (реальный PostgreSQL)', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let appV2: FastifyInstance;
  /** Маршруты приёмки (портал): строки привязанной УПД с категориями. */
  let appPortal: FastifyInstance;
  /** Маршрут правки документа из карточки (PATCH /api/v1/source-documents/:id). */
  let appDocs: FastifyInstance;
  let sql: ReturnType<typeof postgres>;
  let db: Db;
  let savedSettings: { key: string; value: unknown }[] = [];

  const siteId = randomUUID();
  const userId = randomUUID();
  const accountId = randomUUID();
  const serviceAccountId = randomUUID();
  const molId = randomUUID();
  let confirmedStatus = '';
  const created: string[] = [];

  // Свои записи справочника: код `^[a-z0-9_]{1,32}$`.
  const CAT = `dcc${RUN}`;
  const SUB = `dcs${RUN}`;

  // ── посев ───────────────────────────────────────────────────────────────

  async function putSetting(key: string, value: unknown) {
    await sql`INSERT INTO settings (key, value) VALUES (${key}, ${JSON.stringify(value)}::jsonb)
                ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  }
  async function clearSettings() {
    await sql`DELETE FROM settings WHERE key IN (${AUTO_UPD_ENABLED_KEY}, ${AUTO_UPD_SINCE_KEY})`;
  }
  /** Функцию включали в момент `since`; `enabled` — переключатель. */
  async function setFeature(enabled: boolean, since: string | null = SINCE) {
    await clearSettings();
    if (since !== null) await putSetting(AUTO_UPD_SINCE_KEY, since);
    await putSetting(AUTO_UPD_ENABLED_KEY, enabled);
  }

  /** Подтверждённая приёмка с ①, получатель — МОЛ. */
  async function delivery(
    purpose: string | null = 'tolling_act',
    opts: { recipient?: boolean } = {},
  ) {
    const id = randomUUID();
    created.push(id);
    await sql`INSERT INTO deliveries (id, site_id, status_id, confirmed_by_mol_at, purpose, recipient_mol_id, dispatcher_checked_at)
      VALUES (${id}, ${siteId}, ${confirmedStatus}, clock_timestamp(), ${purpose},
              ${opts.recipient === false ? null : molId}, now())`;
    return id;
  }

  /**
   * Строка реестра ЭДО с XML в «хранилище»; привязана к приёмке тем же моментом `receivedAt`:
   * «новый» — по времени привязки (хотфикс 11.12.2026), `NEW_AT` — новая, `OLD_AT` — старая.
   */
  async function edoDoc(deliveryId: string, receivedAt = NEW_AT, xml = EDO_XML) {
    const id = randomUUID();
    const key = `edo-export/dcat/${id}.xml`;
    const buf = Buffer.from(xml, 'utf8');
    s3.files.set(key, buf);
    await sql`INSERT INTO edo_export_documents
          (id, edo_account_id, message_id, entity_id, document_type, document_number, document_date,
           supplier_inn, supplier_name, status, s3_key, content_sha256, size_bytes, received_at)
        VALUES (${id}, ${accountId}, ${`m-${id}`}, ${`e-${id}`}, 'UniversalTransferDocument',
                ${`К-${RUN}`}, '2095-06-02', '7701677700', 'ООО «Поставщик»', 'stored', ${key},
                ${id.replace(/-/g, '').padEnd(64, '0')}, ${buf.length}, ${receivedAt})`;
    await sql`INSERT INTO delivery_edo_matches (delivery_id, export_document_id, linked_by_user_id, linked_at)
                VALUES (${deliveryId}, ${id}, ${userId}, ${receivedAt}::timestamptz)`;
    return { id, docKey: `edo:${id}` };
  }

  /** УПД, загруженная вручную вместо ЭДО (0165), с позициями; привязана к приёмке моментом `createdAt`. */
  async function srcDoc(
    deliveryId: string,
    o: {
      createdAt?: string;
      status?: string;
      items?: { name: string; unit: string; kind?: number | null }[];
    } = {},
  ) {
    const id = randomUUID();
    const matchId = randomUUID();
    await sql`INSERT INTO source_documents (id, kind, direction, status, origin, site_id, doc_number, doc_date,
                                            supplier_inn_raw, total_sum, vat_sum, content_hash, legal_upload_delivery_id, created_at)
      VALUES (${id}, 'upd', 'inbound', ${o.status ?? 'parsed'}, 'manual_pdf', ${siteId}, ${`С-${RUN}`}, '2095-06-02',
              '7716965027', 90000, 15000, ${'a'.repeat(64)}, ${deliveryId}, ${o.createdAt ?? NEW_AT})`;
    await sql`INSERT INTO source_document_attachments (source_document_id, s3_key, filename, mime_type, size_bytes, role)
      VALUES (${id}, ${`source-documents/${id}/source.pdf`}, 'upd.pdf', 'application/pdf', 10, 'original')`;
    let lineNo = 0;
    for (const it of o.items ?? [BLOCK]) {
      lineNo += 1;
      await addItem(id, it, lineNo);
    }
    await sql`INSERT INTO delivery_edo_matches (id, delivery_id, source_document_id, linked_by_user_id, linked_at)
                VALUES (${matchId}, ${deliveryId}, ${id}, ${userId}, ${o.createdAt ?? NEW_AT}::timestamptz)`;
    return { id, matchId, docKey: `src:${id}` };
  }

  /** `kind` — ПрТовРаб позиции (`item_kind`, 0170): у ручной XML-УПД и карточки Диадока; нет — NULL. */
  async function addItem(
    sourceId: string,
    it: { name: string; unit: string; kind?: number | null },
    lineNo: number,
  ) {
    await sql`INSERT INTO source_document_items (source_document_id, line_no, name_raw, qty, unit, price, sum, vat_rate, vat_sum, item_kind)
      VALUES (${sourceId}, ${lineNo}, ${it.name}, 1, ${it.unit}, 100, 120, 20, 20, ${it.kind ?? null})`;
  }

  /** Строка очереди документа (то, что обход воркера создал бы сам). */
  async function queueRow(
    doc: { docKey: string; id: string },
    status: 'pending' | 'running' | 'done' | 'failed' | 'skipped',
    revision = 0,
    /**
     * Подпись строк ручной УПД: `live` (по умолчанию) — равна текущей, как у документа, который
     * исполнитель закрыл по этим позициям; `none` — не записана, для обхода подписей документ
     * устарел.
     */
    signature: 'live' | 'none' = 'live',
  ): Promise<string> {
    const id = randomUUID();
    const isEdo = doc.docKey.startsWith('edo:');
    const running = status === 'running';
    await sql`INSERT INTO upd_categorizations
          (id, doc_key, export_document_id, source_document_id, status, revision, attempts,
           next_attempt_at, lease_token, lease_until, directory_version)
        VALUES (${id}, ${doc.docKey}, ${isEdo ? doc.id : null}, ${isEdo ? null : doc.id}, ${status}, ${revision}, 0,
                ${status === 'failed' ? sql`now() + interval '1 hour'` : sql`now()`},
                ${running ? randomUUID() : null},
                ${running ? sql`now() + interval '15 minutes'` : null},
                ${`sha256:dir-${RUN}`})`;
    if (!isEdo && signature === 'live') {
      await db.execute(drSql`
        UPDATE upd_categorizations
           SET lines_signature = ${currentLinesSignatureSql(drSql`upd_categorizations.source_document_id`)}
         WHERE id = ${id}`);
    }
    return id;
  }

  async function storedLine(
    categorizationId: string,
    rowKey: string,
    code: string | null,
    status = 'classified',
  ) {
    await sql`INSERT INTO upd_categorization_lines
          (categorization_id, row_key, status, reason, category_code, category_confidence, steps, revision)
        VALUES (${categorizationId}, ${rowKey}, ${status}, null, ${code}, ${code ? 0.9 : null},
                ${JSON.stringify({ category: null, subcategory: null })}::jsonb, 1)`;
  }

  // ── исполнитель на поддельном сортировщике ───────────────────────────────

  /** Строки, которые дошли до сортировщика (по вызовам). */
  let classifyCalls: { rowKey: string; name: string; unit: string | null }[][] = [];

  const fakeClassify: ClassifyFn = async ({ rows }) => {
    classifyCalls.push(rows.map((r) => ({ ...r })));
    const step = (code: string, confidence: number) => ({
      status: 'classified' as const,
      choice: { code, name: code },
      confidence,
      candidate: null,
      alternatives: [],
      noneConfidence: 0.01,
      reason: null,
    });
    const items: ClassificationItem[] = rows.map((r, i) => ({
      rowKey: r.rowKey,
      n: i + 1,
      text: r.name,
      unit: r.unit,
      status: 'classified',
      reason: null,
      group: { code: CAT, name: CAT },
      subgroup: { code: SUB, name: SUB },
      category: step(CAT, 0.9),
      subcategory: step(SUB, 0.8),
      subcategorySkipped: null,
    }));
    return {
      status: 'ok',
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
        classified: items.length,
        lowConfidence: 0,
        unclassified: 0,
        errors: 0,
      },
      items,
      usage: {
        calls: 2,
        inputTokens: 100,
        costUsd: 0.000002,
        callsByPass: { category: 1, subcategory: 1 },
      },
      durationMs: 1,
      error: null,
    } as Classification;
  };

  /** Исполнитель берёт документ с арендой и обрабатывает его (как такт воркера, но по одному документу). */
  async function runWorker(docKey: string, expected: 'done' | 'skipped' = 'done'): Promise<void> {
    const leaseToken = randomUUID();
    const [claimed] = await sql<
      {
        id: string;
        export_document_id: string | null;
        source_document_id: string | null;
        attempts: number;
        revision: number;
        lines_signature: string | null;
      }[]
    >`UPDATE upd_categorizations
           SET status = 'running', lease_token = ${leaseToken}, lease_until = now() + interval '15 minutes'
         WHERE doc_key = ${docKey}
         RETURNING id, export_document_id, source_document_id, attempts, revision, lines_signature`;
    const input: Claimed = {
      id: claimed!.id,
      docKey,
      exportDocumentId: claimed!.export_document_id,
      sourceDocumentId: claimed!.source_document_id,
      leaseToken,
      attempts: claimed!.attempts,
      revision: claimed!.revision,
      linesSignature: claimed!.lines_signature,
      takeover: false,
    };
    expect(
      await processClaimed({ db, log: silentLog, claimed: input, classify: fakeClassify }),
    ).toBe(expected);
  }

  /** Документ встаёт в очередь и исполнитель его закрывает: `done`, ревизия растёт. */
  async function enrollAndRun(doc: { docKey: string; id: string }) {
    await queueRow(doc, 'pending');
    await runWorker(doc.docKey);
  }

  // ── чтение ────────────────────────────────────────────────────────────────

  const readExport: ReadExportLines = async (edo) => {
    const [doc] = await db
      .select({
        id: edoExportDocuments.id,
        status: edoExportDocuments.status,
        s3Key: edoExportDocuments.s3Key,
        sizeBytes: edoExportDocuments.sizeBytes,
        linesIndexedAt: edoExportDocuments.linesIndexedAt,
      })
      .from(edoExportDocuments)
      .where(eq(edoExportDocuments.id, edo.exportDocumentId!))
      .limit(1);
    return readExportItems(doc!, { log: silentLog });
  };

  const codesOf = (items: { code: string }[]) => items.map((i) => i.code);
  /**
   * Предупреждения автокатегоризации. Остальные (счёт-фактура УПД, 0171: у тестовых УПД статус
   * не определён) к предмету тестов не относятся.
   */
  const categoryWarnings = <T extends { code: string }>(items: T[]) =>
    items.filter((i) => i.code.startsWith('categories_'));

  /** ② тем же путём, что кнопка в карточке. */
  async function verify(deliveryId: string) {
    const state = await dispatcherState(db, deliveryId);
    expect(state!.blockers).toEqual([]);
    await verifyDelivery(db, {
      deliveryId,
      expectedFingerprint: state!.fingerprint,
      actorUserId: userId,
      readExport,
    });
  }

  async function stored(deliveryId: string) {
    const [row] = await sql<
      { snapshot: VerifiedBody & { documents: BodyDoc[] }; snapshot_hash: string }[]
    >`
      SELECT v.snapshot, v.snapshot_hash FROM deliveries d
        JOIN delivery_dispatcher_verifications v ON v.id = d.dispatcher_verification_id
       WHERE d.id = ${deliveryId}`;
    return row!;
  }

  const stale = async (deliveryId: string) =>
    (await verificationStaleness(db, [deliveryId])).get(deliveryId);

  /** Тело приёмки «как у диспетчера»: полное (строки реестра читаются) или лёгкое (только база). */
  async function liveBody(deliveryId: string, full = false) {
    const result = (await buildVerifiedBodies(db, [deliveryId], full ? { readExport } : {})).get(
      deliveryId,
    )!;
    return { ...result, docs: result.body.documents as unknown as BodyDoc[] };
  }

  const docOf = (docs: BodyDoc[], prefix: string) => docs.find((d) => d.key.startsWith(prefix))!;
  const lineOf = (d: BodyDoc, name: string) => d.lines.find((l) => l.name === name)!;

  // ── HTTP 1С ───────────────────────────────────────────────────────────────

  async function buildApp(version: 2 | 3): Promise<FastifyInstance> {
    const a = Fastify();
    a.setValidatorCompiler(validatorCompiler);
    a.setSerializerCompiler(serializerCompiler);
    await a.register(cookie);
    a.decorate('db', db as never);
    a.decorate('redis', {
      incr: async () => 1,
      expire: async () => 1,
      ttl: async () => 1,
    } as never);
    await a.register(authPlugin, { integrationEnabled: () => true });
    await a.register(integrationTokenRoutes, { enabled: () => true });
    await a.register(integrationOnecRoutes, {
      exportSince: () => '2000-01-01T00:00:00.000Z',
      windowDays: () => 30,
      payloadVersion: () => version,
      readObject: async () => {
        throw new Error('no such key');
      },
    });
    await a.ready();
    return a;
  }

  async function token(a: FastifyInstance): Promise<string> {
    const res = await a.inject({
      method: 'POST',
      url: '/api/v1/public/integration/token',
      payload: { grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: SECRET },
    });
    expect(res.statusCode).toBe(200);
    return res.json().access_token as string;
  }
  const get = (a: FastifyInstance, url: string, tok: string) =>
    a.inject({ method: 'GET', url, headers: { authorization: `Bearer ${tok}` } });

  async function ack(a: FastifyInstance, tok: string, id: string, contentHash: string) {
    const res = await a.inject({
      method: 'POST',
      url: '/api/v1/integration/1c/deliveries/ack',
      headers: { authorization: `Bearer ${tok}` },
      payload: { items: [{ id, contentHash, hashVersion: 3 }] },
    });
    expect(res.json().results[0].result).toBe('ok');
  }

  // ── подготовка и уборка ────────────────────────────────────────────────────

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 6 });
    db = drizzle(sql, { schema, casing: 'snake_case' }) as unknown as Db;
    app = await buildApp(3);
    appV2 = await buildApp(2);
    appPortal = Fastify({ logger: false });
    appPortal.setValidatorCompiler(validatorCompiler);
    appPortal.setSerializerCompiler(serializerCompiler);
    appPortal.decorate('db', db as never);
    appPortal.decorate('authenticate', async (req: { user?: AuthUser }) => {
      req.user = { id: randomUUID(), role: 'admin', siteId: null } as unknown as AuthUser;
    });
    appPortal.decorate('authorize', () => async () => undefined);
    await appPortal.register(deliveryRoutes);
    await appPortal.ready();
    appDocs = Fastify({ logger: false });
    appDocs.setValidatorCompiler(validatorCompiler);
    appDocs.setSerializerCompiler(serializerCompiler);
    await appDocs.register(multipart, { limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
    appDocs.decorate('db', db as never);
    appDocs.decorate('queues', {
      updParse: { add: vi.fn() },
      s3Cleanup: { add: vi.fn() },
    } as never);
    appDocs.decorate('authenticate', async (req: { user?: AuthUser }) => {
      req.user = { id: userId, role: 'admin', siteId: null } as unknown as AuthUser;
    });
    appDocs.decorate('authorize', () => async () => undefined);
    await appDocs.register(sourceDocumentRoutes);
    await appDocs.ready();

    await sql`INSERT INTO sites (id, code, name) VALUES (${siteId}, ${`DC${RUN.slice(0, 6)}`}, 'Категории в ②')`;
    await sql`INSERT INTO users (id, email, password_hash, role) VALUES (${userId}, ${`dcat-${RUN}@t.local`}, 'x', 'monitor')`;
    await sql`INSERT INTO responsible_persons (id, full_name) VALUES (${molId}, 'МОЛ категорий')`;
    await sql`INSERT INTO edo_accounts (id, provider, auth_mode, name, credentials_encrypted, box_id)
                VALUES (${accountId}, 'sbis', 'sbis_service_key', ${`СБИС ${RUN}`}, '{}', ${`sbis-${RUN}`})`;
    await sql`INSERT INTO service_accounts (id, client_id, name, secret_hash, scopes)
              VALUES (${serviceAccountId}, ${CLIENT_ID}, '1С категории', ${hashClientSecret(SECRET)},
                      string_to_array('onec.deliveries:read,onec.deliveries:ack', ','))`;
    const [st] = await sql<{ id: string }[]>`
      SELECT id FROM statuses WHERE entity_type = 'delivery' AND code = 'confirmed_mol' LIMIT 1`;
    confirmedStatus = st!.id;
    // Справочник: категория с подкатегорией.
    const catId = randomUUID();
    await sql`INSERT INTO sort_categories (id, code, name, sort_order) VALUES (${catId}, ${CAT}, 'КАТЕГОРИЯ ОДИН', 9001)`;
    await sql`INSERT INTO sort_categories (id, parent_id, code, name, sort_order)
                VALUES (${randomUUID()}, ${catId}, ${SUB}, 'ПОДКАТЕГОРИЯ ОДИН', 1)`;

    savedSettings = await sql<{ key: string; value: unknown }[]>`
        SELECT key, value FROM settings WHERE key IN (${AUTO_UPD_ENABLED_KEY}, ${AUTO_UPD_SINCE_KEY})`;
    await clearSettings();
  });

  beforeEach(async () => {
    await clearSettings();
    s3.files.clear();
    classifyCalls = [];
    forbidLiveFetch();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await clearSettings();
    await sql`UPDATE sort_categories SET name = 'КАТЕГОРИЯ ОДИН' WHERE code = ${CAT}`;
  });

  afterAll(async () => {
    await app?.close();
    await appV2?.close();
    await appPortal?.close();
    await appDocs?.close();
    if (!sql) return;
    await sql`DELETE FROM delivery_onec_exports WHERE delivery_id = ANY(${created})`;
    await sql`DELETE FROM delivery_edo_matches WHERE delivery_id = ANY(${created})`;
    await sql`UPDATE deliveries SET dispatcher_verification_id = NULL, dispatcher_verified_at = NULL WHERE id = ANY(${created})`;
    await sql`DELETE FROM delivery_dispatcher_events WHERE delivery_id = ANY(${created})`;
    await sql`DELETE FROM deliveries WHERE id = ANY(${created})`;
    await sql`DELETE FROM edo_export_documents WHERE edo_account_id = ${accountId}`;
    await sql`DELETE FROM source_documents WHERE site_id = ${siteId}`;
    await sql`DELETE FROM materials WHERE name LIKE ${`%${RUN}%`}`;
    await sql`DELETE FROM edo_accounts WHERE id = ${accountId}`;
    await sql`DELETE FROM service_accounts WHERE id = ${serviceAccountId}`;
    await sql`DELETE FROM auth_events WHERE meta->>'clientId' = ${CLIENT_ID}`;
    await sql`DELETE FROM sort_categories WHERE code IN (${SUB}, ${CAT})`;
    await sql`DELETE FROM responsible_persons WHERE id = ${molId}`;
    await sql`DELETE FROM users WHERE id = ${userId}`;
    await sql`DELETE FROM sites WHERE id = ${siteId}`;
    await clearSettings();
    for (const s of savedSettings) await putSetting(s.key, s.value);
    await sql.end({ timeout: 5 });
  });

  // ── причина ② ──────────────────────────────────────────────────────────────

  describe('новая привязанная УПД: pending и причина ②', () => {
    it('ручная УПД без строки очереди, функция включена: pending, причина с номером УПД, ② не ставится', async () => {
      await setFeature(true);
      const id = await delivery();
      await srcDoc(id);

      const state = await dispatcherState(db, id);
      expect(state!.blockers).toEqual([
        {
          code: 'categories_pending',
          message:
            'Категории строк УПД № С-' + RUN + ' (вручную) ещё определяются — обычно до минуты',
        },
      ]);
      const { docs, autoUpdEnabled } = await liveBody(id);
      expect(autoUpdEnabled).toBe(true);
      expect(docs[0]!.categorization).toEqual({ state: 'pending', revision: 0 });
      expect(docs[0]!.lines[0]).toMatchObject({
        name: BLOCK.name,
        categoryStatus: 'pending',
        category: null,
        subcategory: null,
      });

      await expect(
        verifyDelivery(db, {
          deliveryId: id,
          expectedFingerprint: state!.fingerprint,
          actorUserId: userId,
          readExport,
        }),
      ).rejects.toMatchObject({ status: 422, code: 'categories_pending' });
      expect(
        await sql`SELECT 1 FROM deliveries WHERE id = ${id} AND dispatcher_verification_id IS NOT NULL`,
      ).toHaveLength(0);
    });

    it('функция выключена: документ в работе (since задан) тоже pending, но причины нет — ② ставится', async () => {
      await setFeature(false);
      const id = await delivery();
      await srcDoc(id);

      const state = await dispatcherState(db, id);
      expect(state!.blockers).toEqual([]);
      expect(categoryWarnings(state!.warnings)).toEqual([]);
      expect((await liveBody(id)).autoUpdEnabled).toBe(false);
      await verify(id);
      const snap = (await stored(id)).snapshot;
      expect(snap.documents[0]!.categorization).toEqual({ state: 'pending', revision: 0 });
    });

    it('since не задан (функцию ни разу не включали): полей нет, причины нет', async () => {
      const id = await delivery();
      await srcDoc(id);
      const { docs } = await liveBody(id);
      expect(Object.keys(docs[0]!)).not.toContain('categorization');
      expect(Object.keys(docs[0]!.lines[0]!)).not.toContain('categoryStatus');
      expect((await dispatcherState(db, id))!.blockers).toEqual([]);
    });

    it('новая УПД реестра без строки очереди и документ running — pending и причина (лёгкий режим)', async () => {
      await setFeature(true);
      const id = await delivery();
      const edo = await edoDoc(id);

      expect(codesOf((await dispatcherState(db, id))!.blockers)).toEqual(['categories_pending']);
      expect((await liveBody(id)).docs[0]!.categorization).toEqual({
        state: 'pending',
        revision: 0,
      });

      await queueRow(edo, 'running', 3);
      const running = await liveBody(id);
      expect(running.docs[0]!.categorization).toEqual({ state: 'pending', revision: 3 });
      expect(codesOf((await dispatcherState(db, id))!.blockers)).toEqual(['categories_pending']);
    });
  });

  describe('документ done: причины нет, категории в снимке ②', () => {
    it('исполнитель закрыл УПД реестра и ручную УПД: ключи строк в теле равны ключам исполнителя', async () => {
      await setFeature(true);
      const id = await delivery();
      const edo = await edoDoc(id);
      const src = await srcDoc(id, { items: [BLOCK, ARMATURA] });
      await enrollAndRun(edo);
      await enrollAndRun(src);

      const state = await dispatcherState(db, id);
      expect(state!.blockers).toEqual([]);
      expect(categoryWarnings(state!.warnings)).toEqual([]);
      await verify(id);

      const { snapshot, snapshot_hash: hash } = await stored(id);
      const edoBody = docOf(snapshot.documents, 'edo:');
      expect(edoBody.categorization).toEqual({ state: 'done', revision: 1 });
      expect(lineOf(edoBody, ARMATURA.name)).toMatchObject({
        categoryStatus: 'classified',
        category: { code: CAT, name: 'КАТЕГОРИЯ ОДИН' },
        subcategory: { code: SUB, name: 'ПОДКАТЕГОРИЯ ОДИН' },
      });
      // Услуга (ПрТовРаб 3): итог `service`, категории нет — ключ с признаком «услуга» совпал.
      expect(lineOf(edoBody, DELIVERY_SERVICE.name)).toMatchObject({
        categoryStatus: 'service',
        category: null,
        subcategory: null,
      });
      const srcBody = docOf(snapshot.documents, 'manual:');
      expect(srcBody.categorization).toEqual({ state: 'done', revision: 1 });
      for (const l of srcBody.lines) {
        expect(l).toMatchObject({
          categoryStatus: 'classified',
          category: { code: CAT },
          subcategory: { code: SUB },
        });
      }
      expect(srcBody.lines).toHaveLength(2);

      // Хеш снимка переживает запись в jsonb и чтение; ② свежа и в лёгком режиме отпечатка.
      expect(snapshotHash(snapshot)).toBe(hash);
      expect(await stale(id)).toBe(false);
      // Тот же отпечаток в лёгком и полном режимах.
      expect(verificationFingerprint((await liveBody(id)).body)).toBe(
        verificationFingerprint((await liveBody(id, true)).body),
      );
    });

    it('название категории — на момент ②: переименовали после — в снимке старое, ② не устарела', async () => {
      await setFeature(true);
      const id = await delivery();
      const src = await srcDoc(id);
      await enrollAndRun(src);
      await verify(id);
      expect(docOf((await stored(id)).snapshot.documents, 'manual:').lines[0]!.category).toEqual({
        code: CAT,
        name: 'КАТЕГОРИЯ ОДИН',
      });

      await sql`UPDATE sort_categories SET name = 'КАТЕГОРИЯ ПЕРЕИМЕНОВАНА' WHERE code = ${CAT}`;
      expect(await stale(id)).toBe(false);
      expect(docOf((await liveBody(id)).docs, 'manual:').lines[0]!.category).toEqual({
        code: CAT,
        name: 'КАТЕГОРИЯ ПЕРЕИМЕНОВАНА',
      });
      expect(docOf((await stored(id)).snapshot.documents, 'manual:').lines[0]!.category!.name).toBe(
        'КАТЕГОРИЯ ОДИН',
      );
    });
  });

  describe('сбой и «Повторить»', () => {
    it('failed: предупреждение categories_failed, ② ставится, строки без итога — failed', async () => {
      await setFeature(true);
      const id = await delivery();
      const edo = await edoDoc(id);
      await queueRow(edo, 'failed', 2);

      const state = await dispatcherState(db, id);
      expect(state!.blockers).toEqual([]);
      expect(categoryWarnings(state!.warnings)).toEqual([
        {
          code: 'categories_failed',
          message:
            'УПД № К-' +
            RUN +
            ' (ЭДО · СБИС): категории не получены — строки уйдут в 1С без категорий',
        },
      ]);
      await verify(id);
      const body = docOf((await stored(id)).snapshot.documents, 'edo:');
      expect(body.categorization).toEqual({ state: 'failed', revision: 2 });
      for (const l of body.lines)
        expect(l).toMatchObject({ categoryStatus: 'failed', category: null });
    });

    it('«Повторить» после ②: ② устарела; исполнитель закрыл документ — повторная ② проходит, хеш другой', async () => {
      await setFeature(true);
      const id = await delivery();
      const src = await srcDoc(id);
      await queueRow(src, 'failed', 2);
      await verify(id);
      const first = (await stored(id)).snapshot_hash;
      expect(await stale(id)).toBe(false);

      expect(await retryFailed(db, src.docKey)).not.toBeNull();
      expect(await stale(id)).toBe(true);
      const afterRetry = await dispatcherState(db, id);
      expect(afterRetry!.stage2).toMatchObject({ stale: true });
      // Документ снова pending: причина ②, пока он не закрыт.
      expect(codesOf(afterRetry!.blockers)).toEqual(['categories_pending']);

      await runWorker(src.docKey);
      expect(await stale(id)).toBe(true);
      await verify(id);
      expect(await stale(id)).toBe(false);
      expect((await stored(id)).snapshot_hash).not.toBe(first);
    });

    it('категории, досланные после ②, делают её устаревшей (ревизия в отпечатке УПД реестра)', async () => {
      await setFeature(false);
      const id = await delivery();
      const edo = await edoDoc(id);
      await verify(id);
      expect(await stale(id)).toBe(false);

      await queueRow(edo, 'pending');
      // Тело ② не менялось, но строка очереди появилась с той же ревизией 0 и pending — отпечаток тот же.
      expect(await stale(id)).toBe(false);
      await runWorker(edo.docKey);
      expect(await stale(id)).toBe(true);
    });
  });

  describe('ручная УПД закрыта, но строка без итога (правка до обхода подписей)', () => {
    it('done + новая позиция: pending и причина; после дослать — снова done', async () => {
      await setFeature(true);
      const id = await delivery();
      const src = await srcDoc(id, { items: [BLOCK] });
      await enrollAndRun(src);
      expect((await dispatcherState(db, id))!.blockers).toEqual([]);
      await verify(id);

      await addItem(src.id, ARMATURA, 2);
      const edited = await dispatcherState(db, id);
      expect(codesOf(edited!.blockers)).toEqual(['categories_pending']);
      expect(edited!.stage2).toMatchObject({ stale: true });
      const body = (await liveBody(id)).docs[0]!;
      expect(body.categorization).toEqual({ state: 'pending', revision: 1 });
      expect(lineOf(body, BLOCK.name).categoryStatus).toBe('classified');
      expect(lineOf(body, ARMATURA.name).categoryStatus).toBe('pending');

      // Обход подписей возвращает документ в очередь, исполнитель досылает новую строку.
      await sql`UPDATE upd_categorizations SET status = 'pending', attempts = 0 WHERE doc_key = ${src.docKey}`;
      await runWorker(src.docKey);
      expect((await dispatcherState(db, id))!.blockers).toEqual([]);
      expect((await liveBody(id)).docs[0]!.categorization).toEqual({ state: 'done', revision: 2 });
      await verify(id);
    });

    it('skipped (строк не было) + появились строки: pending и причина', async () => {
      await setFeature(true);
      const id = await delivery();
      const src = await srcDoc(id, { items: [] });
      await queueRow(src, 'skipped', 1);
      expect((await dispatcherState(db, id))!.blockers.map((b) => b.code)).not.toContain(
        'categories_pending',
      );

      await addItem(src.id, BLOCK, 1);
      expect(codesOf((await dispatcherState(db, id))!.blockers)).toContain('categories_pending');
    });

    it('failed + строка без итога — failed (правило 3.4), причины нет', async () => {
      await setFeature(true);
      const id = await delivery();
      const src = await srcDoc(id, { items: [BLOCK] });
      await queueRow(src, 'failed', 1);
      const state = await dispatcherState(db, id);
      expect(state!.blockers).toEqual([]);
      expect(codesOf(categoryWarnings(state!.warnings))).toEqual(['categories_failed']);
      expect((await liveBody(id)).docs[0]!.lines[0]!.categoryStatus).toBe('failed');
    });

    it('закрыта по тем же позициям, подпись равна: причины нет, и смена статуса внутри читаемого класса её не создаёт', async () => {
      await setFeature(true);
      const id = await delivery();
      const src = await srcDoc(id, { items: [BLOCK] });
      await enrollAndRun(src);
      expect((await dispatcherState(db, id))!.blockers).toEqual([]);
      expect((await liveBody(id)).docs[0]!.categorization).toEqual({ state: 'done', revision: 1 });
      await sql`UPDATE source_documents SET status = 'needs_resolution' WHERE id = ${src.id}`;
      expect(codesOf((await dispatcherState(db, id))!.blockers)).not.toContain(
        'categories_pending',
      );
      expect((await liveBody(id)).docs[0]!.categorization).toEqual({ state: 'done', revision: 1 });
    });

    it('закрытая без записанной подписи (NULL) для обхода устарела — pending и причина, как у обхода', async () => {
      await setFeature(true);
      const id = await delivery();
      const src = await srcDoc(id, { items: [BLOCK] });
      await queueRow(src, 'done', 1, 'none');
      expect(codesOf((await dispatcherState(db, id))!.blockers)).toEqual(['categories_pending']);
      expect((await requeueChangedSourceDocs(db)).map((d) => d.docKey)).toContain(src.docKey);
    });

    it('parse_failed с позициями → распознана с теми же позициями: ② говорит pending, обход возвращает, причина снимается', async () => {
      await setFeature(true);
      const id = await delivery();
      const src = await srcDoc(id, { items: [BLOCK], status: 'parse_failed' });
      await queueRow(src, 'pending');
      await runWorker(src.docKey, 'skipped');
      // Не распознана: ② закрыта причиной upd_not_ready, а документ — skipped с записанной подписью.
      const closed = codesOf((await dispatcherState(db, id))!.blockers);
      expect(closed).toContain('upd_not_ready');
      expect(closed).not.toContain('categories_pending');
      expect((await liveBody(id)).docs[0]!.categorization).toEqual({
        state: 'skipped',
        revision: 0,
      });
      // Обход её не трогает, пока статус не менялся.
      expect((await requeueChangedSourceDocs(db)).map((d) => d.docKey)).not.toContain(src.docKey);

      // Источник стал читаемым, позиции те же: подпись другая (класс статуса) — pending и причина.
      await sql`UPDATE source_documents SET status = 'parsed' WHERE id = ${src.id}`;
      expect((await liveBody(id)).docs[0]!.categorization).toEqual({
        state: 'pending',
        revision: 0,
      });
      expect(codesOf((await dispatcherState(db, id))!.blockers)).toEqual(['categories_pending']);

      // Обход возвращает документ, исполнитель категоризует, причина исчезает.
      expect((await requeueChangedSourceDocs(db)).map((d) => d.docKey)).toContain(src.docKey);
      await runWorker(src.docKey);
      expect((await dispatcherState(db, id))!.blockers).toEqual([]);
      const body = (await liveBody(id)).docs[0]!;
      expect(body.categorization).toEqual({ state: 'done', revision: 1 });
      expect(lineOf(body, BLOCK.name).categoryStatus).toBe('classified');
    });

    it('архивная с позициями: skipped с подписью, повторные обходы её не возвращают, причины нет', async () => {
      await setFeature(true);
      const id = await delivery();
      const src = await srcDoc(id, { items: [BLOCK], status: 'archived' });
      await queueRow(src, 'pending');
      await runWorker(src.docKey, 'skipped');
      for (let i = 0; i < 3; i += 1) {
        expect((await requeueChangedSourceDocs(db)).map((d) => d.docKey)).not.toContain(src.docKey);
      }
      expect(codesOf((await dispatcherState(db, id))!.blockers)).not.toContain(
        'categories_pending',
      );
      expect((await liveBody(id)).docs[0]!.categorization).toEqual({
        state: 'skipped',
        revision: 0,
      });
    });

    it.each(['archived', 'parse_failed'])(
      'документ в статусе %s: правило не действует (② закрыта причиной upd_not_ready)',
      async (status) => {
        await setFeature(true);
        const id = await delivery();
        const src = await srcDoc(id, { items: [BLOCK], status });
        await queueRow(src, 'skipped', 1);
        const codes = codesOf((await dispatcherState(db, id))!.blockers);
        expect(codes).toContain('upd_not_ready');
        expect(codes).not.toContain('categories_pending');
      },
    );
  });

  describe('ручная XML-УПД с ПрТовРаб (0170): услуги — тот же ключ у исполнителя, портала и ②', () => {
    const WORK = { name: 'Монтаж перегородок', unit: 'усл', kind: 2 };
    const SERVICE = { name: 'Доставка материалов', unit: 'усл', kind: 3 };
    const GOODS = { name: BLOCK.name, unit: BLOCK.unit, kind: null };

    it('в модель идут только строки без признака услуги; итог service лежит под ключом портала; ② без причины', async () => {
      await setFeature(true);
      const id = await delivery();
      const src = await srcDoc(id, { items: [SERVICE, WORK, GOODS] });
      await enrollAndRun(src);

      // Сортировщик не видел строки с ПрТовРаб 2 / 3.
      expect(classifyCalls.flat().map((r) => r.name)).toEqual([GOODS.name]);
      // Итог услуг записан под ключом, который считают портал и ② (`itemRowKey`).
      const keys = await sql<{ row_key: string; status: string }[]>`
        SELECT l.row_key, l.status FROM upd_categorization_lines l
          JOIN upd_categorizations c ON c.id = l.categorization_id WHERE c.doc_key = ${src.docKey}`;
      const status = new Map(keys.map((k) => [k.row_key, k.status]));
      const keyOfItem = (it: { name: string; unit: string; kind: number | null }) =>
        itemRowKey({ nameRaw: it.name, unit: it.unit, itemKind: it.kind });
      expect(status.get(keyOfItem(SERVICE))).toBe('service');
      expect(status.get(keyOfItem(WORK))).toBe('service');
      expect(status.get(keyOfItem(GOODS))).toBe('classified');
      expect(status.size).toBe(3);

      // Портал: строки услуг — `service`, не «ещё определяется».
      const res = await appPortal.inject({
        method: 'GET',
        url: `/api/v1/deliveries/${id}/edo-matches/${src.matchId}/items`,
      });
      expect(res.statusCode, res.body).toBe(200);
      const portal = res.json() as {
        categorization: { state: string };
        items: { nameRaw: string; categoryStatus: string }[];
      };
      expect(portal.categorization.state).toBe('done');
      const portalStatus = new Map(portal.items.map((i) => [i.nameRaw, i.categoryStatus]));
      expect(portalStatus.get(SERVICE.name)).toBe('service');
      expect(portalStatus.get(WORK.name)).toBe('service');
      expect(portalStatus.get(GOODS.name)).toBe('classified');

      // ②: документ done, причины нет, ② ставится, в снимке — те же статусы.
      const body = (await liveBody(id)).docs[0]!;
      expect(body.categorization).toEqual({ state: 'done', revision: 1 });
      const state = await dispatcherState(db, id);
      expect(codesOf(state!.blockers)).not.toContain('categories_pending');
      expect(state!.blockers).toEqual([]);
      await verify(id);
      const snap = docOf((await stored(id)).snapshot.documents, 'manual:');
      expect(snap.categorization).toEqual({ state: 'done', revision: 1 });
      expect(lineOf(snap, SERVICE.name)).toMatchObject({
        categoryStatus: 'service',
        category: null,
        subcategory: null,
      });
      expect(lineOf(snap, WORK.name)).toMatchObject({ categoryStatus: 'service', category: null });
      expect(lineOf(snap, GOODS.name)).toMatchObject({
        categoryStatus: 'classified',
        category: { code: CAT },
      });
      expect(await stale(id)).toBe(false);
    });

    it('смена ПрТовРаб после закрытия: строка без итога под новым ключом — pending и причина, пока обход не вернёт документ', async () => {
      await setFeature(true);
      const id = await delivery();
      // Материал рядом: УПД только из «Доставки» теперь блокирует ② (`only_expenses`), а здесь
      // проверяется причина `categories_pending`.
      const src = await srcDoc(id, { items: [{ ...SERVICE, kind: null }, GOODS] });
      await enrollAndRun(src);
      expect((await dispatcherState(db, id))!.blockers).toEqual([]);

      // Позицию переразобрали: теперь это услуга (ключ другой — старый итог ему не подходит).
      await sql`UPDATE source_document_items SET item_kind = 3
                 WHERE source_document_id = ${src.id} AND name_raw = ${SERVICE.name}`;
      expect(codesOf((await dispatcherState(db, id))!.blockers)).toEqual(['categories_pending']);
      expect((await liveBody(id)).docs[0]!.categorization).toEqual({
        state: 'pending',
        revision: 1,
      });

      // Подпись строк теперь учитывает ПрТовРаб: записанная при закрытии не равна текущей — это
      // условие обхода подписей (само возвращение в очередь проверено в runner.int). Возвращаем
      // документ тем же UPDATE и дожидаемся итога `service`.
      const [sig] = Array.from(
        await db.execute(drSql`
          SELECT c.lines_signature IS DISTINCT FROM ${currentLinesSignatureSql(drSql`c.source_document_id`)} AS changed
            FROM upd_categorizations c WHERE c.doc_key = ${src.docKey}`),
      ) as { changed: boolean }[];
      expect(sig!.changed).toBe(true);
      await sql`UPDATE upd_categorizations SET status = 'pending', attempts = 0 WHERE doc_key = ${src.docKey}`;
      await runWorker(src.docKey);
      expect((await dispatcherState(db, id))!.blockers).toEqual([]);
      expect(lineOf((await liveBody(id)).docs[0]!, SERVICE.name).categoryStatus).toBe('service');
    });
  });

  describe('правка ручной УПД из карточки: ПрТовРаб переносится у совпавших строк (PATCH заменяет позиции целиком)', () => {
    // Свои наименования с RUN: PATCH заводит материалы справочника, их убирает afterAll.
    const SVC = { name: `Доставка материалов ${RUN}`, unit: 'усл', kind: 3 };
    const GOOD = { name: `Блок газобетонный ${RUN}`, unit: 'м3', kind: 1 };
    type Item = { name: string; unit: string; kind: number | null };
    type PatchItem = {
      nameRaw: string;
      qty: number;
      unit: string;
      price: number;
      sum: number;
      vatRate: number;
    };

    /** Позиция в теле PATCH, как её шлёт модальное окно карточки (qty / сумма / ставка НДС). */
    const patchItem = (it: { name: string; unit: string }, qty = 1): PatchItem => ({
      nameRaw: it.name,
      qty,
      unit: it.unit,
      price: 100,
      sum: 120 * qty,
      vatRate: 20,
    });

    async function patch(docId: string, payload: Record<string, unknown>) {
      const res = await appDocs.inject({
        method: 'PATCH',
        url: `/api/v1/source-documents/${docId}`,
        payload,
      });
      expect(res.statusCode, res.body).toBe(200);
      return res;
    }

    /** ПрТовРаб позиций документа по порядку строк. */
    async function kinds(docId: string) {
      const rows = await sql<{ name_raw: string; item_kind: number | null }[]>`
        SELECT name_raw, item_kind FROM source_document_items
         WHERE source_document_id = ${docId} ORDER BY line_no, id`;
      return rows.map((r) => [r.name_raw, r.item_kind] as const);
    }

    async function signature(docId: string) {
      const [row] = Array.from(
        await db.execute(drSql`SELECT ${currentLinesSignatureSql(drSql`${docId}::uuid`)} AS sig`),
      ) as { sig: string | null }[];
      return row!.sig;
    }

    /** Закрытая категоризацией ручная УПД с двумя строками; итоги шапки сведены к строкам (PATCH не уйдёт в «расхождение»). */
    async function closedDoc(items: Item[]) {
      await setFeature(true);
      const id = await delivery();
      const src = await srcDoc(id, { items });
      await sql`UPDATE source_documents SET total_sum = ${120 * items.length}, vat_sum = ${20 * items.length}
                 WHERE id = ${src.id}`;
      await enrollAndRun(src);
      classifyCalls = [];
      return { id, src };
    }

    it('сохранение карточки с теми же позициями и правкой шапки: ПрТовРаб на месте, подпись та же, обход ничего не возвращает, услуга остаётся услугой, сортировщик не вызван', async () => {
      const { id, src } = await closedDoc([SVC, GOOD]);
      const before = await signature(src.id);
      expect(await kinds(src.id)).toEqual([
        [SVC.name, 3],
        [GOOD.name, 1],
      ]);

      await patch(src.id, { docNumber: `П-${RUN}`, items: [patchItem(SVC), patchItem(GOOD)] });

      expect(await kinds(src.id)).toEqual([
        [SVC.name, 3],
        [GOOD.name, 1],
      ]);
      expect(await signature(src.id)).toBe(before);
      expect((await requeueChangedSourceDocs(db)).map((d) => d.docKey)).not.toContain(src.docKey);
      // Документ закрыт как был: причины ② нет, состояние done, ревизия прежняя.
      expect((await dispatcherState(db, id))!.blockers).toEqual([]);
      expect((await liveBody(id)).docs[0]!.categorization).toEqual({ state: 'done', revision: 1 });

      // Портал: строка-услуга остаётся услугой, а не «определяется» и не категорией модели.
      const res = await appPortal.inject({
        method: 'GET',
        url: `/api/v1/deliveries/${id}/edo-matches/${src.matchId}/items`,
      });
      expect(res.statusCode, res.body).toBe(200);
      const portal = res.json() as {
        categorization: { state: string };
        items: { nameRaw: string; categoryStatus: string }[];
      };
      expect(portal.categorization.state).toBe('done');
      const status = new Map(portal.items.map((i) => [i.nameRaw, i.categoryStatus]));
      expect(status.get(SVC.name)).toBe('service');
      expect(status.get(GOOD.name)).toBe('classified');
      // Сортировщик (поддельный клиент) не вызывался.
      expect(classifyCalls).toEqual([]);
    });

    it('правка количества товарной строки: ПрТовРаб услуги сохраняется, подпись та же', async () => {
      const { src } = await closedDoc([SVC, GOOD]);
      const before = await signature(src.id);
      await patch(src.id, { items: [patchItem(SVC), patchItem(GOOD, 5)] });
      expect(await kinds(src.id)).toEqual([
        [SVC.name, 3],
        [GOOD.name, 1],
      ]);
      expect(await signature(src.id)).toBe(before);
      expect((await requeueChangedSourceDocs(db)).map((d) => d.docKey)).not.toContain(src.docKey);
    });

    it('позиции пришли в другом порядке: признак идёт за парой «наименование + единица», а не за номером строки', async () => {
      const { src } = await closedDoc([SVC, GOOD]);
      const before = await signature(src.id);
      await patch(src.id, { items: [patchItem(GOOD), patchItem(SVC)] });
      expect(await kinds(src.id)).toEqual([
        [GOOD.name, 1],
        [SVC.name, 3],
      ]);
      expect(await signature(src.id)).toBe(before);
    });

    it('переименование строки-услуги: её ПрТовРаб становится NULL (принятое поведение), остальные строки сохраняют свой', async () => {
      const { src } = await closedDoc([SVC, GOOD]);
      const renamed = { name: `${SVC.name} (перевозка)`, unit: SVC.unit };
      await patch(src.id, { items: [patchItem(renamed), patchItem(GOOD)] });
      expect(await kinds(src.id)).toEqual([
        [renamed.name, null],
        [GOOD.name, 1],
      ]);
      // Подпись изменилась — обход вернёт документ в очередь (как после любой правки строки).
      expect((await requeueChangedSourceDocs(db)).map((d) => d.docKey)).toContain(src.docKey);
    });

    it('смена единицы строки-услуги: пара другая — ПрТовРаб NULL; новая строка без пары — тоже NULL', async () => {
      const { src } = await closedDoc([SVC, GOOD]);
      const extra = { name: `Разгрузка ${RUN}`, unit: 'усл' };
      await patch(src.id, {
        items: [patchItem({ ...SVC, unit: 'рейс' }), patchItem(GOOD), patchItem(extra)],
      });
      expect(await kinds(src.id)).toEqual([
        [SVC.name, null],
        [GOOD.name, 1],
        [extra.name, null],
      ]);
    });

    it('одинаковые наименование и единица у нескольких строк: каждая берёт свой признак по порядку, лишняя — NULL', async () => {
      const { src } = await closedDoc([
        { ...SVC, kind: 3 },
        { ...SVC, kind: 1 },
      ]);
      // Те же две строки: признаки по порядку вхождений.
      await patch(src.id, { items: [patchItem(SVC), patchItem(SVC)] });
      expect(await kinds(src.id)).toEqual([
        [SVC.name, 3],
        [SVC.name, 1],
      ]);
      // Третья строка той же пары — без старой пары по порядку, NULL.
      await patch(src.id, { items: [patchItem(SVC), patchItem(SVC), patchItem(SVC)] });
      expect(await kinds(src.id)).toEqual([
        [SVC.name, 3],
        [SVC.name, 1],
        [SVC.name, null],
      ]);
      // Одну строку убрали: остаётся первая по порядку.
      await patch(src.id, { items: [patchItem(SVC)] });
      expect(await kinds(src.id)).toEqual([[SVC.name, 3]]);
    });

    it('пробелы по краям наименования не мешают сопоставлению', async () => {
      const { src } = await closedDoc([SVC, GOOD]);
      await patch(src.id, {
        items: [patchItem({ ...SVC, name: `${SVC.name} ` }), patchItem(GOOD)],
      });
      expect((await kinds(src.id)).map(([, kind]) => kind)).toEqual([3, 1]);
    });
  });

  describe('«Материалы подрядчика»: портал следует за ② и 1С — категорий не показывает и «Повторить» не принимает', () => {
    type PortalItems = {
      categorization: { state: string } | null;
      categorizationHidden: string | null;
      items: { nameRaw: string; categoryStatus: string; category: unknown }[];
    };

    async function portalItems(deliveryId: string, matchId: string) {
      const res = await appPortal.inject({
        method: 'GET',
        url: `/api/v1/deliveries/${deliveryId}/edo-matches/${matchId}/items`,
      });
      expect(res.statusCode, res.body).toBe(200);
      return res.json() as PortalItems;
    }
    const retry = (deliveryId: string, matchId: string) =>
      appPortal.inject({
        method: 'POST',
        url: `/api/v1/deliveries/${deliveryId}/edo-matches/${matchId}/categorization/retry`,
      });
    const queueStatus = async (docKey: string) =>
      (
        await sql<
          { status: string }[]
        >`SELECT status FROM upd_categorizations WHERE doc_key = ${docKey}`
      )[0]?.status;

    /** Документ приёмки внутри блока: строка `delivery_sources` и привязка с `section_document_id`. */
    async function inSection(
      deliveryId: string,
      matchId: string,
      link: { ownPurpose: boolean; purpose: string | null } | null,
    ) {
      const sectionId = randomUUID();
      await sql`INSERT INTO source_documents (id, kind, direction, status, origin, site_id, doc_number, doc_date,
                                              supplier_inn_raw, total_sum, vat_sum, content_hash)
        VALUES (${sectionId}, 'upd', 'inbound', 'parsed', 'manual_pdf', ${siteId}, ${`Б-${RUN}`}, '2095-06-02',
                '7716965027', 90000, 15000, ${'b'.repeat(64)})`;
      if (link) {
        await sql`INSERT INTO delivery_sources (delivery_id, source_document_id, own_purpose, purpose)
                    VALUES (${deliveryId}, ${sectionId}, ${link.ownPurpose}, ${link.purpose})`;
      }
      await sql`UPDATE delivery_edo_matches SET section_document_id = ${sectionId} WHERE id = ${matchId}`;
      return sectionId;
    }

    it('общий признак «Материалы подрядчика»: нет категорий и «определяются», строки not_categorized; признак сменили — результаты уже готовы', async () => {
      await setFeature(true);
      const id = await delivery('contractor_materials', { recipient: false });
      const src = await srcDoc(id);
      await enrollAndRun(src);

      const hidden = await portalItems(id, src.matchId);
      expect(hidden.categorization).toBeNull();
      // Решение сервера названо явно (карточка принимает `null` только с ним) и схема ответа его не режет.
      expect(hidden.categorizationHidden).toBe('excluded_purpose');
      expect(hidden.items.length).toBeGreaterThan(0);
      for (const item of hidden.items) {
        expect(item.categoryStatus).toBe('not_categorized');
        expect(item.category).toBeNull();
      }

      // Признак приёмки сменили на обычный: документ в очереди был и закрыт, портал показывает итог.
      await sql`UPDATE deliveries SET purpose = 'tolling_act' WHERE id = ${id}`;
      const shown = await portalItems(id, src.matchId);
      expect(shown.categorization?.state).toBe('done');
      expect(shown.categorizationHidden).toBeNull();
      expect(shown.items.map((i) => i.categoryStatus)).toEqual(['classified']);
    });

    it('«Материалы подрядчика» и не закрытый документ (pending): без «определяются» и без опроса — categorization null', async () => {
      await setFeature(true);
      const id = await delivery('contractor_materials', { recipient: false });
      const src = await srcDoc(id);
      // Строки очереди ещё нет: у обычной приёмки это `pending` («определяются»).
      expect((await portalItems(id, src.matchId)).categorization).toBeNull();
      await sql`UPDATE deliveries SET purpose = 'tolling_act' WHERE id = ${id}`;
      expect((await portalItems(id, src.matchId)).categorization?.state).toBe('pending');
    });

    it('старый документ (до включения): categorization и categorizationHidden — оба null, поле не пропадает из ответа', async () => {
      await setFeature(true);
      const id = await delivery('tolling_act');
      const src = await srcDoc(id, { createdAt: OLD_AT });
      const res = await appPortal.inject({
        method: 'GET',
        url: `/api/v1/deliveries/${id}/edo-matches/${src.matchId}/items`,
      });
      expect(res.statusCode, res.body).toBe(200);
      const json = res.json() as Record<string, unknown>;
      expect(json).toHaveProperty('categorization', null);
      expect(json).toHaveProperty('categorizationHidden', null);
    });

    it('УПД реестра ЭДО при признаке «Материалы подрядчика»: тот же ответ, поле — excluded_purpose', async () => {
      await setFeature(true);
      const id = await delivery('contractor_materials', { recipient: false });
      const edo = await edoDoc(id);
      const [match] = await sql<{ id: string }[]>`
        SELECT id FROM delivery_edo_matches WHERE delivery_id = ${id} AND export_document_id = ${edo.id}`;
      const hidden = await portalItems(id, match!.id);
      expect(hidden.categorization).toBeNull();
      expect(hidden.categorizationHidden).toBe('excluded_purpose');
      for (const item of hidden.items) expect(item.categoryStatus).toBe('not_categorized');
      await sql`UPDATE deliveries SET purpose = 'tolling_act' WHERE id = ${id}`;
      const shown = await portalItems(id, match!.id);
      expect(shown.categorizationHidden).toBeNull();
      expect(shown.categorization?.state).toBe('pending');
    });

    it('«Повторить»: при «Материалы подрядчика» — 409 categorization_not_in_scope, документ остаётся failed; при обычном признаке — 200', async () => {
      await setFeature(true);
      const id = await delivery('contractor_materials', { recipient: false });
      const src = await srcDoc(id);
      await queueRow(src, 'failed', 1);

      const refused = await retry(id, src.matchId);
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json()).toMatchObject({ error: 'categorization_not_in_scope' });
      expect(await queueStatus(src.docKey)).toBe('failed');

      await sql`UPDATE deliveries SET purpose = 'tolling_act' WHERE id = ${id}`;
      const accepted = await retry(id, src.matchId);
      expect(accepted.statusCode, accepted.body).toBe(200);
      expect(accepted.json()).toMatchObject({ categorization: { state: 'pending' } });
      expect(await queueStatus(src.docKey)).toBe('pending');
    });

    it('обычный признак: столбец и «определяются» на месте (приёмка без изменений)', async () => {
      await setFeature(true);
      const id = await delivery('tolling_act');
      const src = await srcDoc(id);
      const pending = await portalItems(id, src.matchId);
      expect(pending.categorization?.state).toBe('pending');
      expect(pending.categorizationHidden).toBeNull();
      await enrollAndRun(src);
      const done = await portalItems(id, src.matchId);
      expect(done.categorization?.state).toBe('done');
      expect(done.categorizationHidden).toBeNull();
      expect(done.items.map((i) => i.categoryStatus)).toEqual(['classified']);
    });

    it('собственный признак привязки: «МП» у УПД при обычном общем — скрыто; обычный у УПД при общем «МП» — показано', async () => {
      await setFeature(true);
      const a = await delivery('tolling_act');
      const srcA = await srcDoc(a);
      await sql`UPDATE delivery_edo_matches SET own_purpose = true, purpose = 'contractor_materials' WHERE id = ${srcA.matchId}`;
      await enrollAndRun(srcA);
      expect((await portalItems(a, srcA.matchId)).categorization).toBeNull();

      const b = await delivery('contractor_materials', { recipient: false });
      const srcB = await srcDoc(b);
      await sql`UPDATE delivery_edo_matches SET own_purpose = true, purpose = 'tolling_act' WHERE id = ${srcB.matchId}`;
      await enrollAndRun(srcB);
      expect((await portalItems(b, srcB.matchId)).categorization?.state).toBe('done');
    });

    it('признак блока документа: у блока «МП» — скрыто; у блока без собственного признака — общий приёмки', async () => {
      await setFeature(true);
      const a = await delivery('tolling_act');
      const srcA = await srcDoc(a);
      await inSection(a, srcA.matchId, { ownPurpose: true, purpose: 'contractor_materials' });
      await enrollAndRun(srcA);
      expect((await portalItems(a, srcA.matchId)).categorization).toBeNull();

      const b = await delivery('contractor_materials', { recipient: false });
      const srcB = await srcDoc(b);
      await inSection(b, srcB.matchId, { ownPurpose: false, purpose: null });
      await enrollAndRun(srcB);
      expect((await portalItems(b, srcB.matchId)).categorization).toBeNull();

      const c = await delivery('contractor_materials', { recipient: false });
      const srcC = await srcDoc(c);
      await inSection(c, srcC.matchId, { ownPurpose: true, purpose: 'tolling_act' });
      await enrollAndRun(srcC);
      expect((await portalItems(c, srcC.matchId)).categorization?.state).toBe('done');
    });

    it('признак УПД в приёмке — тот же, что у тела ② (buildOne): общий, свой у привязки, свой у блока, блок без строки', async () => {
      await setFeature(true);
      type Case = {
        name: string;
        general: string | null;
        apply?: (id: string, matchId: string) => Promise<unknown>;
      };
      const cases: Case[] = [
        { name: 'общий «МП»', general: 'contractor_materials' },
        { name: 'общий обычный', general: 'tolling_act' },
        { name: 'общий не задан', general: null },
        {
          name: 'свой у привязки «МП»',
          general: 'tolling_act',
          apply: (id, m) =>
            sql`UPDATE delivery_edo_matches SET own_purpose = true, purpose = 'contractor_materials' WHERE id = ${m}`,
        },
        {
          name: 'свой пустой у привязки при общем «МП»',
          general: 'contractor_materials',
          apply: (id, m) =>
            sql`UPDATE delivery_edo_matches SET own_purpose = true, purpose = NULL WHERE id = ${m}`,
        },
        {
          name: 'свой у блока',
          general: 'tolling_act',
          apply: (id, m) => inSection(id, m, { ownPurpose: true, purpose: 'contractor_materials' }),
        },
        {
          name: 'блок без собственного признака',
          general: 'contractor_materials',
          apply: (id, m) => inSection(id, m, { ownPurpose: false, purpose: null }),
        },
        {
          name: 'блок без строки в delivery_sources',
          general: 'contractor_materials',
          apply: (id, m) => inSection(id, m, null),
        },
      ];
      for (const c of cases) {
        const id = await delivery(c.general, { recipient: false });
        const src = await srcDoc(id);
        await c.apply?.(id, src.matchId);
        // Тело ② строит `buildOne`: у приёмки ровно одна УПД.
        const [bodyDoc] = (await liveBody(id)).docs as unknown as { purpose: string | null }[];
        const fromHelper = await effectiveEdoMatchPurpose(db, id, src.matchId);
        expect(fromHelper.found, c.name).toBe(true);
        expect(fromHelper.purpose, c.name).toBe(bodyDoc!.purpose);
      }
    });

    it('привязки нет — признак не найден (404 отвечает маршрут)', async () => {
      await setFeature(true);
      const id = await delivery('tolling_act');
      expect(await effectiveEdoMatchPurpose(db, id, randomUUID())).toEqual({
        found: false,
        purpose: null,
      });
    });
  });

  describe('что в 1С не уходит и что не менялось', () => {
    it('«Материалы подрядчика»: ни полей категорий, ни причины; итог категоризации ② не устаревает', async () => {
      await setFeature(true);
      const id = await delivery('contractor_materials', { recipient: false });
      const src = await srcDoc(id);

      const state = await dispatcherState(db, id);
      expect(state!.blockers).toEqual([]);
      const before = await liveBody(id);
      expect(Object.keys(before.docs[0]!)).not.toContain('categorization');
      expect(Object.keys(before.docs[0]!.lines[0]!)).not.toContain('categoryStatus');
      await verify(id);

      await enrollAndRun(src);
      expect(await stale(id)).toBe(false);
      expect((await dispatcherState(db, id))!.warnings).toEqual([]);
    });

    it('старые документы и ② без категорий: после включения ② свежа, отпечаток и хеш прежние', async () => {
      const id = await delivery();
      await srcDoc(id, { createdAt: OLD_AT });
      await edoDoc(id, OLD_AT);
      await verify(id);
      const { snapshot_hash: hash } = await stored(id);
      const fingerprint = (await dispatcherState(db, id))!.fingerprint;

      // Функцию включили позже, чем привязаны оба документа.
      await setFeature(true);
      expect(await stale(id)).toBe(false);
      const state = await dispatcherState(db, id);
      expect(state!.fingerprint).toBe(fingerprint);
      expect(state!.blockers).toEqual([]);
      expect(state!.stage2).toMatchObject({ stale: false });
      const { docs } = await liveBody(id, true);
      for (const d of docs) {
        expect(Object.keys(d)).not.toContain('categorization');
        for (const l of d.lines) expect(Object.keys(l)).not.toContain('categoryStatus');
      }
      // Повторная ② с тем же содержимым — ничего (хеш тот же).
      await verify(id);
      expect((await stored(id)).snapshot_hash).toBe(hash);
    });

    it('чтение категорий — ограниченное число запросов, не растущее с числом приёмок', async () => {
      await setFeature(true);
      const ids: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        const id = await delivery();
        const src = await srcDoc(id);
        const rowId = await queueRow(src, 'done', 1);
        await storedLine(rowId, keyOf(BLOCK), CAT);
        ids.push(id);
      }
      let queries = 0;
      // Одно соединение: первый запрос на нём ещё читает типы базы — прогреваем, потом считаем.
      const counting = postgres(TEST_DATABASE_URL!, { max: 1, debug: () => void (queries += 1) });
      try {
        const countingDb = drizzle(counting, { schema, casing: 'snake_case' }) as unknown as Db;
        await buildVerifiedBodies(countingDb, ids.slice(0, 1));
        queries = 0;
        await buildVerifiedBodies(countingDb, ids.slice(0, 1));
        const one = queries;
        queries = 0;
        const bodies = await buildVerifiedBodies(countingDb, ids);
        expect(bodies.size).toBe(5);
        expect(queries).toBe(one);
        for (const r of bodies.values()) {
          expect(r.body.documents[0]!.lines[0]).toMatchObject({
            categoryStatus: 'classified',
            category: { code: CAT },
          });
        }
      } finally {
        await counting.end({ timeout: 5 });
      }
    });
  });

  // ── выдача 1С ─────────────────────────────────────────────────────────────

  describe('выдача 1С: поля категорий в ответе (Э4, черновик)', () => {
    type OnecLine = {
      name: string;
      category: { code: string; name: string } | null;
      subcategory: { code: string; name: string } | null;
      categoryStatus: string;
    };
    type OnecDocument = {
      key: string;
      categorization: { state: string; revision: number } | null;
      lines: OnecLine[];
    };

    /** Приёмка с УПД реестра и ручной УПД, обе закрыты, ② стоит. */
    async function categorizedDelivery() {
      await setFeature(true);
      const id = await delivery();
      const edo = await edoDoc(id);
      const src = await srcDoc(id);
      await enrollAndRun(edo);
      await enrollAndRun(src);
      await verify(id);
      return { id, edo, src };
    }

    /** Приёмка со старыми УПД (привязаны до включения): категоризации нет, ② стоит. */
    async function oldDelivery() {
      await setFeature(true);
      const id = await delivery();
      await edoDoc(id, OLD_AT);
      await srcDoc(id, { createdAt: OLD_AT });
      await verify(id);
      return id;
    }

    const displayIdOf = async (id: string) => {
      const [row] = await sql<
        { n: string }[]
      >`SELECT display_id::text AS n FROM deliveries WHERE id = ${id}`;
      return row!.n;
    };

    /** Три маршрута 1С: по id, пачкой, по номеру — документы приёмки. */
    async function documentsByHttp(id: string, tok: string) {
      const n = await displayIdOf(id);
      const urls = [
        `/api/v1/integration/1c/deliveries/${id}`,
        `/api/v1/integration/1c/deliveries?ids=${id}`,
        `/api/v1/integration/1c/deliveries/by-number/${n}`,
      ];
      const out: { url: string; body: string; documents: OnecDocument[] }[] = [];
      for (const url of urls) {
        const res = await get(app, url, tok);
        expect(res.statusCode, `${url}: ${res.body}`).toBe(200);
        const json = res.json() as {
          documents?: OnecDocument[];
          items?: { documents: OnecDocument[] }[];
        };
        const documents = (json.documents ?? json.items?.[0]?.documents) as OnecDocument[];
        out.push({ url, body: res.body, documents });
      }
      return out;
    }
    const byKey = (documents: OnecDocument[], prefix: string) =>
      documents.find((d) => d.key.startsWith(prefix))!;
    const lineNamed = (d: OnecDocument, name: string) => d.lines.find((l) => l.name === name)!;

    it('по id, пачкой и по номеру: категории и названия, `categorization`, строки-услуги; без уверенности и причины', async () => {
      const { id } = await categorizedDelivery();
      const snapshot = JSON.stringify((await stored(id)).snapshot);
      expect(snapshot).toContain('"categorization"');
      expect(snapshot).toContain('"categoryStatus"');

      const tok = await token(app);
      for (const { url, documents } of await documentsByHttp(id, tok)) {
        expect(documents, url).toHaveLength(2);
        const manual = byKey(documents, 'manual:');
        const registry = byKey(documents, 'edo:');
        expect(manual.categorization, url).toEqual({ state: 'done', revision: 1 });
        expect(registry.categorization, url).toEqual({ state: 'done', revision: 1 });
        expect(lineNamed(manual, BLOCK.name), url).toMatchObject({
          category: { code: CAT, name: 'КАТЕГОРИЯ ОДИН' },
          subcategory: { code: SUB, name: 'ПОДКАТЕГОРИЯ ОДИН' },
          categoryStatus: 'classified',
        });
        expect(lineNamed(registry, ARMATURA.name), url).toMatchObject({
          category: { code: CAT, name: 'КАТЕГОРИЯ ОДИН' },
          subcategory: { code: SUB, name: 'ПОДКАТЕГОРИЯ ОДИН' },
          categoryStatus: 'classified',
        });
        // Строка-услуга: без категории, статус «услуга».
        expect(lineNamed(registry, DELIVERY_SERVICE.name), url).toMatchObject({
          category: null,
          subcategory: null,
          categoryStatus: 'service',
        });
        // Поля есть у каждой строки и каждого документа; лишнего (уверенность, причина) нет.
        for (const d of documents) {
          expect(Object.keys(d), url).toContain('categorization');
          for (const l of d.lines) {
            expect(Object.keys(l), url).toEqual(
              expect.arrayContaining(['category', 'subcategory', 'categoryStatus']),
            );
            expect(
              Object.keys(l).filter((k) => /confidence|reason|noneConfidence/i.test(k)),
            ).toEqual([]);
            expect(Object.keys(l.category ?? {}).sort()).toEqual(
              l.category ? ['code', 'name'] : [],
            );
          }
        }
      }
    });

    it('названия — как на момент ②: переименование справочника после ② в ответ не попадает', async () => {
      const { id } = await categorizedDelivery();
      const tok = await token(app);
      const before = (await get(app, `/api/v1/integration/1c/deliveries/${id}`, tok)).json() as {
        contentHash: string;
      };
      await sql`UPDATE sort_categories SET name = 'КАТЕГОРИЯ ПЕРЕИМЕНОВАНА' WHERE code = ${CAT}`;
      for (const { url, documents } of await documentsByHttp(id, tok)) {
        expect(lineNamed(byKey(documents, 'manual:'), BLOCK.name).category, url).toEqual({
          code: CAT,
          name: 'КАТЕГОРИЯ ОДИН',
        });
      }
      const after = (await get(app, `/api/v1/integration/1c/deliveries/${id}`, tok)).json() as {
        contentHash: string;
      };
      expect(after.contentHash).toBe(before.contentHash);
    });

    it('старая приёмка (УПД привязаны до включения): `categorization: null`, строки `not_categorized`; снимок БД без полей', async () => {
      const id = await oldDelivery();
      const snapshot = JSON.stringify((await stored(id)).snapshot);
      // В снимок значения по умолчанию не пишутся: повторная ② дала бы другой хеш.
      expect(snapshot).not.toContain('"categorization"');
      expect(snapshot).not.toContain('"categoryStatus"');
      expect(snapshot).not.toContain('not_categorized');

      const tok = await token(app);
      for (const { url, documents } of await documentsByHttp(id, tok)) {
        expect(documents, url).toHaveLength(2);
        for (const d of documents) {
          expect(d.categorization, url).toBeNull();
          expect(d.lines.length, url).toBeGreaterThan(0);
          for (const l of d.lines) {
            expect(l, url).toMatchObject({
              category: null,
              subcategory: null,
              categoryStatus: 'not_categorized',
            });
          }
        }
      }
    });

    it('функция ни разу не включалась: ответ тот же — `null` и `not_categorized`', async () => {
      const id = await delivery();
      await edoDoc(id, OLD_AT);
      await srcDoc(id, { createdAt: OLD_AT });
      await verify(id);
      const tok = await token(app);
      for (const { url, documents } of await documentsByHttp(id, tok)) {
        for (const d of documents) {
          expect(d.categorization, url).toBeNull();
          for (const l of d.lines) expect(l.categoryStatus, url).toBe('not_categorized');
        }
      }
    });

    it('сам читатель (до схемы ответа) и предпросмотр по базе: те же правила, что у снимка', async () => {
      const { id } = await categorizedDelivery();
      const fromSnapshot = await readDeliveriesV3(db, [id]);
      expect(fromSnapshot.items).toHaveLength(1);
      const snapDoc = fromSnapshot.items[0]!.documents.find((d) => d.key.startsWith('manual:'))!;
      expect(snapDoc.categorization).toEqual({ state: 'done', revision: 1 });
      expect(snapDoc.lines[0]).toMatchObject({
        categoryStatus: 'classified',
        category: { code: CAT },
      });

      // Предпросмотр: ② снята, но 1С уже подтвердила версию — приёмка видна, тело строится по базе.
      const tok = await token(app);
      const contentHash = (await stored(id)).snapshot_hash;
      await ack(app, tok, id, contentHash);
      await revokeVerification(db, { deliveryId: id, actorUserId: userId });
      const live = await liveBody(id);
      expect(docOf(live.docs, 'manual:').categorization).toEqual({ state: 'done', revision: 1 });
      const preview = await readDeliveriesV3(db, [id]);
      expect(preview.items).toHaveLength(1);
      expect(preview.items[0]!.contentHash).toBeNull();
      expect(preview.items[0]!.documents).toHaveLength(2);
      const byHttp = await get(app, `/api/v1/integration/1c/deliveries/${id}`, tok);
      expect(byHttp.statusCode, byHttp.body).toBe(200);
      const json = byHttp.json() as { contentHash: string | null; documents: OnecDocument[] };
      expect(json.contentHash).toBeNull();
      // Предпросмотр по базе — без строк XML реестра: у УПД реестра строк нет, у ручной — с категориями.
      const manual = byKey(json.documents, 'manual:');
      expect(manual.categorization).toEqual({ state: 'done', revision: 1 });
      expect(lineNamed(manual, BLOCK.name)).toMatchObject({
        category: { code: CAT, name: 'КАТЕГОРИЯ ОДИН' },
        subcategory: { code: SUB, name: 'ПОДКАТЕГОРИЯ ОДИН' },
        categoryStatus: 'classified',
      });
      const registry = byKey(json.documents, 'edo:');
      expect(registry.categorization).toEqual({ state: 'done', revision: 1 });
      expect(registry.lines).toEqual([]);
    });

    it('предпросмотр по базе у старой приёмки: `null` и `not_categorized`', async () => {
      const id = await oldDelivery();
      const tok = await token(app);
      await ack(app, tok, id, (await stored(id)).snapshot_hash);
      await revokeVerification(db, { deliveryId: id, actorUserId: userId });
      const res = await get(app, `/api/v1/integration/1c/deliveries/${id}`, tok);
      expect(res.statusCode, res.body).toBe(200);
      const json = res.json() as { contentHash: string | null; documents: OnecDocument[] };
      expect(json.contentHash).toBeNull();
      const manual = byKey(json.documents, 'manual:');
      expect(manual.categorization).toBeNull();
      expect(manual.lines).toHaveLength(1);
      expect(manual.lines[0]).toMatchObject({
        category: null,
        subcategory: null,
        categoryStatus: 'not_categorized',
      });
    });

    it('хеш и ack прежние: contentHash = хеш снимка, очередь и ack как раньше, `changed` не появляется', async () => {
      const { id } = await categorizedDelivery();
      const { snapshot, snapshot_hash: hash } = await stored(id);
      // Хеш снимка в базе — ровно хеш, который считает код по сохранённому снимку (до Э4 и после).
      expect(snapshotHash(snapshot)).toBe(hash);
      const fingerprint = (await dispatcherState(db, id))!.fingerprint;
      expect(verificationFingerprint((await liveBody(id)).body)).toBe(fingerprint);

      const tok = await token(app);
      const queue = async () =>
        (
          (await get(app, '/api/v1/integration/1c/deliveries/queue', tok)).json() as {
            items: { id: string; reason: string; detectedHash: string | null }[];
          }
        ).items.find((i) => i.id === id);
      expect(await queue()).toMatchObject({ reason: 'new', detectedHash: hash });
      const one = (await get(app, `/api/v1/integration/1c/deliveries/${id}`, tok)).json() as {
        contentHash: string;
        hashVersion: number;
        export: { state: string };
      };
      expect(one.contentHash).toBe(hash);
      expect(one.hashVersion).toBe(3);
      expect(one.export.state).toBe('not_exported');

      await ack(app, tok, id, hash);
      expect(await queue()).toBeUndefined();
      // Выкат Э4 (код выдачи) ничего не пересчитывает: приёмку, подтверждённую 1С, обход не помечает.
      expect(await detectChangesV3(db)).toMatchObject({ marked: 0 });
      expect(await queue()).toBeUndefined();
      const after = (await get(app, `/api/v1/integration/1c/deliveries/${id}`, tok)).json() as {
        contentHash: string;
        dispatcher: { stale: boolean };
        export: { state: string; exportedHash: string };
      };
      expect(after.contentHash).toBe(hash);
      expect(after.dispatcher.stale).toBe(false);
      expect(after.export).toMatchObject({ state: 'exported', exportedHash: hash });
      // Повторная ② с тем же содержимым — тот же хеш, очереди нет.
      await verify(id);
      expect((await stored(id)).snapshot_hash).toBe(hash);
      expect(await queue()).toBeUndefined();
    });

    it('«Повторить» после сбоя: ревизия растёт — после повторной ② приёмка приходит как `changed` с новой ревизией', async () => {
      const { id, src } = await categorizedDelivery();
      const tok = await token(app);
      const first = (await stored(id)).snapshot_hash;
      await ack(app, tok, id, first);
      await sql`UPDATE upd_categorizations SET status = 'failed', revision = revision + 1 WHERE doc_key = ${src.docKey}`;
      expect(await stale(id)).toBe(true);
      await verify(id);
      const queueItem = (
        (await get(app, '/api/v1/integration/1c/deliveries/queue', tok)).json() as {
          items: { id: string; reason: string }[];
        }
      ).items.find((i) => i.id === id);
      expect(queueItem).toMatchObject({ reason: 'changed' });
      const body = (await get(app, `/api/v1/integration/1c/deliveries/${id}`, tok)).json() as {
        contentHash: string;
        documents: OnecDocument[];
      };
      expect(body.contentHash).not.toBe(first);
      expect(byKey(body.documents, 'manual:').categorization).toEqual({
        state: 'failed',
        revision: 2,
      });
    });

    it('версия 2: ответ без категорий, хеш v2 не зависит от категоризации', async () => {
      const { id, src } = await categorizedDelivery();
      const tok = await token(appV2);
      const read = async () => {
        const res = await get(appV2, `/api/v1/integration/1c/deliveries/${id}`, tok);
        expect(res.statusCode, res.body).toBe(200);
        expect(res.body).not.toMatch(/categor/i);
        return res.json() as { contentHash: string; hashVersion: number };
      };
      const before = await read();
      expect(before.hashVersion).toBe(2);
      // Категоризацию поменяли (сбой + «Повторить») — v2 о ней не знает.
      await sql`UPDATE upd_categorizations SET status = 'failed', revision = revision + 1 WHERE doc_key = ${src.docKey}`;
      const after = await read();
      expect(after.contentHash).toBe(before.contentHash);
    });
  });
});
