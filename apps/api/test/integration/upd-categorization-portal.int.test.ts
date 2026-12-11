/**
 * Автокатегоризация УПД, этап Э2 (API): категории в строках привязанной УПД и «Повторить» — на
 * настоящем PostgreSQL, по HTTP (`app.inject`): ответ проходит через zod-схему маршрута, которая
 * молча обрезает неизвестные поля.
 *
 * Обещания, которые проверяются базой, а не чтением кода:
 *   - поля `categorization` и `category*` не обрезаны схемой и есть всегда: у документа в работе,
 *     у старого (`since` не задан или документ привязан раньше), при сбоях разбора;
 *   - старый документ — `categorization: null`, строки `not_categorized`; в работе без строки
 *     очереди и `running` — `pending`; переключатель `enabled` портал не смотрит;
 *   - итоги строк: статусы, коды, уверенности, `subcategorySkipped`; названия — ТЕКУЩИЕ из
 *     справочника (переименовали — в ответе новое), кода нет в справочнике — название равно коду;
 *   - `failed`-документ: строка без итога — `failed`; итог `failed` виден как есть, а после
 *     «Повторить» (документ снова `pending`) — `pending`;
 *   - ключи строк портала совпадают с ключами исполнителя: прогон настоящего `processClaimed` по
 *     документу из реестра и по ручной УПД ложится в ответ без пропусков;
 *   - ручная УПД (`src:`): строки из базы, пока распознаётся / не распозналась — те же поля;
 *   - «Повторить»: 404 (чужая привязка), 409 (старый / нет строки очереди / не `failed`), 403
 *     (manager), 200 (`pending`, `attempts = 0`, `revision` и строки целы, SSE всем приёмкам
 *     документа); два одновременных нажатия — одно 200, другое 409; исполнитель после «Повторить»
 *     досылает только `failed` и строки без итога.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<своя база>
 * Без переменной набор пропускается. Живых вызовов нет: сортировщик — поддельный, хранилище S3 —
 * в памяти, SSE — подмена.
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { sql as drSql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Classification, ClassificationItem } from '@matcheck/contracts';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import type { AuthUser } from '../../src/plugins/auth.js';
import type * as S3Signer from '../../src/domain/storage/s3.signer.js';
import type * as RedisBridge from '../../src/domain/sse/redis-bridge.js';
import {
  AUTO_UPD_ENABLED_KEY,
  AUTO_UPD_SINCE_KEY,
} from '../../src/domain/settings/app-settings.js';
import { processClaimed, type ClassifyFn } from '../../src/domain/upd-categorization/runner.js';
import { categorizationRowKey } from '../../src/domain/upd-categorization/row-key.js';
import { currentLinesSignatureSql } from '../../src/domain/upd-categorization/signature.js';
import type { Claimed } from '../../src/domain/upd-categorization/store.js';
import { forbidLiveFetch } from '../helpers/sorting-fakes.js';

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

const { deliveryRoutes } = await import('../../src/routes/deliveries.js');
const { publishSseEvent } = await import('../../src/domain/sse/redis-bridge.js');
const { resetExportItemsCache } = await import('../../src/domain/edo/linked-edo-items-cache.js');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const RUN = String(Date.now()).slice(-8);
/** Далёкое будущее: чужие документы тестовой базы в набор не попадают. */
const SINCE = '2095-06-01T00:00:00.000Z';
const NEW_AT = '2095-06-02T09:00:00Z';
const OLD_AT = '2095-05-01T09:00:00Z';
const FINISHED_AT = '2095-06-02T10:00:00Z';

const silentLog = {
  warn: () => undefined,
  error: () => undefined,
  info: () => undefined,
  child: () => silentLog,
} as unknown as FastifyBaseLogger;

/** Строка товара УПД; `kind` — ПрТовРаб (1 — имущество, 3 — услуга). */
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

/** Строки УПД, на которых проверяются все итоги (пятая и шестая — повторы первой и четвёртой). */
const ARMATURA = { name: 'Арматура А500С d12', unit: 'т' };
const BIRKA = { name: 'Бирка кабельная У-136', unit: 'упак' };
const MUFTA = { name: 'Муфта разборная d16', unit: 'шт' };
const DELIVERY = { name: 'Доставка', unit: 'усл' };
const SAMOREZ = { name: 'Саморез кровельный', unit: 'шт' };
const FIVE_XML = utd(
  [
    xmlRow(1, ARMATURA.name, ARMATURA.unit),
    xmlRow(2, BIRKA.name, BIRKA.unit),
    xmlRow(3, MUFTA.name, MUFTA.unit),
    xmlRow(4, DELIVERY.name, DELIVERY.unit, 3),
    xmlRow(5, SAMOREZ.name, SAMOREZ.unit),
    // Повтор первой строки: тот же ключ — тот же итог.
    xmlRow(6, ARMATURA.name, ARMATURA.unit),
  ].join('\n'),
);
const keyOf = (row: { name: string; unit: string }, service = false) =>
  categorizationRowKey({ name: row.name, unit: row.unit, service });

type CategoryRef = { code: string; name: string; confidence: number | null } | null;
type ItemsResponse = {
  state: string;
  items: {
    nameRaw: string;
    categoryStatus: string;
    categoryReason: string | null;
    category: CategoryRef;
    subcategory: CategoryRef;
    subcategorySkipped: string | null;
  }[];
  categorization: {
    state: string;
    finishedAt: string | null;
    directoryVersion: string | null;
  } | null;
};

type StoredLineInput = {
  status: 'classified' | 'low_confidence' | 'unclassified' | 'service' | 'failed';
  reason?: string | null;
  category?: string | null;
  categoryConf?: number | null;
  sub?: string | null;
  subConf?: number | null;
  skipped?: 'no_subcategories' | 'category_not_assigned' | null;
};

