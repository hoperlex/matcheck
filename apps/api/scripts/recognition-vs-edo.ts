/**
 * Эталон распознавания по ЭДО: распознанные УПД (`source_documents` +
 * `source_document_items`) против того же УПД из ЭДО (XML в S3) — по каждому
 * полю шапки и каждому полю каждой строки.
 *
 * Зачем. Это ворота для любой правки распознавания (промпт, модель, правило в
 * коде): ни одно поле, которое совпадало с ЭДО, не должно перестать совпадать.
 * Правки до сих пор проверялись на документах, на которые смотрели глазами, —
 * и чинили одно, ломая другое (v15/v16). УПД из ЭДО — машиночитаемая копия той
 * же бумаги, поэтому сверка с ней идёт по всем парам и без ручной разметки.
 *
 * Пары — два набора, оба замораживаются в файл (`--freeze`), чтобы при
 * сравнении кандидатов состав пар не менялся (`--pairs`):
 *   auto  — кандидаты по цифрам номера и той же дате, но пара засчитывается,
 *           только если существующее правило подбора (`rankEdoDocument` →
 *           `levelOf`, domain/operations/edo-match.ts) даёт «сильное»: полный
 *           номер, проверенный ИНН продавца, та же дата и ни одного
 *           расхождения — в том числе по итогу, как на бою. Эталон собирается
 *           той же `buildReferences`, что у подбора к приёмке (с ИНН
 *           поставщика приёмки и без ИНН ящиков ЭДО). УПД ЭДО — не исправление
 *           и не корректировка. Пара однозначна в обе стороны: у документа
 *           ровно одна «сильная» УПД ЭДО, у неё — ровно один документ (среди
 *           всех распознанных, не только в окне). Копии одной УПД у Диадока и
 *           СБИС (тот же файл, ИдФайл или состав) — одна УПД; берётся Диадок.
 *           Поэтому в auto итог, номер, дата и ИНН поставщика совпадают по
 *           построению — их ошибки видит только human;
 *   human — пары, которые менеджер сам привязал к блоку документа:
 *           `delivery_edo_matches.section_document_id` ↔ `export_document_id`.
 *           От прочитанных реквизитов не зависят — сюда попадают и документы
 *           с ошибочным ИНН, номером и итогом. Исключаются: блок не УПД,
 *           исправление/корректировка ЭДО и документ, привязанный к нескольким
 *           УПД ЭДО (неясно, какая эталон). Одна УПД ЭДО у нескольких
 *           документов допустима: это копии одной бумаги в разных приёмках.
 * Окно — по дате загрузки документа (`source_documents.created_at`).
 *
 * Строки ЭДО — `readExportItems` (domain/edo/linked-edo-items.ts), тем же
 * путём, что таблица УПД в карточке приёмки. Итог и НДС — оттуда же. ИНН
 * продавцов, покупателей и грузополучателя этот разбор не отдаёт, поэтому XML
 * читается второй раз и разбирается `parseUpdXml` (domain/edo/upd.parser.ts) —
 * тем же разбором, что внутри `readExportItems`.
 *
 * Сравнение — domain/edo/recognition-vs-edo-compare.ts (правила и точность —
 * там). Сторона документа — текущие данные БД: если менеджер правил позиции
 * или реквизиты, база это уже включает. ИНН поставщика — `supplier_inn_raw`,
 * иначе `suppliers.inn` по `supplier_directory_id`.
 *
 * Подрядчик приёмки — отдельная справочная метрика (в сравнение с кандидатом не
 * входит): ИНН подрядчика против ИНН покупателя из XML. На бою автоподстановки
 * нет (resolve-contractor.ts), `source_documents.recipient_source` у свежих
 * распознанных УПД пуст, а подрядчика выбирает человек на приёмке
 * (`deliveries.contractor_id`, в режиме «разные получатели» —
 * `delivery_sources.contractor_id`) — это «выбран вручную». Подрядчик самого
 * документа (`source_documents.contractor_id`) — запасной путь для старых
 * документов, «вручную» там — по `recipient_source = 'manual'`.
 *
 * Сравнение с кандидатом (`--candidate <dir>`): каталог с JSON-файлами вида
 * `{ "<sourceDocumentId>": UpdPdfParsed }` — что даст новая модель или правило
 * на тех же документах. База и кандидат сверяются с ЭДО по каждому полю, и по
 * каждой паре и в сумме выводятся «было верно → стало неверно» (РЕГРЕСС),
 * «было неверно → стало верно» (починка) и «неверно → иначе неверно». Код
 * возврата 1, если есть хоть один регресс.
 *
 * Только чтение: вся работа с базой — в одной транзакции READ ONLY
 * (REPEATABLE READ — один снимок на весь отбор), S3 — только GET через
 * `getObject` с его повторами (s3.retry.ts), не больше `--concurrency` (≤ 6)
 * документов одновременно. Сбой одной пары прогон не роняет: пара помечается
 * edo_unavailable с причиной.
 *
 * Выход (`--out <dir>`):
 *   summary.json       — счётчики по полям и наборам (и кандидату);
 *   pairs.csv          — строка на пару: поля шапки, строки ЭДО/документа,
 *                        потерянные и лишние (с кандидатом — его переходы);
 *   rows.csv           — строка на поле строки с расхождением (база);
 *   candidate-diff.csv — с кандидатом: строка на поле с переходом.
 * Краткая сводка — в stdout.
 *
 * Параметры:
 *   --from YYYY-MM-DD   начало окна (по умолчанию 60 дней назад);
 *   --to YYYY-MM-DD     конец окна, НЕ включая (по умолчанию завтра);
 *   --set auto|human|both  какие наборы (по умолчанию both);
 *   --limit N           не больше N самых свежих пар в каждом наборе;
 *   --freeze <file>     записать отобранные пары в файл;
 *   --pairs <file>      взять пары из файла (окно и отбор не применяются);
 *   --candidate <dir>   разборы кандидата;
 *   --concurrency N     документов ЭДО одновременно, 1–6 (по умолчанию 5);
 *   --dry-run           без S3: только подбор пар и счётчики из БД.
 *
 * Запуск на hub (там S3 и БД). Каталог отчётов — ВНЕ репозитория: сборка
 * образа падает на грязном рабочем дереве.
 *   mkdir -p /srv/matcheck/probe-reports/rve && chmod 777 /srv/matcheck/probe-reports/rve
 *   # 1) заморозить пары и снять базу
 *   docker compose -f infra/docker-compose.prod.yml run --rm --no-deps -T \
 *     -v /srv/matcheck/probe-reports:/reports \
 *     matcheck-api node_modules/.bin/tsx scripts/recognition-vs-edo.ts \
 *     --from 2026-10-01 --freeze /reports/rve/pairs.json --out /reports/rve/base
 *   # 2) кандидат на тех же парах (разборы — в /reports/rve/candidate/*.json)
 *   docker compose -f infra/docker-compose.prod.yml run --rm --no-deps -T \
 *     -v /srv/matcheck/probe-reports:/reports \
 *     matcheck-api node_modules/.bin/tsx scripts/recognition-vs-edo.ts \
 *     --pairs /reports/rve/pairs.json --candidate /reports/rve/candidate \
 *     --out /reports/rve/cand-01
 *
 * Dry-run на adm1 — база только на чтение, без S3 (строку подключения не
 * печатать):
 *   cd apps/api && set -a && . ../../infra/secrets/mcp-db.env && set +a && \
 *     DATABASE_URL=$MATCHECK_DB_RO_URL DATABASE_POOL_MAX=2 \
 *     NODE_EXTRA_CA_CERTS=../../infra/secrets/yandex-ca/root.crt \
 *     npx tsx scripts/recognition-vs-edo.ts --dry-run --from 2026-10-01 \
 *     --freeze /tmp/rve/pairs.json --out /tmp/rve
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import type { FastifyBaseLogger } from 'fastify';
import postgres from 'postgres';
import { UpdPdfParsedSchema, type UpdPdfParsed } from '@matcheck/contracts';
import { readExportItems } from '../src/domain/edo/linked-edo-items.js';
import { parseUpdXml, type UpdParsed } from '../src/domain/edo/upd.parser.js';
import { decodeXmlBuffer } from '../src/domain/edo/upd-xml-decode.js';
import { getObject } from '../src/domain/storage/s3.signer.js';
import { buildReferences } from '../src/domain/operations/edo-references.js';
import { rankEdoDocument, validInns } from '../src/domain/operations/edo-match.js';
import {
  DOC_FIELDS,
  ROW_FIELDS,
  compareBaseCandidate,
  compareDocument,
  compareInn,
  docSideFromParsed,
  isoDateOf,
  type BaseCandidateComparison,
  type DocField,
  type DocSide,
  type DocumentComparison,
  type EdoSide,
  type FieldResult,
  type FieldState,
  type RowField,
  type SlotDiff,
  type TransitionCounts,
} from '../src/domain/edo/recognition-vs-edo-compare.js';

// ── Параметры ──

const { values: args } = parseArgs({
  options: {
    from: { type: 'string' },
    to: { type: 'string' },
    set: { type: 'string', default: 'both' },
    limit: { type: 'string' },
    freeze: { type: 'string' },
    pairs: { type: 'string' },
    candidate: { type: 'string' },
    out: { type: 'string' },
    concurrency: { type: 'string', default: '5' },
    'dry-run': { type: 'boolean', default: false },
  },
  strict: true,
});

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const isoDay = (time: number) => new Date(time).toISOString().slice(0, 10);

function fail(message: string): never {
  console.error(`Ошибка: ${message}`);
  process.exit(2);
}

const dryRun = args['dry-run'] ?? false;
const from = args.from ?? isoDay(Date.now() - 60 * DAY_MS);
const to = args.to ?? isoDay(Date.now() + DAY_MS);
if (!DATE_RE.test(from) || !DATE_RE.test(to)) fail('--from и --to — в виде YYYY-MM-DD');
if (from >= to) fail('--from должен быть раньше --to');
const setArg = args.set ?? 'both';
if (!['auto', 'human', 'both'].includes(setArg)) fail('--set: auto, human или both');
const wantedSets: PairSet[] = setArg === 'both' ? ['auto', 'human'] : [setArg as PairSet];
const limit = args.limit === undefined ? null : Number(args.limit);
if (limit !== null && (!Number.isInteger(limit) || limit <= 0)) fail('--limit: целое число > 0');
const concurrency = Number(args.concurrency);
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 6)
  fail('--concurrency: 1–6');
if (args.freeze && args.pairs) fail('--freeze и --pairs вместе не имеют смысла');
if (args.candidate && dryRun) fail('--candidate требует чтения ЭДО из S3 — без --dry-run');
if (!args.out) fail('--out <каталог> обязателен');
const outDir = args.out;

/** Срок на чтение одной УПД из хранилища вместе с повторами — щедрее, чем у карточки. */
const EDO_DEADLINE_MS = 60_000;

