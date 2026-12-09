import type { FastifyBaseLogger } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as S3Signer from '../src/domain/storage/s3.signer.js';
import type { LinkedEdoItemsResult } from '../src/domain/edo/linked-edo-items.js';
import { UPD_PDF_MAX_ITEMS, UPD_PDF_MAX_XML_BYTES } from '../src/domain/edo/upd-review-pdf.js';

/** Файлы «хранилища» по ключу; нет ключа — чтение падает, как 404 у S3. */
const s3 = vi.hoisted(() => ({ files: new Map<string, Buffer>() }));

vi.mock('../src/domain/storage/s3.signer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof S3Signer>()),
  getObject: vi.fn(async (key: string) => {
    const file = s3.files.get(key);
    if (!file) throw new Error(`S3 GET ${key} failed: HTTP 404`);
    return file;
  }),
}));

const { getObject } = await import('../src/domain/storage/s3.signer.js');
const {
  EXPORT_ITEMS_CACHE_MAX_ENTRIES,
  EXPORT_ITEMS_CACHE_TTL_MS,
  createExportItemsCache,
  exportItemsCache,
  readExportItemsCached,
  resetExportItemsCache,
} = await import('../src/domain/edo/linked-edo-items-cache.js');

const log = {
  warn: () => undefined,
  error: () => undefined,
  info: () => undefined,
} as unknown as FastifyBaseLogger;

const row = (n: number, qty: number, sum: number) =>
  `      <СведТов НомСтр="${n}" НаимТов="Позиция ${n}" НаимЕдИзм="шт" КолТов="${qty}" ЦенаТов="100"
               СтТовБезНДС="${sum}" НалСт="22%" СтТовУчНал="${sum * 1.22}">
        <СумНал><СумНал>${sum * 0.22}</СумНал></СумНал>
        <ДопСведТов ПрТовРаб="1"/>
      </СведТов>`;

function utd(rows: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Файл ИдФайл="ON_NSCHFDOPPR_CACHE" ВерсФорм="5.03">
  <Документ КНД="1115131" Функция="СЧФДОП">
    <СвСчФакт НомерДок="К-1" ДатаДок="23.10.2095">
      <СвПрод><ИдСв><СвЮЛУч НаимОрг="ООО «Поставщик»" ИННЮЛ="7701677700" КПП="770101001"/></ИдСв></СвПрод>
    </СвСчФакт>
    <ТаблСчФакт>
${rows}
      <ВсегоОпл СтТовБезНДСВсего="100" СтТовУчНалВсего="122"><СумНалВсего><СумНал>22</СумНал></СумНалВсего></ВсегоОпл>
    </ТаблСчФакт>
  </Документ>
</Файл>`;
}

/** Разбор без замечаний: `ready`. */
const READY_XML = utd(row(1, 1, 100));
/** Ни одной строки — `incomplete` («не прочитана ни одна позиция»). */
const INCOMPLETE_XML = utd('');

let seq = 0;
/** Документ реестра со своим файлом в «хранилище». */
function doc(xml: string, over: { sizeBytes?: number; status?: string } = {}) {
  seq += 1;
  const id = `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
  const s3Key = `edo-export/cache/${id}.xml`;
  s3.files.set(s3Key, Buffer.from(xml, 'utf8'));
  return {
    id,
    status: over.status ?? 'stored',
    s3Key,
    sizeBytes: over.sizeBytes ?? Buffer.byteLength(xml),
  };
}

const result = (state: LinkedEdoItemsResult['state'] = 'ready'): LinkedEdoItemsResult => ({
  state,
  totals: { totalSum: 1, totalExVat: 1, vatSum: 0 },
  reasons: [],
  items: [
    {
      position: 0,
      lineNo: 1,
      nameRaw: 'Труба',
      qty: 1,
      unit: 'шт',
      unitCode: null,
      price: 1,
      sumExVat: 1,
      vatRate: 22,
      vatSum: 0,
      sum: 1,
      itemKind: 1,
      productCode: null,
    },
  ],
});

beforeEach(() => {
  vi.mocked(getObject).mockClear();
  resetExportItemsCache();
});

afterEach(() => {
  s3.files.clear();
});

