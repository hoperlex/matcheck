/**
 * Замер: читает ли более сильная модель КОЛИЧЕСТВО верно там, где боевая
 * ошибается.
 *
 * Зачем. Боевая модель (сейчас google/gemini-3-flash-preview) систематически
 * путает количество на фото и сканах УПД: «29,000» читает как 16 (берёт «1б» из
 * строки нумерации граф), «3 240,000» — как 240 или 324 000. Правка промпта уже
 * делала хуже (v15/v16), правила в коде закрывают лишь знакомые почерки ошибок.
 * Прежде чем решать, чинить ли это сменой модели, нужно измерить, умеет ли
 * другая модель вообще прочитать эти документы верно.
 *
 * Что делает. Берёт ЗАРАНЕЕ зафиксированный список фото и документов с
 * известными ошибками количества (плюс два правильных для контроля), скачивает
 * оригинал, прогоняет каждый через parseUpdVision каждой моделью из --models и
 * складывает построчный отчёт: количество от каждой модели и рядом подсказки —
 * количество из арифметики строки, чтение того же УПД документным путём, число
 * в приёмке. Подсказки НЕ эталон: эталон — скан, и графу verdict заполняет
 * человек. Оригиналы сохраняются в --images, чтобы сверять было с чем.
 *
 * Чего НЕ делает:
 *   * не пишет в source_documents, source_document_items, photo_recognized_items
 *     и приёмки — ни строки;
 *   * не меняет промпт: у всех моделей один и тот же активный промпт УПД;
 *   * не меняет отбор страниц PDF — его делает боевая модель (см. modelOverride
 *     в parseUpdVision), сравнивается только чтение.
 *
 * Записи в llm_calls появятся — их пишет парсер на каждую попытку — с
 * source_document_id = NULL и меткой «probe:<id>:<модель>», чтобы они не
 * смешивались с боевыми «photo:<id>».
 *
 * Запуск на сервере (локально нет ни S3, ни ключа провайдера). Каталог отчётов —
 * ВНЕ репозитория: сборка образа падает на грязном рабочем дереве.
 *   mkdir -p /srv/matcheck/probe-reports && chmod 777 /srv/matcheck/probe-reports
 *   docker compose -f infra/docker-compose.prod.yml run --rm --no-deps -T \
 *     -v /srv/matcheck/probe-reports:/reports \
 *     matcheck-api node_modules/.bin/tsx scripts/qty-model-probe.ts \
 *     --models default,<модель-2>,<модель-3> \
 *     --offset 0 --limit 10 --delay 3000 \
 *     --out /reports/probe-00.json --images /reports/img
 *
 * --models — через запятую; «default» = модель провайдера по умолчанию (повтор
 * боевого чтения: отличает постоянную ошибку от случайной). Идентификаторы
 * других моделей — как в каталоге провайдера (OpenRouter); перед тратами скрипт
 * сверяет их с каталогом и останавливается, если модели там нет.
 *
 * Окнами (--offset/--limit) и с паузой (--delay перед КАЖДЫМ вызовом модели):
 * квота провайдера общая с боевым распознаванием и уже однажды исчерпалась.
 *
 * --ids-file — JSON-массив {source, id, klass} вместо встроенной выборки (для
 * второго этапа на 150–200 документов).
 *
 * --dry-run — без скачивания и без вызовов моделей: только выборка и подсказки
 * из БД. Работает и локально, с базой только на чтение.
 *
 * Источник `segment` в --ids-file ({source:'segment', id:<source_document_id>}) —
 * документ сборки многостраничного УПД: модель читает СТРАНИЦЫ его сегмента
 * через extractUpdSegment, как бой, а не файл пакета целиком.
 *
 * --candidate-out <каталог> — ответы каждой модели по документам (doc/segment) в
 * формате эталона по ЭДО: файл на модель `{ "<sourceDocumentId>": UpdPdfParsed }`.
 * Его сравнивает scripts/recognition-vs-edo.ts --candidate <файл/каталог> по
 * каждому полю каждой строки: «было верно → стало неверно» — регресс.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { readFileSync } from 'node:fs';
import type { UpdPdfParsed } from '@matcheck/contracts';
import { sql } from '../src/db/client.js';
import { parseUpdVision } from '../src/domain/edo/upd-vision.parser.js';
import { extractUpdSegment } from '../src/domain/edo/upd-segment-extract.js';
import { imageToVisionPage, renderPdf } from '../src/domain/edo/page-render.js';
import { selectRegistryRows } from '../src/domain/sourceDocuments/bundle-import-registry.js';
import { db } from '../src/db/client.js';
import { validateUpdTotals } from '../src/domain/edo/upd-validation.js';
import { getObject } from '../src/domain/storage/s3.signer.js';
import { writeReportSafely } from './prompt-ab-lib.js';

/**
 * Класс ошибки, ради которого документ попал в выборку. Определён по
 * сохранённому разбору ДО замера, а не по его результату.
 *
 *   complaint      — случаи из жалобы мониторинга 17.11 (приёмки 25528, 25530);
 *   marker16       — первая строка прочитана как 16, а арифметика строки даёт
 *                    другое целое («1б» из строки нумерации граф);
 *   lost_thousands — потеряна группа тысяч (3 504 → 504);
 *   scale10_100    — количество в 10 или 100 раз больше арифметики строки;
 *   other          — прочие ошибки количества при сошедшихся НДС и итоге;
 *   clean          — разбор полностью сошёлся: проверка, что модель не ломает
 *                    правильное.
 */