// ── Соединение ──

const url = process.env.DATABASE_URL;
if (!url) fail('нужен DATABASE_URL');
const sql = postgres(url, {
  max: Number(process.env.DATABASE_POOL_MAX ?? 2) || 2,
  prepare: false,
  connect_timeout: 15,
  idle_timeout: 30,
  onnotice: () => {},
  connection: { application_name: 'recognition-vs-edo' },
});
type Tx = postgres.TransactionSql;

/** Массив id параметром-строкой: не зависит от вывода типов массива драйвером. */
const idList = (ids: Iterable<string>) => [...new Set(ids)].join(',');

const num = (value: string | null | undefined): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

// ── Пары ──

type PairSet = 'auto' | 'human';

type Pair = {
  set: PairSet;
  sourceDocumentId: string;
  exportDocumentId: string;
  /** Приёмка — для подрядчика и для показа; у документа без приёмки null. */
  deliveryId: string | null;
  deliveryDisplayId: string | null;
  /** Только human: строка delivery_edo_matches. */
  matchId: string | null;
  docNumber: string | null;
  docDate: string | null;
  edoNumber: string | null;
  edoDate: string | null;
  docCreatedAt: string;
};

type SelectionStats = Record<string, number>;

type PairsFile = {
  version: 1;
  createdAt: string;
  params: { from: string; to: string; set: string; limit: number | null };
  selection: Partial<Record<PairSet, SelectionStats>>;
  pairs: Pair[];
};

/** Тип УПД ЭДО, который исправляет или корректирует другой документ. */
const CORRECTION_TYPES = [
  'UniversalTransferDocumentRevision',
  'UniversalCorrectionDocument',
  'UniversalCorrectionDocumentRevision',
];

type CandidateRow = {
  doc_id: string;
  doc_number: string | null;
  doc_date: string;
  doc_total: string | null;
  supplier_inn_raw: string | null;
  directory_inn: string | null;
  directory_name: string | null;
  cp_inn: string | null;
  cp_name: string | null;
  doc_created_at: Date;
  in_window: boolean;
  edo_id: string;
  edo_number: string | null;
  edo_date: string | null;
  edo_inn: string | null;
  seller_inns: string[];
  edo_name: string | null;
  edo_total: string | null;
  content_sha256: string | null;
  file_id: string | null;
  content_key: string | null;
  provider: string;
  edo_created_at: Date;
};

/** Кандидаты «цифры номера + та же дата»: по окну документов или по списку УПД ЭДО. */
async function candidateRows(
  tx: Tx,
  filter: { window: true } | { edoIds: string[] },
): Promise<CandidateRow[]> {
  const core = (column: string) =>
    tx.unsafe(`ltrim(regexp_replace(coalesce(${column}, ''), '[^0-9]', '', 'g'), '0')`);
  const where =
    'window' in filter
      ? tx`sd.created_at >= ${from}::date and sd.created_at < ${to}::date`
      : tx`e.id = any(string_to_array(${idList(filter.edoIds)}, ',')::uuid[])`;
  return tx<CandidateRow[]>`
    select sd.id as doc_id, sd.doc_number, to_char(sd.doc_date, 'YYYY-MM-DD') as doc_date,
           sd.total_sum::text as doc_total, sd.supplier_inn_raw,
           dir.inn as directory_inn, dir.name as directory_name, cp.inn as cp_inn, cp.name as cp_name,
           sd.created_at as doc_created_at,
           (sd.created_at >= ${from}::date and sd.created_at < ${to}::date) as in_window,
           e.id as edo_id, e.document_number as edo_number, to_char(e.document_date, 'YYYY-MM-DD') as edo_date,
           e.supplier_inn as edo_inn, e.seller_inns, e.supplier_name as edo_name, e.total_sum::text as edo_total,
           e.content_sha256, e.file_id, e.content_key, a.provider, e.created_at as edo_created_at
      from source_documents sd
      join edo_export_documents e
        on e.document_date::date = sd.doc_date::date
       and ${core('e.document_number')} = ${core('sd.doc_number')}
      join edo_accounts a on a.id = e.edo_account_id
      left join suppliers dir on dir.id = sd.supplier_directory_id
      left join counterparties cp on cp.id = sd.supplier_id
     where sd.kind = 'upd' and sd.origin <> 'edo_diadoc' and sd.is_technical = false
       and sd.status in ('parsed', 'needs_resolution')
       and sd.doc_date is not null
       and length(${core('sd.doc_number')}) >= 3
       and e.status = 'stored' and e.s3_key is not null
       and e.correction_number is null
       and e.document_type <> all(string_to_array(${CORRECTION_TYPES.join(',')}, ','))
       and ${where}`;
}

type DeliveryLink = {
  doc_id: string;
  delivery_id: string;
  display_id: string;
  site_id: string;
  arrived_at: Date | null;
  created_at: Date;
  supplier_id: string | null;
  own_inn: string | null;
  own_name: string | null;
};