suite('категории строк УПД и «Повторить» (реальный PostgreSQL)', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let sql: ReturnType<typeof postgres>;
  let db: Db;
  let savedSettings: { key: string; value: unknown }[] = [];

  const siteId = randomUUID();
  const managerId = randomUUID();
  const accountId = randomUUID();
  const deliveryA = randomUUID();
  const deliveryB = randomUUID();
  const deliveryC = randomUUID();
  let statusId = '';

  // Свои записи справочника: код `^[a-z0-9_]{1,32}$`.
  const CAT = `ptc${RUN}`;
  const SUB = `pts${RUN}`;
  const OTHER = `pto${RUN}`;
  const GONE = `ptg${RUN}`;

  const manager = { id: managerId, role: 'manager', siteId: null } as unknown as AuthUser;
  const admin = { id: randomUUID(), role: 'admin', siteId: null } as unknown as AuthUser;
  let currentUser: AuthUser = admin;

  // ── посев ───────────────────────────────────────────────────────────────

  async function putSetting(key: string, value: unknown) {
    await sql`INSERT INTO settings (key, value) VALUES (${key}, ${JSON.stringify(value)}::jsonb)
                ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  }
  async function clearSettings() {
    await sql`DELETE FROM settings WHERE key IN (${AUTO_UPD_ENABLED_KEY}, ${AUTO_UPD_SINCE_KEY})`;
  }
  /** Функцию включали в момент `since` (по умолчанию `SINCE`); `enabled` портал не смотрит. */
  async function setSince(since: string | null = SINCE, enabled = true) {
    await clearSettings();
    if (since !== null) await putSetting(AUTO_UPD_SINCE_KEY, since);
    await putSetting(AUTO_UPD_ENABLED_KEY, enabled);
  }

  /** Строка реестра ЭДО с файлом в «хранилище»; `xml` null — файла нет (чтение падает). */
  async function edoDoc(receivedAt: string, xml: string | null = FIVE_XML): Promise<string> {
    const id = randomUUID();
    const key = `edo-export/portal/${id}.xml`;
    const body = xml === null ? null : Buffer.from(xml, 'utf8');
    if (body) s3.files.set(key, body);
    await sql`INSERT INTO edo_export_documents
          (id, edo_account_id, message_id, entity_id, document_type, document_number, document_date,
           supplier_inn, supplier_name, status, s3_key, content_sha256, size_bytes, received_at)
        VALUES (${id}, ${accountId}, ${`m-${id}`}, ${`e-${id}`}, 'UniversalTransferDocument',
                ${`К-${RUN}`}, '2095-06-02', '7701677700', 'ООО «Поставщик»', 'stored', ${key},
                ${id.replace(/-/g, '').padEnd(64, '0')}, ${body?.length ?? 1000}, ${receivedAt})`;
    return id;
  }

  /** Ручная УПД (`legal` — загружена вручную, 0165) или импортированная карточка Диадока. */
  async function srcDoc(
    createdAt: string,
    o: {
      status?: string;
      legal?: boolean;
      items?: { name: string; unit: string }[];
    } = {},
  ): Promise<string> {
    const id = randomUUID();
    await sql`INSERT INTO source_documents
          (id, kind, direction, status, origin, site_id, doc_number, doc_date, created_at,
           legal_upload_delivery_id)
        VALUES (${id}, 'upd', 'inbound', ${o.status ?? 'parsed'}, ${o.legal === false ? 'edo_diadoc' : 'manual_xml'},
                ${siteId}, ${`С-${RUN}`}, '2095-06-02', ${createdAt},
                ${o.legal === false ? null : deliveryA})`;
    let lineNo = 0;
    for (const it of o.items ?? []) {
      lineNo += 1;
      await sql`INSERT INTO source_document_items (id, source_document_id, name_raw, qty, unit, line_no)
                  VALUES (${randomUUID()}, ${id}, ${it.name}, 1, ${it.unit}, ${lineNo})`;
    }
    return id;
  }

  /**
   * Привязка документа к приёмке; возвращает id привязки. «Новый» — по времени привязки
   * (хотфикс 11.12.2026), поэтому привязка ставится тем же моментом, что получение (ЭДО) или
   * загрузка (ручная УПД) документа: `NEW_AT` — новая привязка, `OLD_AT` — старая.
   */
  async function link(
    doc: { export?: string; source?: string },
    deliveryId = deliveryA,
  ): Promise<string> {
    const id = randomUUID();
    await sql`INSERT INTO delivery_edo_matches (id, delivery_id, export_document_id, source_document_id, linked_by_user_id, linked_at)
                VALUES (${id}, ${deliveryId}, ${doc.export ?? null}, ${doc.source ?? null}, ${managerId},
                        coalesce((SELECT received_at FROM edo_export_documents WHERE id = ${doc.export ?? null}::uuid),
                                 (SELECT created_at FROM source_documents WHERE id = ${doc.source ?? null}::uuid),
                                 now()))`;
    return id;
  }

  /** Строка очереди документа. */
  async function queueRow(
    doc: { export?: string; source?: string },
    status: 'pending' | 'running' | 'done' | 'failed' | 'skipped',
    o: {
      revision?: number;
      attempts?: number;
      finished?: boolean;
      directoryVersion?: string;
      /**
       * Подпись строк ручной УПД: `live` (по умолчанию) — равна текущей, как у документа, который
       * исполнитель закрыл по этим позициям; `none` — не записана (NULL), закрытый документ тогда
       * для обхода подписей «устарел».
       */
      signature?: 'live' | 'none';
    } = {},
  ): Promise<string> {
    const id = randomUUID();
    const docKey = doc.export ? `edo:${doc.export}` : `src:${doc.source}`;
    const running = status === 'running';
    // По умолчанию время окончания есть только у закрытого документа; `finished: true` ставит его и
    // у `pending` / `running` (так выглядит документ после «Повторить»: в базе остаётся прошлое).
    const finishedAt =
      o.finished === undefined
        ? status === 'pending' || running
          ? null
          : FINISHED_AT
        : o.finished
          ? FINISHED_AT
          : null;
    await sql`INSERT INTO upd_categorizations
          (id, doc_key, export_document_id, source_document_id, status, revision, attempts,
           next_attempt_at, lease_token, lease_until, finished_at, directory_version)
        VALUES (${id}, ${docKey}, ${doc.export ?? null}, ${doc.source ?? null}, ${status},
                ${o.revision ?? 0}, ${o.attempts ?? 0},
                ${status === 'failed' ? sql`now() + interval '1 hour'` : sql`now()`},
                ${running ? randomUUID() : null},
                ${running ? sql`now() + interval '15 minutes'` : null},
                ${finishedAt},
                ${o.directoryVersion ?? `sha256:dir-${RUN}`})`;
    if (doc.source && (o.signature ?? 'live') === 'live') {
      await db.execute(drSql`
        UPDATE upd_categorizations
           SET lines_signature = ${currentLinesSignatureSql(drSql`upd_categorizations.source_document_id`)}
         WHERE id = ${id}`);
    }
    return id;
  }

  /** Итог строки документа. */
  async function storedLine(categorizationId: string, rowKey: string, l: StoredLineInput) {
    await sql`INSERT INTO upd_categorization_lines
          (categorization_id, row_key, status, reason, category_code, category_confidence,
           subcategory_code, subcategory_confidence, subcategory_skipped, steps, revision)
        VALUES (${categorizationId}, ${rowKey}, ${l.status}, ${l.reason ?? null},
                ${l.category ?? null}, ${l.categoryConf ?? null}, ${l.sub ?? null},
                ${l.subConf ?? null}, ${l.skipped ?? null},
                ${JSON.stringify({ category: { secret: 'steps не отдаются' }, subcategory: null })}::jsonb, 1)`;
  }

  /** Итоги по всем строкам FIVE_XML: каждая пара «наименование — единица» ровно один раз. */
  async function seedAllLines(categorizationId: string) {
    await storedLine(categorizationId, keyOf(ARMATURA), {
      status: 'classified',
      category: CAT,
      categoryConf: 0.91,
      sub: SUB,
      subConf: 0.8,
    });
    await storedLine(categorizationId, keyOf(BIRKA), {
      status: 'low_confidence',
      reason: 'below_threshold',
      category: CAT,
      categoryConf: 0.55,
      skipped: 'category_not_assigned',
    });
    await storedLine(categorizationId, keyOf(MUFTA), {
      status: 'unclassified',
      reason: 'none_preferred',
      skipped: 'category_not_assigned',
    });
    await storedLine(categorizationId, keyOf(DELIVERY, true), {
      status: 'service',
      reason: 'service',
    });
    await storedLine(categorizationId, keyOf(SAMOREZ), {
      status: 'classified',
      category: OTHER,
      categoryConf: 0.97,
      skipped: 'no_subcategories',
    });
  }

  async function getItems(matchId: string, deliveryId = deliveryA) {
    return app.inject({
      method: 'GET',
      url: `/api/v1/deliveries/${deliveryId}/edo-matches/${matchId}/items`,
    });
  }
  async function postRetry(matchId: string, deliveryId = deliveryA) {
    return app.inject({
      method: 'POST',
      url: `/api/v1/deliveries/${deliveryId}/edo-matches/${matchId}/categorization/retry`,
    });
  }
  const itemsOf = async (matchId: string, deliveryId = deliveryA) =>
    (await getItems(matchId, deliveryId)).json() as ItemsResponse;

  async function queueOf(docKey: string) {
    const [row] = await sql<
      {
        status: string;
        attempts: number;
        revision: number;
        next_attempt_ok: boolean;
        lease_token: string | null;
        lease_until: Date | null;
        finished_iso: string | null;
        last_error_code: string | null;
      }[]
    >`SELECT status, attempts, revision, (next_attempt_at <= now()) AS next_attempt_ok, lease_token,
               lease_until, last_error_code,
               to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS finished_iso
          FROM upd_categorizations WHERE doc_key = ${docKey}`;
    return row;
  }

  // ── поддельный сортировщик (только для проверки совпадения ключей) ─────────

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
  async function runWorker(docKey: string): Promise<void> {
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
    ).toBe('done');
  }

  // ── подготовка и уборка ────────────────────────────────────────────────────

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 6 });
    db = drizzle(sql, { schema, casing: 'snake_case' }) as unknown as Db;
    app = Fastify({ logger: false });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorate('db', db as never);
    app.decorate('authenticate', async (req: { user?: AuthUser }) => {
      req.user = currentUser;
    });
    app.decorate(
      'authorize',
      (...roles: AuthUser['role'][]) =>
        async (
          req: { user?: AuthUser },
          reply: { code: (c: number) => { send: (b: unknown) => void } },
        ) => {
          if (!req.user || !roles.includes(req.user.role)) {
            reply.code(403).send({ error: 'forbidden' });
          }
        },
    );
    await app.register(deliveryRoutes);
    await app.ready();

    await sql`INSERT INTO sites (id, code, name) VALUES (${siteId}, ${`PT${RUN}`}, 'Категории УПД')`;
    await sql`INSERT INTO users (id, email, password_hash, role, site_id)
                VALUES (${managerId}, ${`pt-${managerId}@test`}, 'x', 'manager', NULL)`;
    await sql`INSERT INTO edo_accounts (id, provider, auth_mode, name, credentials_encrypted, box_id)
                VALUES (${accountId}, 'sbis', 'sbis_service_key', ${`СБИС ${RUN}`}, '{}', ${`sbis-${RUN}`})`;
    statusId = (
      await sql<{ id: string }[]>`
          SELECT id FROM statuses WHERE entity_type = 'delivery' AND code = 'not_filled' LIMIT 1`
    )[0]!.id;
    for (const id of [deliveryA, deliveryB, deliveryC]) {
      await sql`INSERT INTO deliveries (id, site_id, inspector_id, status_id, arrived_at, version)
                  VALUES (${id}, ${siteId}, ${managerId}, ${statusId}, '2095-06-03T07:00:00Z', 3)`;
    }
    // Справочник: категория с подкатегорией и категория без подкатегорий.
    const catId = randomUUID();
    await sql`INSERT INTO sort_categories (id, code, name, sort_order) VALUES (${catId}, ${CAT}, 'КАТЕГОРИЯ ОДИН', 9001)`;
    await sql`INSERT INTO sort_categories (id, parent_id, code, name, sort_order)
                VALUES (${randomUUID()}, ${catId}, ${SUB}, 'ПОДКАТЕГОРИЯ ОДИН', 1)`;
    await sql`INSERT INTO sort_categories (id, code, name, sort_order) VALUES (${randomUUID()}, ${OTHER}, 'КАТЕГОРИЯ ДВА', 9002)`;

    savedSettings = await sql<{ key: string; value: unknown }[]>`
        SELECT key, value FROM settings WHERE key IN (${AUTO_UPD_ENABLED_KEY}, ${AUTO_UPD_SINCE_KEY})`;
    await clearSettings();
  });

  beforeEach(async () => {
    await clearSettings();
    // Маршрут кэширует разобранный файл реестра: у каждого теста — чистый кэш.
    resetExportItemsCache();
    s3.files.clear();
    classifyCalls = [];
    currentUser = admin;
    vi.mocked(publishSseEvent).mockClear();
    forbidLiveFetch();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await clearSettings();
    await cleanFixtures();
  });

  /** Документы и привязки теста (строки очереди и итоги уходят каскадом). */
  async function cleanFixtures() {
    await sql`DELETE FROM delivery_edo_matches WHERE delivery_id IN (${deliveryA}, ${deliveryB}, ${deliveryC})`;
    await sql`DELETE FROM edo_export_documents WHERE edo_account_id = ${accountId}`;
    await sql`DELETE FROM source_documents WHERE site_id = ${siteId}`;
  }

  afterAll(async () => {
    if (!sql) return;
    await app.close();
    await cleanFixtures();
    await sql`DELETE FROM sort_categories WHERE code IN (${SUB}, ${CAT}, ${OTHER})`;
    await sql`DELETE FROM deliveries WHERE site_id = ${siteId}`;
    await sql`DELETE FROM edo_accounts WHERE id = ${accountId}`;
    await sql`DELETE FROM users WHERE id = ${managerId}`;
    await sql`DELETE FROM sites WHERE id = ${siteId}`;
    await clearSettings();
    for (const s of savedSettings) await putSetting(s.key, s.value);
    await sql.end({ timeout: 5 });
  });

  // ── строки: поля, итоги, названия ──────────────────────────────────────────

  describe('GET …/items: категории строк документа в работе', () => {
    it('done: все итоги по строкам, поля не обрезаны схемой, повтор строки — тот же итог', async () => {
      await setSince();
      const doc = await edoDoc(NEW_AT);
      const matchId = await link({ export: doc });
      await seedAllLines(await queueRow({ export: doc }, 'done', { revision: 1 }));

      const res = await getItems(matchId);
      expect(res.statusCode).toBe(200);
      const body = res.json() as ItemsResponse;
      expect(body.state).toBe('ready');
      expect(body.categorization).toEqual({
        state: 'done',
        finishedAt: '2095-06-02T10:00:00.000Z',
        directoryVersion: `sha256:dir-${RUN}`,
      });
      const armatura = {
        categoryStatus: 'classified',
        categoryReason: null,
        category: { code: CAT, name: 'КАТЕГОРИЯ ОДИН', confidence: 0.91 },
        subcategory: { code: SUB, name: 'ПОДКАТЕГОРИЯ ОДИН', confidence: 0.8 },
        subcategorySkipped: null,
      };
      expect(body.items.map((i) => i.nameRaw)).toEqual([
        ARMATURA.name,
        BIRKA.name,
        MUFTA.name,
        DELIVERY.name,
        SAMOREZ.name,
        ARMATURA.name,
      ]);
      expect(body.items[0]).toMatchObject(armatura);
      expect(body.items[1]).toMatchObject({
        categoryStatus: 'low_confidence',
        categoryReason: 'below_threshold',
        category: { code: CAT, name: 'КАТЕГОРИЯ ОДИН', confidence: 0.55 },
        subcategory: null,
        subcategorySkipped: 'category_not_assigned',
      });
      expect(body.items[2]).toMatchObject({
        categoryStatus: 'unclassified',
        categoryReason: 'none_preferred',
        category: null,
        subcategory: null,
        subcategorySkipped: 'category_not_assigned',
      });
      expect(body.items[3]).toMatchObject({
        categoryStatus: 'service',
        categoryReason: 'service',
        category: null,
        subcategory: null,
        subcategorySkipped: null,
      });
      expect(body.items[4]).toMatchObject({
        categoryStatus: 'classified',
        category: { code: OTHER, name: 'КАТЕГОРИЯ ДВА', confidence: 0.97 },
        subcategory: null,
        subcategorySkipped: 'no_subcategories',
      });
      expect(body.items[5]).toMatchObject(armatura);
      // `steps` наружу не отдаются ни в каком виде.
      expect(res.body).not.toContain('steps');
      expect(res.body).not.toContain('secret');
    });

    it('названия — текущие из справочника: переименовали — в ответе новое; кода нет — название равно коду', async () => {
      await setSince();
      const doc = await edoDoc(NEW_AT);
      const matchId = await link({ export: doc });
      const id = await queueRow({ export: doc }, 'done', { revision: 1 });
      await storedLine(id, keyOf(ARMATURA), {
        status: 'classified',
        category: CAT,
        categoryConf: 0.9,
        sub: SUB,
        subConf: 0.8,
      });
      await storedLine(id, keyOf(BIRKA), {
        status: 'classified',
        category: GONE,
        categoryConf: 0.9,
        skipped: 'no_subcategories',
      });

      const before = await itemsOf(matchId);
      expect(before.items[0]!.category!.name).toBe('КАТЕГОРИЯ ОДИН');
      expect(before.items[1]!.category).toEqual({ code: GONE, name: GONE, confidence: 0.9 });

      await sql`UPDATE sort_categories SET name = 'КАТЕГОРИЯ ПЕРЕИМЕНОВАНА' WHERE code = ${CAT}`;
      await sql`UPDATE sort_categories SET name = 'ПОДКАТЕГОРИЯ ПЕРЕИМЕНОВАНА' WHERE code = ${SUB}`;
      try {
        const after = await itemsOf(matchId);
        expect(after.items[0]!.category).toEqual({
          code: CAT,
          name: 'КАТЕГОРИЯ ПЕРЕИМЕНОВАНА',
          confidence: 0.9,
        });
        expect(after.items[0]!.subcategory).toEqual({
          code: SUB,
          name: 'ПОДКАТЕГОРИЯ ПЕРЕИМЕНОВАНА',
          confidence: 0.8,
        });
      } finally {
        await sql`UPDATE sort_categories SET name = 'КАТЕГОРИЯ ОДИН' WHERE code = ${CAT}`;
        await sql`UPDATE sort_categories SET name = 'ПОДКАТЕГОРИЯ ОДИН' WHERE code = ${SUB}`;
      }
    });

    it('в работе без строки очереди — pending у документа и у каждой строки; переключатель enabled не влияет', async () => {
      await setSince(SINCE, false);
      const doc = await edoDoc(NEW_AT);
      const matchId = await link({ export: doc });

      const body = await itemsOf(matchId);
      expect(body.categorization).toEqual({
        state: 'pending',
        finishedAt: null,
        directoryVersion: null,
      });
      expect(body.items).toHaveLength(6);
      for (const item of body.items) {
        expect(item).toMatchObject({
          categoryStatus: 'pending',
          categoryReason: null,
          category: null,
          subcategory: null,
          subcategorySkipped: null,
        });
      }
    });

    it('running — для портала pending; готовые итоги видны, остальные строки pending', async () => {
      await setSince();
      const doc = await edoDoc(NEW_AT);
      const matchId = await link({ export: doc });
      // В базе у документа осталось прошлое окончание (после «Повторить»): наружу не идёт.
      const id = await queueRow({ export: doc }, 'running', { finished: true });
      await storedLine(id, keyOf(ARMATURA), {
        status: 'classified',
        category: CAT,
        categoryConf: 0.9,
        skipped: 'no_subcategories',
      });

      const body = await itemsOf(matchId);
      expect(body.categorization).toMatchObject({ state: 'pending', finishedAt: null });
      expect(body.items.map((i) => i.categoryStatus)).toEqual([
        'classified',
        'pending',
        'pending',
        'pending',
        'pending',
        'classified',
      ]);
    });

    it('failed: строка без итога — failed; итог failed виден со своей категорией; готовые итоги целы', async () => {
      await setSince();
      const doc = await edoDoc(NEW_AT);
      const matchId = await link({ export: doc });
      const id = await queueRow({ export: doc }, 'failed', { revision: 2, attempts: 5 });
      await storedLine(id, keyOf(ARMATURA), {
        status: 'classified',
        category: CAT,
        categoryConf: 0.9,
        skipped: 'no_subcategories',
      });
      // Сбой второго захода: категория первого сохранена.
      await storedLine(id, keyOf(BIRKA), {
        status: 'failed',
        reason: 'call_failed',
        category: CAT,
        categoryConf: 0.7,
      });
      // Остальные строки итога не получили (закрытие по аренде / сбой хранилища строк).

      const body = await itemsOf(matchId);
      expect(body.categorization).toEqual({
        state: 'failed',
        finishedAt: '2095-06-02T10:00:00.000Z',
        directoryVersion: `sha256:dir-${RUN}`,
      });
      expect(body.items.map((i) => i.categoryStatus)).toEqual([
        'classified',
        'failed',
        'failed',
        'failed',
        'failed',
        'classified',
      ]);
      expect(body.items[1]).toMatchObject({
        categoryReason: 'call_failed',
        category: { code: CAT, name: 'КАТЕГОРИЯ ОДИН', confidence: 0.7 },
      });
      expect(body.items[2]).toMatchObject({ categoryReason: null, category: null });
    });

    it('skipped: состояние документа есть, у строк без итога — pending', async () => {
      await setSince();
      const doc = await edoDoc(NEW_AT);
      const matchId = await link({ export: doc });
      await queueRow({ export: doc }, 'skipped');
      const body = await itemsOf(matchId);
      expect(body.categorization).toMatchObject({ state: 'skipped' });
      expect(body.items.every((i) => i.categoryStatus === 'pending')).toBe(true);
    });
  });

  // ── старые документы ───────────────────────────────────────────────────────

  describe('GET …/items: старый документ', () => {
    const expectNotCategorized = (body: ItemsResponse, count = 6) => {
      expect(body.categorization).toBeNull();
      expect(body.items).toHaveLength(count);
      for (const item of body.items) {
        expect(item).toMatchObject({
          categoryStatus: 'not_categorized',
          categoryReason: null,
          category: null,
          subcategory: null,
          subcategorySkipped: null,
        });
      }
    };

    it('since не задан (функцию ни разу не включали) — null и not_categorized', async () => {
      const doc = await edoDoc(NEW_AT);
      const matchId = await link({ export: doc });
      expectNotCategorized(await itemsOf(matchId));
    });

    it('привязана до since (ЭДО) — null и not_categorized', async () => {
      await setSince();
      const doc = await edoDoc(OLD_AT);
      const matchId = await link({ export: doc });
      expectNotCategorized(await itemsOf(matchId));
    });

    it('даже случайная строка очереди старого документа ничего не меняет: правило «в работе» главное', async () => {
      await setSince();
      const doc = await edoDoc(OLD_AT);
      const matchId = await link({ export: doc });
      await seedAllLines(await queueRow({ export: doc }, 'done', { revision: 1 }));
      expectNotCategorized(await itemsOf(matchId));
    });

    it('ручная УПД, привязанная до since, — null и not_categorized', async () => {
      await setSince();
      const doc = await srcDoc(OLD_AT, { items: [ARMATURA, BIRKA] });
      const matchId = await link({ source: doc });
      expectNotCategorized(await itemsOf(matchId), 2);
    });
  });

  // ── ручная УПД и сбои разбора ──────────────────────────────────────────────

  describe('GET …/items: ручная УПД и сбои разбора', () => {
    it('ручная УПД (src:): строки из базы, итоги по ключу «наименование + единица»', async () => {
      await setSince();
      const doc = await srcDoc(NEW_AT, { items: [ARMATURA, BIRKA, MUFTA] });
      const matchId = await link({ source: doc });
      const id = await queueRow({ source: doc }, 'done', { revision: 1 });
      await storedLine(id, keyOf(ARMATURA), {
        status: 'classified',
        category: CAT,
        categoryConf: 0.93,
        sub: SUB,
        subConf: 0.81,
      });
      await storedLine(id, keyOf(MUFTA), {
        status: 'unclassified',
        reason: 'none',
        skipped: 'category_not_assigned',
      });
      // Строка БИРКА итога не получила (новая после правки): документ `done`, итога нет.

      const res = await getItems(matchId);
      expect(res.statusCode).toBe(200);
      const body = res.json() as ItemsResponse;
      expect(body.categorization).toMatchObject({ state: 'done' });
      expect(body.items.map((i) => [i.nameRaw, i.categoryStatus])).toEqual([
        [ARMATURA.name, 'classified'],
        [BIRKA.name, 'pending'],
        [MUFTA.name, 'unclassified'],
      ]);
      expect(body.items[0]).toMatchObject({
        category: { code: CAT, name: 'КАТЕГОРИЯ ОДИН', confidence: 0.93 },
        subcategory: { code: SUB, name: 'ПОДКАТЕГОРИЯ ОДИН', confidence: 0.81 },
      });
    });

    it('окно правки ручной УПД: закрыта, подпись строк устарела — pending, новая строка pending, время окончания нет', async () => {
      await setSince();
      const doc = await srcDoc(NEW_AT, { items: [ARMATURA] });
      const matchId = await link({ source: doc });
      const id = await queueRow({ source: doc }, 'done', { revision: 1 });
      await storedLine(id, keyOf(ARMATURA), {
        status: 'classified',
        category: CAT,
        categoryConf: 0.9,
      });
      // Подпись равна — документ `done`, итог строки виден.
      const before = await itemsOf(matchId);
      expect(before.categorization).toMatchObject({ state: 'done' });
      expect(before.items.map((i) => i.categoryStatus)).toEqual(['classified']);

      // Позиции правят: подпись строк закрытого документа устарела, обход подписей вернёт его в
      // очередь в течение минуты, а пока карточка (как и ②) говорит «определяются» и опрашивает.
      await sql`INSERT INTO source_document_items (id, source_document_id, name_raw, qty, unit, line_no)
                  VALUES (${randomUUID()}, ${doc}, ${BIRKA.name}, 1, ${BIRKA.unit}, 2)`;
      const body = await itemsOf(matchId);
      expect(body.categorization).toEqual({
        state: 'pending',
        finishedAt: null,
        directoryVersion: `sha256:dir-${RUN}`,
      });
      expect(body.items.map((i) => [i.nameRaw, i.categoryStatus])).toEqual([
        [ARMATURA.name, 'classified'],
        [BIRKA.name, 'pending'],
      ]);
    });

    it.each(['failed', 'skipped'] as const)(
      'окно правки: закрытая как %s с устаревшей подписью — тоже pending; с равной — как есть',
      async (status) => {
        await setSince();
        const doc = await srcDoc(NEW_AT, { items: [ARMATURA] });
        const matchId = await link({ source: doc });
        await queueRow({ source: doc }, status, { revision: 1 });
        expect((await itemsOf(matchId)).categorization).toMatchObject({ state: status });
        await sql`INSERT INTO source_document_items (id, source_document_id, name_raw, qty, unit, line_no)
                  VALUES (${randomUUID()}, ${doc}, ${BIRKA.name}, 1, ${BIRKA.unit}, 2)`;
        const body = await itemsOf(matchId);
        expect(body.categorization).toMatchObject({ state: 'pending', finishedAt: null });
        // failed: строка без итога при pending-документе — pending, а не failed.
        expect(body.items.map((i) => i.categoryStatus)).toEqual(['pending', 'pending']);
      },
    );

    it('подпись не записана (NULL) у закрытого документа — для обхода он устарел, портал говорит pending', async () => {
      await setSince();
      const doc = await srcDoc(NEW_AT, { items: [ARMATURA] });
      const matchId = await link({ source: doc });
      await queueRow({ source: doc }, 'done', { revision: 1, signature: 'none' });
      expect((await itemsOf(matchId)).categorization).toMatchObject({ state: 'pending' });
    });

    it('документ реестра ЭДО подписью не затрагивается: done остаётся done', async () => {
      await setSince();
      const doc = await edoDoc(NEW_AT);
      const matchId = await link({ export: doc });
      await seedAllLines(await queueRow({ export: doc }, 'done', { revision: 1 }));
      expect((await itemsOf(matchId)).categorization).toMatchObject({ state: 'done' });
    });

    it('импортированная карточка Диадока (src:, не ручная) — тот же путь; без строки очереди — pending', async () => {
      await setSince();
      const doc = await srcDoc(NEW_AT, { legal: false, items: [ARMATURA, BIRKA] });
      const matchId = await link({ source: doc });
      const body = await itemsOf(matchId);
      expect(body.categorization).toMatchObject({ state: 'pending' });
      expect(body.items.map((i) => i.categoryStatus)).toEqual(['pending', 'pending']);
    });

    it('ручная УПД ещё распознаётся: строк нет, состояние документа есть (pending)', async () => {
      await setSince();
      const doc = await srcDoc(NEW_AT, { status: 'processing' });
      const matchId = await link({ source: doc });
      const res = await getItems(matchId);
      const body = res.json() as ItemsResponse;
      expect(body).toMatchObject({ state: 'processing', items: [] });
      expect(body.categorization).toEqual({
        state: 'pending',
        finishedAt: null,
        directoryVersion: null,
      });
    });

    it('ручная УПД не распознана: строк нет, состояние документа — skipped', async () => {
      await setSince();
      const doc = await srcDoc(NEW_AT, { status: 'parse_failed' });
      const matchId = await link({ source: doc });
      await queueRow({ source: doc }, 'skipped');
      const body = await itemsOf(matchId);
      expect(body).toMatchObject({ state: 'parse_failed', items: [] });
      expect(body.categorization).toMatchObject({ state: 'skipped' });
    });

    it('сбой разбора XML и сбой хранилища: строк нет, категоризация документа всё равно считается', async () => {
      await setSince();
      const broken = await edoDoc(NEW_AT, '<?xml version="1.0"?><Другое/>');
      const brokenMatch = await link({ export: broken });
      await queueRow({ export: broken }, 'skipped');
      const parseFailed = await itemsOf(brokenMatch);
      expect(parseFailed).toMatchObject({ state: 'parse_failed', items: [] });
      expect(parseFailed.categorization).toMatchObject({ state: 'skipped' });

      const missing = await edoDoc(NEW_AT, null);
      const missingMatch = await link({ export: missing });
      await queueRow({ export: missing }, 'pending');
      const storageFailed = await itemsOf(missingMatch);
      expect(storageFailed).toMatchObject({ state: 'storage_failed', items: [] });
      expect(storageFailed.categorization).toMatchObject({ state: 'pending' });

      // Старый документ при сбое — тоже поле есть, null.
      const old = await edoDoc(OLD_AT, null);
      const oldMatch = await link({ export: old });
      const oldFailed = await itemsOf(oldMatch);
      expect(oldFailed).toMatchObject({ state: 'storage_failed', items: [], categorization: null });
    });
  });

  // ── совпадение ключей с исполнителем ───────────────────────────────────────

  describe('GET …/items: итоги настоящего исполнителя ложатся в строки без пропусков', () => {
    it('УПД из реестра: услуга — service без модели, остальные (и повтор строки) — classified', async () => {
      await setSince();
      const doc = await edoDoc(NEW_AT);
      const matchId = await link({ export: doc });
      await queueRow({ export: doc }, 'pending', { revision: 0 });
      await runWorker(`edo:${doc}`);

      // В модель ушли только материалы, по одному разу.
      expect(classifyCalls.flat().map((r) => r.name)).toEqual([
        ARMATURA.name,
        BIRKA.name,
        MUFTA.name,
        SAMOREZ.name,
      ]);
      const body = await itemsOf(matchId);
      expect(body.categorization).toMatchObject({
        state: 'done',
        directoryVersion: expect.any(String),
      });
      expect(body.items.map((i) => i.categoryStatus)).toEqual([
        'classified',
        'classified',
        'classified',
        'service',
        'classified',
        'classified',
      ]);
      expect(body.items[0]!.category).toEqual({
        code: CAT,
        name: 'КАТЕГОРИЯ ОДИН',
        confidence: 0.9,
      });
      expect(body.items[0]!.subcategory).toEqual({
        code: SUB,
        name: 'ПОДКАТЕГОРИЯ ОДИН',
        confidence: 0.8,
      });
      expect(body.items[3]).toMatchObject({ categoryReason: 'service', category: null });
    });

    it('ручная УПД: строки карточки, итоги исполнителя — у каждой строки', async () => {
      await setSince();
      const doc = await srcDoc(NEW_AT, {
        items: [ARMATURA, BIRKA, { name: 'Труба ПП 20', unit: '' }],
      });
      const matchId = await link({ source: doc });
      await queueRow({ source: doc }, 'pending');
      await runWorker(`src:${doc}`);

      const body = await itemsOf(matchId);
      expect(body.categorization).toMatchObject({ state: 'done' });
      expect(body.items.map((i) => i.categoryStatus)).toEqual([
        'classified',
        'classified',
        'classified',
      ]);
    });
  });

  // ── «Повторить» ────────────────────────────────────────────────────────────

  describe('POST …/categorization/retry', () => {
    /** Документ `failed` с готовой и неготовой строками, привязанный к приёмкам A и B. */
    async function failedDoc() {
      await setSince();
      const doc = await edoDoc(NEW_AT);
      const matchA = await link({ export: doc }, deliveryA);
      const matchB = await link({ export: doc }, deliveryB);
      const id = await queueRow({ export: doc }, 'failed', { revision: 3, attempts: 5 });
      await sql`UPDATE upd_categorizations SET last_error_code = 'call_failed' WHERE id = ${id}`;
      await storedLine(id, keyOf(ARMATURA), {
        status: 'classified',
        category: CAT,
        categoryConf: 0.9,
        skipped: 'no_subcategories',
      });
      await storedLine(id, keyOf(BIRKA), {
        status: 'failed',
        reason: 'call_failed',
        category: CAT,
        categoryConf: 0.7,
      });
      return { doc, id, matchA, matchB, docKey: `edo:${doc}` };
    }

    it('200: документ снова pending, попытки с нуля, ревизия и строки целы, SSE — всем приёмкам документа', async () => {
      const { id, matchA, docKey } = await failedDoc();
      // Приёмка C с этим документом не связана.
      const linesBefore = await sql`
          SELECT row_key, status, category_code, revision FROM upd_categorization_lines
           WHERE categorization_id = ${id} ORDER BY row_key`;

      const res = await postRetry(matchA);
      expect(res.statusCode).toBe(200);
      // Документ снова pending: прошлое окончание (в базе оно остаётся) не отдаётся как текущее.
      expect(res.json()).toEqual({
        categorization: {
          state: 'pending',
          finishedAt: null,
          directoryVersion: `sha256:dir-${RUN}`,
        },
      });

      const row = await queueOf(docKey);
      expect(row).toMatchObject({
        status: 'pending',
        // История сохранена: время прошлого окончания и код сбоя остались в базе.
        last_error_code: 'call_failed',
        finished_iso: '2095-06-02T10:00:00Z',
        attempts: 0,
        revision: 3,
        next_attempt_ok: true,
        lease_token: null,
        lease_until: null,
      });
      // Строки не удалены и не изменены.
      expect(
        await sql`
            SELECT row_key, status, category_code, revision FROM upd_categorization_lines
             WHERE categorization_id = ${id} ORDER BY row_key`,
      ).toEqual(linesBefore);

      // SSE: обеим приёмкам документа, третьей — нет.
      const events = vi.mocked(publishSseEvent).mock.calls.map(([e]) => e);
      expect(events.map((e) => e.entityId).sort()).toEqual([deliveryA, deliveryB].sort());
      for (const e of events) {
        expect(e).toMatchObject({ type: 'delivery_updated', siteId });
      }

      // Портал после «Повторить»: прежний сбой не показывается, готовое остаётся.
      const after = await itemsOf(matchA);
      expect(after.categorization).toEqual({
        state: 'pending',
        finishedAt: null,
        directoryVersion: `sha256:dir-${RUN}`,
      });
      expect(after.items.map((i) => i.categoryStatus)).toEqual([
        'classified',
        'pending',
        'pending',
        'pending',
        'pending',
        'classified',
      ]);
    });

    it('исполнитель после «Повторить» досылает в модель только failed и строки без итога', async () => {
      const { doc, id, matchA, docKey } = await failedDoc();
      expect((await postRetry(matchA)).statusCode).toBe(200);
      const revisionBefore = (await queueOf(docKey))!.revision;

      await runWorker(`edo:${doc}`);
      // Готовая ARMATURA (и её повтор) в модель не уходит; BIRKA (failed), MUFTA, SAMOREZ — уходят;
      // услуга — без модели.
      expect(classifyCalls.flat().map((r) => r.name)).toEqual([
        BIRKA.name,
        MUFTA.name,
        SAMOREZ.name,
      ]);
      const row = await queueOf(docKey);
      expect(row).toMatchObject({ status: 'done', attempts: 0, revision: revisionBefore + 1 });
      const lines = await sql<{ status: string }[]>`
          SELECT status FROM upd_categorization_lines WHERE categorization_id = ${id}`;
      expect(lines).toHaveLength(5);
      expect(lines.some((l) => l.status === 'failed')).toBe(false);
      const body = await itemsOf(matchA);
      expect(body.categorization).toMatchObject({ state: 'done' });
      expect(body.items.map((i) => i.categoryStatus)).toEqual([
        'classified',
        'classified',
        'classified',
        'service',
        'classified',
        'classified',
      ]);
    });

    it('ручная УПД (src:) в failed — «Повторить» работает так же, SSE по её приёмкам', async () => {
      await setSince();
      const doc = await srcDoc(NEW_AT, { items: [ARMATURA] });
      const match = await link({ source: doc }, deliveryB);
      await queueRow({ source: doc }, 'failed', { revision: 1, attempts: 5 });
      const res = await postRetry(match, deliveryB);
      expect(res.statusCode).toBe(200);
      expect((await queueOf(`src:${doc}`))!.status).toBe('pending');
      expect(vi.mocked(publishSseEvent).mock.calls.map(([e]) => e.entityId)).toEqual([deliveryB]);
    });

    it('два одновременных нажатия: одно 200, другое 409', async () => {
      const { matchA, matchB } = await failedDoc();
      const [first, second] = await Promise.all([postRetry(matchA), postRetry(matchB, deliveryB)]);
      expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409]);
      // SSE ушёл один раз на каждую приёмку документа: только от выигравшего.
      expect(vi.mocked(publishSseEvent)).toHaveBeenCalledTimes(2);
    });

    it('404: привязка чужой приёмки и неизвестная привязка; состояние не меняется', async () => {
      const { matchA, docKey } = await failedDoc();
      expect((await postRetry(matchA, deliveryC)).statusCode).toBe(404);
      expect((await postRetry(randomUUID())).statusCode).toBe(404);
      expect((await queueOf(docKey))!.status).toBe('failed');
      expect(vi.mocked(publishSseEvent)).not.toHaveBeenCalled();
    });

    it('403: manager (и прочие роли) не может; состояние не меняется', async () => {
      const { matchA, docKey } = await failedDoc();
      for (const role of ['manager', 'monitor', 'inspector_kpp'] as const) {
        currentUser = { ...manager, role } as AuthUser;
        expect((await postRetry(matchA)).statusCode).toBe(403);
      }
      expect((await queueOf(docKey))!.status).toBe('failed');
      expect(vi.mocked(publishSseEvent)).not.toHaveBeenCalled();
    });

    it('409: старый документ (привязан до since и since не задан)', async () => {
      const old = await edoDoc(OLD_AT);
      const matchOld = await link({ export: old });
      await setSince();
      // Старый документ со строкой `failed` (подложена): правило «в работе» главное.
      await queueRow({ export: old }, 'failed', { attempts: 5 });
      const res = await postRetry(matchOld);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: 'categorization_not_in_scope' });
      expect((await queueOf(`edo:${old}`))!.status).toBe('failed');

      await clearSettings();
      const fresh = await edoDoc(NEW_AT);
      const matchFresh = await link({ export: fresh });
      await queueRow({ export: fresh }, 'failed', { attempts: 5 });
      expect((await postRetry(matchFresh)).statusCode).toBe(409);
      expect(vi.mocked(publishSseEvent)).not.toHaveBeenCalled();
    });

    it('409: документ в работе, но строки очереди ещё нет', async () => {
      await setSince();
      const doc = await edoDoc(NEW_AT);
      const match = await link({ export: doc });
      const res = await postRetry(match);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: 'categorization_not_started' });
      expect(await queueOf(`edo:${doc}`)).toBeUndefined();
    });

    it.each(['pending', 'running', 'done', 'skipped'] as const)(
      '409: документ в состоянии %s — повторять нечего, строка очереди не меняется',
      async (status) => {
        await setSince();
        const doc = await edoDoc(NEW_AT);
        const match = await link({ export: doc });
        await queueRow({ export: doc }, status, { revision: 2, attempts: 1 });
        const before = await queueOf(`edo:${doc}`);
        const res = await postRetry(match);
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({
          error: 'categorization_not_failed',
          message: expect.stringContaining('Повторить'),
        });
        expect(await queueOf(`edo:${doc}`)).toEqual(before);
        expect(vi.mocked(publishSseEvent)).not.toHaveBeenCalled();
      },
    );
  });
});