type Klass = 'complaint' | 'marker16' | 'lost_thousands' | 'scale10_100' | 'other' | 'clean';

type SampleEntry = {
  /** photo — фото приёмки (delivery_photos.id); doc — source_documents.id. */
  // segment — документ сборки: читается страницами своего сегмента, как в бою
  // (extractUpdSegment), а не файлом пакета целиком.
  source: 'photo' | 'doc' | 'segment';
  id: string;
  klass: Klass;
  note?: string;
};

/**
 * Выборка первого этапа — зафиксирована заранее (отбор SQL по боевой БД 17.11:
 * фото УПД за 60 дней, строка «красная» по количеству × цене при сошедшихся НДС
 * строки и итоге документа). Внутри класса — разные поставщики и товары,
 * самые свежие. Порядок не подстроен под результат.
 */
const STAGE1_SAMPLE: SampleEntry[] = [
  {
    source: 'photo',
    id: '6389dd33-ef1d-4935-966c-5a596a7c9433',
    klass: 'complaint',
    note: '25528: 29 → 16',
  },
  {
    source: 'photo',
    id: 'd2749385-75c7-4e39-9707-1559c0f63c44',
    klass: 'complaint',
    note: '25530: 3 240 → 240',
  },
  {
    source: 'doc',
    id: 'f0caab3f-7ed6-47a7-84db-2c79c56b5d88',
    klass: 'complaint',
    note: '25530 УПД 22213: 3 240 → 324 000',
  },
  {
    source: 'photo',
    id: '68f24163-78c7-4c8d-80d7-c4bd4f0a5284',
    klass: 'marker16',
    note: '16 → 88?',
  },
  {
    source: 'photo',
    id: '3a88378e-be63-4feb-b4e1-50aea624ddad',
    klass: 'marker16',
    note: '16 → 25?',
  },
  {
    source: 'photo',
    id: '7724b8c0-28e2-4f0e-8e98-b97fa292de24',
    klass: 'marker16',
    note: '16 → 7?',
  },
  {
    source: 'photo',
    id: 'a02231a2-e35b-4b09-96a6-2f6c78fb20b8',
    klass: 'marker16',
    note: '16 → 10?',
  },
  {
    source: 'photo',
    id: '782c1ce6-d471-4aba-b720-17a5beaa8343',
    klass: 'marker16',
    note: '16 → 4?',
  },
  {
    source: 'photo',
    id: 'd9a6859b-4ece-4d27-bf75-b63e155f948c',
    klass: 'marker16',
    note: '16 → 10?',
  },
  {
    source: 'photo',
    id: '1f12db6e-49c6-4dc1-97f9-abb900b3ae2a',
    klass: 'marker16',
    note: '16 → 1? (доставка)',
  },
  {
    source: 'photo',
    id: '84d9fe04-7eca-4571-b8d1-d68f464dfb4d',
    klass: 'marker16',
    note: '16 → 17?',
  },
  {
    source: 'photo',
    id: '472ccb81-f954-41ce-a7f6-2ec1fa8e425c',
    klass: 'marker16',
    note: '16 → 35?',
  },
  {
    source: 'photo',
    id: '3ded25ea-067f-4280-bd68-f45f4bb7e01a',
    klass: 'marker16',
    note: '16 → 162?',
  },
  {
    source: 'photo',
    id: 'a7e1e503-7f4f-40fd-9da7-9a6b8022e396',
    klass: 'marker16',
    note: '16 → 68?',
  },
  {
    source: 'photo',
    id: 'c15d3491-ecf5-4076-88a3-0d04e366de8c',
    klass: 'marker16',
    note: '16 → 220?',
  },
  {
    source: 'photo',
    id: 'a721db92-5861-4ca0-9ec7-a7cda2ef218f',
    klass: 'marker16',
    note: '16 → 240?',
  },
  {
    source: 'photo',
    id: 'c40a1cb5-5092-4f04-9e53-8a8e82f0b6a0',
    klass: 'marker16',
    note: '16 → 1 350?',
  },
  {
    source: 'photo',
    id: '2c7e95f2-631a-4055-be10-95b834823543',
    klass: 'marker16',
    note: '16 → 256?, строка 2: 3 → 256?',
  },
  {
    source: 'photo',
    id: '411f4680-bdf6-43f6-b103-0f89402b60b3',
    klass: 'lost_thousands',
    note: '504 → 3 504?',
  },
  {
    source: 'photo',
    id: 'cdf9ccf1-0d4f-49ac-8f82-36b00d4465f5',
    klass: 'lost_thousands',
    note: '380 → 4 380?',
  },
  {
    source: 'photo',
    id: 'c58162c4-0692-4c3d-8cde-a6d9406d7036',
    klass: 'scale10_100',
    note: '10 → 1?',
  },
  {
    source: 'photo',
    id: 'd214da65-a55f-478c-b076-07daba7fa153',
    klass: 'scale10_100',
    note: '18 000 → 180?, 24 000 → 24?',
  },
  {
    source: 'photo',
    id: 'cc56e834-5b56-4e20-a8e2-8a7cada63de5',
    klass: 'scale10_100',
    note: 'строка 1: 16 → 30?, строка 2: 30 → 3?',
  },
  { source: 'photo', id: '4c5d3042-86b3-4ec0-8581-99ca06df163d', klass: 'other', note: '1 → 45?' },
  {
    source: 'photo',
    id: 'fd7f57d8-9e8e-4b15-bc62-473f1bc329d5',
    klass: 'other',
    note: '796 (код ОКЕИ) → 6?',
  },
  {
    source: 'photo',
    id: '775170be-0c4c-4578-8162-515813b4df25',
    klass: 'other',
    note: 'пять строк, все → 10?',
  },
  {
    source: 'photo',
    id: '34646c18-ac47-4e82-861f-e7dd90343e2d',
    klass: 'other',
    note: '105 → 200?',
  },
  {
    source: 'photo',
    id: 'e5afaf45-465d-46a3-9bc5-add697807661',
    klass: 'other',
    note: '32 → 2 417?',
  },
  {
    source: 'photo',
    id: '62c17f0d-2833-4033-a0ef-579d3fc9aeb7',
    klass: 'clean',
    note: 'УПД 288, сошлось',
  },
  {
    source: 'photo',
    id: 'b586cbee-f726-48fb-8619-bd6253371f14',
    klass: 'clean',
    note: 'УПД 2151, сошлось',
  },
];