async function deliveryLinks(
  tx: Tx,
  docIds: Iterable<string>,
): Promise<Map<string, DeliveryLink[]>> {
  const ids = idList(docIds);
  const rows = ids
    ? await tx<DeliveryLink[]>`
        select ds.source_document_id as doc_id, d.id as delivery_id, d.display_id::text as display_id,
               d.site_id, d.arrived_at, d.created_at, d.supplier_id, cp.inn as own_inn, cp.name as own_name
          from delivery_sources ds
          join deliveries d on d.id = ds.delivery_id
          left join counterparties cp on cp.id = d.supplier_id
         where ds.source_document_id = any(string_to_array(${ids}, ',')::uuid[])
         order by d.display_id`
    : [];
  const byDoc = new Map<string, DeliveryLink[]>();
  for (const row of rows) byDoc.set(row.doc_id, [...(byDoc.get(row.doc_id) ?? []), row]);
  return byDoc;
}

/**
 * Копии одной УПД — один документ: тот же файл, тот же ИдФайл или тот же
 * состав (как export-twins.ts, но и внутри одного оператора: одинаковое
 * содержимое для эталона неотличимо). Представитель — Диадок, затем раньше
 * загруженная строка.
 */
function twinGroups(rows: readonly CandidateRow[]): {
  groupOf: Map<string, string>;
  representative: Map<string, string>;
} {
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(id, root);
    return root;
  };
  const byKey = new Map<string, string>();
  const meta = new Map<string, CandidateRow>();
  for (const row of rows) {
    if (!parent.has(row.edo_id)) parent.set(row.edo_id, row.edo_id);
    meta.set(row.edo_id, row);
    for (const key of [
      row.content_sha256 && `sha:${row.content_sha256}`,
      row.file_id && `fid:${row.file_id}`,
      row.content_key && `ck:${row.content_key}`,
    ]) {
      if (!key) continue;
      const seen = byKey.get(key);
      if (seen) parent.set(find(row.edo_id), find(seen));
      else byKey.set(key, row.edo_id);
    }
  }
  const groupOf = new Map<string, string>();
  const members = new Map<string, CandidateRow[]>();
  for (const id of parent.keys()) {
    const root = find(id);
    groupOf.set(id, root);
    members.set(root, [...(members.get(root) ?? []), meta.get(id)!]);
  }
  const representative = new Map<string, string>();
  for (const [root, list] of members) {
    const best = [...list].sort(
      (a, b) =>
        Number(b.provider === 'diadoc') - Number(a.provider === 'diadoc') ||
        a.edo_created_at.getTime() - b.edo_created_at.getTime() ||
        a.edo_id.localeCompare(b.edo_id),
    )[0]!;
    representative.set(root, best.edo_id);
  }
  return { groupOf, representative };
}

async function selectAuto(tx: Tx): Promise<{ pairs: Pair[]; stats: SelectionStats }> {
  const [windowCounts] = await tx<{ total: number; no_key: number }[]>`
    select count(*)::int as total,
           count(*) filter (
             where sd.doc_date is null
                or length(ltrim(regexp_replace(coalesce(sd.doc_number, ''), '[^0-9]', '', 'g'), '0')) < 3
           )::int as no_key
      from source_documents sd
     where sd.kind = 'upd' and sd.origin <> 'edo_diadoc' and sd.is_technical = false
       and sd.status in ('parsed', 'needs_resolution')
       and sd.created_at >= ${from}::date and sd.created_at < ${to}::date`;

  const inWindow = await candidateRows(tx, { window: true });
  // Обратная однозначность — среди ВСЕХ распознанных документов: копия той же
  // бумаги могла быть загружена до окна.
  const edoIds = [...new Set(inWindow.map((row) => row.edo_id))];
  const outside = edoIds.length ? await candidateRows(tx, { edoIds }) : [];
  const rows = [
    ...new Map(
      [...inWindow, ...outside].map((row) => [`${row.doc_id}|${row.edo_id}`, row]),
    ).values(),
  ];

  const [orgRows, links] = await Promise.all([
    tx<{ inn: string | null }[]>`select org_inn as inn from edo_accounts`,
    deliveryLinks(
      tx,
      rows.map((row) => row.doc_id),
    ),
  ]);
  const orgInns = new Set(validInns(orgRows.map((row) => row.inn)).inns);

  // Уровень — тем же правилом, что подбор к приёмке: эталон из бумажной УПД
  // (с ИНН поставщика приёмки), сверка `rankEdoDocument`. Документ в
  // нескольких приёмках — «сильное» хотя бы с одной.
  const isHigh = (row: CandidateRow): boolean => {
    const deliveries: (DeliveryLink | null)[] = links.get(row.doc_id) ?? [null];
    return deliveries.some((link) => {
      const { references } = buildReferences({
        delivery: {
          siteId: link?.site_id ?? '',
          arrivedAt: link?.arrived_at ?? null,
          createdAt: link?.created_at ?? row.doc_created_at,
          supplierId: link?.supplier_id ?? null,
          contractorId: null,
        },
        ownSupplier: link?.supplier_id ? { inn: link.own_inn, name: link.own_name } : undefined,
        paperRows: [
          {
            docNumber: row.doc_number,
            docDate: new Date(`${row.doc_date}T00:00:00Z`),
            totalSum: row.doc_total,
            innRaw: row.supplier_inn_raw,
            directoryInn: row.directory_inn,
            directoryName: row.directory_name,
            supplierInn: row.cp_inn,
            supplierName: row.cp_name,
          },
        ],
        photoRows: [],
        orgInns,
      });
      const match = rankEdoDocument(references[0]!, {
        docNumber: row.edo_number,
        docDate: row.edo_date,
        supplierInn: row.edo_inn,
        supplierInns: row.seller_inns,
        supplierName: row.edo_name,
        totalSum: row.edo_total,
      });
      return match.level === 'high';
    });
  };

  const { groupOf, representative } = twinGroups(rows);
  const highGroupsByDoc = new Map<string, Set<string>>();
  const highDocsByGroup = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!isHigh(row)) continue;
    const group = groupOf.get(row.edo_id)!;
    highGroupsByDoc.set(row.doc_id, (highGroupsByDoc.get(row.doc_id) ?? new Set()).add(group));
    highDocsByGroup.set(group, (highDocsByGroup.get(group) ?? new Set()).add(row.doc_id));
  }

  const windowDocs = new Map<string, CandidateRow>();
  for (const row of rows)
    if (row.in_window && !windowDocs.has(row.doc_id)) windowDocs.set(row.doc_id, row);
  const stats: SelectionStats = {
    'документов в окне': windowCounts!.total,
    'без номера (≥ 3 цифр) или даты': windowCounts!.no_key,
    'нет УПД ЭДО с теми же цифрами номера и датой':
      windowCounts!.total - windowCounts!.no_key - windowDocs.size,
    'кандидаты есть, «сильного» нет': 0,
    'несколько «сильных» УПД ЭДО у документа': 0,
    'УПД ЭДО «сильная» и для другого документа': 0,
  };
  const pairs: Pair[] = [];
  for (const [docId, row] of windowDocs) {
    const groups = highGroupsByDoc.get(docId);
    if (!groups) {
      stats['кандидаты есть, «сильного» нет']! += 1;
      continue;
    }
    if (groups.size > 1) {
      stats['несколько «сильных» УПД ЭДО у документа']! += 1;
      continue;
    }
    const group = [...groups][0]!;
    if (highDocsByGroup.get(group)!.size > 1) {
      stats['УПД ЭДО «сильная» и для другого документа']! += 1;
      continue;
    }
    const edoId = representative.get(group)!;
    const edo = rows.find((r) => r.edo_id === edoId)!;
    const link = links.get(docId)?.[0] ?? null;
    pairs.push({
      set: 'auto',
      sourceDocumentId: docId,
      exportDocumentId: edoId,
      deliveryId: link?.delivery_id ?? null,
      deliveryDisplayId: link?.display_id ?? null,
      matchId: null,
      docNumber: row.doc_number,
      docDate: row.doc_date,
      edoNumber: edo.edo_number,
      edoDate: edo.edo_date,
      docCreatedAt: row.doc_created_at.toISOString(),
    });
  }
  return { pairs, stats };
}

