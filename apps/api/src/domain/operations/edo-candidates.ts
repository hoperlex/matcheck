/**
 * Подбор УПД из ЭДО к приёмке. Только чтение: связь создаёт менеджер.
 *
 * Эталоны — бумажные УПД приёмки и распознанные фото её документов. Поиск
 * идёт отдельными запросами по сильным ключам (номер, ИНН, название), у
 * каждого своя квота и признак усечения: общий `LIMIT` по окну дат отсекал
 * нужную УПД, когда в окне оказывалось больше документов, чем влезало в лимит.
 * Ручной поиск идёт без окна дат и без этих квот.
 *
 * УПД «только услуги» (`content_category = 'services'`, например отдельная
 * «Доставка») ищутся теми же ключами, но своим запросом и своей квотой
 * (`SERVICES_QUOTA`): они не вытесняют УПД на материалы из `QUOTA`. Окно
 * показывает их отдельной группой.
 *
 * Один и тот же код зовут маршрут, интеграционный тест и бэктест.
 */
import {
  and,
  eq,
  ilike,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql as drSql,
  type SQL,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Db } from '../../db/client.js';
import {
  counterparties,
  edoAccounts,
  edoExportDocuments,
  sourceDocuments,
  suppliers,
} from '../../db/schema.js';
import { loadEnv } from '../../lib/env.js';
import { escapeLike } from '../../lib/like.js';
import { twinCondition } from '../edo/export-twins.js';
import { exportGroupSql, type ExportGroup } from './edo-linkable.js';
import { edoDocumentUsage, edoUsageKey, type EdoUsage } from './edo-usage.js';
import { isoDate, loadReferences, mskDate } from './edo-references.js';
import {
  censusForSupplier,
  exportRegistryStatus,
  type CensusMatch,
  type RegistryAccountState,
} from '../jobs/edo-export-runner.js';
import {
  compareMatches,
  daysBetween,
  documentNumberCore,
  normalizeDocumentNumber,
  normalizeSupplierName,
  rankEdoAgainstReferences,
  supplierNameTokens,
  type DocumentMatch,
  type MatchLevel,
  type MatchReference,
  type ReferenceOrigin,
} from './edo-match.js';

export type CandidateSource = 'import' | 'export';
/** Каким запросом найден кандидат — для отчёта бэктеста и для отладки. */
export type FoundBy = 'number' | 'inn' | 'name' | 'date' | 'search';

export type EdoCandidate = {
  id: string;
  source: CandidateSource;
  contentCategory: string | null;
  docNumber: string | null;
  docDate: string | null;
  supplierName: string | null;
  supplierInn: string | null;
  totalSum: string | null;
  siteId: string | null;
  /** Оператор ЭДО строки: 'diadoc' или 'sbis' (импорт — всегда Диадок). */
  operator: string;
  /** У каких ещё операторов лежит копия той же УПД (показана одна строка). */
  alsoInOperators: string[];
  /** В скольких других приёмках уже стоит эта УПД (любым представлением). */
  usedElsewhere: number;
  /** Номера этих приёмок, первые `USAGE_SHOWN`. */
  usedIn: EdoUsage['deliveries'];
  foundBy: FoundBy[];
  reference: { origin: ReferenceOrigin; label: string | null };
  score: number;
  level: MatchLevel;
  matches: string[];
  conflicts: string[];
  missing: string[];
  otherSupplier: DocumentMatch['otherSupplier'];
  supplierCheck: DocumentMatch['supplierCheck'];
};