/**
 * Критерий перехода ко второму этапу — объявлен ДО запуска, чтобы решение не
 * подгонялось под полученную картинку. Считается по РУЧНОМУ вердикту.
 */
const THRESHOLD = {
  /** Доля ошибочных строк (все классы, кроме clean), прочитанных моделью верно. */
  minFixedShare: 2 / 3,
  /** Сколько правильных строк (класс clean) модель вправе испортить. */
  maxBrokenCleanRows: 0,
};

function argValue(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? (process.argv[i + 1] ?? null) : null;
}

function argNumber(flag: string, fallback: number): number {
  const raw = argValue(flag);
  if (raw == null) return fallback;
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isInteger(n) || n < 0) {
    throw new Error(`${flag}: ожидается целое число ≥ 0, получено «${raw}»`);
  }
  return n;
}

function loadSample(): SampleEntry[] {
  const file = argValue('--ids-file');
  if (!file) return STAGE1_SAMPLE;
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  if (!Array.isArray(parsed)) throw new Error('--ids-file: ожидается JSON-массив');
  return parsed.map((raw, i) => {
    const e = raw as Partial<SampleEntry>;
    if (
      (e.source !== 'photo' && e.source !== 'doc' && e.source !== 'segment') ||
      typeof e.id !== 'string'
    ) {
      throw new Error(`--ids-file: элемент ${i} без source (photo|doc|segment) или id`);
    }
    return { source: e.source, id: e.id, klass: (e.klass ?? 'other') as Klass, note: e.note };
  });
}

/** «default» — модель провайдера по умолчанию, без подмены. */
const DEFAULT_MODEL = 'default';

