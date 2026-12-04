/**
 * Список документов из веба Диадока (кнопка «Выгрузить список» → CSV) — для
 * описи по списку вместо описи за период.
 *
 * Документ определяет только колонка «Ссылка»:
 * `https://diadoc.kontur.ru/<ящик>/Document/Show?letterId=<MessageId>&documentId=<EntityId>`.
 * Остальные колонки (название, ИНН, заголовок) — справочные: их показывает опись,
 * но на выбор документа они не влияют. Файл часто проходит через Excel: тот
 * сохраняет в cp1251 и портит длинные ИНН («7,45E+11») — такой ИНН не используется.
 *
 * Строка без валидной ссылки или ссылки на разные ящики — отказ целиком: список
 * должен быть выгружен полностью, иначе архив молча окажется неполным.
 */
import { createHash } from 'node:crypto';

export type ListEntry = {
  /** Номер строки в файле (заголовок — строка 1). */
  csvLine: number;
  boxGuid: string;
  messageId: string;
  entityId: string;
  /** «Имя файла» из веба — на деле заголовок вида «Письмо №… от …». */
  title: string | null;
  inn: string | null;
  orgName: string | null;
  number: string | null;
  date: string | null;
  /** Колонка «Удален», если не пустая. */
  deletedMark: string | null;
};

export type ParsedList = {
  source: string;
  boxGuid: string;
  entries: ListEntry[];
  /** Сколько разных писем (сообщений). */
  letters: number;
  notes: string[];
  sha256: string;
};

export class ListCsvInvalid extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ListCsvInvalid';
  }
}

const GUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/** GUID ящика без дефисов и без `@diadoc.ru` — так совпадают вид из ссылки и вид из API. */
export function boxGuidKey(boxId: string): string {
  return (boxId.split('@')[0] ?? '').replace(/-/g, '').toLowerCase();
}

/** UTF-8 (в том числе с BOM), иначе cp1251 — в нём сохраняет Excel. */
export function decodeCsv(buf: Buffer): string {
  const body = buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? buf.subarray(3) : buf;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return new TextDecoder('windows-1251').decode(body);
  }
}

/**
 * CSV с кавычками: `""` внутри кавычек — кавычка, разделитель и перевод строки
 * внутри кавычек — часть поля. У записи — номер строки файла, где она началась.
 */
export function parseCsvRecords(text: string, delimiter = ';'): { line: number; fields: string[] }[] {
  const out: { line: number; fields: string[] }[] = [];
  let fields: string[] = [];
  let field = '';
  let inQuotes = false;
  let atFieldStart = true;
  let line = 1;
  let recordLine = 1;
  const endRecord = () => {
    fields.push(field);
    if (!(fields.length === 1 && fields[0] === '')) out.push({ line: recordLine, fields });
    fields = [];
    field = '';
    atFieldStart = true;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else {
        if (ch === '\n') line++;
        field += ch;
      }
      continue;
    }
    if (ch === '"' && atFieldStart) {
      inQuotes = true;
      atFieldStart = false;
    } else if (ch === delimiter) {
      fields.push(field);
      field = '';
      atFieldStart = true;
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      endRecord();
      line++;
      recordLine = line;
    } else {
      field += ch;
      atFieldStart = false;
    }
  }
  if (field !== '' || fields.length > 0) endRecord();
  return out;
}

/** Ссылка на документ в вебе Диадока → ящик, письмо, документ. */
export function parseDiadocLink(raw: string): { boxGuid: string; messageId: string; entityId: string } | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (!/(^|\.)diadoc\.kontur\.ru$/i.test(url.hostname)) return null;
  const box = /^\/([^/]+)\//.exec(url.pathname)?.[1];
  const messageId = url.searchParams.get('letterId')?.trim();
  const entityId = url.searchParams.get('documentId')?.trim();
  if (!box || !GUID.test(box) || !messageId || !GUID.test(messageId) || !entityId || !GUID.test(entityId)) return null;
  return { boxGuid: box, messageId, entityId };
}

const normHeader = (h: string) => h.trim().toLowerCase().replace(/ё/g, 'е');
const orNull = (v: string | undefined) => (v?.trim() ? v.trim() : null);

export function parseDiadocListCsv(buf: Buffer, source: string): ParsedList {
  const records = parseCsvRecords(decodeCsv(buf));
  if (records.length < 2) throw new ListCsvInvalid(`${source}: нет строк с документами`);
  const header = records[0]!.fields.map(normHeader);
  const col = (name: string) => header.indexOf(name);
  const link = col('ссылка');
  if (link < 0) throw new ListCsvInvalid(`${source}: нет колонки «Ссылка» — это не выгрузка списка из веба Диадока`);
  const cInn = col('инн');
  const cOrg = col('название организации');
  const cTitle = col('имя файла');
  const cNumber = col('номер документа');
  const cDate = col('дата документа');
  const cDeleted = col('удален');
  const at = (fields: string[], i: number) => (i >= 0 ? orNull(fields[i]) : null);

  const problems: string[] = [];
  const notes: string[] = [];
  const entries: ListEntry[] = [];
  const seen = new Map<string, number>();
  for (const { line, fields } of records.slice(1)) {
    const parsed = parseDiadocLink(fields[link] ?? '');
    if (!parsed) {
      problems.push(`строка ${line}: нет ссылки на документ Диадока`);
      continue;
    }
    const key = `${parsed.messageId}/${parsed.entityId}`.toLowerCase();
    const first = seen.get(key);
    if (first !== undefined) {
      notes.push(`строка ${line} повторяет строку ${first} — документ берётся один раз`);
      continue;
    }
    seen.set(key, line);
    const rawInn = at(fields, cInn);
    const inn = rawInn && /^(\d{10}|\d{12})$/.test(rawInn) ? rawInn : null;
    if (rawInn && !inn) notes.push(`строка ${line}: ИНН «${rawInn}» испорчен (видимо, Excel) — не используется`);
    entries.push({
      csvLine: line,
      ...parsed,
      title: at(fields, cTitle),
      inn,
      orgName: at(fields, cOrg),
      number: at(fields, cNumber),
      date: at(fields, cDate),
      deletedMark: at(fields, cDeleted),
    });
  }
  const boxes = [...new Set(entries.map((e) => boxGuidKey(e.boxGuid)))];
  if (boxes.length > 1) problems.push(`ссылки ведут в разные ящики: ${boxes.join(', ')}`);
  if (problems.length > 0) {
    const shown = problems.slice(0, 10).join('; ');
    throw new ListCsvInvalid(`${source}: ${shown}${problems.length > 10 ? `; … и ещё ${problems.length - 10}` : ''}`);
  }
  return {
    source,
    boxGuid: entries[0]!.boxGuid,
    entries,
    letters: new Set(entries.map((e) => e.messageId.toLowerCase())).size,
    notes,
    sha256: createHash('sha256').update(buf).digest('hex'),
  };
}