async function selectHuman(tx: Tx): Promise<{ pairs: Pair[]; stats: SelectionStats }> {
  const rows = await tx<
    {
      match_id: string;
      delivery_id: string;
      display_id: string;
      doc_id: string;
      edo_id: string;
      kind: string;
      origin: string;
      is_technical: boolean;
      doc_number: string | null;
      doc_date: string | null;
      doc_created_at: Date;
      edo_status: string;
      correction_number: string | null;
      document_type: string;
      edo_number: string | null;
      edo_date: string | null;
    }[]
  >`
    select dem.id as match_id, dem.delivery_id, d.display_id::text as display_id,
           dem.section_document_id as doc_id, dem.export_document_id as edo_id,
           sd.kind::text as kind, sd.origin::text as origin, sd.is_technical,
           sd.doc_number, to_char(sd.doc_date, 'YYYY-MM-DD') as doc_date, sd.created_at as doc_created_at,
           e.status as edo_status, e.correction_number, e.document_type,
           e.document_number as edo_number, to_char(e.document_date, 'YYYY-MM-DD') as edo_date
      from delivery_edo_matches dem
      join deliveries d on d.id = dem.delivery_id
      join source_documents sd on sd.id = dem.section_document_id
      join edo_export_documents e on e.id = dem.export_document_id
     where dem.section_document_id is not null and dem.export_document_id is not null
       and sd.created_at >= ${from}::date and sd.created_at < ${to}::date
     order by sd.created_at desc, d.display_id`;

  const edoPerDoc = new Map<string, Set<string>>();
  for (const row of rows)
    edoPerDoc.set(row.doc_id, (edoPerDoc.get(row.doc_id) ?? new Set()).add(row.edo_id));

  const stats: SelectionStats = {
    'привязок к блоку в окне': rows.length,
    'блок — не УПД': 0,
    'документ из ЭДО или технический': 0,
    'УПД ЭДО не сохранена': 0,
    'исправление/корректировка ЭДО': 0,
    'документ привязан к нескольким УПД ЭДО': 0,
    'повтор пары в другой приёмке': 0,
  };
  const seen = new Set<string>();
  const pairs: Pair[] = [];
  for (const row of rows) {
    let reason: string | null = null;
    if (row.kind !== 'upd') reason = 'блок — не УПД';
    else if (row.origin === 'edo_diadoc' || row.is_technical)
      reason = 'документ из ЭДО или технический';
    else if (row.edo_status !== 'stored') reason = 'УПД ЭДО не сохранена';
    else if (row.correction_number !== null || CORRECTION_TYPES.includes(row.document_type))
      reason = 'исправление/корректировка ЭДО';
    else if (edoPerDoc.get(row.doc_id)!.size > 1) reason = 'документ привязан к нескольким УПД ЭДО';
    else if (seen.has(`${row.doc_id}|${row.edo_id}`)) reason = 'повтор пары в другой приёмке';
    if (reason) {
      stats[reason]! += 1;
      continue;
    }
    seen.add(`${row.doc_id}|${row.edo_id}`);
    pairs.push({
      set: 'human',
      sourceDocumentId: row.doc_id,
      exportDocumentId: row.edo_id,
      deliveryId: row.delivery_id,
      deliveryDisplayId: row.display_id,
      matchId: row.match_id,
      docNumber: row.doc_number,
      docDate: row.doc_date,
      edoNumber: row.edo_number,
      edoDate: row.edo_date,
      docCreatedAt: row.doc_created_at.toISOString(),
    });
  }
  return { pairs, stats };
}

function applyLimit(pairs: Pair[]): Pair[] {
  const sorted = [...pairs].sort((a, b) => b.docCreatedAt.localeCompare(a.docCreatedAt));
  return limit === null ? sorted : sorted.slice(0, limit);
}

function loadPairsFile(path: string): PairsFile {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<PairsFile>;
  if (raw.version !== 1 || !Array.isArray(raw.pairs))
    fail(`${path}: не файл пар (нет version: 1 или pairs)`);
  for (const [i, pair] of raw.pairs.entries()) {
    const p = pair as Partial<Pair>;
    if (
      (p.set !== 'auto' && p.set !== 'human') ||
      typeof p.sourceDocumentId !== 'string' ||
      typeof p.exportDocumentId !== 'string'
    ) {
      fail(`${path}: пара ${i} без set (auto|human), sourceDocumentId или exportDocumentId`);
    }
  }
  return raw as PairsFile;
}

// ── База: документы, строки, подрядчик, реестр ЭДО ──

type BaseDoc = {
  side: DocSide;
  status: string;
  docContractorInn: string | null;
  docContractorSet: boolean;
  recipientSource: string | null;
};

type ContractorLink = {
  doc_id: string;
  delivery_id: string;
  recipients_per_document: boolean;
  own_recipient: boolean;
  delivery_contractor_set: boolean;
  delivery_contractor_inn: string | null;
  source_contractor_set: boolean;
  source_contractor_inn: string | null;
};

type EdoRegistry = {
  id: string;
  status: string;
  s3_key: string | null;
  size_bytes: number | null;
  document_number: string | null;
  document_date: string | null;
  supplier_inn: string | null;
  seller_inns: string[];
  items_count: number | null;
  provider: string;
};

type BaseData = {
  docs: Map<string, BaseDoc>;
  contractorLinks: Map<string, ContractorLink>;
  registry: Map<string, EdoRegistry>;
};

async function loadBase(tx: Tx, pairs: readonly Pair[]): Promise<BaseData> {
  const docIds = idList(pairs.map((p) => p.sourceDocumentId));
  const edoIds = idList(pairs.map((p) => p.exportDocumentId));
  if (!docIds) return { docs: new Map(), contractorLinks: new Map(), registry: new Map() };

  const [docRows, itemRows, linkRows, registryRows] = await Promise.all([
    tx<
      {
        id: string;
        status: string;
        doc_number: string | null;
        doc_date: string | null;
        total_sum: string | null;
        vat_sum: string | null;
        supplier_inn: string | null;
        buyer_inn_raw: string | null;
        consignee_inn_raw: string | null;
        contractor_set: boolean;
        contractor_inn: string | null;
        recipient_source: string | null;
      }[]
    >`
      select sd.id, sd.status::text as status, sd.doc_number, to_char(sd.doc_date, 'YYYY-MM-DD') as doc_date,
             sd.total_sum::text as total_sum, sd.vat_sum::text as vat_sum,
             coalesce(nullif(trim(sd.supplier_inn_raw), ''), dir.inn) as supplier_inn,
             sd.buyer_inn_raw, sd.consignee_inn_raw,
             sd.contractor_id is not null as contractor_set, ccp.inn as contractor_inn, sd.recipient_source
        from source_documents sd
        left join suppliers dir on dir.id = sd.supplier_directory_id
        left join counterparties ccp on ccp.id = sd.contractor_id
       where sd.id = any(string_to_array(${docIds}, ',')::uuid[])`,
    tx<
      {
        doc_id: string;
        row_no: number | null;
        name_raw: string;
        qty: string | null;
        unit: string | null;
        price: string | null;
        sum: string | null;
        vat_sum: string | null;
      }[]
    >`
      select source_document_id as doc_id, row_no, name_raw, qty::text as qty, unit,
             price::text as price, sum::text as sum, vat_sum::text as vat_sum
        from source_document_items
       where source_document_id = any(string_to_array(${docIds}, ',')::uuid[])
       order by source_document_id, line_no, id`,
    tx<ContractorLink[]>`
      select ds.source_document_id as doc_id, ds.delivery_id, d.recipients_per_document, ds.own_recipient,
             d.contractor_id is not null as delivery_contractor_set, dc.inn as delivery_contractor_inn,
             ds.contractor_id is not null as source_contractor_set, sc.inn as source_contractor_inn
        from delivery_sources ds
        join deliveries d on d.id = ds.delivery_id
        left join counterparties dc on dc.id = d.contractor_id
        left join counterparties sc on sc.id = ds.contractor_id
       where ds.source_document_id = any(string_to_array(${docIds}, ',')::uuid[])`,
    tx<EdoRegistry[]>`
      select e.id, e.status, e.s3_key, e.size_bytes, e.document_number,
             to_char(e.document_date, 'YYYY-MM-DD') as document_date, e.supplier_inn, e.seller_inns,
             e.items_count, a.provider
        from edo_export_documents e
        join edo_accounts a on a.id = e.edo_account_id
       where e.id = any(string_to_array(${edoIds}, ',')::uuid[])`,
  ]);

  const itemsByDoc = new Map<string, DocSide['rows']>();
  for (const item of itemRows) {
    const list = itemsByDoc.get(item.doc_id) ?? [];
    list.push({
      rowNo: item.row_no,
      nameRaw: item.name_raw,
      qty: num(item.qty),
      unit: item.unit,
      price: num(item.price),
      sum: num(item.sum),
      vatSum: num(item.vat_sum),
    });
    itemsByDoc.set(item.doc_id, list);
  }
  const docs = new Map<string, BaseDoc>();
  for (const row of docRows) {
    docs.set(row.id, {
      side: {
        docNumber: row.doc_number,
        docDate: row.doc_date,
        totalSum: num(row.total_sum),
        vatSum: num(row.vat_sum),
        supplierInn: row.supplier_inn,
        buyerInn: row.buyer_inn_raw,
        consigneeInn: row.consignee_inn_raw,
        rows: itemsByDoc.get(row.id) ?? [],
      },
      status: row.status,
      docContractorInn: row.contractor_inn,
      docContractorSet: row.contractor_set,
      recipientSource: row.recipient_source,
    });
  }
  return {
    docs,
    contractorLinks: new Map(linkRows.map((row) => [`${row.doc_id}|${row.delivery_id}`, row])),
    registry: new Map(registryRows.map((row) => [row.id, row])),
  };
}

