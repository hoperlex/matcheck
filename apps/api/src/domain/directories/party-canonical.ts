// Единое название покупателя и грузополучателя документа по справочнику
// «Контрагенты заказчика» (customer_counterparties).
//
// Зачем. Модель читает название так, как его напечатал поставщик, а портал
// показывал именно прочитанное: за 30 дней до 24.11.2026 у 63 организаций
// справочника набралось 258 написаний (у СУ-10 — 28: «ООО "СУ-10"»,
// «СТРОИТЕЛЬНОЕ УПРАВЛЕНИЕ - 10», «Общество с ограниченной ответственностью
// "Строительное Управление - 10"»…). Прочитанное остаётся как есть
// (*_name_raw, *_inn_raw), а сопоставление — отдельной ссылкой на запись
// справочника, которую портал показывает вместо сырого текста.
//
// Правила (внешнее ревью 24.11.2026):
//   1. ИНН валиден и есть в справочнике, имя совпадает (ключ без формы
//      собственности и кавычек, алиас записи, аббревиатура «Строительное
//      Управление - 10» → «СУ10») → by_inn;
//   2. ИНН в справочнике, имя не совпадает ни одним способом → название НЕ
//      подменяется, name_inn_conflict (так видны и перепутанные стороны);
//   3. ИНН не прочитан, имя точно (ключ или алиас, без аббревиатур) совпадает
//      ровно с одной записью → by_name («ИНН не прочитан — сопоставлено по
//      названию»);
//   4. валидный ИНН вне справочника → своя организация, ничего не делаем;
//   5. невалидный ИНН, имя точно = одной записи, ИНН записи на одну правку →
//      только подсказка inn_suggestion, связь и название не меняются;
//   6. нечёткого сравнения имён нет: ложные пары «АДМСТРОЙ → СДМ-СТРОЙ».

import { normalizeInn } from '../sourceDocuments/resolve-contractor.js';
import { companyKey, editDistance } from './names.js';

export type DirectoryParty = {
  id: string;
  inn: string | null;
  name: string;
  aliases: readonly string[];
};

export type PartyCanonical =
  | { mode: 'by_inn'; counterpartyId: string }
  | { mode: 'by_name'; counterpartyId: string }
  | { mode: 'name_inn_conflict'; innOwnerId: string; innOwnerName?: string }
  | { mode: 'inn_suggestion'; suggestedId: string; suggestedInn: string; suggestedName?: string }
  | { mode: 'none' }
  | { mode: 'manual'; counterpartyId: string | null };

/**
 * Обрывки полной формы собственности, которые остаются после неточного чтения
 * («ООО «ОГРАНИЧЕННОЙ ОТВЕТСТВЕННОСТЬЮ «КРОНОС ГРУПП»»). В названиях
 * организаций эти слова сами по себе не встречаются.
 */
const FORM_LEFTOVERS = new Set(['ОБЩЕСТВО', 'ОГРАНИЧЕННОЙ', 'ОТВЕТСТВЕННОСТЬЮ']);

/** Слова названия без формы собственности; Й = И (модель путает их постоянно). */
function partyWords(name: string): string[] {
  const words = companyKey(name)
    .split(/[\s-]+/)
    .filter(Boolean);
  const hasLeftover = words.some((w) => FORM_LEFTOVERS.has(w));
  const kept = hasLeftover ? words.filter((w) => !FORM_LEFTOVERS.has(w) && w !== 'С') : words;
  return kept.map((w) => w.replace(/Й/g, 'И'));
}

/** Ключ сравнения без пробелов и дефисов: «СУ-10» и «СУ 10» — одно и то же. */
export function partyNameKey(name: string | null | undefined): string {
  if (!name) return '';
  return partyWords(name).join('');
}

/**
 * Варианты с сокращёнными ПЕРВЫМИ словами: «Строительная Компания Лоял» →
 * «СКЛОЯЛ», «Торговый Дом Сититрейд» → «ТДСИТИТРЕЙД», «Строительное Управление
 * - 10» → «СУ10». Сокращаются только слова из букв, минимум два; хвост остаётся
 * как есть. Для «АЛЬЯНС» вариантов нет.
 */
export function partyAbbreviations(name: string | null | undefined): string[] {
  if (!name) return [];
  const words = partyWords(name);
  const out: string[] = [];
  for (let k = 2; k <= words.length; k++) {
    const head = words.slice(0, k);
    if (!head.every((w) => /^\p{L}+$/u.test(w))) break;
    out.push(head.map((w) => w[0]!).join('') + words.slice(k).join(''));
  }
  return out;
}