export type EdoCandidatesResult = {
  items: EdoCandidate[];
  /** Чего не хватает у самой приёмки для точной сверки. */
  referenceMissing: string[];
  /** Какие запросы упёрлись в квоту: показаны не все найденные. */
  truncated: FoundBy[];
  diagnostics: {
    /** Самое позднее время получения УПД, сохранённой в реестре. Не дата завершённого обхода. */
    registryReceivedUntil: string | null;
    /**
     * На какой момент реестр полон: последняя полная проверка ленты (по худшей
     * из учёток), а пока проверок не было — время последней полученной УПД.
     */
    registryAsOf: { at: string; basis: 'checked' | 'received' } | null;
    /**
     * Эталоны, датированные позже дня `registryAsOf` (по Москве). Их УПД,
     * скорее всего, ещё не выгружена — но не наверняка: дата эталона могла быть
     * прочитана с ошибкой, а УПД — прийти раньше своей даты.
     */
    referencesAfterRegistry: { label: string | null; date: string }[];
    /** Состояние автообновления по каждой активной учётке. */
    registry: RegistryAccountState[];
    /** Сканы, счета-фактуры и накладные поставщика из переписи — их выгрузка не берёт. */
    census: CensusMatch | null;
    /** Проверенные ИНН эталонов, по которым в реестре нет ни одной УПД. */
    innsAbsentInRegistry: string[];
    /** ИНН у документов приёмки есть, но ни один не прошёл проверку. */
    innUnreadable: boolean;
    contractorDelivery: boolean;
    /** Ни номера, ни поставщика — кандидаты только по дате приезда. */
    dateOnly: boolean;
    /** Сильные ключи ничего не нашли — показаны УПД рядом с датой приёмки. */
    dateFallback: boolean;
  };
};

export const QUOTA = { number: 50, inn: 100, name: 100, date: 50, search: 200 } as const;
/** Квоты группы «только услуги» — отдельно от `QUOTA`, по тем же ключам. */
export const SERVICES_QUOTA = { number: 20, inn: 50, name: 50, date: 20, search: 100 } as const;
/**
 * С какой длины ядра запроса номер ищется и по группе цифр: «21127288» находит
 * «201/21127288». Короче — нет: «201» выдал бы все УПД ЭТМ, «26» — целую серию.
 */
export const DIGIT_GROUP_MIN = 4;
/** Сколько строк забрать по слову названия, прежде чем сравнить названия целиком. */
const NAME_PREFILTER = 300;

function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Номер целиком на стороне PostgreSQL — то же, что `normalizeDocumentNumber`. */
export function numberFullSql(column: SQL): SQL {
  return drSql`regexp_replace(translate(upper(coalesce(${column}, '')), 'АВЕКМНОРСТУХ', 'ABEKMHOPCTYX'), '[^A-Z0-9А-ЯЁ]', '', 'g')`;
}

/** Цифровое ядро номера на стороне PostgreSQL — то же, что `documentNumberCore`. */
export function numberCoreSql(column: SQL): SQL {
  return drSql`ltrim(regexp_replace(coalesce(${column}, ''), '[^0-9]', '', 'g'), '0')`;
}

/**
 * Есть ли у номера группа цифр, равная `core` (без ведущих нулей): у «201/21127288»
 * группы «201» и «21127288», у «057/50126» — «57» и «50126». Ядро всего номера
 * (`numberCoreSql`) склеивает группы, поэтому без префикса номер не находился.
 */
export function numberHasDigitGroupSql(column: SQL, core: string): SQL {
  return drSql`${core} = any(array(select ltrim(g, '0') from regexp_split_to_table(coalesce(${column}, ''), '[^0-9]+') as g))`;
}

