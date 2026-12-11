/**
 * Автокатегоризация УПД, этап Э1: хранилище, правило «новый документ», постановка в очередь,
 * захват с арендой, запись итога под токеном, повторы, настройки — на настоящем PostgreSQL.
 *
 * Обещания, которые проверяются базой, а не чтением кода:
 *   - «в работе» — документ, у которого есть привязка к приёмке, сделанная не раньше `since`
 *     (хотфикс 11.12.2026: новая — привязка, а не документ); когда документ получен или
 *     загружен — не важно; только старые привязки документ в набор не вводят;
 *   - обход ставит каждый документ один раз, на пять приёмок — одна строка, лимит соблюдается;
 *   - два исполнителя одновременно не берут один документ; истёкшая аренда перехватывается;
 *   - запись результата с чужим или старым токеном отклоняется и ничего не пишет;
 *   - итог перезаписывает только строку `failed`; повторы идут по расписанию 1/2/5/10 минут,
 *     после пятой неудачи документ `failed`, строки без итога — `failed`;
 *   - отложенный документ (ручная УПД ещё распознаётся) попытку не тратит;
 *   - `since` ставится при первом включении по часам БД и больше не двигается.
 *
 * Запуск: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5444/<своя база>
 * Без переменной набор пропускается. Вызовов во внешние сервисы нет.
 */
import { vi, afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// Настройки (domain/settings/app-settings.ts) читают модульный db, он создаётся на импорте —
// до любого beforeAll, поэтому подменяем DATABASE_URL заранее (как в app-settings.int.test.ts).
vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
});