/** Допустимая опечатка в имени при подтверждённом ИНН: 1 знак до 8 букв, 2 — длиннее. */
function typoBudget(key: string): number {
  if (key.length < 6) return 0;
  return key.length < 8 ? 1 : 2;
}

/**
 * Одно название входит в другое: «ЭСТ» в «СКЭСТ», «СК» (Строительная Компания)
 * в начале «СКЭСТ», «ФОРТЭКС» в «ФОРТЭКСФОРТЭКС» («ФОРТЭКС (ООО «ФОРТЭКС»)»),
 * «МТСТРОИГРУПП» в «ООТМТСТРОИГРУПП». Двухбуквенное — только в начале.
 */
function contains(a: string, b: string): boolean {
  if (b.length >= 3) return a.includes(b);
  return b.length === 2 && a.startsWith(b);
}

export type DirectoryIndex = {
  byInn: Map<string, DirectoryParty>;
  /** Точный ключ имени или алиаса → записи (несколько — неоднозначно). */
  byNameKey: Map<string, DirectoryParty[]>;
};

export function buildDirectoryIndex(parties: readonly DirectoryParty[]): DirectoryIndex {
  const byInn = new Map<string, DirectoryParty>();
  const byNameKey = new Map<string, DirectoryParty[]>();
  for (const p of parties) {
    const inn = normalizeInn(p.inn);
    if (inn && !byInn.has(inn)) byInn.set(inn, p);
    const keys = new Set([p.name, ...p.aliases].map(partyNameKey).filter(Boolean));
    for (const k of keys) {
      const list = byNameKey.get(k) ?? [];
      if (!list.includes(p)) list.push(p);
      byNameKey.set(k, list);
    }
  }
  return { byInn, byNameKey };
}

/**
 * Имя совпадает с записью, ИНН которой уже подтвердил организацию: точный ключ,
 * сокращение первых слов с любой стороны или опечатка в пределах typoBudget.
 * Нечёткость допустима ТОЛЬКО здесь — когда организацию определил ИНН, а имя
 * лишь подтверждает, что ИНН стоит у своей стороны документа.
 */
function nameConfirmsInn(raw: string, party: DirectoryParty): boolean {
  const key = partyNameKey(raw);
  if (!key) return false;
  const rawVariants = new Set([key, ...partyAbbreviations(raw)]);
  for (const candidate of [party.name, ...party.aliases]) {
    const ck = partyNameKey(candidate);
    if (!ck) continue;
    const candVariants = new Set([ck, ...partyAbbreviations(candidate)]);
    for (const v of rawVariants) {
      if (candVariants.has(v)) return true;
      for (const c of candVariants) if (contains(c, v) || contains(v, c)) return true;
    }
    if (editDistance(key, ck) <= typoBudget(ck)) return true;
  }
  return false;
}

export function canonicalParty(
  raw: { name: string | null; inn: string | null },
  index: DirectoryIndex,
): PartyCanonical {
  const name = raw.name?.trim() || null;
  const innRaw = raw.inn?.trim() || null;
  const inn = normalizeInn(innRaw);

  if (inn) {
    const owner = index.byInn.get(inn);
    // 4. Валидный ИНН вне справочника — своя организация.
    if (!owner) return { mode: 'none' };
    // 1. ИНН и имя согласны.
    if (!name || nameConfirmsInn(name, owner)) return { mode: 'by_inn', counterpartyId: owner.id };
    // 2. ИНН наш, имя чужое — не подменяем.
    return { mode: 'name_inn_conflict', innOwnerId: owner.id, innOwnerName: owner.name };
  }

  if (!name) return { mode: 'none' };
  const sameName = index.byNameKey.get(partyNameKey(name)) ?? [];
  if (sameName.length !== 1) return { mode: 'none' };
  const party = sameName[0]!;

  // 3. ИНН не прочитан вовсе.
  if (!innRaw) return { mode: 'by_name', counterpartyId: party.id };

  // 5. ИНН прочитан, но невалиден: подсказка, если ИНН записи на одну правку.
  const digits = innRaw.replace(/\D/g, '');
  const partyInn = normalizeInn(party.inn);
  if (partyInn && digits && editDistance(digits, partyInn) === 1) {
    return {
      mode: 'inn_suggestion',
      suggestedId: party.id,
      suggestedInn: partyInn,
      suggestedName: party.name,
    };
  }
  return { mode: 'none' };
}

/** Ссылка на запись справочника, которую портал показывает вместо прочитанного. */
export function canonicalCounterpartyId(c: PartyCanonical): string | null {
  if (c.mode === 'by_inn' || c.mode === 'by_name') return c.counterpartyId;
  if (c.mode === 'manual') return c.counterpartyId;
  return null;
}