function textArray(values: readonly string[]): SQL {
  return drSql`ARRAY[${drSql.join(
    values.map((value) => drSql`${value}`),
    drSql`, `,
  )}]::text[]`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Row = Omit<
  EdoCandidate,
  | 'usedElsewhere'
  | 'usedIn'
  | 'foundBy'
  | 'reference'
  | 'score'
  | 'level'
  | 'matches'
  | 'conflicts'
  | 'missing'
  | 'otherSupplier'
  | 'supplierCheck'
> & {
  /** Ранг ручного поиска (0 — точное попадание); у остальных запросов 0. */
  rank: number;
  /** Все продавцы из XML реестра; у импортированных — пусто. Только для сверки. */
  sellerInns: string[];
};

/** Колонки источника, над которыми строятся условия поиска. */
type Columns = {
  number: SQL;
  date: SQL;
  name: SQL;
  innIn: (inns: readonly string[]) => SQL;
  /** Имя поставщика и имя файла, без технического пути хранения. */
  searchableText: SQL[];
  /** Короткий номер УПД не должен совпадать с частью чужого ИНН. */
  searchableInns: SQL[];
  /** Точное совпадение идентификатора: id записи, сообщения или документа. */
  exactId: (q: string) => SQL;
};

type Plan = { where: SQL; orderBy: SQL[]; limit: number; rank?: SQL };

type Context = { deliveryId: string; siteId: string };

async function queryExport(
  db: Db,
  ctx: Context,
  build: (c: Columns) => Plan,
  group: ExportGroup,
): Promise<Row[]> {
  const t = edoExportDocuments;
  const plan = build({
    number: drSql`${t.documentNumber}`,
    date: drSql`${t.documentDate}`,
    name: drSql`${t.supplierName}`,
    innIn: (inns) => drSql`(${inArray(t.supplierInn, [...inns])} or ${t.sellerInns} && ${textArray(inns)})`,
    searchableText: [drSql`${t.supplierName}`],
    searchableInns: [drSql`${t.supplierInn}`],
    exactId: (q) =>
      drSql`(${t.messageId} = ${q} or ${t.entityId} = ${q}${UUID_RE.test(q) ? drSql` or ${t.id} = ${q}::uuid` : drSql``})`,
  });
  // Строка «группы» этой строки реестра: она сама или её копия у другого
  // оператора (export-twins.ts). Внешние таблицы — без алиасов, внутренние — с ними.
  const inGroup = (alias: string, accountAlias: string) =>
    drSql`(${drSql.raw(alias)}.id = ${t.id} or ${twinCondition(alias, accountAlias, 'edo_export_documents', 'edo_accounts')})`;
  const sbisEnabled = loadEnv().EDO_SBIS_ENABLED;
  const rows = await db
    .select({
      id: t.id,
      docNumber: t.documentNumber,
      docDate: t.documentDate,
      supplierName: t.supplierName,
      supplierInn: t.supplierInn,
      sellerInns: t.sellerInns,
      totalSum: t.totalSum,
      contentCategory: t.contentCategory,
      operator: edoAccounts.provider,
      // Операторы, у которых есть копия той же УПД (показывается одна строка).
      alsoInOperators: drSql<string[]>`coalesce((
        select array_agg(distinct twa.provider order by twa.provider)
          from edo_export_documents tw join edo_accounts twa on twa.id = tw.edo_account_id
         where ${twinCondition('tw', 'twa', 'edo_export_documents', 'edo_accounts')}
           and (twa.provider <> 'sbis' or ${sbisEnabled})
      ), '{}')`,
      rank: drSql<number>`${plan.rank ?? drSql`0`}`.mapWith(Number),
    })
    .from(t)
    .innerJoin(edoAccounts, eq(edoAccounts.id, t.edoAccountId))
    .where(
      and(
        eq(t.status, 'stored'),
        isNotNull(t.s3Key),
        exportGroupSql(group),
        // Выключатель СБИС: строк СБИС в подборе нет, пока он выключен.
        sbisEnabled ? undefined : ne(edoAccounts.provider, 'sbis'),
        // Копия СБИС не показывается, если та же УПД есть в Диадоке (решение 22.10:
        // одна строка). Строка Диадока несёт пометку alsoInOperators.
        drSql`not (${edoAccounts.provider} = 'sbis' and exists (
          select 1 from edo_export_documents tw join edo_accounts twa on twa.id = tw.edo_account_id
           where twa.provider = 'diadoc' and ${twinCondition('tw', 'twa', 'edo_export_documents', 'edo_accounts')}
        ))`,
        // Исключения — по всей группе: привязанная копия Диадока не должна
        // вернуть в список свою копию из СБИС.
        drSql`not exists (
          select 1 from delivery_edo_matches dem
            join edo_export_documents tw on tw.id = dem.export_document_id
            join edo_accounts twa on twa.id = tw.edo_account_id
           where dem.delivery_id = ${ctx.deliveryId} and ${inGroup('tw', 'twa')}
        )`,
        drSql`not exists (
          select 1 from delivery_edo_matches dem
            join deliveries other_delivery on other_delivery.id = dem.delivery_id
            join edo_export_documents tw on tw.id = dem.export_document_id
            join edo_accounts twa on twa.id = tw.edo_account_id
           where other_delivery.site_id <> ${ctx.siteId} and ${inGroup('tw', 'twa')}
        )`,
        // Уже импортированная копия того же документа (любой копии группы) ищется как import.
        drSql`not exists (
          select 1 from source_documents imported
            join edo_export_documents tw
              on tw.edo_account_id = imported.edo_account_id and tw.message_id = imported.provider_message_id
             and tw.entity_id = imported.provider_entity_id
            join edo_accounts twa on twa.id = tw.edo_account_id
           where imported.origin = 'edo_diadoc' and imported.status = 'parsed'
             and imported.is_technical = false and ${inGroup('tw', 'twa')}
        )`,
        plan.where,
      ),
    )
    .orderBy(...plan.orderBy)
    .limit(plan.limit);
  return rows.map((row) => ({
    ...row,
    source: 'export' as const,
    siteId: null,
    docDate: isoDate(row.docDate),
  }));
}

async function queryImport(db: Db, ctx: Context, build: (c: Columns) => Plan): Promise<Row[]> {
  const t = sourceDocuments;
  const directory = alias(suppliers, 'candidate_directory');
  const supplier = alias(counterparties, 'candidate_supplier');
  const plan = build({
    number: drSql`${t.docNumber}`,
    date: drSql`${t.docDate}`,
    name: drSql`coalesce(${directory.name}, ${supplier.name})`,
    innIn: (inns) =>
      drSql`(${inArray(t.supplierInnRaw, [...inns])} or ${inArray(directory.inn, [...inns])} or ${inArray(supplier.inn, [...inns])})`,
    searchableText: [
      drSql`${directory.name}`,
      drSql`${supplier.name}`,
      drSql`${t.originalFilename}`,
    ],
    searchableInns: [
      drSql`${directory.inn}`,
      drSql`${supplier.inn}`,
      drSql`${t.supplierInnRaw}`,
    ],
    exactId: (q) =>
      drSql`(${t.providerMessageId} = ${q} or ${t.providerEntityId} = ${q}${UUID_RE.test(q) ? drSql` or ${t.id} = ${q}::uuid` : drSql``})`,
  });
  const rows = await db
    .select({
      id: t.id,
      docNumber: t.docNumber,
      docDate: t.docDate,
      supplierName: drSql<string | null>`coalesce(${directory.name}, ${supplier.name})`,
      // Для показа — первый ИНН, прошедший бы проверку, решает сверка; здесь
      // порядок «сырой → справочник → контрагент», как у карточки документа.
      supplierInn: drSql<
        string | null
      >`coalesce(nullif(${t.supplierInnRaw}, ''), nullif(${directory.inn}, ''), nullif(${supplier.inn}, ''))`,
      totalSum: t.totalSum,
      siteId: t.siteId,
      rank: drSql<number>`${plan.rank ?? drSql`0`}`.mapWith(Number),
    })
    .from(t)
    .leftJoin(directory, eq(t.supplierDirectoryId, directory.id))
    .leftJoin(supplier, eq(t.supplierId, supplier.id))
    .where(
      and(
        eq(t.kind, 'upd'),
        eq(t.direction, 'inbound'),
        eq(t.origin, 'edo_diadoc'),
        eq(t.status, 'parsed'),
        eq(t.isTechnical, false),
        or(eq(t.siteId, ctx.siteId), isNull(t.siteId)),
        drSql`not exists (select 1 from delivery_edo_matches dem where dem.delivery_id = ${ctx.deliveryId} and dem.source_document_id = ${t.id})`,
        drSql`not exists (
          select 1 from delivery_edo_matches dem join edo_export_documents exported on exported.id = dem.export_document_id
          where dem.delivery_id = ${ctx.deliveryId}
            and exported.edo_account_id = ${t.edoAccountId}
            and exported.message_id = ${t.providerMessageId}
            and exported.entity_id = ${t.providerEntityId}
        )`,
        drSql`not exists (
          select 1 from delivery_edo_matches dem
          join edo_export_documents exported on exported.id = dem.export_document_id
          join deliveries other_delivery on other_delivery.id = dem.delivery_id
          where exported.edo_account_id = ${t.edoAccountId}
            and exported.message_id = ${t.providerMessageId}
            and exported.entity_id = ${t.providerEntityId}
            and other_delivery.site_id <> ${ctx.siteId}
        )`,
        drSql`not exists (select 1 from delivery_sources ds where ds.delivery_id = ${ctx.deliveryId} and ds.source_document_id = ${t.id})`,
        drSql`not exists (
          select 1 from delivery_edo_matches dem join deliveries other_delivery on other_delivery.id = dem.delivery_id
          where dem.source_document_id = ${t.id} and other_delivery.site_id <> ${ctx.siteId}
        )`,
        drSql`not exists (
          select 1 from delivery_sources ds join deliveries other_delivery on other_delivery.id = ds.delivery_id
          where ds.source_document_id = ${t.id} and other_delivery.site_id <> ${ctx.siteId}
        )`,
        plan.where,
      ),
    )
    .orderBy(...plan.orderBy)
    .limit(plan.limit);
  return rows.map((row) => ({
    ...row,
    source: 'import' as const,
    contentCategory: null,
    sellerInns: [],
    operator: 'diadoc',
    alsoInOperators: [],
    docDate: isoDate(row.docDate),
  }));
}

/** Квота запроса: основная (импорт и УПД на материалы) и группы «только услуги». */
type Quota = { main: number; services: number };

/** Квоты ключа `by`: основная из `QUOTA`, услуг — из `SERVICES_QUOTA`. */
function quotaOf(by: keyof typeof QUOTA): Quota {
  return { main: QUOTA[by], services: SERVICES_QUOTA[by] };
}

/**
 * Запрос по обоим источникам и по группе «только услуги» реестра; `limit + 1`
 * строк — чтобы знать, упёрлись ли в квоту.
 */
async function queryBoth(
  db: Db,
  ctx: Context,
  quota: Quota,
  build: (c: Columns) => Omit<Plan, 'limit'>,
): Promise<{ rows: Row[]; truncated: boolean }> {
  const withLimit =
    (limit: number) =>
    (c: Columns): Plan => ({ ...build(c), limit: limit + 1 });
  const [imported, exported, services] = await Promise.all([
    queryImport(db, ctx, withLimit(quota.main)),
    queryExport(db, ctx, withLimit(quota.main), 'materials'),
    queryExport(db, ctx, withLimit(quota.services), 'services'),
  ]);
  return {
    rows: [
      ...imported.slice(0, quota.main),
      ...exported.slice(0, quota.main),
      ...services.slice(0, quota.services),
    ],
    truncated:
      imported.length > quota.main ||
      exported.length > quota.main ||
      services.length > quota.services,
  };
}

/** Строка группы «только услуги» — отдельно от УПД на материалы. */
function isServicesRow(row: Pick<Row, 'source' | 'contentCategory'>): boolean {
  return row.source === 'export' && row.contentCategory === 'services';
}

function distanceSql(c: Columns, anchor: string): SQL {
  return drSql`abs(${c.date}::date - ${anchor}::date) asc nulls last`;
}

function windowSql(c: Columns, lower: string, upperExclusive: string): SQL {
  return drSql`${c.date} >= ${lower}::date and ${c.date} < ${upperExclusive}::date`;
}

export async function findEdoCandidates(
  db: Db,
  deliveryId: string,
  opts: { q?: string; sectionDocumentId?: string } = {},
): Promise<EdoCandidatesResult | null> {
  const loaded = await loadReferences(db, deliveryId, opts.sectionDocumentId);
  if (!loaded) return null;
  const { delivery, references } = loaded;
  const ctx: Context = { deliveryId, siteId: delivery.siteId };

  const refDates = references.map((ref) => ref.date).filter((d): d is string => !!d);
  const anchor = refDates[0] ?? delivery.arrivedDate ?? delivery.createdDate;
  const fulls = [...new Set(references.flatMap((ref) => ref.numbers.map(normalizeDocumentNumber)).filter(Boolean))];
  const cores = [...new Set(references.flatMap((ref) => ref.numbers.map(documentNumberCore)).filter(Boolean))];
  const inns = [...new Set(references.flatMap((ref) => ref.inns))];
  const innUnreadable = !inns.length && references.some((ref) => ref.innUnreadable);
  const names = [...new Set(references.flatMap((ref) => ref.names.map(normalizeSupplierName)).filter(Boolean))];
  const rawNames = references.flatMap((ref) => ref.names);

  const found = new Map<string, { row: Row; foundBy: Set<FoundBy> }>();
  const truncated = new Set<FoundBy>();
  const add = (rows: Row[], by: FoundBy) => {
    for (const row of rows) {
      const key = `${row.source}:${row.id}`;
      const entry = found.get(key);
      if (entry) entry.foundBy.add(by);
      else found.set(key, { row, foundBy: new Set([by]) });
    }
  };

  const q = (opts.q ?? '').trim();
  let dateOnly = false;
  let dateFallback = false;
  if (q.length >= 2) {
    const like = `%${escapeLike(q)}%`;
    const shortNumber = /^\d+$/.test(q) && q.length < 10;
    const normalizedQ = normalizeDocumentNumber(q);
    const qCore = documentNumberCore(q);
    // Для короткого номера «233» нужен именно документ № 233 (в том числе
    // «УТ-233»), а не сотни чужих УПД с этими цифрами в ИНН, пути или серии.
    const exactNumberSearch = shortNumber && qCore.length > 0;
    // Номер из одних цифр ищется и как группа цифр номера: у «201/21127288» и
    // «057/50126» ядро всего номера склеено с префиксом, и без него номер не
    // находился. Только целая группа: «1589» не находит «31589».
    const digitGroup = /^\d+$/.test(q) && qCore.length >= DIGIT_GROUP_MIN;
    const searchRankSql = (c: Columns): SQL => drSql`case
          when ${normalizedQ ? drSql`${numberFullSql(c.number)} = ${normalizedQ}` : drSql`false`} or ${c.exactId(q)} then 0
          when ${qCore ? drSql`${numberCoreSql(c.number)} = ${qCore}` : drSql`false`} then 1
          when ${digitGroup ? numberHasDigitGroupSql(c.number, qCore) : drSql`false`} then 2
          when ${inns.length ? c.innIn(inns) : drSql`false`} then 3
          else 4 end`;
    const result = await queryBoth(db, ctx, quotaOf('search'), (c) => ({
      where: exactNumberSearch
        ? or(
            drSql`${numberFullSql(c.number)} = ${normalizedQ}`,
            drSql`${numberCoreSql(c.number)} = ${qCore}`,
            digitGroup ? numberHasDigitGroupSql(c.number, qCore) : undefined,
          )!
        : or(
            ilike(c.number, like),
            normalizedQ.length >= 3 ? drSql`${numberFullSql(c.number)} like ${`%${normalizedQ}%`}` : undefined,
            qCore ? drSql`${numberCoreSql(c.number)} = ${qCore}` : undefined,
            ...c.searchableText.map((column) => ilike(column, like)),
            ...(shortNumber ? [] : c.searchableInns.map((column) => ilike(column, like))),
            c.exactId(q),
          )!,
      // Точное попадание не должно потеряться за двумястами близкими по дате.
      rank: searchRankSql(c),
      orderBy: [searchRankSql(c), distanceSql(c, anchor)],
    }));
    add(result.rows, 'search');
    if (result.truncated) truncated.add('search');
  } else {
    const tasks: Promise<void>[] = [];
    if (fulls.length || cores.length) {
      const dates = [...refDates, delivery.arrivedDate ?? anchor].sort();
      const lower = shiftDate(dates[0]!, -60);
      const upper = shiftDate(dates[dates.length - 1]!, 61);
      tasks.push(
        queryBoth(db, ctx, quotaOf('number'), (c) => ({
          where: and(
            or(
              fulls.length ? inArray(numberFullSql(c.number), fulls) : undefined,
              cores.length ? inArray(numberCoreSql(c.number), cores) : undefined,
            ),
            windowSql(c, lower, upper),
          )!,
          orderBy: [
            fulls.length
              ? drSql`case when ${inArray(numberFullSql(c.number), fulls)} then 0 else 1 end`
              : drSql`1`,
            distanceSql(c, anchor),
          ],
        })).then((result) => {
          add(result.rows, 'number');
          if (result.truncated) truncated.add('number');
        }),
      );
    }
    const lower = shiftDate(anchor, -30);
    const upper = shiftDate(anchor, 31);
    if (inns.length) {
      tasks.push(
        queryBoth(db, ctx, quotaOf('inn'), (c) => ({
          where: and(c.innIn(inns), windowSql(c, lower, upper))!,
          orderBy: [distanceSql(c, anchor)],
        })).then((result) => {
          add(result.rows, 'inn');
          if (result.truncated) truncated.add('inn');
        }),
      );
    }
    if (names.length) {
      // Название проверяем и при наличии ИНН: в бумажной УПД он может быть
      // ошибочным. SQL берёт длинное слово, полное имя сверяем уже здесь.
      const words = [
        ...new Set(rawNames.flatMap(supplierNameTokens).filter((word) => word.length >= 3)),
      ].sort((a, b) => b.length - a.length);
      const word = words[0];
      if (word) {
        tasks.push(
          queryBoth(db, ctx, { main: NAME_PREFILTER, services: NAME_PREFILTER }, (c) => ({
            where: and(ilike(c.name, `%${escapeLike(word)}%`), windowSql(c, lower, upper))!,
            orderBy: [distanceSql(c, anchor)],
          })).then((result) => {
            const same = result.rows.filter((row) =>
              names.includes(normalizeSupplierName(row.supplierName)),
            );
            const sameMain = same.filter((row) => !isServicesRow(row));
            const sameServices = same.filter(isServicesRow);
            add(sameMain.slice(0, QUOTA.name), 'name');
            add(sameServices.slice(0, SERVICES_QUOTA.name), 'name');
            if (
              sameMain.length > QUOTA.name ||
              sameServices.length > SERVICES_QUOTA.name ||
              result.truncated
            ) {
              truncated.add('name');
            }
          }),
        );
      }
    }
    if (!fulls.length && !cores.length && !inns.length && !names.length) {
      dateOnly = true;
      const arrived = delivery.arrivedDate ?? anchor;
      tasks.push(
        queryBoth(db, ctx, quotaOf('date'), (c) => ({
          where: windowSql(c, shiftDate(arrived, -7), shiftDate(arrived, 2)),
          orderBy: [distanceSql(c, arrived)],
        })).then((result) => {
          add(result.rows, 'date');
          if (result.truncated) truncated.add('date');
        }),
      );
    }
    await Promise.all(tasks);

    // Если реквизиты приёмки не дали ни одного кандидата, человек всё равно
    // должен получить список УПД рядом с датой документа для ручной сверки.
    // Это запасной список, а не совпадение поставщика: UI показывает его целиком
    // с явным предупреждением о расхождениях. Найденные УПД «только услуги»
    // его не отменяют: УПД на материалы среди них нет.
    const foundMain = [...found.values()].some((entry) => !isServicesRow(entry.row));
    if (!foundMain && !dateOnly) {
      const result = await queryBoth(db, ctx, quotaOf('date'), (c) => ({
        where: windowSql(c, shiftDate(anchor, -7), shiftDate(anchor, 8)),
        orderBy: [distanceSql(c, anchor)],
      }));
      add(result.rows, 'date');
      dateFallback = result.rows.length > 0;
      if (result.truncated) truncated.add('date');
    }
  }

  const entries = [...found.values()];
  // Кандидат уже связанный с этой приёмкой в список не попадает, так что
  // исключение текущей приёмки — страховка, а не фильтр.
  const usage = await edoDocumentUsage(
    db,
    entries.map((e) => ({ source: e.row.source, id: e.row.id })),
    deliveryId,
  );

  const distance = (item: { docDate: string | null }) =>
    Math.abs(item.docDate ? daysBetween(anchor, item.docDate) : 1e6);
  // Ручной поиск упорядочен запросом человека: точный номер — первым, даже
  // если с приёмкой он сходится хуже соседей. Остальные — сверкой.
  if (q.length >= 2) entries.sort((a, b) => a.row.rank - b.row.rank || distance(a.row) - distance(b.row));
  const items: EdoCandidate[] = entries.map(({ row: { rank: _rank, sellerInns, ...row }, foundBy }) => {
    const {
      innConflict: _innConflict,
      matchedInn: _matchedInn,
      ...match
    } = rankEdoAgainstReferences(references, { ...row, supplierInns: sellerInns });
    return {
      ...row,
      usedElsewhere: usage.get(edoUsageKey(row))?.count ?? 0,
      usedIn: usage.get(edoUsageKey(row))?.deliveries ?? [],
      foundBy: [...foundBy],
      ...match,
      // У УПД «только услуги» состав определён — проверять нечего.
      missing:
        row.source === 'export' && row.contentCategory !== 'materials' && !isServicesRow(row)
          ? [...match.missing, 'тип содержимого УПД']
          : match.missing,
    };
  });
  if (q.length < 2) items.sort((a, b) => compareMatches(a, b) || distance(a) - distance(b));

  const referenceMissing = [
    !fulls.length && 'номер УПД',
    !refDates.length && 'дата УПД',
    !inns.length && !names.length && 'поставщик',
    innUnreadable && 'ИНН поставщика (не проходит проверку)',
    references.every((ref) => !ref.sums.length) && 'сумма УПД',
  ].filter((value): value is string => typeof value === 'string');

  const sbisEnabled = loadEnv().EDO_SBIS_ENABLED;
  const receivedUntil = await registryReceivedUntil(db, sbisEnabled);
  const registry = await exportRegistryStatus(db, {
    intervalSec: loadEnv().EDO_EXPORT_INTERVAL_SEC,
    includeSbis: sbisEnabled,
  });
  // Полнота — по худшей учётке: если хоть одна ни разу не дочитала ленту,
  // опираться можно только на последнюю полученную УПД.
  const checked = registry.map((account) => account.checkedAt);
  const registryAsOf: EdoCandidatesResult['diagnostics']['registryAsOf'] =
    checked.length && checked.every((at): at is string => !!at)
      ? { at: checked.sort()[0]!, basis: 'checked' }
      : receivedUntil
        ? { at: receivedUntil, basis: 'received' }
        : null;
  // Сравнение по дню: УПД, датированная днём проверки, могла успеть в реестр,
  // поэтому «позже» — только строго следующий день и дальше.
  const asOfDay = registryAsOf ? mskDate(new Date(registryAsOf.at)) : null;
  const referencesAfterRegistry = asOfDay
    ? references
        .filter((ref): ref is MatchReference & { date: string } => !!ref.date && ref.date > asOfDay)
        .map((ref) => ({ label: ref.label, date: ref.date }))
    : [];
  const census = await censusForSupplier(db, {
    inns,
    names: rawNames,
    from: shiftDate(anchor, -30),
    to: shiftDate(anchor, 30),
  });

  return {
    items,
    referenceMissing,
    truncated: [...truncated],
    diagnostics: {
      registryReceivedUntil: receivedUntil,
      registryAsOf,
      referencesAfterRegistry,
      registry,
      census,
      innsAbsentInRegistry: await innsAbsentInRegistry(db, inns, sbisEnabled),
      innUnreadable,
      contractorDelivery: delivery.contractorId !== null,
      dateOnly,
      dateFallback,
    },
  };
}

/** Самая поздняя полученная УПД — по учёткам, которые сейчас показываются (СБИС — при включённом). */
async function registryReceivedUntil(db: Db, includeSbis: boolean): Promise<string | null> {
  const [row] = await db
    .select({ at: drSql<Date | string | null>`max(${edoExportDocuments.receivedAt})` })
    .from(edoExportDocuments)
    .innerJoin(edoAccounts, eq(edoAccounts.id, edoExportDocuments.edoAccountId))
    .where(
      and(eq(edoExportDocuments.status, 'stored'), includeSbis ? undefined : ne(edoAccounts.provider, 'sbis')),
    );
  if (!row?.at) return null;
  return row.at instanceof Date ? row.at.toISOString() : new Date(row.at).toISOString();
}

/** ИНН, под которыми в реестре нет ни одной строки — ни выгруженной, ни отсеянной списком. */
async function innsAbsentInRegistry(db: Db, inns: readonly string[], includeSbis: boolean): Promise<string[]> {
  if (!inns.length) return [];
  // Существование по каждому ИНН, а не выборка строк: у крупного поставщика
  // строк сотни, и любой лимит выборки ложно пометил бы остальные ИНН.
  const rows = await db.execute<{ inn: string }>(drSql`
    select requested.inn
      from unnest(${textArray(inns)}) as requested(inn)
     where not exists (
       select 1 from ${edoExportDocuments} e
         join ${edoAccounts} a on a.id = e.edo_account_id
        where (e.supplier_inn = requested.inn or requested.inn = any(e.seller_inns))
          and (a.provider <> 'sbis' or ${includeSbis})
     )
  `);
  return rows.map((row) => row.inn);
}