type Contractor = {
  /** Откуда подрядчик: блок документа в приёмке, приёмка, сам документ или не выбран. */
  source: 'delivery_document' | 'delivery' | 'document' | 'none';
  /** true — выбран человеком; null — неизвестно (документ без recipient_source). */
  manual: boolean | null;
  inn: string | null;
};

function contractorOf(pair: Pair, base: BaseData): Contractor {
  const link = pair.deliveryId
    ? base.contractorLinks.get(`${pair.sourceDocumentId}|${pair.deliveryId}`)
    : undefined;
  if (link?.recipients_per_document && link.own_recipient) {
    return link.source_contractor_set
      ? { source: 'delivery_document', manual: true, inn: link.source_contractor_inn }
      : { source: 'none', manual: null, inn: null };
  }
  if (link?.delivery_contractor_set)
    return { source: 'delivery', manual: true, inn: link.delivery_contractor_inn };
  const doc = base.docs.get(pair.sourceDocumentId);
  if (doc?.docContractorSet) {
    const manual =
      doc.recipientSource === 'manual' ? true : doc.recipientSource === 'auto_buyer' ? false : null;
    return { source: 'document', manual, inn: doc.docContractorInn };
  }
  return { source: 'none', manual: null, inn: null };
}

// ── ЭДО из S3 ──

type EdoLoad = { ok: true; side: EdoSide } | { ok: false; reason: string };

function logNote(obj: unknown, msg?: string): void {
  const o = (obj ?? {}) as { documentId?: string; err?: unknown };
  console.warn(`[edo] ${msg ?? ''} ${o.documentId ?? ''}${o.err ? `: ${message(o.err)}` : ''}`);
}

/** Логгер для readExportItems: предупреждения — одной строкой, остальное молча. */
const edoLog = {
  level: 'warn',
  silent: () => {},
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: logNote,
  error: logNote,
  fatal: logNote,
  child: () => edoLog,
} as unknown as FastifyBaseLogger;

async function readEdo(reg: EdoRegistry): Promise<EdoLoad> {
  try {
    const items = await readExportItems(
      { id: reg.id, status: reg.status, s3Key: reg.s3_key, sizeBytes: reg.size_bytes },
      { log: edoLog, deadlineMs: EDO_DEADLINE_MS },
    );
    if (items.state !== 'ready' || !items.totals) {
      return {
        ok: false,
        reason: `${items.state}${items.reasons.length ? `: ${items.reasons.join('; ')}` : ''}`,
      };
    }
    // Стороны: тот же объект, тот же разбор, что внутри readExportItems.
    let parsed: UpdParsed;
    try {
      const buffer = await getObject(reg.s3_key!, { signal: AbortSignal.timeout(EDO_DEADLINE_MS) });
      parsed = parseUpdXml(decodeXmlBuffer(buffer));
    } catch (err) {
      return { ok: false, reason: `parties_failed: ${message(err)}` };
    }
    return {
      ok: true,
      side: {
        docNumber: parsed.docNumber.trim() || reg.document_number,
        docDate: isoDateOf(parsed.docDate) ?? reg.document_date,
        totalSum: items.totals.totalSum,
        vatSum: items.totals.vatSum,
        sellerInns: [...new Set([...parsed.suppliers.map((s) => s.inn), ...reg.seller_inns])],
        buyerInns: parsed.buyers.map((b) => b.inn),
        consigneeInn: parsed.consignee?.inn ?? null,
        rows: items.items.map((item) => ({
          lineNo: item.lineNo,
          nameRaw: item.nameRaw,
          qty: item.qty,
          unit: item.unit,
          price: item.price,
          sum: item.sum,
          vatSum: item.vatSum,
        })),
      },
    };
  } catch (err) {
    return { ok: false, reason: `error: ${message(err)}` };
  }
}