describe('createExportItemsCache', () => {
  it('отдаёт копию: правки вызывающего не попадают в кэш и в чужие чтения', () => {
    const cache = createExportItemsCache();
    const stored = result();
    cache.set('k', stored);
    // Правка исходного объекта после записи кэш не меняет.
    stored.items[0]!.nameRaw = 'ИЗМЕНЕНО ПОСЛЕ ЗАПИСИ';

    const first = cache.get('k')!;
    expect(first.items[0]!.nameRaw).toBe('Труба');
    // Правка прочитанного (маршрут навешивает на строки поля категорий) — тоже.
    (first.items[0] as Record<string, unknown>).categoryStatus = 'pending';
    first.items.push(first.items[0]!);
    first.reasons.push('чужое');

    const second = cache.get('k')!;
    expect(second).not.toBe(first);
    expect(second.items).toHaveLength(1);
    expect(second.items[0]).not.toHaveProperty('categoryStatus');
    expect(second.reasons).toEqual([]);
  });

  it('срок жизни: запись живёт ttl и пропадает по истечении', () => {
    let now = 1_000;
    const cache = createExportItemsCache({ ttlMs: 5_000, now: () => now });
    cache.set('k', result());
    now = 5_999;
    expect(cache.get('k')).toBeDefined();
    now = 6_000;
    expect(cache.get('k')).toBeUndefined();
    // Просроченная запись удалена, а не только скрыта.
    expect(cache.size).toBe(0);
  });

  it('повторная запись ключа продлевает срок', () => {
    let now = 0;
    const cache = createExportItemsCache({ ttlMs: 1_000, now: () => now });
    cache.set('k', result());
    now = 900;
    cache.set('k', result());
    now = 1_500;
    expect(cache.get('k')).toBeDefined();
    now = 1_900;
    expect(cache.get('k')).toBeUndefined();
  });

  it('размер ограничен: при переполнении вытесняется самая старая запись', () => {
    const cache = createExportItemsCache({ maxEntries: 3 });
    for (const key of ['a', 'b', 'c']) cache.set(key, result());
    // Перезапись `a` ставит её в конец очереди вытеснения: самой старой становится `b`.
    cache.set('a', result());
    cache.set('d', result());
    expect(cache.size).toBe(3);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBeDefined();
    expect(cache.get('c')).toBeDefined();
    expect(cache.get('d')).toBeDefined();
  });

  it('по умолчанию — 5 минут и 200 записей', () => {
    expect(EXPORT_ITEMS_CACHE_TTL_MS).toBe(5 * 60_000);
    expect(EXPORT_ITEMS_CACHE_MAX_ENTRIES).toBe(200);
    const cache = createExportItemsCache();
    for (let i = 0; i < EXPORT_ITEMS_CACHE_MAX_ENTRIES + 25; i += 1) cache.set(`k${i}`, result());
    expect(cache.size).toBe(EXPORT_ITEMS_CACHE_MAX_ENTRIES);
    expect(cache.get('k0')).toBeUndefined();
    expect(cache.get(`k${EXPORT_ITEMS_CACHE_MAX_ENTRIES + 24}`)).toBeDefined();
  });
});