import { randomUUID } from 'node:crypto';
import { sql as drSql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/client.js';
import {
  AUTO_UPD_ENABLED_KEY,
  AUTO_UPD_SINCE_KEY,
  getAutoUpdSettings,
  setAutoUpdEnabled,
} from '../../src/domain/settings/app-settings.js';
import { categorizationScopeSql } from '../../src/domain/upd-categorization/scope.js';
import {
  claimNext,
  closeExpiredLeases,
  commitRun,
  enrollNewDocuments,
  existingResultKeys,
  MAX_ATTEMPTS,
  postpone,
  releaseLeases,
  type Claimed,
  type LineResult,
} from '../../src/domain/upd-categorization/store.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const RUN = String(Date.now()).slice(-8);
/** Далёкое будущее: чужие документы тестовой базы в набор не попадают. */
const SINCE = '2090-06-01T00:00:00.000Z';
const BEFORE_SINCE = '2090-05-01T00:00:00.000Z';
const AFTER_SINCE = '2090-07-01T00:00:00.000Z';

suite('автокатегоризация УПД: очередь и хранилище (PostgreSQL)', { timeout: 60_000 }, () => {
  let sql: ReturnType<typeof postgres>;
  let db: Db;

  const siteId = randomUUID();
  const userId = randomUUID();
  const accountId = randomUUID();
  let statusId = '';

  // ── посев ──────────────────────────────────────────────────────────────

  async function edoDoc(receivedAt: string | null): Promise<string> {
    const id = randomUUID();
    await sql`INSERT INTO edo_export_documents
        (id, edo_account_id, message_id, entity_id, document_type, document_number, status,
         s3_key, content_sha256, size_bytes, received_at)
      VALUES (${id}, ${accountId}, ${`m-${id}`}, ${`e-${id}`}, 'UniversalTransferDocument',
              ${`К-${RUN}`}, 'stored', ${`edo-export/test/${id}.xml`},
              ${id.replace(/-/g, '').padEnd(64, '0')}, 1000, ${receivedAt})`;
    return id;
  }

  async function srcDoc(createdAt: string, origin = 'manual_xml'): Promise<string> {
    const id = randomUUID();
    await sql`INSERT INTO source_documents
        (id, kind, direction, status, origin, site_id, doc_number, doc_date, created_at)
      VALUES (${id}, 'upd', 'inbound', 'parsed', ${origin}, ${siteId}, ${`К-${RUN}`},
              '2090-06-10', ${createdAt})`;
    return id;
  }

  async function newDelivery(): Promise<string> {
    const id = randomUUID();
    await sql`INSERT INTO deliveries (id, site_id, inspector_id, status_id, arrived_at, version)
              VALUES (${id}, ${siteId}, ${userId}, ${statusId}, '2090-06-10T07:00:00Z', 3)`;
    return id;
  }

  /**
   * Привязка документа к приёмке; `linkedAt` — когда её сделали. По умолчанию — после `since`
   * (новая привязка): `since` в тестах в будущем, а `now()` был бы старой привязкой.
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

  /** Документ в очереди, как после обхода; `due` — можно ли брать сейчас. */
  async function queued(opts: { due?: boolean } = {}): Promise<{ id: string; docKey: string }> {
    const exportId = await edoDoc('2000-01-01T00:00:00Z');
    const docKey = `edo:${exportId}`;
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO upd_categorizations (doc_key, export_document_id, next_attempt_at)
      VALUES (${docKey}, ${exportId},
              ${opts.due === false ? '2099-01-01T00:00:00Z' : '2000-01-01T00:00:00Z'})
      RETURNING id`;
    return { id: row!.id, docKey };
  }

  async function docRow(id: string) {
    const [row] = await sql<
      {
        status: string;
        revision: number;
        attempts: number;
        lease_token: string | null;
        lease_until: string | null;
        last_error_code: string | null;
        finished_at: string | null;
        directory_version: string | null;
        decision_model: string | null;
        thresholds: unknown;
        lines_signature: string | null;
        calls: number;
        input_tokens: number;
        cost_usd: string;
        secs_to_next: number;
      }[]
    >`SELECT status, revision, attempts, lease_token, lease_until, last_error_code, finished_at,
             directory_version, decision_model, thresholds, lines_signature, calls, input_tokens,
             cost_usd, extract(epoch FROM next_attempt_at - now())::float8 AS secs_to_next
        FROM upd_categorizations WHERE id = ${id}`;
    return row!;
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
        steps: unknown;
        directory_version: string | null;
        revision: number;
      }[]
    >`SELECT row_key, status, reason, category_code, category_confidence, subcategory_code,
             subcategory_confidence, subcategory_skipped, steps, directory_version, revision
        FROM upd_categorization_lines WHERE categorization_id = ${id} ORDER BY row_key`;
  }

  /** Аренда исполнителя истекла: как будто воркер пропал. */
  async function expireLease(id: string) {
    await sql`UPDATE upd_categorizations SET lease_until = now() - interval '1 minute' WHERE id = ${id}`;
  }

  /**
   * Пять сбоев подряд настоящим путём (`claimNext` + `commitRun` с `retry`): документ
   * закрывается как `failed`, строки без итога пишутся `failed`.
   */
  async function failDocument(
    id: string,
    first: { results: LineResult[]; unresolved: string[] },
  ): Promise<void> {
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      const claimed = await claimOne(id);
      const ok = await commitRun(db, {
        id,
        leaseToken: claimed.leaseToken,
        results: i === 0 ? first.results : [],
        unresolvedRowKeys: first.unresolved,
        outcome: { kind: 'retry', errorCode: 'call_failed' },
        usage: noUsage,
        meta: null,
      });
      expect(ok).toBe(true);
      await makeDue(id);
    }
    expect((await docRow(id)).status).toBe('failed');
  }

  /** Документ снова можно брать: как будто пауза после неудачи прошла. */
  async function makeDue(id: string) {
    await sql`UPDATE upd_categorizations SET next_attempt_at = '2000-01-01T00:00:00Z' WHERE id = ${id}`;
  }

  const line = (rowKey: string, over: Partial<LineResult> = {}): LineResult => ({
    rowKey,
    status: 'classified',
    reason: null,
    categoryCode: 'cat_a',
    categoryConfidence: 0.9,
    subcategoryCode: 'sub_a',
    subcategoryConfidence: 0.8,
    subcategorySkipped: null,
    steps: { category: { alternatives: [{ code: 'cat_a', p: 0.9 }] }, subcategory: null },
    directoryVersion: 'sha256:dir1',
    ...over,
  });

  /** Единственная строка ответа (запрос без строк — ошибка теста). */
  const one = <T>(rows: readonly T[]): T => rows[0]!;

  const noUsage = { calls: 0, inputTokens: 0, costUsd: 0 };

  async function claimOne(id: string): Promise<Claimed> {
    const claimed = await claimNext(db);
    expect(claimed?.id).toBe(id);
    return claimed!;
  }

  /** Состав набора «в работе» для `since`, только документы этого набора тестов. */
  async function scope(
    since = SINCE,
    mine: readonly string[] = [],
    filter?: Parameters<typeof categorizationScopeSql>[1],
  ): Promise<string[]> {
    const rows = Array.from(
      await db.execute<{ doc_key: string }>(
        drSql`SELECT s.doc_key FROM (${categorizationScopeSql(since, filter)}) s ORDER BY s.doc_key`,
      ),
    );
    const keys = rows.map((r) => r.doc_key);
    return mine.length ? keys.filter((k) => mine.includes(k)) : keys;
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

  let savedSettings: { key: string; value: unknown }[] = [];

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 8 });
    db = drizzle(sql, { schema, casing: 'snake_case' }) as unknown as Db;
    await sql`INSERT INTO sites (id, code, name) VALUES (${siteId}, ${`UC${RUN}`}, 'Категоризация УПД')`;
    await sql`INSERT INTO users (id, email, password_hash, role, site_id)
              VALUES (${userId}, ${`cat-${userId}@test`}, 'x', 'manager', NULL)`;
    await sql`INSERT INTO edo_accounts (id, name, credentials_encrypted, box_id, org_inn)
              VALUES (${accountId}, ${`ЭДО ${RUN}`}, '{}', ${`box-${RUN}`}, '7700000000')`;
    statusId = (
      await sql<{ id: string }[]>`
        SELECT id FROM statuses WHERE entity_type = 'delivery' AND code = 'not_filled' LIMIT 1`
    )[0]!.id;
    savedSettings = await sql<{ key: string; value: unknown }[]>`
      SELECT key, value FROM settings WHERE key IN (${AUTO_UPD_ENABLED_KEY}, ${AUTO_UPD_SINCE_KEY})`;
    await sql`DELETE FROM settings WHERE key IN (${AUTO_UPD_ENABLED_KEY}, ${AUTO_UPD_SINCE_KEY})`;
  });

  beforeEach(async () => {
    await cleanFixtures();
  });

  afterAll(async () => {
    if (!sql) return;
    await cleanFixtures();
    await sql`DELETE FROM edo_accounts WHERE id = ${accountId}`;
    await sql`DELETE FROM users WHERE id = ${userId}`;
    await sql`DELETE FROM sites WHERE id = ${siteId}`;
    await sql`DELETE FROM settings WHERE key IN (${AUTO_UPD_ENABLED_KEY}, ${AUTO_UPD_SINCE_KEY})`;
    for (const s of savedSettings) {
      await sql`INSERT INTO settings (key, value) VALUES (${s.key}, ${sql.json(s.value as never)})`;
    }
    await sql.end({ timeout: 5 });
  });

  // ── правило «документ в работе» ───────────────────────────────────────────

  describe('categorizationScopeSql', () => {
    it('документ ЭДО с привязкой не раньше since в наборе, когда бы он ни был получен', async () => {
      const exact = await edoDoc(BEFORE_SINCE);
      const later = await edoDoc(AFTER_SINCE);
      const unknown = await edoDoc(null);
      await link({ export: exact }, { linkedAt: SINCE });
      await link({ export: later });
      await link({ export: unknown });
      expect(await scope()).toEqual([`edo:${exact}`, `edo:${later}`, `edo:${unknown}`].sort());
    });

    it('документ ЭДО, привязанный раньше since, не в наборе, даже если получен после since', async () => {
      const fresh = await edoDoc(AFTER_SINCE);
      await link({ export: fresh }, { linkedAt: BEFORE_SINCE });
      expect(await scope()).toEqual([]);
    });

    it('ручная УПД и карточка Диадока: новая по привязке, а не по created_at', async () => {
      const oldButLinked = await srcDoc(BEFORE_SINCE);
      const edge = await srcDoc(BEFORE_SINCE, 'edo_diadoc');
      const freshButOldLink = await srcDoc(AFTER_SINCE);
      await link({ source: oldButLinked });
      await link({ source: edge }, { linkedAt: SINCE });
      await link({ source: freshButOldLink }, { linkedAt: BEFORE_SINCE });
      expect(await scope()).toEqual([`src:${oldButLinked}`, `src:${edge}`].sort());
    });

    it('новая привязка вводит документ целиком, старые привязки той же УПД не мешают', async () => {
      const mixed = await edoDoc(BEFORE_SINCE);
      const onlyOld = await edoDoc(BEFORE_SINCE);
      await link({ export: mixed }, { linkedAt: BEFORE_SINCE });
      await link({ export: mixed });
      await link({ export: onlyOld }, { linkedAt: BEFORE_SINCE });
      await link({ export: onlyOld }, { linkedAt: BEFORE_SINCE });
      expect(await scope()).toEqual([`edo:${mixed}`]);
    });

    it('новый документ без привязки к приёмке не в наборе', async () => {
      await edoDoc(AFTER_SINCE);
      await srcDoc(AFTER_SINCE);
      expect(await scope()).toEqual([]);
    });

    it('документ, привязанный к пяти приёмкам, даёт одну строку', async () => {
      const shared = await edoDoc(AFTER_SINCE);
      const sharedSrc = await srcDoc(AFTER_SINCE);
      for (let i = 0; i < 5; i++) {
        await link({ export: shared });
        await link({ source: sharedSrc });
      }
      expect(await scope()).toEqual([`edo:${shared}`, `src:${sharedSrc}`].sort());
    });

    it('колонки подзапроса: ссылка на документ заполнена ровно одна', async () => {
      const e = await edoDoc(AFTER_SINCE);
      const s = await srcDoc(AFTER_SINCE);
      await link({ export: e });
      await link({ source: s });
      const rows = Array.from(
        await db.execute<{
          doc_key: string;
          export_document_id: string | null;
          source_document_id: string | null;
        }>(drSql`SELECT * FROM (${categorizationScopeSql(SINCE)}) s`),
      );
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.doc_key === `edo:${e}`)).toMatchObject({
        export_document_id: e,
        source_document_id: null,
      });
      expect(rows.find((r) => r.doc_key === `src:${s}`)).toMatchObject({
        export_document_id: null,
        source_document_id: s,
      });
    });
  });

  // ── обход ────────────────────────────────────────────────────────────────

  describe('categorizationScopeSql: сужение до заданных документов', () => {
    it('сужение возвращает только запрошенные документы, остальные новые и привязанные — нет', async () => {
      const e1 = await edoDoc(AFTER_SINCE);
      const e2 = await edoDoc(AFTER_SINCE);
      const s1 = await srcDoc(AFTER_SINCE);
      const s2 = await srcDoc(AFTER_SINCE);
      for (const doc of [{ export: e1 }, { export: e2 }, { source: s1 }, { source: s2 }]) {
        await link(doc);
      }
      const all = [`edo:${e1}`, `edo:${e2}`, `src:${s1}`, `src:${s2}`].sort();
      expect(await scope(SINCE, all)).toEqual(all);
      expect(await scope(SINCE, all, { exportIds: [e1] })).toEqual([`edo:${e1}`]);
      expect(await scope(SINCE, all, { sourceIds: [s2] })).toEqual([`src:${s2}`]);
      expect(await scope(SINCE, all, { exportIds: [e1, e2], sourceIds: [s1] })).toEqual(
        [`edo:${e1}`, `edo:${e2}`, `src:${s1}`].sort(),
      );
    });

    it('если задан один список, ветка другого вида ничего не возвращает; пустой список — тоже', async () => {
      const e1 = await edoDoc(AFTER_SINCE);
      const s1 = await srcDoc(AFTER_SINCE);
      await link({ export: e1 });
      await link({ source: s1 });
      const mine = [`edo:${e1}`, `src:${s1}`];
      expect(await scope(SINCE, mine, { exportIds: [e1] })).toEqual([`edo:${e1}`]);
      expect(await scope(SINCE, mine, { sourceIds: [s1] })).toEqual([`src:${s1}`]);
      expect(await scope(SINCE, mine, { exportIds: [], sourceIds: [] })).toEqual([]);
      expect(await scope(SINCE, mine, { exportIds: [e1], sourceIds: [] })).toEqual([`edo:${e1}`]);
      // Без фильтра и с пустым объектом — набор не сужается.
      expect(await scope(SINCE, mine, {})).toEqual(mine.sort());
      expect(await scope(SINCE, mine, undefined)).toEqual(mine.sort());
    });

    it('запрошенный документ со старой привязкой или без привязки в результат не попадает', async () => {
      const old = await edoDoc(AFTER_SINCE);
      const unlinked = await edoDoc(AFTER_SINCE);
      const fresh = await edoDoc(BEFORE_SINCE);
      await link({ export: old }, { linkedAt: BEFORE_SINCE });
      await link({ export: fresh });
      expect(await scope(SINCE, [], { exportIds: [old, unlinked, fresh] })).toEqual([
        `edo:${fresh}`,
      ]);
    });
  });

  describe('enrollNewDocuments', () => {
    it('каждый новый привязанный документ ставится ровно один раз за два прохода', async () => {
      const a = await edoDoc(AFTER_SINCE);
      const b = await srcDoc(AFTER_SINCE);
      await link({ export: a });
      await link({ source: b });
      expect(await enrollNewDocuments(db, { since: SINCE })).toBe(2);
      expect(await enrollNewDocuments(db, { since: SINCE })).toBe(0);

      const rows = await sql<
        {
          doc_key: string;
          status: string;
          revision: number;
          attempts: number;
          export_document_id: string | null;
          source_document_id: string | null;
        }[]
      >`SELECT doc_key, status, revision, attempts, export_document_id, source_document_id
          FROM upd_categorizations
         WHERE export_document_id = ${a} OR source_document_id = ${b} ORDER BY doc_key`;
      expect(rows).toEqual(
        [
          {
            doc_key: `edo:${a}`,
            status: 'pending',
            revision: 0,
            attempts: 0,
            export_document_id: a,
            source_document_id: null,
          },
          {
            doc_key: `src:${b}`,
            status: 'pending',
            revision: 0,
            attempts: 0,
            export_document_id: null,
            source_document_id: b,
          },
        ].sort((x, y) => (x.doc_key < y.doc_key ? -1 : 1)),
      );
    });

    it('документ на пяти приёмках — одна строка очереди', async () => {
      const shared = await edoDoc(AFTER_SINCE);
      for (let i = 0; i < 5; i++) await link({ export: shared });
      expect(await enrollNewDocuments(db, { since: SINCE })).toBe(1);
      const { n } = one(
        await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM upd_categorizations WHERE export_document_id = ${shared}`,
      );
      expect(n).toBe(1);
    });

    it('непривязанные и привязанные до since документы не ставятся', async () => {
      await edoDoc(AFTER_SINCE);
      const old = await edoDoc(AFTER_SINCE);
      await link({ export: old }, { linkedAt: BEFORE_SINCE });
      expect(await enrollNewDocuments(db, { since: SINCE })).toBe(0);
    });

    it('лимит соблюдается, остальное ставится следующими проходами', async () => {
      for (let i = 0; i < 3; i++) await link({ export: await edoDoc(AFTER_SINCE) });
      expect(await enrollNewDocuments(db, { since: SINCE, limit: 2 })).toBe(2);
      expect(await enrollNewDocuments(db, { since: SINCE, limit: 2 })).toBe(1);
      expect(await enrollNewDocuments(db, { since: SINCE, limit: 2 })).toBe(0);
    });

    it('два обхода одновременно не создают дублей', async () => {
      for (let i = 0; i < 4; i++) await link({ export: await edoDoc(AFTER_SINCE) });
      const counts = await Promise.all([
        enrollNewDocuments(db, { since: SINCE }),
        enrollNewDocuments(db, { since: SINCE }),
      ]);
      expect(counts[0]! + counts[1]!).toBe(4);
      const { n } = one(
        await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM upd_categorizations
         WHERE export_document_id IN (SELECT id FROM edo_export_documents WHERE edo_account_id = ${accountId})`,
      );
      expect(n).toBe(4);
    });
  });

  // ── захват ───────────────────────────────────────────────────────────────

  describe('claimNext', () => {
    it('одновременные захваты одного документа: берёт только один', async () => {
      const doc = await queued();
      const claims = await Promise.all(Array.from({ length: 8 }, () => claimNext(db)));
      const mine = claims.filter((c) => c?.id === doc.id);
      expect(mine).toHaveLength(1);
      const row = await docRow(doc.id);
      expect(row.status).toBe('running');
      expect(row.lease_token).toBe(mine[0]!.leaseToken);
    });

    it('одновременные захваты трёх документов: разные документы, без повторов', async () => {
      const docs = [await queued(), await queued(), await queued()];
      const claims = await Promise.all(Array.from({ length: 6 }, () => claimNext(db)));
      const ids = claims.filter((c) => c).map((c) => c!.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.filter((id) => docs.some((d) => d.id === id))).toHaveLength(3);
    });

    it('документ, занятый чужой транзакцией, пропускается без ожидания (SKIP LOCKED)', async () => {
      const locked = await queued();
      const free = await queued();
      await sql`UPDATE upd_categorizations SET next_attempt_at = '1999-01-01T00:00:00Z' WHERE id = ${locked.id}`;
      await sql.begin(async (tx) => {
        await tx`SELECT id FROM upd_categorizations WHERE id = ${locked.id} FOR UPDATE`;
        // Занятый документ идёт первым по очереди; без SKIP LOCKED захват завис бы до конца транзакции.
        const claimed = await claimNext(db);
        expect(claimed?.id).toBe(free.id);
      });
      expect((await docRow(locked.id)).status).toBe('pending');
    }, 10_000);

    it('захваченный документ: аренда на срок по часам БД, токен новый, поля как в строке', async () => {
      const doc = await queued();
      const claimed = await claimOne(doc.id);
      expect(claimed).toMatchObject({
        id: doc.id,
        docKey: doc.docKey,
        sourceDocumentId: null,
        attempts: 0,
        revision: 0,
        linesSignature: null,
      });
      expect(claimed.exportDocumentId).toBe(doc.docKey.slice(4));
      expect(claimed.leaseToken).toMatch(/^[0-9a-f-]{36}$/);
      const { secs } = one(
        await sql<{ secs: number }[]>`
        SELECT extract(epoch FROM lease_until - now())::float8 AS secs
          FROM upd_categorizations WHERE id = ${doc.id}`,
      );
      expect(secs).toBeGreaterThan(14 * 60);
      expect(secs).toBeLessThanOrEqual(15 * 60);
    });

    it('документ с next_attempt_at в будущем не берётся', async () => {
      const doc = await queued({ due: false });
      const claimed = await claimNext(db);
      expect(claimed?.id).not.toBe(doc.id);
      expect((await docRow(doc.id)).status).toBe('pending');
    });

    it('документ с живой арендой не берётся', async () => {
      const doc = await queued();
      await claimOne(doc.id);
      const second = await claimNext(db);
      expect(second?.id).not.toBe(doc.id);
    });

    it('истёкшая аренда перехватывается с новым токеном, а запись по старому токену отклонена', async () => {
      const doc = await queued();
      const first = await claimOne(doc.id);
      await sql`UPDATE upd_categorizations SET lease_until = now() - interval '1 minute' WHERE id = ${doc.id}`;
      const second = await claimOne(doc.id);
      expect(second.leaseToken).not.toBe(first.leaseToken);
      expect(first.takeover).toBe(false);
      expect(second.takeover).toBe(true);

      const stale = await commitRun(db, {
        id: doc.id,
        leaseToken: first.leaseToken,
        results: [line('k1')],
        unresolvedRowKeys: [],
        outcome: 'done',
        usage: noUsage,
        meta: null,
      });
      expect(stale).toBe(false);
      expect(await lineRows(doc.id)).toEqual([]);
      expect((await docRow(doc.id)).status).toBe('running');

      const fresh = await commitRun(db, {
        id: doc.id,
        leaseToken: second.leaseToken,
        results: [line('k1')],
        unresolvedRowKeys: [],
        outcome: 'done',
        usage: noUsage,
        meta: null,
      });
      expect(fresh).toBe(true);
    });

    it('перехват просроченной аренды засчитывается неудачей: attempts + 1, lease_expired, takeover', async () => {
      const doc = await queued();
      const first = await claimOne(doc.id);
      expect(first).toMatchObject({ takeover: false, attempts: 0 });
      expect(await docRow(doc.id)).toMatchObject({ attempts: 0, last_error_code: null });

      await expireLease(doc.id);
      const second = await claimOne(doc.id);
      expect(second).toMatchObject({ takeover: true, attempts: 1 });
      expect(await docRow(doc.id)).toMatchObject({
        status: 'running',
        attempts: 1,
        last_error_code: 'lease_expired',
        revision: 0,
      });

      await expireLease(doc.id);
      const third = await claimOne(doc.id);
      expect(third).toMatchObject({ takeover: true, attempts: 2 });
    });

    it('обычный захват pending попытку не считает и код ошибки не трогает', async () => {
      const doc = await queued();
      await sql`UPDATE upd_categorizations SET attempts = 2, last_error_code = 'call_failed' WHERE id = ${doc.id}`;
      const claimed = await claimOne(doc.id);
      expect(claimed).toMatchObject({ takeover: false, attempts: 2 });
      expect(await docRow(doc.id)).toMatchObject({ attempts: 2, last_error_code: 'call_failed' });
    });

    it('пятое истечение аренды закрывает документ как failed: ревизия + 1, строк не пишется', async () => {
      const doc = await queued();
      await claimOne(doc.id);
      // Истечения №1…№4: каждый раз перехват, счёт растёт.
      for (let expiry = 1; expiry <= 4; expiry++) {
        await expireLease(doc.id);
        const taken = await claimOne(doc.id);
        expect(taken).toMatchObject({ takeover: true, attempts: expiry });
      }
      // Пятое: перехват был бы пятой неудачей — документ закрывается, взять его нельзя.
      await expireLease(doc.id);
      const claimed = await claimNext(db);
      expect(claimed?.id).not.toBe(doc.id);
      const row = await docRow(doc.id);
      expect(row).toMatchObject({
        status: 'failed',
        attempts: MAX_ATTEMPTS,
        revision: 1,
        last_error_code: 'lease_expired',
        lease_token: null,
        lease_until: null,
      });
      expect(row.finished_at).not.toBeNull();
      expect(await lineRows(doc.id)).toEqual([]);
      // Закрытый документ больше не берётся, а запись по токену последнего исполнителя отклонена.
      await expireLease(doc.id);
      await makeDue(doc.id);
      expect((await claimNext(db))?.id).not.toBe(doc.id);
    });

    it('closeExpiredLeases возвращает закрытые документы и не трогает живые и ещё перехватываемые', async () => {
      const dead = await queued();
      const alive = await queued();
      const takeable = await queued();
      await sql`UPDATE upd_categorizations
                   SET status = 'running', lease_token = gen_random_uuid(),
                       lease_until = now() - interval '1 minute', attempts = ${MAX_ATTEMPTS - 1}
                 WHERE id = ${dead.id}`;
      await sql`UPDATE upd_categorizations
                   SET status = 'running', lease_token = gen_random_uuid(),
                       lease_until = now() + interval '10 minutes', attempts = ${MAX_ATTEMPTS - 1}
                 WHERE id = ${alive.id}`;
      await sql`UPDATE upd_categorizations
                   SET status = 'running', lease_token = gen_random_uuid(),
                       lease_until = now() - interval '1 minute', attempts = ${MAX_ATTEMPTS - 2}
                 WHERE id = ${takeable.id}`;

      const closed = await closeExpiredLeases(db);
      expect(closed.map((c) => c.id)).toEqual([dead.id]);
      expect(closed[0]).toMatchObject({ docKey: dead.docKey, sourceDocumentId: null });
      expect(await closeExpiredLeases(db)).toEqual([]);
      expect(await docRow(dead.id)).toMatchObject({ status: 'failed', revision: 1 });
      expect(await docRow(alive.id)).toMatchObject({ status: 'running', revision: 0 });
      expect(await docRow(takeable.id)).toMatchObject({ status: 'running', revision: 0 });
    });
  });

  // ── запись итога ─────────────────────────────────────────────────────────

  describe('commitRun', () => {
    it('чужой токен: false, в БД ничего не изменилось', async () => {
      const doc = await queued();
      const claimed = await claimOne(doc.id);
      const before = await docRow(doc.id);
      const ok = await commitRun(db, {
        id: doc.id,
        leaseToken: randomUUID(),
        results: [line('k1')],
        unresolvedRowKeys: [],
        outcome: 'done',
        usage: { calls: 3, inputTokens: 100, costUsd: 0.5 },
        meta: { directoryVersion: 'v', decisionModel: 'm', thresholds: { a: 1 } },
        linesSignature: 'sig',
      });
      expect(ok).toBe(false);
      expect(await lineRows(doc.id)).toEqual([]);
      const after = await docRow(doc.id);
      expect({ ...after, secs_to_next: 0 }).toEqual({ ...before, secs_to_next: 0 });
      expect(after.lease_token).toBe(claimed.leaseToken);
    });

    it('документ не в состоянии running (уже закрыт) запись не принимает', async () => {
      const doc = await queued();
      const claimed = await claimOne(doc.id);
      const input = {
        id: doc.id,
        leaseToken: claimed.leaseToken,
        results: [line('k1')],
        unresolvedRowKeys: [],
        outcome: 'done' as const,
        usage: noUsage,
        meta: null,
      };
      expect(await commitRun(db, input)).toBe(true);
      expect(await commitRun(db, input)).toBe(false);
      expect((await docRow(doc.id)).revision).toBe(1);
    });

    it('done: итоги строк, ревизия +1, попытки не растут, аренда снята, учёт и «с чем считалось»', async () => {
      const doc = await queued();
      const claimed = await claimOne(doc.id);
      const ok = await commitRun(db, {
        id: doc.id,
        leaseToken: claimed.leaseToken,
        results: [
          line('k1'),
          line('k2', {
            status: 'service',
            reason: 'service',
            categoryCode: null,
            categoryConfidence: null,
            subcategoryCode: null,
            subcategoryConfidence: null,
            steps: null,
            directoryVersion: null,
          }),
          line('k3', {
            status: 'low_confidence',
            reason: 'below_threshold',
            subcategoryCode: null,
            subcategoryConfidence: null,
            subcategorySkipped: 'no_subcategories',
          }),
        ],
        unresolvedRowKeys: [],
        outcome: 'done',
        usage: { calls: 2, inputTokens: 1500, costUsd: 0.000321 },
        meta: {
          directoryVersion: 'sha256:dir1',
          decisionModel: 'perplexity/pplx-decider-v1.2',
          thresholds: { categoryFloor: 0.02, categoryThreshold: 0.6 },
        },
        linesSignature: 'sig-1',
      });
      expect(ok).toBe(true);

      const row = await docRow(doc.id);
      expect(row).toMatchObject({
        status: 'done',
        revision: 1,
        attempts: 0,
        lease_token: null,
        lease_until: null,
        last_error_code: null,
        directory_version: 'sha256:dir1',
        decision_model: 'perplexity/pplx-decider-v1.2',
        thresholds: { categoryFloor: 0.02, categoryThreshold: 0.6 },
        lines_signature: 'sig-1',
        calls: 2,
        input_tokens: 1500,
      });
      expect(row.finished_at).not.toBeNull();
      expect(Number(row.cost_usd)).toBeCloseTo(0.000321, 6);

      const lines = await lineRows(doc.id);
      expect(lines.map((l) => l.row_key)).toEqual(['k1', 'k2', 'k3']);
      expect(lines.every((l) => l.revision === 1)).toBe(true);
      expect(lines[0]).toMatchObject({
        status: 'classified',
        category_code: 'cat_a',
        category_confidence: '0.9000',
        subcategory_code: 'sub_a',
        subcategory_confidence: '0.8000',
        subcategory_skipped: null,
        steps: { category: { alternatives: [{ code: 'cat_a', p: 0.9 }] }, subcategory: null },
        directory_version: 'sha256:dir1',
      });
      expect(lines[1]).toMatchObject({
        status: 'service',
        reason: 'service',
        category_code: null,
        steps: null,
      });
      expect(lines[2]).toMatchObject({
        status: 'low_confidence',
        reason: 'below_threshold',
        subcategory_skipped: 'no_subcategories',
      });
    });

    it('итог не перезаписывает готовую строку, но перезаписывает failed (после пяти сбоев)', async () => {
      const doc = await queued();
      // Настоящий путь к строке `failed`: пять сбоев, первый прогон успел сохранить `ok`.
      await failDocument(doc.id, {
        results: [line('ok', { categoryCode: 'cat_first' })],
        unresolved: ['bad'],
      });
      const failed = await lineRows(doc.id);
      expect(failed.map((l) => [l.row_key, l.status, l.reason, l.revision])).toEqual([
        ['bad', 'failed', 'call_failed', 1],
        ['ok', 'classified', null, 1],
      ]);
      expect(await existingResultKeys(db, doc.id)).toEqual(new Set(['ok']));

      // Второй прогон: «Повторить» возвращает документ в очередь (здесь — прямо в SQL).
      await sql`UPDATE upd_categorizations
                   SET status = 'pending', attempts = 0, finished_at = NULL,
                       next_attempt_at = '2000-01-01T00:00:00Z'
                 WHERE id = ${doc.id}`;
      const second = await claimOne(doc.id);
      expect(second).toMatchObject({ revision: 1, attempts: 0, takeover: false });
      const ok = await commitRun(db, {
        id: doc.id,
        leaseToken: second.leaseToken,
        results: [
          line('ok', { categoryCode: 'cat_second' }),
          line('bad', { categoryCode: 'cat_fixed' }),
        ],
        unresolvedRowKeys: [],
        outcome: 'done',
        usage: noUsage,
        meta: null,
      });
      expect(ok).toBe(true);

      const lines = await lineRows(doc.id);
      expect(lines.find((l) => l.row_key === 'ok')).toMatchObject({
        category_code: 'cat_first',
        revision: 1,
      });
      expect(lines.find((l) => l.row_key === 'bad')).toMatchObject({
        status: 'classified',
        category_code: 'cat_fixed',
        reason: null,
        revision: 2,
      });
      expect(await docRow(doc.id)).toMatchObject({ status: 'done', revision: 2, attempts: 0 });
      expect(await existingResultKeys(db, doc.id)).toEqual(new Set(['ok', 'bad']));
    });

    it('done со строкой failed или со строками без итога — ошибка вызывающего, в БД ничего не пишется', async () => {
      const doc = await queued();
      const claimed = await claimOne(doc.id);
      const base = {
        id: doc.id,
        leaseToken: claimed.leaseToken,
        outcome: 'done' as const,
        usage: { calls: 1, inputTokens: 10, costUsd: 0.1 },
        meta: null,
      };
      await expect(
        commitRun(db, {
          ...base,
          results: [line('k1'), line('k2', { status: 'failed', reason: 'call_failed' })],
          unresolvedRowKeys: [],
        }),
      ).rejects.toThrow(/done/);
      await expect(
        commitRun(db, { ...base, results: [line('k1')], unresolvedRowKeys: ['k2'] }),
      ).rejects.toThrow(/done/);
      expect(await lineRows(doc.id)).toEqual([]);
      expect(await docRow(doc.id)).toMatchObject({
        status: 'running',
        lease_token: claimed.leaseToken,
        calls: 0,
        revision: 0,
      });
    });

    it('повтор ключа среди итогов не роняет запись: остаётся одна строка, первый итог', async () => {
      const doc = await queued();
      const claimed = await claimOne(doc.id);
      const ok = await commitRun(db, {
        id: doc.id,
        leaseToken: claimed.leaseToken,
        results: [
          line('dup', { categoryCode: 'cat_first' }),
          line('dup', { categoryCode: 'cat_second' }),
          line('k2'),
        ],
        unresolvedRowKeys: [],
        outcome: 'done',
        usage: noUsage,
        meta: null,
      });
      expect(ok).toBe(true);
      const lines = await lineRows(doc.id);
      expect(lines.map((l) => l.row_key)).toEqual(['dup', 'k2']);
      expect(lines[0]).toMatchObject({ category_code: 'cat_first', status: 'classified' });
      expect(await docRow(doc.id)).toMatchObject({ status: 'done', revision: 1 });
    });

    it('повтор ключа: итог без сбоя вытесняет failed в любом порядке', async () => {
      const failedLine = (rowKey: string) =>
        line(rowKey, {
          status: 'failed',
          reason: 'call_failed',
          categoryCode: null,
          categoryConfidence: null,
          subcategoryCode: null,
          subcategoryConfidence: null,
          steps: null,
        });
      const doc = await queued();
      const claimed = await claimOne(doc.id);
      const ok = await commitRun(db, {
        id: doc.id,
        leaseToken: claimed.leaseToken,
        results: [
          failedLine('a'),
          line('a', { categoryCode: 'cat_a' }),
          line('b', { categoryCode: 'cat_b' }),
          failedLine('b'),
          failedLine('c'),
          failedLine('c'),
        ],
        unresolvedRowKeys: ['c', 'd'],
        outcome: { kind: 'retry', errorCode: 'call_failed' },
        usage: noUsage,
        meta: null,
      });
      expect(ok).toBe(true);
      const lines = await lineRows(doc.id);
      expect(lines.map((l) => [l.row_key, l.status, l.category_code])).toEqual([
        ['a', 'classified', 'cat_a'],
        ['b', 'classified', 'cat_b'],
        ['c', 'failed', null],
      ]);
    });

    it('учёт и подпись строк: суммы растут, а не переписываются; без meta и подписи поля не меняются', async () => {
      const doc = await queued();
      const first = await claimOne(doc.id);
      await commitRun(db, {
        id: doc.id,
        leaseToken: first.leaseToken,
        results: [line('k1')],
        unresolvedRowKeys: [],
        outcome: 'done',
        usage: { calls: 2, inputTokens: 100, costUsd: 0.25 },
        meta: { directoryVersion: 'dir1', decisionModel: 'model-1', thresholds: { t: 1 } },
        linesSignature: 'sig-1',
      });
      await sql`UPDATE upd_categorizations SET status = 'pending', next_attempt_at = '2000-01-01T00:00:00Z' WHERE id = ${doc.id}`;
      const second = await claimOne(doc.id);
      expect(second.linesSignature).toBe('sig-1');
      await commitRun(db, {
        id: doc.id,
        leaseToken: second.leaseToken,
        results: [line('k2')],
        unresolvedRowKeys: [],
        outcome: 'done',
        usage: { calls: 1, inputTokens: 50, costUsd: 0.5 },
        meta: null,
      });
      const row = await docRow(doc.id);
      expect(row).toMatchObject({
        calls: 3,
        input_tokens: 150,
        directory_version: 'dir1',
        decision_model: 'model-1',
        thresholds: { t: 1 },
        lines_signature: 'sig-1',
        revision: 2,
      });
      expect(Number(row.cost_usd)).toBeCloseTo(0.75, 6);
    });

    it('сбой: четыре повтора с паузами 1, 2, 5, 10 минут, пятая неудача закрывает документ как failed', async () => {
      const doc = await queued();
      const delays = [1, 2, 5, 10];
      for (let i = 0; i < 4; i++) {
        const claimed = await claimOne(doc.id);
        expect(claimed.attempts).toBe(i);
        const ok = await commitRun(db, {
          id: doc.id,
          leaseToken: claimed.leaseToken,
          results: i === 0 ? [line('good')] : [],
          unresolvedRowKeys: ['bad1', 'bad2'],
          outcome: { kind: 'retry', errorCode: 'call_failed' },
          usage: { calls: 1, inputTokens: 10, costUsd: 0.01 },
          meta: null,
        });
        expect(ok).toBe(true);
        const row = await docRow(doc.id);
        expect(row).toMatchObject({
          status: 'pending',
          attempts: i + 1,
          revision: 0,
          lease_token: null,
          lease_until: null,
          last_error_code: 'call_failed',
          finished_at: null,
        });
        // Пауза посчитана по часам БД: чуть меньше номинала (время прошло с записи).
        expect(row.secs_to_next).toBeLessThanOrEqual(delays[i]! * 60);
        expect(row.secs_to_next).toBeGreaterThan(delays[i]! * 60 - 30);
        // Пока попытки есть, строки без итога не пишутся, а успешные сохранены.
        expect((await lineRows(doc.id)).map((l) => l.row_key)).toEqual(['good']);
        await makeDue(doc.id);
      }

      const last = await claimOne(doc.id);
      expect(last.attempts).toBe(4);
      const ok = await commitRun(db, {
        id: doc.id,
        leaseToken: last.leaseToken,
        results: [],
        unresolvedRowKeys: ['bad1', 'bad2', 'bad2', 'good'],
        outcome: { kind: 'retry', errorCode: 'call_failed' },
        usage: { calls: 1, inputTokens: 10, costUsd: 0.01 },
        meta: null,
      });
      expect(ok).toBe(true);

      const row = await docRow(doc.id);
      expect(row).toMatchObject({
        status: 'failed',
        attempts: 5,
        revision: 1,
        lease_token: null,
        last_error_code: 'call_failed',
        calls: 5,
        input_tokens: 50,
      });
      expect(row.finished_at).not.toBeNull();
      expect(Number(row.cost_usd)).toBeCloseTo(0.05, 6);

      const lines = await lineRows(doc.id);
      expect(lines.map((l) => [l.row_key, l.status, l.reason, l.revision])).toEqual([
        ['bad1', 'failed', 'call_failed', 1],
        ['bad2', 'failed', 'call_failed', 1],
        ['good', 'classified', null, 1],
      ]);
      // Закрытый документ больше не берётся.
      await makeDue(doc.id);
      expect((await claimNext(db))?.id).not.toBe(doc.id);
    });

    it('skipped: статус, причина, время закрытия; ревизия не растёт, счёт попыток обнулён, аренда снята', async () => {
      const doc = await queued();
      await sql`UPDATE upd_categorizations SET attempts = 2 WHERE id = ${doc.id}`;
      const claimed = await claimOne(doc.id);
      const ok = await commitRun(db, {
        id: doc.id,
        leaseToken: claimed.leaseToken,
        results: [],
        unresolvedRowKeys: [],
        outcome: { kind: 'skipped', reason: 'parse_failed' },
        usage: noUsage,
        meta: null,
      });
      expect(ok).toBe(true);
      const row = await docRow(doc.id);
      expect(row).toMatchObject({
        status: 'skipped',
        revision: 0,
        attempts: 0,
        lease_token: null,
        lease_until: null,
        last_error_code: 'parse_failed',
      });
      expect(row.finished_at).not.toBeNull();
      expect(await lineRows(doc.id)).toEqual([]);
    });

    it('skipped сохраняет подпись строк, чтобы обход подписей вернул документ в очередь', async () => {
      const doc = await queued();
      const claimed = await claimOne(doc.id);
      await commitRun(db, {
        id: doc.id,
        leaseToken: claimed.leaseToken,
        results: [],
        unresolvedRowKeys: [],
        outcome: { kind: 'skipped', reason: 'not_recognized' },
        usage: noUsage,
        meta: null,
        linesSignature: 'sig-empty',
      });
      expect(await docRow(doc.id)).toMatchObject({
        status: 'skipped',
        last_error_code: 'not_recognized',
        lines_signature: 'sig-empty',
      });
    });

    it('done после неудачных попыток очищает last_error_code и обнуляет счёт попыток', async () => {
      const doc = await queued();
      const first = await claimOne(doc.id);
      await commitRun(db, {
        id: doc.id,
        leaseToken: first.leaseToken,
        results: [],
        unresolvedRowKeys: ['k1'],
        outcome: { kind: 'retry', errorCode: 'storage_failed' },
        usage: noUsage,
        meta: null,
      });
      await makeDue(doc.id);
      const second = await claimOne(doc.id);
      await commitRun(db, {
        id: doc.id,
        leaseToken: second.leaseToken,
        results: [line('k1')],
        unresolvedRowKeys: [],
        outcome: 'done',
        usage: noUsage,
        meta: null,
      });
      expect(await docRow(doc.id)).toMatchObject({
        status: 'done',
        attempts: 0,
        revision: 1,
        last_error_code: null,
      });
    });
  });

  // ── отсрочка и освобождение аренды ───────────────────────────────────────

  describe('postpone / releaseLeases', () => {
    it('postpone: pending, попытка не считается, next_attempt_at — через минуту по часам БД, аренда снята', async () => {
      const doc = await queued();
      const claimed = await claimOne(doc.id);
      expect(await postpone(db, { id: doc.id, leaseToken: claimed.leaseToken })).toBe(true);
      const row = await docRow(doc.id);
      expect(row).toMatchObject({
        status: 'pending',
        attempts: 0,
        revision: 0,
        lease_token: null,
        lease_until: null,
      });
      expect(row.secs_to_next).toBeLessThanOrEqual(60);
      expect(row.secs_to_next).toBeGreaterThan(30);
      // Через минуту ещё не пора: документ не берётся.
      expect((await claimNext(db))?.id).not.toBe(doc.id);
    });

    it('postpone с чужим токеном ничего не меняет', async () => {
      const doc = await queued();
      const claimed = await claimOne(doc.id);
      expect(await postpone(db, { id: doc.id, leaseToken: randomUUID() })).toBe(false);
      expect(await docRow(doc.id)).toMatchObject({
        status: 'running',
        lease_token: claimed.leaseToken,
      });
    });

    it('releaseLeases: свои running — обратно в pending сразу, попытки не растут; чужие не тронуты', async () => {
      const a = await queued();
      const b = await queued();
      const c = await queued();
      const claims = await Promise.all([claimNext(db), claimNext(db), claimNext(db)]);
      const mine = claims.filter((x) => x && [a.id, b.id, c.id].includes(x.id)) as Claimed[];
      expect(mine).toHaveLength(3);
      const own = mine.filter((x) => x.id !== c.id);

      expect(
        await releaseLeases(
          db,
          own.map((x) => x.leaseToken),
        ),
      ).toBe(2);
      for (const x of own) {
        const row = await docRow(x.id);
        expect(row).toMatchObject({
          status: 'pending',
          attempts: 0,
          lease_token: null,
          lease_until: null,
        });
        expect(row.secs_to_next).toBeLessThanOrEqual(0);
      }
      expect(await docRow(c.id)).toMatchObject({ status: 'running' });
      // Освобождённые документы берутся снова — обычным захватом, а не перехватом: счёта нет.
      const again = await claimNext(db);
      expect([a.id, b.id]).toContain(again?.id);
      expect(again).toMatchObject({ takeover: false, attempts: 0 });
      expect(await docRow(again!.id)).toMatchObject({ attempts: 0, last_error_code: null });
    });

    it('releaseLeases: пустой список и незнакомый токен — ноль', async () => {
      expect(await releaseLeases(db, [])).toBe(0);
      expect(await releaseLeases(db, [randomUUID()])).toBe(0);
    });
  });

  // ── настройки ────────────────────────────────────────────────────────────

  describe('настройки автокатегоризации', () => {
    const setting = async (key: string) => {
      const [row] = await sql<{ value: unknown; updated_at: string }[]>`
        SELECT value, updated_at FROM settings WHERE key = ${key}`;
      return row ?? null;
    };
    const reset = async () => {
      await sql`DELETE FROM settings WHERE key IN (${AUTO_UPD_ENABLED_KEY}, ${AUTO_UPD_SINCE_KEY})`;
    };

    beforeEach(reset);

    it('по умолчанию: выключено, момента нет', async () => {
      expect(await getAutoUpdSettings()).toEqual({ enabled: false, since: null });
    });

    it('первое включение ставит since по часам БД; выключение его не трогает; повторное включение не сдвигает', async () => {
      const { t0 } = one(
        await sql<{ t0: number }[]>`
          SELECT (extract(epoch FROM now()) * 1000)::float8 AS t0`,
      );
      const first = await setAutoUpdEnabled(true);
      const { t1 } = one(
        await sql<{ t1: number }[]>`
          SELECT (extract(epoch FROM now()) * 1000)::float8 AS t1`,
      );
      expect(first.enabled).toBe(true);
      expect(first.since).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      const sinceMs = Date.parse(first.since!);
      expect(sinceMs).toBeGreaterThanOrEqual(t0 - 1);
      expect(sinceMs).toBeLessThanOrEqual(t1);
      const sinceRow = await setting(AUTO_UPD_SINCE_KEY);

      const off = await setAutoUpdEnabled(false);
      expect(off).toEqual({ enabled: false, since: first.since });
      expect(await getAutoUpdSettings()).toEqual({ enabled: false, since: first.since });

      await sql`SELECT pg_sleep(0.05)`;
      const again = await setAutoUpdEnabled(true);
      expect(again).toEqual({ enabled: true, since: first.since });
      // Строка момента не перезаписывалась вовсе (updated_at прежний).
      expect((await setting(AUTO_UPD_SINCE_KEY))?.updated_at).toEqual(sinceRow?.updated_at);
    });

    it('выключение при ни разу не включавшейся функции момента не создаёт', async () => {
      expect(await setAutoUpdEnabled(false)).toEqual({ enabled: false, since: null });
      expect(await setting(AUTO_UPD_SINCE_KEY)).toBeNull();
    });

    it('одновременные включения при уже записанном since: значение и updated_at не меняются', async () => {
      await sql`INSERT INTO settings (key, value, updated_at)
                VALUES (${AUTO_UPD_SINCE_KEY}, '"2026-12-09T10:00:00.000Z"'::jsonb, '2020-01-01T00:00:00Z')`;
      const before = await setting(AUTO_UPD_SINCE_KEY);
      const results = await Promise.all(Array.from({ length: 6 }, () => setAutoUpdEnabled(true)));
      for (const r of results)
        expect(r).toEqual({ enabled: true, since: '2026-12-09T10:00:00.000Z' });
      const after = await setting(AUTO_UPD_SINCE_KEY);
      expect(after?.value).toBe('2026-12-09T10:00:00.000Z');
      expect(after?.updated_at).toEqual(before?.updated_at);
    });

    it('одновременные первые включения: одна строка since, у всех вызовов одно значение', async () => {
      const results = await Promise.all(Array.from({ length: 6 }, () => setAutoUpdEnabled(true)));
      const sinces = new Set(results.map((r) => r.since));
      expect(sinces.size).toBe(1);
      expect(sinces.has(null)).toBe(false);
      const rows = await sql<{ value: unknown }[]>`
        SELECT value FROM settings WHERE key = ${AUTO_UPD_SINCE_KEY}`;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.value).toBe(results[0]!.since);
      expect((await getAutoUpdSettings()).since).toBe(results[0]!.since);
    });

    it('since, записанный в БД, подходит для categorizationScopeSql как есть', async () => {
      const { since } = await setAutoUpdEnabled(true);
      const doc = await edoDoc(null);
      const old = await edoDoc(null);
      await link({ export: doc }, { linkedAt: new Date(Date.now() + 60_000).toISOString() });
      await link({ export: old }, { linkedAt: new Date(Date.now() - 3_600_000).toISOString() });
      expect(await scope(since!, [`edo:${doc}`, `edo:${old}`])).toEqual([`edo:${doc}`]);
    });

    it('испорченные значения читаются как значения по умолчанию', async () => {
      for (const bad of ['"yes"', '1', '0', 'null', '{"a":1}', '[true]']) {
        await sql`INSERT INTO settings (key, value) VALUES (${AUTO_UPD_ENABLED_KEY}, ${bad}::jsonb)
                  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
        expect(await getAutoUpdSettings()).toEqual({ enabled: false, since: null });
      }
      const badSince = [
        '"not a date"',
        '42',
        'true',
        'null',
        '{"a":1}',
        '""',
        // Только дата, время без пояса, пробел вместо T — это не полное время ISO-8601 с поясом.
        '"2026-12-09"',
        '"2026-12-09T10:00"',
        '"2026-12-09T10:00:00"',
        '"2026-12-09 10:00:00Z"',
        // Вывод Date#toString() и Date#toUTCString().
        '"Wed Dec 09 2026 10:00:00 GMT+0000 (Coordinated Universal Time)"',
        '"Wed, 09 Dec 2026 10:00:00 GMT"',
        // Правильная форма, но такой даты нет.
        '"2026-13-09T10:00:00Z"',
      ];
      for (const bad of badSince) {
        await sql`INSERT INTO settings (key, value) VALUES (${AUTO_UPD_SINCE_KEY}, ${bad}::jsonb)
                  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
        expect((await getAutoUpdSettings()).since, bad).toBeNull();
      }
    });

    it('верные значения читаются как записаны, смещение приводится к UTC', async () => {
      await sql`INSERT INTO settings (key, value) VALUES
                  (${AUTO_UPD_ENABLED_KEY}, 'true'::jsonb),
                  (${AUTO_UPD_SINCE_KEY}, '"2026-12-09T10:00:00.000Z"'::jsonb)`;
      expect(await getAutoUpdSettings()).toEqual({
        enabled: true,
        since: '2026-12-09T10:00:00.000Z',
      });
      const normalised: [string, string][] = [
        ['2026-12-09T13:00:00+03:00', '2026-12-09T10:00:00.000Z'],
        ['2026-12-09T10:00:00Z', '2026-12-09T10:00:00.000Z'],
        ['2026-12-09T10:00:00.123456Z', '2026-12-09T10:00:00.123Z'],
        ['2026-12-09T05:30:00-04:30', '2026-12-09T10:00:00.000Z'],
      ];
      for (const [stored, expected] of normalised) {
        await sql`UPDATE settings SET value = to_jsonb(${stored}::text) WHERE key = ${AUTO_UPD_SINCE_KEY}`;
        expect((await getAutoUpdSettings()).since, stored).toBe(expected);
      }
    });
  });
});