async function mapPool<T, R>(
  items: readonly T[],
  size: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  let done = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!);
      done += 1;
      if (done % 50 === 0 || done === items.length)
        console.info(`[edo] прочитано ${done}/${items.length}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return out;
}

// ── Кандидат ──

type Candidate = {
  parsed: Map<string, UpdPdfParsed>;
  files: number;
  invalid: { id: string; file: string; error: string }[];
};

function loadCandidate(dir: string): Candidate {
  const files = readdirSync(dir)
    .filter((name) => name.toLowerCase().endsWith('.json'))
    .sort();
  if (!files.length) fail(`--candidate: в ${dir} нет *.json`);
  const parsed = new Map<string, UpdPdfParsed>();
  const invalid: Candidate['invalid'] = [];
  for (const file of files) {
    const raw = JSON.parse(readFileSync(join(dir, file), 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      fail(`--candidate: ${file} — ожидается объект { "<sourceDocumentId>": UpdPdfParsed }`);
    }
    for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
      const result = UpdPdfParsedSchema.safeParse(value);
      if (!result.success) {
        invalid.push({
          id,
          file,
          error: result.error.issues
            .slice(0, 3)
            .map((i) => `${i.path.join('.')}: ${i.message}`)
            .join('; '),
        });
        continue;
      }
      if (parsed.has(id)) console.warn(`[кандидат] ${id} повторяется — берётся из ${file}`);
      parsed.set(id, result.data);
    }
  }
  return { parsed, files: files.length, invalid };
}

// ── Подсчёт ──

const STATES: FieldState[] = ['ok', 'bad', 'missing', 'unit_differs', 'lost', 'na'];
const zeroStates = () =>
  Object.fromEntries(STATES.map((s) => [s, 0])) as Record<FieldState, number>;

type Tally = {
  pairs: number;
  compared: number;
  unavailable: Record<string, number>;
  /** Пары без единого расхождения: все поля и строки совпали или сравнивать не с чем. */
  pairsClean: number;
  rows: {
    edoRows: number;
    docRows: number;
    found: number;
    lost: number;
    lostEnd: number;
    lostMiddle: number;
    extra: number;
  };
  docFields: Record<DocField, Record<FieldState, number>>;
  rowFields: Record<RowField, Record<FieldState, number>>;
};

const newTally = (): Tally => ({
  pairs: 0,
  compared: 0,
  unavailable: {},
  pairsClean: 0,
  rows: { edoRows: 0, docRows: 0, found: 0, lost: 0, lostEnd: 0, lostMiddle: 0, extra: 0 },
  docFields: Object.fromEntries(DOC_FIELDS.map((f) => [f, zeroStates()])) as Tally['docFields'],
  rowFields: Object.fromEntries(ROW_FIELDS.map((f) => [f, zeroStates()])) as Tally['rowFields'],
});

const fine = (r: FieldResult) => r.state === 'ok' || r.state === 'na';

function addComparison(tally: Tally, cmp: DocumentComparison): void {
  tally.compared += 1;
  for (const key of Object.keys(tally.rows) as (keyof Tally['rows'])[])
    tally.rows[key] += cmp.counts[key];
  for (const field of DOC_FIELDS) tally.docFields[field][cmp.fields[field].state] += 1;
  for (const row of cmp.rows)
    for (const field of ROW_FIELDS) tally.rowFields[field][row.fields[field].state] += 1;
  const clean =
    DOC_FIELDS.every((f) => fine(cmp.fields[f])) &&
    cmp.rows.every((row) => ROW_FIELDS.every((f) => fine(row.fields[f])));
  if (clean) tally.pairsClean += 1;
}

type ContractorTally = {
  notSelected: number;
  selected: number;
  manual: number;
  notManual: number;
  manualUnknown: number;
} & Record<FieldState, number>;

const zeroTransitions = (): TransitionCounts => ({ regression: 0, fix: 0, changedWrong: 0 });
type TransitionTally = {
  total: TransitionCounts;
  doc: Record<DocField, TransitionCounts>;
  row: Record<RowField, TransitionCounts>;
};
const newTransitionTally = (): TransitionTally => ({
  total: zeroTransitions(),
  doc: Object.fromEntries(DOC_FIELDS.map((f) => [f, zeroTransitions()])) as TransitionTally['doc'],
  row: Object.fromEntries(ROW_FIELDS.map((f) => [f, zeroTransitions()])) as TransitionTally['row'],
});

function addTransitions(tally: TransitionTally, diff: BaseCandidateComparison): void {
  for (const slot of diff.diffs) {
    const key = slot.transition === 'changed_wrong' ? 'changedWrong' : slot.transition;
    const bucket =
      slot.edoIndex === null
        ? tally.doc[slot.field as DocField]
        : tally.row[slot.field as RowField];
    bucket[key] += 1;
    tally.total[key] += 1;
  }
}

// ── Вывод ──

const DOC_LABEL: Record<DocField, string> = {
  docNumber: 'номер',
  docDate: 'дата',
  totalSum: 'итог',
  vatSum: 'НДС',
  supplierInn: 'ИНН поставщика',
  buyerInn: 'ИНН покупателя',
  consigneeInn: 'ИНН грузополучателя',
  extraRows: 'лишние строки',
};
const ROW_LABEL: Record<RowField, string> = {
  found: 'строка найдена',
  qty: 'количество',
  unit: 'единица',
  price: 'цена',
  sum: 'стоимость с НДС',
  vatSum: 'НДС строки',
};
const STATE_LABEL: Record<FieldState, string> = {
  ok: 'совпало',
  bad: 'расходится',
  missing: 'нет в документе',
  unit_differs: 'единица другая',
  lost: 'строка не найдена',
  na: 'нет в ЭДО',
};
const TRANSITION_LABEL: Record<SlotDiff['transition'], string> = {
  regression: 'РЕГРЕСС',
  fix: 'починка',
  changed_wrong: 'иначе неверно',
};

function csv(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\n;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
const csvLine = (values: unknown[]) => values.map(csv).join(',');

/** Доля «совпало» среди сравнимых (без «нет в ЭДО»), в процентах. */
function share(states: Record<FieldState, number>): string {
  const comparable = STATES.filter((s) => s !== 'na').reduce((acc, s) => acc + states[s], 0);
  if (!comparable) return '—';
  return `${((100 * states.ok) / comparable).toFixed(1).replace('.', ',')}% (${states.ok}/${comparable})`;
}

function writeOut(name: string, content: string): void {
  writeFileSync(join(outDir, name), content);
}

// ── Основной ход ──

type PairResult = {
  pair: Pair;
  status: 'compared' | 'edo_unavailable' | 'doc_missing' | 'dry_run';
  reason: string | null;
  base: DocumentComparison | null;
  contractor: Contractor;
  contractorField: FieldResult | null;
  candidate: {
    state: 'compared' | 'missing';
    cmp: DocumentComparison | null;
    diff: BaseCandidateComparison | null;
  } | null;
};

async function main(): Promise<number> {
  mkdirSync(outDir, { recursive: true });
  const candidate = args.candidate ? loadCandidate(args.candidate) : null;

  // Фаза 1: всё из базы — одной транзакцией только на чтение.
  const { pairs, selection, base } = await sql.begin(
    'isolation level repeatable read read only',
    async (tx) => {
      let pairs: Pair[];
      let selection: PairsFile['selection'];
      if (args.pairs) {
        const file = loadPairsFile(args.pairs);
        selection = file.selection;
        const chosen = file.pairs.filter((p) => wantedSets.includes(p.set));
        pairs = wantedSets.flatMap((set) => {
          const ofSet = chosen.filter((p) => p.set === set);
          return limit === null ? ofSet : ofSet.slice(0, limit);
        });
        console.info(
          `Пары из ${args.pairs} (заморожены ${file.createdAt}, окно ${file.params.from} … ${file.params.to})`,
        );
      } else {
        selection = {};
        pairs = [];
        for (const set of wantedSets) {
          const picked = set === 'auto' ? await selectAuto(tx) : await selectHuman(tx);
          selection[set] = { ...picked.stats, пар: picked.pairs.length };
          pairs.push(...applyLimit(picked.pairs));
        }
      }
      return { pairs, selection, base: await loadBase(tx, pairs) };
    },
  );

  if (args.freeze) {
    const file: PairsFile = {
      version: 1,
      createdAt: new Date().toISOString(),
      params: { from, to, set: setArg, limit },
      selection,
      pairs,
    };
    mkdirSync(dirname(args.freeze), { recursive: true });
    writeFileSync(args.freeze, `${JSON.stringify(file, null, 2)}\n`);
    console.info(`Пары заморожены: ${args.freeze} (${pairs.length})`);
  }

  if (!args.pairs) console.info(`Окно загрузки документов: ${from} … ${to} (не включая ${to})`);
  for (const set of wantedSets) {
    const stats = selection[set];
    const count = pairs.filter((p) => p.set === set).length;
    const detail = stats
      ? Object.entries(stats)
          .filter(([key]) => key !== 'пар')
          .map(([key, value]) => `${key}: ${value}`)
          .join('; ')
      : '';
    console.info(`${set}: пар ${count}${detail ? ` (${detail})` : ''}`);
  }

  // Фаза 2: ЭДО из S3 — по разу на УПД, даже если она в обоих наборах.
  const edoLoads = new Map<string, EdoLoad>();
  if (!dryRun) {
    const registryRows = [...new Set(pairs.map((p) => p.exportDocumentId))]
      .map((id) => base.registry.get(id))
      .filter((row): row is EdoRegistry => !!row);
    const loads = await mapPool(registryRows, concurrency, readEdo);
    registryRows.forEach((row, i) => edoLoads.set(row.id, loads[i]!));
  }

  // Фаза 3: сравнение.
  const results: PairResult[] = pairs.map((pair) => {
    const contractor = contractorOf(pair, base);
    const doc = base.docs.get(pair.sourceDocumentId);
    const empty = { contractor, contractorField: null, base: null, candidate: null };
    if (!doc) return { pair, status: 'doc_missing', reason: 'документа нет в базе', ...empty };
    if (dryRun) return { pair, status: 'dry_run', reason: null, ...empty };
    const load = edoLoads.get(pair.exportDocumentId);
    if (!load)
      return {
        pair,
        status: 'edo_unavailable',
        reason: 'edo_missing: строки реестра нет',
        ...empty,
      };
    if (!load.ok) return { pair, status: 'edo_unavailable', reason: load.reason, ...empty };
    const cmp = compareDocument(doc.side, load.side);
    const contractorField =
      contractor.source === 'none' ? null : compareInn(contractor.inn, load.side.buyerInns);
    let cand: PairResult['candidate'] = null;
    if (candidate) {
      const parsed = candidate.parsed.get(pair.sourceDocumentId);
      if (!parsed) cand = { state: 'missing', cmp: null, diff: null };
      else {
        const candCmp = compareDocument(docSideFromParsed(parsed), load.side);
        cand = { state: 'compared', cmp: candCmp, diff: compareBaseCandidate(cmp, candCmp) };
      }
    }
    return {
      pair,
      status: 'compared',
      reason: null,
      base: cmp,
      contractor,
      contractorField,
      candidate: cand,
    };
  });

  // Подсчёт по наборам.
  const tallies = Object.fromEntries(wantedSets.map((s) => [s, newTally()])) as Record<
    PairSet,
    Tally
  >;
  const contractorTallies = Object.fromEntries(
    wantedSets.map((s) => [
      s,
      { notSelected: 0, selected: 0, manual: 0, notManual: 0, manualUnknown: 0, ...zeroStates() },
    ]),
  ) as Record<PairSet, ContractorTally>;
  const candTallies = Object.fromEntries(
    wantedSets.map((s) => [
      s,
      { missing: 0, tally: newTally(), transitions: newTransitionTally() },
    ]),
  ) as Record<PairSet, { missing: number; tally: Tally; transitions: TransitionTally }>;
  const dryTallies = Object.fromEntries(
    wantedSets.map((s) => [
      s,
      { docRows: 0, edoItemsCount: 0, sameRowCount: 0, docsWithoutRows: 0, edoNotStored: 0 },
    ]),
  ) as Record<
    PairSet,
    {
      docRows: number;
      edoItemsCount: number;
      sameRowCount: number;
      docsWithoutRows: number;
      edoNotStored: number;
    }
  >;
  /** Регрессы по уникальным парам документ ↔ ЭДО: пара в обоих наборах — один раз. */
  const uniqueTransitions = newTransitionTally();
  const countedUnique = new Set<string>();

  for (const r of results) {
    const t = tallies[r.pair.set];
    t.pairs += 1;
    if (r.status === 'edo_unavailable' || r.status === 'doc_missing') {
      const key =
        r.status === 'doc_missing' ? 'doc_missing' : (r.reason ?? 'edo_unavailable').split(':')[0]!;
      t.unavailable[key] = (t.unavailable[key] ?? 0) + 1;
    }
    if (r.status === 'dry_run') {
      const d = dryTallies[r.pair.set];
      const doc = base.docs.get(r.pair.sourceDocumentId)!;
      const reg = base.registry.get(r.pair.exportDocumentId);
      d.docRows += doc.side.rows.length;
      d.edoItemsCount += reg?.items_count ?? 0;
      if (reg?.items_count === doc.side.rows.length) d.sameRowCount += 1;
      if (!doc.side.rows.length) d.docsWithoutRows += 1;
      if (!reg || reg.status !== 'stored') d.edoNotStored += 1;
    }
    if (!r.base) continue;
    addComparison(t, r.base);
    const c = contractorTallies[r.pair.set];
    if (r.contractor.source === 'none') c.notSelected += 1;
    else {
      c.selected += 1;
      if (r.contractor.manual === true) c.manual += 1;
      else if (r.contractor.manual === false) c.notManual += 1;
      else c.manualUnknown += 1;
      if (r.contractorField) c[r.contractorField.state] += 1;
    }
    if (r.candidate) {
      const ct = candTallies[r.pair.set];
      if (r.candidate.state === 'missing') ct.missing += 1;
      else {
        addComparison(ct.tally, r.candidate.cmp!);
        addTransitions(ct.transitions, r.candidate.diff!);
        const key = `${r.pair.sourceDocumentId}|${r.pair.exportDocumentId}`;
        if (!countedUnique.has(key)) {
          countedUnique.add(key);
          addTransitions(uniqueTransitions, r.candidate.diff!);
        }
      }
    }
  }

  // pairs.csv
  const pairHeader = [
    'набор',
    'документ',
    'УПД ЭДО',
    'приёмка',
    'номер документа',
    'дата документа',
    'номер ЭДО',
    'дата ЭДО',
    'состояние',
    'причина',
    ...DOC_FIELDS.map((f) => DOC_LABEL[f]),
    'подрядчик против покупателя',
    'подрядчик выбран вручную',
    'строк в ЭДО',
    'строк в документе',
    'найдено',
    'потеряно',
    'потеряно в конце',
    'потеряно в середине',
    'лишних',
    'строк ЭДО с расхождением полей',
    'строк в реестре ЭДО',
    ...(candidate ? ['кандидат', 'регрессов', 'починок', 'иначе неверно'] : []),
  ];
  const pairLines = [csvLine(pairHeader)];
  for (const r of results) {
    const p = r.pair;
    const cmp = r.base;
    const manual =
      r.contractor.source === 'none'
        ? ''
        : r.contractor.manual === null
          ? 'неизвестно'
          : r.contractor.manual
            ? 'да'
            : 'нет';
    const rowsWithFieldDiff = cmp
      ? cmp.rows.filter(
          (row) => row.fields.found.state === 'ok' && ROW_FIELDS.some((f) => !fine(row.fields[f])),
        ).length
      : '';
    pairLines.push(
      csvLine([
        p.set,
        p.sourceDocumentId,
        p.exportDocumentId,
        p.deliveryDisplayId,
        p.docNumber,
        p.docDate,
        p.edoNumber,
        p.edoDate,
        r.status,
        r.reason,
        ...DOC_FIELDS.map((f) => (cmp ? STATE_LABEL[cmp.fields[f].state] : '')),
        r.contractor.source === 'none'
          ? 'не выбран'
          : r.contractorField
            ? STATE_LABEL[r.contractorField.state]
            : '',
        manual,
        cmp?.counts.edoRows ?? '',
        cmp?.counts.docRows ?? base.docs.get(p.sourceDocumentId)?.side.rows.length ?? '',
        cmp?.counts.found ?? '',
        cmp?.counts.lost ?? '',
        cmp?.counts.lostEnd ?? '',
        cmp?.counts.lostMiddle ?? '',
        cmp?.counts.extra ?? '',
        rowsWithFieldDiff,
        base.registry.get(p.exportDocumentId)?.items_count ?? '',
        ...(candidate
          ? r.candidate
            ? r.candidate.state === 'missing'
              ? ['нет разбора', '', '', '']
              : [
                  'есть',
                  r.candidate.diff!.total.regression,
                  r.candidate.diff!.total.fix,
                  r.candidate.diff!.total.changedWrong,
                ]
            : ['', '', '', '']
          : []),
      ]),
    );
  }
  writeOut('pairs.csv', `${pairLines.join('\n')}\n`);

  // rows.csv — база: строка на поле строки с расхождением (в dry-run строк ЭДО нет).
  const rowLines = [
    csvLine([
      'набор',
      'документ',
      'УПД ЭДО',
      'приёмка',
      'строка ЭДО',
      'строка документа',
      'наименование ЭДО',
      'наименование документа',
      'поле',
      'состояние',
      'документ',
      'ЭДО',
      'как сопоставлено',
      'где потеряна',
    ]),
  ];
  for (const r of results) {
    if (!r.base) continue;
    const p = r.pair;
    const prefix = [p.set, p.sourceDocumentId, p.exportDocumentId, p.deliveryDisplayId];
    for (const row of r.base.rows) {
      if (row.fields.found.state === 'lost') {
        rowLines.push(
          csvLine([
            ...prefix,
            row.edoLineNo,
            '',
            row.edoName,
            '',
            ROW_LABEL.found,
            'потеряна',
            '',
            row.edoName,
            '',
            row.lostAt === 'end' ? 'в конце' : 'в середине',
          ]),
        );
        continue;
      }
      for (const field of ROW_FIELDS) {
        const f = row.fields[field];
        if (fine(f)) continue;
        rowLines.push(
          csvLine([
            ...prefix,
            row.edoLineNo,
            row.docRowNo,
            row.edoName,
            row.docName,
            ROW_LABEL[field],
            STATE_LABEL[f.state],
            f.doc,
            f.edo,
            row.by,
            '',
          ]),
        );
      }
    }
    for (const extra of r.base.extraRows) {
      rowLines.push(
        csvLine([
          ...prefix,
          '',
          extra.rowNo,
          '',
          extra.name,
          'лишняя строка',
          'нет в ЭДО',
          extra.name,
          '',
          '',
          '',
        ]),
      );
    }
  }
  if (!dryRun) writeOut('rows.csv', `${rowLines.join('\n')}\n`);

  // candidate-diff.csv — строка на поле с переходом.
  if (candidate) {
    const diffLines = [
      csvLine([
        'набор',
        'документ',
        'УПД ЭДО',
        'приёмка',
        'строка ЭДО',
        'наименование ЭДО',
        'поле',
        'переход',
        'база: состояние',
        'база: значение',
        'кандидат: состояние',
        'кандидат: значение',
        'ЭДО',
      ]),
    ];
    for (const r of results) {
      if (r.candidate?.state !== 'compared') continue;
      const p = r.pair;
      for (const d of r.candidate.diff!.diffs) {
        diffLines.push(
          csvLine([
            p.set,
            p.sourceDocumentId,
            p.exportDocumentId,
            p.deliveryDisplayId,
            d.edoIndex === null ? 'шапка' : (d.edoLineNo ?? d.edoIndex + 1),
            d.edoName,
            d.edoIndex === null ? DOC_LABEL[d.field as DocField] : ROW_LABEL[d.field as RowField],
            TRANSITION_LABEL[d.transition],
            STATE_LABEL[d.base.state],
            d.base.doc,
            STATE_LABEL[d.candidate.state],
            d.candidate.doc,
            d.base.edo ?? d.candidate.edo,
          ]),
        );
      }
    }
    writeOut('candidate-diff.csv', `${diffLines.join('\n')}\n`);
  }

  const regressions = uniqueTransitions.total.regression;
  const exitCode = regressions > 0 ? 1 : 0;
  const summary = {
    generatedAt: new Date().toISOString(),
    mode: dryRun ? 'dry-run' : 'full',
    params: {
      from: args.pairs ? null : from,
      to: args.pairs ? null : to,
      set: setArg,
      limit,
      pairsFile: args.pairs ?? null,
      freezeFile: args.freeze ?? null,
      candidateDir: args.candidate ?? null,
    },
    selection,
    sets: Object.fromEntries(
      wantedSets.map((s) => [
        s,
        dryRun
          ? { pairs: tallies[s].pairs, unavailable: tallies[s].unavailable, db: dryTallies[s] }
          : { ...tallies[s], contractor: contractorTallies[s] },
      ]),
    ),
    ...(candidate
      ? {
          candidate: {
            dir: args.candidate,
            files: candidate.files,
            parsed: candidate.parsed.size,
            invalid: candidate.invalid,
            sets: candTallies,
            uniquePairs: { compared: countedUnique.size, transitions: uniqueTransitions },
          },
        }
      : {}),
    exitCode,
  };
  writeOut('summary.json', `${JSON.stringify(summary, null, 2)}\n`);

  // Сводка в stdout.
  for (const set of wantedSets) {
    const t = tallies[set];
    const unavailable = Object.entries(t.unavailable)
      .map(([k, v]) => `${k} ${v}`)
      .join(', ');
    if (dryRun) {
      const d = dryTallies[set];
      console.info(
        `[dry-run] ${set}: пар ${t.pairs}; строк в документах ${d.docRows}, в реестре ЭДО ${d.edoItemsCount}; ` +
          `число строк совпало у ${d.sameRowCount}; документов без строк ${d.docsWithoutRows}` +
          (unavailable ? `; недоступно: ${unavailable}` : ''),
      );
      continue;
    }
    console.info(
      `\n${set}: пар ${t.pairs}, сравнено ${t.compared}${unavailable ? `, недоступно: ${unavailable}` : ''}; ` +
        `без единого расхождения ${t.pairsClean}`,
    );
    console.info(
      `  строки: ЭДО ${t.rows.edoRows}, документ ${t.rows.docRows}, найдено ${t.rows.found}, ` +
        `потеряно ${t.rows.lost} (в конце ${t.rows.lostEnd}, в середине ${t.rows.lostMiddle}), лишних ${t.rows.extra}`,
    );
    console.info(
      `  шапка: ${DOC_FIELDS.filter((f) => f !== 'extraRows')
        .map((f) => `${DOC_LABEL[f]} ${share(t.docFields[f])}`)
        .join(' · ')}`,
    );
    console.info(
      `  строки: ${ROW_FIELDS.map((f) => `${ROW_LABEL[f]} ${share(t.rowFields[f])}`).join(' · ')}`,
    );
    const c = contractorTallies[set];
    console.info(
      `  подрядчик: выбран ${c.selected} (вручную ${c.manual}, авто ${c.notManual}, неизвестно ${c.manualUnknown}), ` +
        `совпал с покупателем ${c.ok}, расходится ${c.bad}, нет ИНН ${c.missing}, покупателя в XML нет ${c.na}`,
    );
    if (candidate) {
      const ct = candTallies[set];
      const tr = ct.transitions;
      console.info(
        `  КАНДИДАТ: сравнено ${ct.tally.compared}, без разбора ${ct.missing}; РЕГРЕССОВ ${tr.total.regression}, ` +
          `починок ${tr.total.fix}, иначе неверно ${tr.total.changedWrong}`,
      );
      const lines = [
        ...DOC_FIELDS.map((f) => [DOC_LABEL[f], tr.doc[f]] as const),
        ...ROW_FIELDS.map((f) => [ROW_LABEL[f], tr.row[f]] as const),
      ].filter(([, v]) => v.regression || v.fix || v.changedWrong);
      for (const [label, v] of lines) {
        console.info(
          `    ${label}: регресс ${v.regression}, починка ${v.fix}, иначе неверно ${v.changedWrong}`,
        );
      }
    }
  }
  if (candidate) {
    if (candidate.invalid.length)
      console.warn(
        `\nКандидат: ${candidate.invalid.length} разборов не прошли схему UpdPdfParsed (см. summary.json)`,
      );
    const missing = wantedSets.reduce((acc, s) => acc + candTallies[s].missing, 0);
    if (missing)
      console.warn(`ВНИМАНИЕ: у ${missing} пар нет разбора кандидата — сравнение неполное`);
    console.info(
      `\nИтого по уникальным парам (${countedUnique.size}): РЕГРЕССОВ ${regressions}, починок ${uniqueTransitions.total.fix}, ` +
        `иначе неверно ${uniqueTransitions.total.changedWrong}`,
    );
    if (exitCode) console.info('Код возврата 1: есть регрессы (см. candidate-diff.csv)');
  }
  console.info(
    `\nОтчёт: ${outDir} (summary.json, pairs.csv${dryRun ? '' : ', rows.csv'}${candidate ? ', candidate-diff.csv' : ''})`,
  );
  return exitCode;
}

main()
  .then(async (code) => {
    await sql.end({ timeout: 5 });
    process.exit(code);
  })
  .catch(async (err) => {
    console.error(err);
    await sql.end({ timeout: 5 }).catch(() => undefined);
    process.exit(2);
  });