describe('readExportItemsCached', () => {
  it('второе чтение в пределах срока не ходит в хранилище и отдаёт тот же разбор', async () => {
    const d = doc(READY_XML);
    const first = await readExportItemsCached(d, { log });
    expect(first.state).toBe('ready');
    expect(first.items).toHaveLength(1);
    expect(getObject).toHaveBeenCalledTimes(1);

    const second = await readExportItemsCached(d, { log });
    expect(getObject).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
  });

  it('правки результата первого вызова не видны во втором (кэш не мутируется маршрутом)', async () => {
    const d = doc(READY_XML);
    const first = await readExportItemsCached(d, { log });
    // Как делает маршрут: навешивает поля на строки и подменяет список.
    (first.items[0] as Record<string, unknown>).categoryStatus = 'classified';
    first.items.length = 0;

    const second = await readExportItemsCached(d, { log });
    expect(second.items).toHaveLength(1);
    expect(second.items[0]).not.toHaveProperty('categoryStatus');
  });

  it.each([
    ['ready', () => doc(READY_XML), 'ready'],
    ['incomplete: ничего не прочитано', () => doc(INCOMPLETE_XML), 'incomplete'],
    ['parse_failed: не УПД', () => doc('<?xml version="1.0"?><Другое/>'), 'parse_failed'],
    [
      'too_large: строк больше предела',
      () =>
        doc(
          utd(
            Array.from({ length: UPD_PDF_MAX_ITEMS + 1 }, (_, i) => row(i + 1, 1, 100)).join('\n'),
          ),
        ),
      'too_large',
    ],
    [
      'too_large: объект больше предела, хотя в реестре размер мал',
      () => {
        const d = doc(READY_XML, { sizeBytes: 100 });
        s3.files.set(d.s3Key, Buffer.alloc(UPD_PDF_MAX_XML_BYTES + 1, 0x20));
        return d;
      },
      'too_large',
    ],
  ])(
    'детерминированный итог разбора неизменного файла кэшируется: %s',
    async (_name, makeDoc, state) => {
      const d = makeDoc();
      expect((await readExportItemsCached(d, { log })).state).toBe(state);
      expect(getObject).toHaveBeenCalledTimes(1);
      expect(exportItemsCache.size).toBe(1);

      // Опрос портала: тот же ответ, файл из хранилища не читается.
      expect((await readExportItemsCached(d, { log })).state).toBe(state);
      expect(getObject).toHaveBeenCalledTimes(1);
    },
  );

  it('too_large по размеру из реестра: хранилище не трогается вовсе, итог тот же', async () => {
    const d = doc(READY_XML, { sizeBytes: UPD_PDF_MAX_XML_BYTES + 1 });
    expect((await readExportItemsCached(d, { log })).state).toBe('too_large');
    expect((await readExportItemsCached(d, { log })).state).toBe('too_large');
    expect(getObject).not.toHaveBeenCalled();
  });

  it('кэшированный сбой разбора отдаётся копией со своими причинами', async () => {
    const d = doc(INCOMPLETE_XML);
    const first = await readExportItemsCached(d, { log });
    expect(first.reasons).toEqual(['не прочитана ни одна позиция']);
    first.reasons.push('правка вызывающего');
    expect((await readExportItemsCached(d, { log })).reasons).toEqual([
      'не прочитана ни одна позиция',
    ]);
  });

  it('storage_failed не кэшируется никогда — он бывает временным: следующее чтение идёт в хранилище', async () => {
    const d = doc(READY_XML);
    // Обрыв сети / недоступный S3.
    vi.mocked(getObject).mockRejectedValueOnce(new Error('S3 недоступен'));
    expect((await readExportItemsCached(d, { log })).state).toBe('storage_failed');
    // Срок чтения (15 с) вышел: `AbortSignal.timeout` обрывает чтение.
    vi.mocked(getObject).mockRejectedValueOnce(new DOMException('Таймаут', 'TimeoutError'));
    expect((await readExportItemsCached(d, { log })).state).toBe('storage_failed');
    // HTTP 5xx / 404 от хранилища.
    vi.mocked(getObject).mockRejectedValueOnce(new Error('S3 GET k failed: HTTP 503'));
    expect((await readExportItemsCached(d, { log })).state).toBe('storage_failed');
    expect(exportItemsCache.size).toBe(0);
    expect(getObject).toHaveBeenCalledTimes(3);

    // Хранилище ожило: строки есть, и они уже кэшируются.
    expect((await readExportItemsCached(d, { log })).state).toBe('ready');
    expect(getObject).toHaveBeenCalledTimes(4);
  });

  it('сбой хранилища и следом удачное чтение: кэшируется только удачное', async () => {
    const d = doc(READY_XML);
    vi.mocked(getObject).mockRejectedValueOnce(new Error('S3 недоступен'));
    const failed = await readExportItemsCached(d, { log });
    expect(failed).toMatchObject({ state: 'storage_failed', items: [] });
    expect(exportItemsCache.size).toBe(0);

    const ok = await readExportItemsCached(d, { log });
    expect(ok.state).toBe('ready');
    expect(getObject).toHaveBeenCalledTimes(2);
    await readExportItemsCached(d, { log });
    expect(getObject).toHaveBeenCalledTimes(2);
  });

  it('срок вышел — файл читается заново', async () => {
    let now = 0;
    const cache = createExportItemsCache({ ttlMs: 60_000, now: () => now });
    const d = doc(READY_XML);
    await readExportItemsCached(d, { log }, cache);
    now = 59_999;
    await readExportItemsCached(d, { log }, cache);
    expect(getObject).toHaveBeenCalledTimes(1);
    now = 60_000;
    await readExportItemsCached(d, { log }, cache);
    expect(getObject).toHaveBeenCalledTimes(2);
  });

  it('ключ — id, ключ объекта и размер: другой размер или другой документ — другое чтение', async () => {
    const d = doc(READY_XML);
    await readExportItemsCached(d, { log });
    await readExportItemsCached({ ...d, sizeBytes: d.sizeBytes + 1 }, { log });
    expect(getObject).toHaveBeenCalledTimes(2);

    const other = doc(READY_XML);
    await readExportItemsCached(other, { log });
    expect(getObject).toHaveBeenCalledTimes(3);
  });

  it('документ не stored или без ключа/размера — мимо кэша, как раньше', async () => {
    const d = doc(READY_XML);
    expect((await readExportItemsCached({ ...d, status: 'failed' }, { log })).state).toBe(
      'storage_failed',
    );
    expect((await readExportItemsCached({ ...d, s3Key: null }, { log })).state).toBe(
      'storage_failed',
    );
    expect(await readExportItemsCached({ ...d, sizeBytes: null as never }, { log })).toMatchObject({
      state: 'too_large',
    });
    expect(exportItemsCache.size).toBe(0);
  });

  it('resetExportItemsCache сбрасывает общий кэш', async () => {
    const d = doc(READY_XML);
    await readExportItemsCached(d, { log });
    expect(exportItemsCache.size).toBe(1);
    resetExportItemsCache();
    expect(exportItemsCache.size).toBe(0);
    await readExportItemsCached(d, { log });
    expect(getObject).toHaveBeenCalledTimes(2);
  });
});