function parseModels(): string[] {
  const raw = argValue('--models');
  if (!raw) {
    throw new Error('--models обязателен: через запятую, например default,<модель-2>,<модель-3>');
  }
  const models = raw
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
  if (models.length === 0) throw new Error('--models: пустой список');
  return [...new Set(models)];
}

/**
 * Сверка идентификаторов с каталогом провайдера ДО трат.
 *
 * Опечатка в имени модели иначе выяснилась бы на первом вызове — после того как
 * часть окна уже потрачена на остальные модели. Каталог OpenRouter открыт без
 * ключа. Если он недоступен (сеть, прокси), скрипт предупреждает и продолжает:
 * неверная модель тогда даст ошибку в отчёте, а не молчаливую подмену.
 */
async function preflightModels(models: string[], log: (s: string) => void): Promise<void> {
  const wanted = models.filter((m) => m !== DEFAULT_MODEL);
  if (wanted.length === 0) return;
  const rows = await sql<{ api_base_url: string }[]>`
    SELECT c.api_base_url
      FROM llm_providers p
      JOIN llm_provider_credentials c ON c.kind = p.kind
     WHERE p.is_default
     LIMIT 1`;
  const base = rows[0]?.api_base_url;
  if (!base) throw new Error('не найден провайдер по умолчанию');
  try {
    const res = await fetch(`${base.replace(/\/$/, '')}/models`, {
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { data?: Array<{ id?: string }> };
    const known = new Set((body.data ?? []).map((m) => m.id).filter(Boolean));
    const missing = wanted.filter((m) => !known.has(m));
    if (missing.length > 0) {
      throw new Error(
        `в каталоге провайдера нет моделей: ${missing.join(', ')}. ` +
          `Похожие: ${[...known]
            .filter((k) => missing.some((m) => k!.split('/')[0] === m.split('/')[0]))
            .slice(0, 15)
            .join(', ')}`,
      );
    }
    log(`[probe] модели найдены в каталоге: ${wanted.join(', ')}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith('в каталоге провайдера нет моделей')) throw err;
    log(`[probe] ВНИМАНИЕ: каталог провайдера недоступен (${msg}) — идентификаторы не сверены`);
  }
}

type Row = {
  rowNo: number | null;
  nameRaw: string | null;
  qty: number | null;
  unit: string | null;
  price: number | null;
  sum: number | null;
  vatRate: number | null;
  vatSum: number | null;
};

type Baseline = {
  s3Key: string;
  mime: string;
  deliveryId: string | null;
  displayId: string | null;
  deliveryStatus: string | null;
  docNumber: string | null;
  totalSum: number | null;
  vatSum: number | null;
  items: Row[];
};

const num = (v: unknown): number | null => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function mimeByKey(key: string): string {
  const ext = key.toLowerCase().split('.').pop() ?? '';
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'heic' || ext === 'heif') return 'image/heic';
  if (ext === 'pdf') return 'application/pdf';
  return 'image/jpeg';
}

async function deliveryMeta(
  deliveryId: string | null,
): Promise<{ displayId: string | null; status: string | null }> {
  if (!deliveryId) return { displayId: null, status: null };
  const [d] = await sql<{ display_id: string | null; code: string | null }[]>`
    SELECT d.display_id, s.code
      FROM deliveries d LEFT JOIN statuses s ON s.id = d.status_id
     WHERE d.id = ${deliveryId}`;
  return { displayId: d?.display_id ?? null, status: d?.code ?? null };
}

async function loadPhoto(id: string): Promise<Baseline | null> {
  const [p] = await sql<{ s3_key: string; delivery_id: string }[]>`
    SELECT s3_key, delivery_id FROM delivery_photos WHERE id = ${id}`;
  if (!p) return null;
  const [r] = await sql<
    {
      items: Array<Record<string, unknown>>;
      doc_number: string | null;
      total_sum: string | null;
      vat_sum: string | null;
    }[]
  >`
    SELECT items, doc_number, total_sum, vat_sum
      FROM photo_recognized_items WHERE delivery_photo_id = ${id}`;
  const meta = await deliveryMeta(p.delivery_id);
  return {
    s3Key: p.s3_key,
    mime: mimeByKey(p.s3_key),
    deliveryId: p.delivery_id,
    displayId: meta.displayId,
    deliveryStatus: meta.status,
    docNumber: r?.doc_number ?? null,
    totalSum: num(r?.total_sum),
    vatSum: num(r?.vat_sum),
    items: (r?.items ?? []).map((it) => ({
      rowNo: num(it.rowNo),
      nameRaw: (it.nameRaw as string | null) ?? null,
      qty: num(it.qty),
      unit: (it.unit as string | null) ?? null,
      price: num(it.price),
      sum: num(it.sum),
      vatRate: num(it.vatRate),
      vatSum: num(it.vatSum),
    })),
  };
}

async function loadDoc(id: string): Promise<Baseline | null> {
  const [d] = await sql<
    { doc_number: string | null; total_sum: string | null; vat_sum: string | null }[]
  >`
    SELECT doc_number, total_sum, vat_sum FROM source_documents WHERE id = ${id}`;
  if (!d) return null;
  const [a] = await sql<{ s3_key: string; mime_type: string | null }[]>`
    SELECT s3_key, mime_type FROM source_document_attachments
     WHERE source_document_id = ${id} AND s3_key IS NOT NULL LIMIT 1`;
  if (!a) return null;
  const items = await sql<Record<string, unknown>[]>`
    SELECT row_no, name_raw, qty, unit, price, sum, vat_rate, vat_sum
      FROM source_document_items WHERE source_document_id = ${id} ORDER BY line_no`;
  const [link] = await sql<{ delivery_id: string }[]>`
    SELECT delivery_id FROM delivery_items WHERE source_document_id = ${id} LIMIT 1`;
  const meta = await deliveryMeta(link?.delivery_id ?? null);
  return {
    s3Key: a.s3_key,
    mime: a.mime_type ?? mimeByKey(a.s3_key),
    deliveryId: link?.delivery_id ?? null,
    displayId: meta.displayId,
    deliveryStatus: meta.status,
    docNumber: d.doc_number,
    totalSum: num(d.total_sum),
    vatSum: num(d.vat_sum),
    items: items.map((it) => ({
      rowNo: num(it.row_no),
      nameRaw: (it.name_raw as string | null) ?? null,
      qty: num(it.qty),
      unit: (it.unit as string | null) ?? null,
      price: num(it.price),
      sum: num(it.sum),
      vatRate: num(it.vat_rate),
      vatSum: num(it.vat_sum),
    })),
  };
}

/**
 * Ключ для сопоставления строк по названию между разными чтениями.
 * Грубый намеренно: OCR путает регистр, пробелы и знаки, а подсказка нужна
 * человеку, а не автомату.
 */
function nameKey(name: string | null | undefined): string {
  return (name ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9]/g, '')
    .slice(0, 24);
}

type NamedQty = { key: string; qty: number | null };

function findQty(list: NamedQty[], name: string | null): number | null {
  const key = nameKey(name);
  if (key.length < 4) return null;
  const hit =
    list.find((x) => x.key === key) ??
    list.find((x) => x.key.length >= 8 && (x.key.startsWith(key) || key.startsWith(x.key)));
  return hit?.qty ?? null;
}

/**
 * Подсказки к строке — независимые чтения того же документа. Ни одна не
 * эталон: документный путь читает тот же бланк той же моделью, а число в
 * приёмке чаще всего просто перенесено из распознанного.
 */
async function loadHints(
  deliveryId: string | null,
  excludeDocId: string | null,
): Promise<{ docPath: NamedQty[]; delivery: NamedQty[] }> {
  if (!deliveryId) return { docPath: [], delivery: [] };
  const docRows = await sql<{ name_raw: string | null; qty: string | null }[]>`
    SELECT i.name_raw, i.qty
      FROM source_document_items i
     WHERE i.source_document_id IN (
             SELECT DISTINCT source_document_id FROM delivery_items
              WHERE delivery_id = ${deliveryId} AND source_document_id IS NOT NULL)
       AND i.source_document_id IS DISTINCT FROM ${excludeDocId}`;
  const deliveryRows = await sql<{ name_raw: string | null; qty_actual: string | null }[]>`
    SELECT name_raw, qty_actual FROM delivery_items WHERE delivery_id = ${deliveryId}`;
  return {
    docPath: docRows.map((r) => ({ key: nameKey(r.name_raw), qty: num(r.qty) })),
    delivery: deliveryRows.map((r) => ({ key: nameKey(r.name_raw), qty: num(r.qty_actual) })),
  };
}

/** Количество, которое следует из арифметики строки (база без НДС / цена). */
function arithmeticQty(items: Row[]): Array<number | null> {
  const validation = validateUpdTotals({
    totalSum: null,
    vatSum: null,
    itemsCount: null,
    items: items.map((i) => ({
      rowNo: i.rowNo,
      qty: i.qty,
      unit: i.unit,
      price: i.price,
      sum: i.sum,
      vatRate: i.vatRate,
      vatSum: i.vatSum,
    })),
  });
  return items.map((item, idx) => {
    const check = validation.checks.find(
      (c) => c.name === 'row_qty_price' && c.scope !== 'document' && c.scope.row === idx + 1,
    );
    const base = check?.skipReason == null ? check?.expected : null;
    if (base == null || item.price == null || item.price <= 0) return null;
    return Math.round((base / item.price) * 1000) / 1000;
  });
}

function rowsOf(parsed: UpdPdfParsed): Row[] {
  return parsed.items.map((i) => ({
    rowNo: i.rowNo ?? null,
    nameRaw: i.nameRaw ?? null,
    qty: i.qty ?? null,
    unit: i.unit ?? null,
    price: i.price ?? null,
    sum: i.sum ?? null,
    vatRate: i.vatRate ?? null,
    vatSum: i.vatSum ?? null,
  }));
}

function failedChecks(rows: Row[], totalSum: number | null, vatSum: number | null): string[] {
  return validateUpdTotals({ totalSum, vatSum, itemsCount: null, items: rows })
    .checks.filter((c) => !c.ok && c.skipReason == null)
    .map((c) => (c.scope === 'document' ? c.name : `${c.name}#${c.scope.row}`));
}

async function saveImage(
  dir: string | null,
  name: string,
  buffer: Buffer,
  log: (s: string) => void,
): Promise<string | null> {
  if (!dir) return null;
  try {
    await mkdir(dir, { recursive: true });
    const path = join(dir, name);
    await writeFile(path, buffer);
    return path;
  } catch (err) {
    log(`[probe] снимок ${name} не сохранён: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

function csvCell(v: unknown): string {
  if (v == null) return '';
  const s = typeof v === 'number' ? String(v).replace('.', ',') : String(v);
  return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV для Excel: «;», десятичная запятая, BOM. Тот же запасной путь, что у JSON. */
async function writeCsvSafely(
  path: string,
  lines: string[],
  log: (s: string) => void,
): Promise<void> {
  const body = `\uFEFF${lines.join('\n')}\n`;
  try {
    await writeFile(path, body, 'utf8');
    log(`[probe] таблица сохранена: ${resolve(path)}`);
    return;
  } catch (err) {
    log(`[probe] не удалось записать ${path}: ${(err as { code?: string }).code ?? String(err)}`);
  }
  const fallback = join(tmpdir(), basename(path));
  try {
    await writeFile(fallback, body, 'utf8');
    log(`[probe] таблица сохранена во ВРЕМЕННЫЙ файл: ${fallback}`);
  } catch {
    log('[probe] запасной путь тоже недоступен — таблица НЕ сохранена');
  }
}

/**
 * Страницы сегмента сборки — тем же путём, что loadSegmentPages в worker.ts
 * (импортировать воркер из скрипта нельзя: он исполняемый). Манифест
 * bundle_segments → строки реестра пакета → страница PDF (renderPdf) или
 * картинка (imageToVisionPage, потолок 2400 px).
 */
async function loadSegmentPagesOf(
  id: string,
): Promise<{ pages: Buffer[]; bundleId: string; segmentIndex: number } | null> {
  const [seg] = await sql<
    {
      bundle_id: string;
      segment_index: number;
      page_refs: Array<{ registryItemId?: string | null; inputOrder?: number; pageInFile: number }>;
      active_upload_generation: number;
    }[]
  >`SELECT bs.bundle_id, bs.segment_index, bs.page_refs, b.active_upload_generation
      FROM bundle_segments bs JOIN source_bundles b ON b.id = bs.bundle_id
     WHERE bs.source_document_id = ${id}
     ORDER BY bs.generation DESC LIMIT 1`;
  if (!seg) return null;
  const rows = await selectRegistryRows(db, seg.bundle_id, seg.active_upload_generation);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const byOrder = new Map(rows.map((r) => [r.inputOrder ?? -1, r]));
  const buffers = new Map<string, Buffer>();
  const pages: Buffer[] = [];
  for (const ref of seg.page_refs) {
    const row = ref.registryItemId
      ? byId.get(ref.registryItemId)
      : byOrder.get(ref.inputOrder ?? -1);
    if (!row?.s3Key) continue;
    let buf = buffers.get(row.s3Key);
    if (!buf) {
      buf = await getObject(row.s3Key);
      buffers.set(row.s3Key, buf);
    }
    const isPdf =
      (row.mimeType ?? '').toLowerCase() === 'application/pdf' || /\.pdf$/i.test(row.filename);
    if (isPdf) {
      const rendered = await renderPdf(buf, {
        firstPage: ref.pageInFile,
        lastPage: ref.pageInFile,
      });
      if (rendered[0]) pages.push(rendered[0]);
    } else {
      pages.push(await imageToVisionPage(buf));
    }
  }
  return pages.length ? { pages, bundleId: seg.bundle_id, segmentIndex: seg.segment_index } : null;
}

/** Ответы моделей в формате эталона (scripts/recognition-vs-edo.ts --candidate). */
async function writeCandidates(
  dir: string | null,
  byModel: Map<string, Record<string, UpdPdfParsed>>,
  log: (s: string) => void,
): Promise<void> {
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  for (const [model, docs] of byModel) {
    const file = join(dir, `${model.replace(/[^a-zA-Z0-9.-]+/g, '_')}.json`);
    await writeFile(file, JSON.stringify(docs, null, 2), 'utf8');
    log(`[probe] кандидат ${model}: ${Object.keys(docs).length} документов → ${file}`);
  }
}

async function main(): Promise<void> {
  const log = (s: string) => console.log(s);
  const sample = loadSample();
  const models = parseModels();
  const offset = argNumber('--offset', 0);
  const limit = argNumber('--limit', sample.length);
  const delayMs = argNumber('--delay', 0);
  const outPath = argValue('--out');
  const imagesDir = argValue('--images');
  const dryRun = process.argv.includes('--dry-run');
  // --candidate-out: ответы каждой модели в формате эталона по ЭДО
  // (recognition-vs-edo.ts --candidate), по файлу на модель.
  const candidateDir = argValue('--candidate-out');
  const candidates = new Map<string, Record<string, UpdPdfParsed>>();

  const window = sample.slice(offset, offset + limit);
  if (window.length === 0) {
    log(`[probe] окно пусто: всего ${sample.length}, --offset ${offset}`);
    return;
  }
  log(
    `[probe] окно: ${window.length} из ${sample.length} (offset ${offset}), моделей ${models.length}, ` +
      `вызовов до ${window.length * models.length}, пауза ${delayMs} мс`,
  );
  log('[probe] в документы, фото и приёмки НЕ пишем; llm_calls — с source_document_id = NULL');
  if (dryRun) log('[probe] --dry-run: без скачивания и без вызовов моделей');
  else await preflightModels(models, log);

  const entries: unknown[] = [];
  const csv: string[] = [
    [
      'n',
      'источник',
      'id',
      'приёмка',
      'класс',
      'строка',
      'название',
      'было',
      'арифметика',
      'документ',
      'приёмка_кол',
      ...models.map((m) => `модель:${m}`),
      'verdict_верное_количество',
    ].join(';'),
  ];
  let calls = 0;

  for (const [idx, entry] of window.entries()) {
    const n = offset + idx;
    const base = entry.source === 'photo' ? await loadPhoto(entry.id) : await loadDoc(entry.id);
    let segment: Awaited<ReturnType<typeof loadSegmentPagesOf>> = null;
    if (!base) {
      log(`  ${n}: ${entry.id.slice(0, 8)} — нет записи или файла, пропуск`);
      continue;
    }

    // Холостой прогон: ни скачивания, ни моделей — только выборка и подсказки
    // из БД. Им проверяют отбор и сопоставление строк до платного запуска.
    let buffer: Buffer | null = null;
    if (!dryRun) {
      try {
        if (entry.source === 'segment') {
          segment = await loadSegmentPagesOf(entry.id);
          if (!segment) {
            log(`  ${n}: ${entry.id.slice(0, 8)} — сегмент не найден, пропуск`);
            continue;
          }
          // Для сохранения картинки — первая страница; читаем всё равно страницы.
          buffer = segment.pages[0]!;
        } else {
          buffer = await getObject(base.s3Key);
        }
      } catch (err) {
        log(
          `  ${n}: ${entry.id.slice(0, 8)} — файл не скачан: ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }
    }
    const ext = base.mime === 'image/png' ? 'png' : base.mime === 'application/pdf' ? 'pdf' : 'jpg';
    const image = buffer
      ? await saveImage(
          imagesDir,
          `${String(n).padStart(3, '0')}-${entry.klass}-${entry.id.slice(0, 8)}.${ext}`,
          buffer,
          log,
        )
      : null;

    const runs: Record<string, unknown> = {};
    const modelRows: Record<string, Row[] | null> = {};
    for (const model of buffer ? models : []) {
      if (delayMs > 0 && calls > 0) await new Promise((r) => setTimeout(r, delayMs));
      calls += 1;
      const startedAt = Date.now();
      try {
        const r = segment
          ? await extractUpdSegment(segment.pages, {
              sourceDocumentId: null,
              bundleId: segment.bundleId,
              segmentIndex: segment.segmentIndex,
              ...(model === DEFAULT_MODEL ? {} : { modelOverride: model }),
            })
          : await parseUpdVision(
              { buffer: buffer!, mimeType: base.mime, filename: `probe:${entry.id}:${model}` },
              {
                sourceDocumentId: null,
                ...(model === DEFAULT_MODEL ? {} : { modelOverride: model }),
              },
            );
        if (entry.source !== 'photo') {
          const bucket = candidates.get(model) ?? {};
          bucket[entry.id] = r.parsed;
          candidates.set(model, bucket);
        }
        const rows = rowsOf(r.parsed);
        modelRows[model] = rows;
        runs[model] = {
          ms: Date.now() - startedAt,
          docNumber: r.parsed.docNumber ?? null,
          totalSum: r.parsed.totalSum ?? null,
          items: rows,
          failedChecks: failedChecks(rows, r.parsed.totalSum ?? null, r.parsed.vatSum ?? null),
        };
      } catch (err) {
        modelRows[model] = null;
        runs[model] = {
          ms: Date.now() - startedAt,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const hints = await loadHints(base.deliveryId, entry.source === 'doc' ? entry.id : null);
    const arith = arithmeticQty(base.items);
    const rows = base.items.map((item, i) => {
      const byModel = Object.fromEntries(
        models.map((m) => [m, modelRows[m]?.[i]?.qty ?? null]),
      ) as Record<string, number | null>;
      return {
        row: i + 1,
        rowNo: item.rowNo,
        name: item.nameRaw,
        unit: item.unit,
        baselineQty: item.qty,
        arithmeticQty: arith[i] ?? null,
        docPathQty: findQty(hints.docPath, item.nameRaw),
        deliveryQty: findQty(hints.delivery, item.nameRaw),
        byModel,
        // Заполняет ЧЕЛОВЕК по скану: верное количество строки.
        verdictQty: null as number | null,
      };
    });

    for (const r of rows) {
      csv.push(
        [
          n,
          entry.source,
          entry.id.slice(0, 8),
          base.displayId,
          entry.klass,
          r.row,
          (r.name ?? '').slice(0, 60),
          r.baselineQty,
          r.arithmeticQty,
          r.docPathQty,
          r.deliveryQty,
          ...models.map((m) => r.byModel[m]),
          '',
        ]
          .map(csvCell)
          .join(';'),
      );
    }

    entries.push({
      n,
      source: entry.source,
      id: entry.id,
      klass: entry.klass,
      note: entry.note ?? null,
      deliveryId: base.deliveryId,
      displayId: base.displayId,
      deliveryStatus: base.deliveryStatus,
      image,
      baseline: {
        docNumber: base.docNumber,
        totalSum: base.totalSum,
        items: base.items,
        failedChecks: failedChecks(base.items, base.totalSum, base.vatSum),
      },
      runs,
      rows,
    });

    const brief = rows
      .map((r) => `${r.baselineQty}→[${models.map((m) => r.byModel[m] ?? '∅').join('|')}]`)
      .join(' ');
    log(`  ${n}: ${entry.id.slice(0, 8)} [${entry.klass}] ${base.displayId ?? '—'} ${brief}`);
  }

  const report = {
    formatVersion: 1 as const,
    startedAt: new Date().toISOString(),
    models,
    window: { offset, limit, taken: window.length, sampleTotal: sample.length },
    threshold: THRESHOLD,
    note:
      'verdictQty заполняет человек по скану (снимки — в каталоге --images). ' +
      'arithmeticQty, docPathQty и deliveryQty — подсказки, а не эталон.',
    entries,
  };

  if (outPath) {
    await writeReportSafely(outPath, report, (line) => log(`[probe] ${line}`));
    await writeCsvSafely(outPath.replace(/\.json$/i, '') + '.csv', csv, log);
  } else {
    log('[probe] --out не задан: отчёт только в консоли');
  }
  const next = offset + window.length;
  if (next < sample.length) log(`[probe] следующее окно: --offset ${next}`);
  else log('[probe] выборка пройдена целиком');
  log(`[probe] вызовов модели: ${calls}`);
  await writeCandidates(candidateDir, candidates, log);
}

main()
  .then(async () => {
    await sql.end({ timeout: 5 });
    process.exit(0);
  })
  .catch(async (err) => {
    console.error(err);
    await sql.end({ timeout: 5 }).catch(() => undefined);
    process.exit(1);
  });
