/**
 * Материалы объекта за период — один лист xlsx: суммы по группам материалов и
 * месяцам, внутри группы — крупнейшие позиции (сворачиваются структурой Excel),
 * под таблицей — короткие примечания о точности. Только чтение; можно
 * запускать под read-only ролью.
 *
 * Как считается (решения владельца 03.12.2026, отчёт по ЖК ИНДЖОЙ):
 *  - период — по дате прибытия приёмки (МСК), [--from, --to); приёмки,
 *    помеченные на удаление, не берутся;
 *  - сумма — стоимость строки с налогом, НАПЕЧАТАННАЯ в документе
 *    (source_document_items.sum). «Кол-во × цена» не берётся: количество
 *    бывает прочитано ×1000. Без НДС — sum − vat_sum строки, иначе по ставке,
 *    иначе по доле НДС в итоге документа;
 *  - повторы учитываются один раз: документ того же поставщика с тем же
 *    номером и суммой (загружен в две приёмки или дважды в одну) и одинаковые
 *    строки (тот же напечатанный № позиции, название и сумма) внутри документа;
 *  - строки распознаны не все (напечатанные номера позиций идут с пропусками),
 *    а итог документа сходится со своим НДС — недостающая сумма добавляется по
 *    итогу документа отдельной позицией. Только для документа, который не
 *    разбит на части (у частей свои «итоги»);
 *  - в итог не входят строки без суммы в документе (накладные и УПД без цен) и
 *    приёмки без строк (есть только фото документа) — они в примечаниях;
 *  - группы материалов — по ключевым словам в наименовании (GROUPS), первое
 *    совпадение; справочника групп в базе нет.
 *
 * Запуск (с adm1 под read-only ролью; URL в чат не печатать):
 *   set -a; . infra/secrets/mcp-db.env; set +a
 *   DATABASE_URL=$MATCHECK_DB_RO_URL DATABASE_POOL_MAX=2 \
 *   NODE_EXTRA_CA_CERTS=/root/projects/matcheck/infra/secrets/yandex-ca/root.crt \
 *     pnpm --filter @matcheck/api exec tsx scripts/site-materials-report.ts \
 *     --site-code ИНДЖ --from 2026-10-01 --to 2026-12-01 --out <файл.xlsx> [--show-other]
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { sql as drSql } from 'drizzle-orm';
import { db, sql } from '../src/db/client.js';

function argValue(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1]! : null;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// ── Группы материалов ─────────────────────────────────────────────────────
// Первое совпадение по наименованию в нижнем регистре. Порядок важен:
// «клапан оконный» — окна, а не вентиляция; «блок бетонный» — кладка, а не
// бетон; «брусчатка» — благоустройство, а не пиломатериалы. В JS \b не видит
// кириллицу, поэтому границы слова — через (?<![а-яё]) и (?![а-яё]).
const W0 = '(?<![а-яёa-z])';
const W1 = '(?![а-яёa-z])';
const re = (s: string) => new RegExp(s.replaceAll('‹', W0).replaceAll('›', W1), 'i');

const GROUPS: Array<[string, RegExp]> = [
  [
    'Доставка и услуги',
    re(
      '^(авто)?(доставка|транспортн|услуг|разгрузк|погрузк|перевозк|аренд|работ[аы]›|монтаж›|груза?›)|автоуслуг|‹доставк[аи]›$|^(тара|поддон|паллет)',
    ),
  ],
  // Уточнения до общих правил: латунный клапан и пожарный кран — вода, а не
  // вентиляция; водоотводный лоток — канализация, а не кабельный; K-FLEX —
  // изоляция, а не труба.
  [
    'Отопление, водоснабжение, канализация',
    re('латун|‹кпу›|пожарный кран|водоотвод|inoxguard|‹трап›'),
  ],
  ['Изоляция, кровля, гидроизоляция', re('k-flex|энергофлекс|‹трубк[аи]? .*изол')],
  [
    'Окна, витражи, стеклопакеты',
    re(
      'стеклопакет|витраж|larta|оконн|‹окн[оа]›|‹окон›|подоконник|штапик|створк|импост|‹рам[аы]›|козыр|‹отлив|стекл|alutech|татпроф|schuco|‹вн[фп]-|‹рама|chubl|spectra|climaguard|‹sm\\d|‹см\\d|‹псул|робибанд|‹откос|термомост',
    ),
  ],
  [
    'Двери и люки',
    re(
      'двер|‹люк|ворота|фрамуг|доводчик|‹дпм|‹дмп|‹eis? ?\\d+.*(‹(л|пр)›|мдф|муар)|‹ei ?\\d+.*‹(л|пр)›$',
    ),
  ],
  [
    'Слаботочка и безопасность',
    re(
      'видео|камер|скуд|sonar|громкоговор|оповещ|домофон|контроллер|считыват|извещат|сигнализ|рубеж|болид|‹акб›|аккумулятор|коммутатор|роутер|маршрутиз|патч-?корд|витая пара|‹u/?utp|‹f/?utp|оптическ|сервер|монитор|датчик|блок питания|‹ибп›|‹rj-?45|кроссов|телекоммуникац|19"|ip-?|‹sip|рубек|переговорн|концентратор|модуль управления|ретранслятор|рабочая станция|‹шкаф|фальш-панел|полка выдвижн|цоколь для|шнур питания|‹апу|‹пузп|лифтов',
    ),
  ],
  [
    'Вентиляция и кондиционирование',
    re(
      'воздуховод|вентил(?!ь)|клапан|диффузор|решетк|решётк|анемостат|дроссел|оцин|шумоглуш|кондицион|фанкойл|фреон|воздухораспредел|приточн|вытяжн|‹вкр|‹вкп|systemair|завес|‹кэв|‹зонт|‹ниппел|‹врезк|‹утка›|‹отвод.*‹ф\\d|‹ф\\d+.*‹l=',
    ),
  ],
  [
    'Электрика',
    re(
      'кабел|провод|‹щит|‹щр|‹що|автомат|выключател|розетк|светильник|‹ламп|прожектор|‹узо›|дифавтомат|клемм|гофр|‹лоток|наконечник|ввгнг|ппгнг|‹апв|контактор|трансформатор|электр(?!од)|‹iek›|‹ekf›|schneider|legrand|‹dkc›|‹кабель-канал|лот(ок|к)|‹sth-|‹cte›|‹sts-|‹зажим|\\d+ ?w›|‹spot›|‹led›|‹трек',
    ),
  ],
  [
    'Отопление, водоснабжение, канализация',
    re(
      'радиатор|конвектор|‹кот[её]л|насос|‹труб|фитинг|‹отвод|тройник|муфт|‹кран|вентиль|задвижк|затвор|фильтр|манометр|термометр|гильз|коллектор|канализац|сифон|унитаз|раковин|смесител|бочонок|заглушк|‹сгон|переходник|фланец|компенсатор|теплообмен|бойлер|водонагрев|aquaviva|valtec|rehau|solidez|‹колено|‹ду ?\\d|‹dn ?\\d|‹pn ?\\d|‹pv ?\\d|‹d ?\\d+х|‹ппр›|‹нпвх|сантех|‹prado|‹ванн|инсталляц|‹vitra',
    ),
  ],
  [
    'Изоляция, кровля, гидроизоляция',
    re(
      'минерал|минват|утеплит|теплоизол|изоляц|цилиндр|мембран|гидроизол|пароизол|рубероид|техно(николь|лайт|вент|плат|флор|руф|эласт|бло)|роквул|поликарбонат|деформационн|аквастоп|rockwool|пенопласт|пеноплэкс|‹xps›|кровл|мастик|праймер|битум|геотекстил|planter|‹эпп|‹ткп|‹хпп|изовер|isover|‹пир›|‹pir›|k-flex|‹bos-',
    ),
  ],
  [
    'Фасад и облицовка',
    re('gradas|облицов|кассет|фасад|керамогранит|подсистем|сайдинг|композит|‹hpl›'),
  ],
  ['Благоустройство', re('тротуарн|бордюр|брусчат|газон|‹урна|скамь|поребрик|‹плитка .*бетон')],
  [
    'Кладка и перегородки',
    re(
      '‹блок|газобетон|кирпич|‹пгп›|‹гкл|гипсокартон|‹гвл|перегород|‹скц|пазогреб|гипсолит|пеноблок|‹кладочн',
    ),
  ],
  [
    'Бетон, растворы, сухие смеси',
    re(
      'бетон|раствор|штукатур|шпакл|шпатл(?!ь)|‹смесь|ровнител|наливн|‹клей|цемент|‹песок|‹щебень|керамзит|‹гипс|perfekta|knauf|кнауф|ceresit|церезит|пескобетон|‹стяжк|‹м\\d{3}›|основит|волма|старатели|юнис',
    ),
  ],
  [
    'Металл и металлопрокат',
    re(
      '‹лист|рулон|арматур|‹уголок|швеллер|двутавр|‹балк|профильн|‹полоса|‹сталь|металлопрокат|катанка|сетк|проволок|‹закладн|‹а500|‹а240|‹а-iii|‹ст3|оцинк|‹кронштейн|‹профиль|‹направляющ|‹стойк|‹шина›|профлист|траверс',
    ),
  ],
  [
    'Пиломатериалы',
    re('‹брус|‹доска|фанер|‹osb|‹осп|‹осб|‹дсп|пиломатер|вагонк|‹рейка|‹лаг[аи]›|‹брусок'),
  ],
  [
    'Крепёж',
    re(
      'саморез|анкер|‹болт|‹гайк|‹шайб|дюбель|шпильк|‹винт|заклеп|гвозд|хомут|‹скоб|крепеж|крепёж|креплен|монтажн.*пластин|‹din ?\\d|‹м\\d+х\\d+|‹m\\d+x\\d+|‹опора|‹подставка|‹стульчик|‹фиксатор',
    ),
  ],
  [
    'Отделка, краски, герметики',
    re(
      'краск|эмаль|грунтовк|‹грунт|‹лак›|‹обои|ламинат|линолеум|плинтус|потол|армстронг|герметик|‹пена|силикон|затирк|‹плитк|‹керамическ|‹сти[зж]|‹антисептик|‹пропитк|‹олиф',
    ),
  ],
  [
    'Оборудование, инвентарь, СИЗ',
    re(
      'лебедк|‹вышк|бытовк|‹тент›|‹канат|ботинк|‹сапог|спецобув|перчатк|‹каск|респиратор|‹очки|спецодеж|‹костюм|‹сиз›|страховочн|‹леса›|люльк|генератор|тепловая пушк|‹пушка|миксер|‹дрель|‹шуруповерт|перфоратор|‹ушм›|болгарк|‹makita|‹макита|‹bosch|‹триггер|куртк|‹жилет|дождевик|‹строп|нивелир',
    ),
  ],
  [
    'Офис, мебель, хозтовары',
    re(
      'мебел|‹стол›|‹стол |тумб|кресл|стеллаж|‹папк|‹кофе|‹чай›|вода питьев|бумаг[аи] |канцеляр|‹комус',
    ),
  ],
  [
    'Инструмент и расходники',
    re(
      '‹круг|‹диск|‹валик|‹кист|‹бит[аы]?›|сверл|‹бур›|‹буры|коронк|пистолет|перчатк|скотч|‹лента|ветош|мешк|пленк|плёнк|‹нож|лезви|кельм|‹уровень|рулетк|отвертк|отвёртк|‹ключ|молоток|салфетк|изолент|стрейч|‹пакет|щетк|щётк|‹ведр|респиратор|‹очки|‹каск|страховочн|‹сиз›|‹костюм|спецодеж|‹адаптер|‹насадк|‹полотно|‹шлиф|‹абразив|‹черепашк|‹dexx|‹yato|‹makita|‹bosch|‹зубил|‹стремянк|‹лестниц|‹тачк|‹лопат|‹карандаш|‹маркер|‹батарейк|‹удлинит|пропан|ксилол|бишофит|реагент|растворител',
    ),
  ],
];
const OTHER_GROUP = 'Прочее';
// Группа может стоять в GROUPS дважды (уточнение до общих правил) — в своде она одна:
// строки сводятся по имени группы, порядок групп — по сумме.

function groupOf(name: string): string {
  const s = name.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
  for (const [g, rx] of GROUPS) if (rx.test(s)) return g;
  return OTHER_GROUP;
}

// ── Мелочи ────────────────────────────────────────────────────────────────
const KIND_LABELS: Record<string, string> = {
  upd: 'УПД',
  transport_waybill: 'накладная',
  os2_transfer: 'накладная ОС-2',
  request: 'заявка',
};
const MONTHS_RU = [
  'Январь',
  'Февраль',
  'Март',
  'Апрель',
  'Май',
  'Июнь',
  'Июль',
  'Август',
  'Сентябрь',
  'Октябрь',
  'Ноябрь',
  'Декабрь',
];
const monthName = (ym: string) => MONTHS_RU[Number(ym.slice(5, 7)) - 1]!;

// Русские буквы, которые распознавание путает с латинскими.
const HOMOGLYPHS: Record<string, string> = {
  А: 'A',
  В: 'B',
  Е: 'E',
  К: 'K',
  М: 'M',
  Н: 'H',
  О: 'O',
  Р: 'P',
  С: 'C',
  Т: 'T',
  У: 'Y',
  Х: 'X',
};

/** Номер документа для сравнения: «A-23», «А-23» и «А- 23» — один номер. */
function docNumberKey(raw: string | null): string {
  return (raw ?? '')
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/[АВЕКМНОРСТУХ]/g, (ch) => HOMOGLYPHS[ch] ?? ch);
}
const NO_NUMBER = new Set(['', 'Б/H', 'БH', '-', '—', 'БEЗHOMEPA']);

/** Поставщик для сравнения: без формы собственности, кавычек и регистра. */
function supplierKey(raw: string | null): string {
  return (raw ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/общество с ограниченной ответственностью|акционерное общество/g, ' ')
    .replace(/["«»'“”„]/g, ' ')
    .replace(/(^|\s)(ооо|оао|зао|пао|ао|ип|тд)(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Поставщик для показа: «ООО "ГРАДАС"» → «ГРАДАС». */
function supplierShort(raw: string): string {
  const s = raw
    .replace(/общество с ограниченной ответственностью|акционерное общество/gi, ' ')
    .replace(/["«»“”„]/g, '')
    .replace(/(^|\s)(ООО|ОАО|ЗАО|ПАО|АО|ИП|ТД)(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s || raw.trim();
}

// Короткие слова внутри вида материала («лист в плёнке») в счёт слов не идут.
const SHORT_WORDS = new Set([
  'в',
  'во',
  'с',
  'со',
  'под',
  'для',
  'из',
  'на',
  'по',
  'и',
  'к',
  'от',
  'без',
]);

/**
 * Вид материала — начало названия до размеров и артикулов (до трёх значимых
 * слов): «Кабель силовой ППГнг(А)-HF 5х4ок…» и «… 3х2,5ок…» → «Кабель силовой
 * ППГнг(А)-HF»; «Изделие облицовочное Gradas/КФ/…» → «Изделие облицовочное Gradas».
 */
function materialKind(name: string): string {
  const clean = name
    .replace(/["«»“”„]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const words: string[] = [];
  let counted = 0;
  for (const raw of clean.split(/[\s/]+/)) {
    if (!raw || /\d/.test(raw) || /^[([]/.test(raw)) break;
    const w = raw.replace(/[,;:.]+$/, '');
    if (w) {
      words.push(w);
      if (!SHORT_WORDS.has(w.toLowerCase())) counted += 1;
    }
    if (/[,;:]$/.test(raw) || counted >= 3) break;
  }
  // В конце не оставляем предлог и сокращение («фр.», «д.»).
  while (
    words.length > 1 &&
    (SHORT_WORDS.has(words.at(-1)!.toLowerCase()) || words.at(-1)!.length <= 2)
  )
    words.pop();
  // Одно латинское слово — обычно марка («Sonar»), а не вид: берём больше слов.
  if (words.length === 1 && /^[a-z-]+$/i.test(words[0]!))
    return clean.split(' ').slice(0, 5).join(' ');
  const kind = words.join(' ');
  return kind.length >= 4 ? kind : clean.split(' ').slice(0, 6).join(' ');
}

/** Первое слово набрано капсом («ГИДРОИЗОЛЯЦИЯ …»). */
const capsFirstWord = (s: string) => {
  const w = s.split(' ')[0] ?? '';
  return w.length >= 3 && w === w.toUpperCase() && /[А-ЯЁA-Z]/.test(w);
};

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

const normName = (s: string) => s.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();

function toNum(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v.replace(/\s/g, '').replace(',', '.'));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(1, Math.abs(b) * 0.005);
const sumOf = <T>(xs: T[], f: (x: T) => number | null | undefined) =>
  round2(xs.reduce((s, x) => s + (f(x) ?? 0), 0));

/** 1234567.8 → «1,23 млн ₽»; меньше миллиона — «845 тыс. ₽». */
function mln(n: number): string {
  const a = Math.abs(n);
  if (a >= 1e6) return `${(n / 1e6).toFixed(2).replace('.', ',')} млн ₽`;
  return `${Math.round(n / 1000).toLocaleString('ru-RU')} тыс. ₽`;
}
const intRu = (n: number) => n.toLocaleString('ru-RU');
/** Склонение по числу: 1 приёмка, 2 приёмки, 5 приёмок. */
function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

/** '2026-08-05' → '05.08.2026'. */
function isoToRu(iso: string | null): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? '');
  return m ? `${m[3]}.${m[2]}.${m[1]}` : '';
}

/** Месяцы периода [from, to): ['2026-10', '2026-11']. */
function monthsBetween(fromIso: string, toIso: string): string[] {
  const out: string[] = [];
  let y = Number(fromIso.slice(0, 4));
  let m = Number(fromIso.slice(5, 7));
  for (;;) {
    const ym = `${y}-${String(m).padStart(2, '0')}`;
    if (`${ym}-01` >= toIso) break;
    out.push(ym);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

/** НДС итога документа сходится с одной из ставок (0 % не проверяется — сверять нечем). */
function totalVatConsistent(total: number, vat: number | null): boolean {
  if (vat == null || vat <= 0 || total <= 0) return false;
  return [22, 20, 10, 7, 5].some((r) => near(vat, (total * r) / (100 + r)));
}

// ── Строки из базы ────────────────────────────────────────────────────────
type DeliveryRow = {
  id: string;
  display_id: number;
  arrived_iso: string;
  supplier_name: string | null;
};

type ItemRow = {
  delivery_id: string;
  line_no: number;
  name_raw: string;
  di_vat_rate: string | null;
  qty: string | null;
  price: string | null;
  sdi_sum: string | null;
  sdi_vat_sum: string | null;
  sdi_vat_rate: string | null;
  row_no: number | null;
  doc_id: string | null;
  doc_kind: string | null;
  doc_number: string | null;
  doc_date: string | null;
  doc_total: string | null;
  doc_vat: string | null;
  doc_supplier: string | null;
};

type DocStat = {
  id: string;
  n: number;
  n_rowno: number;
  distinct_rows: number;
  max_row: number | null;
  rows_sum: string | null;
};

type PhotoRecRow = {
  delivery_id: string;
  doc_number: string | null;
  doc_date: string | null;
  total_sum: string | null;
  confidence: string | null;
  items: unknown;
  created_at: string;
};

/** Строка в итоге. */
type Line = {
  key: string; // порядок: приёмка, строка
  deliveryId: string;
  displayId: number;
  month: string;
  docId: string | null;
  docLabel: string;
  logicalKey: string | null; // поставщик + номер
  rowNo: number | null;
  supplier: string;
  group: string;
  name: string;
  incl: number;
  exVat: number | null;
  calcOff: boolean; // кол-во × цена расходится с суммой документа
};

async function main(): Promise<number> {
  const siteCode = argValue('--site-code');
  const from = argValue('--from');
  const to = argValue('--to');
  const out = argValue('--out');
  if (!siteCode || !from || !to || !out) {
    console.error(
      'нужны --site-code <код> --from <YYYY-MM-DD> --to <YYYY-MM-DD, не включая> --out <файл.xlsx>',
    );
    return 3;
  }
  if (!ISO_DATE_RE.test(from) || !ISO_DATE_RE.test(to) || from >= to) {
    console.error('--from и --to — даты YYYY-MM-DD, --from < --to');
    return 3;
  }
  const months = monthsBetween(from, to);

  try {
    const sites = (await db.execute(drSql`
      select id, name, code from sites where code = ${siteCode}`)) as unknown as Array<{
      id: string;
      name: string;
      code: string;
    }>;
    if (sites.length !== 1) {
      console.error(`объект с кодом «${siteCode}» не найден (или их несколько: ${sites.length})`);
      return 3;
    }
    const site = sites[0]!;

    const deliveries = (await db.execute(drSql`
      select d.id,
             -- bigint драйвер отдаёт строкой; номеру приёмки int хватает с запасом.
             d.display_id::int as display_id,
             to_char(d.arrived_at at time zone 'Europe/Moscow', 'YYYY-MM-DD') as arrived_iso,
             cp.name as supplier_name
        from deliveries d
        left join counterparties cp on cp.id = d.supplier_id
       where d.site_id = ${site.id}
         and d.pending_deletion_at is null
         and d.arrived_at >= (${from}::timestamp at time zone 'Europe/Moscow')
         and d.arrived_at < (${to}::timestamp at time zone 'Europe/Moscow')
       order by d.arrived_at, d.display_id`)) as unknown as DeliveryRow[];
    const ids = deliveries.map((d) => d.id);
    const deliveryById = new Map(deliveries.map((d) => [d.id, d]));
    const orderOf = new Map(deliveries.map((d, i) => [d.id, i]));

    const items: ItemRow[] = ids.length
      ? ((await db.execute(drSql`
          select di.delivery_id, di.line_no, di.name_raw, di.vat_rate::text as di_vat_rate,
                 coalesce(di.qty_actual, di.qty_planned)::text as qty, di.price::text as price,
                 sdi.sum::text as sdi_sum, sdi.vat_sum::text as sdi_vat_sum,
                 sdi.vat_rate::text as sdi_vat_rate, sdi.row_no,
                 sd.id as doc_id, sd.kind::text as doc_kind, sd.doc_number,
                 to_char(sd.doc_date at time zone 'Europe/Moscow', 'DD.MM.YYYY') as doc_date,
                 sd.total_sum::text as doc_total, sd.vat_sum::text as doc_vat,
                 coalesce(s.name, cp.name) as doc_supplier
            from delivery_items di
            left join source_document_items sdi on sdi.id = di.source_document_item_id
            left join source_documents sd on sd.id = di.source_document_id
            left join suppliers s on s.id = sd.supplier_directory_id
            left join counterparties cp on cp.id = sd.supplier_id
           where di.delivery_id in ${ids}
             and di.item_kind = 'material'
           order by di.delivery_id, di.line_no`)) as unknown as ItemRow[])
      : [];

    // Полнота документа — по ВСЕМ его строкам, а не только оставшимся в приёмке.
    const docIds = [...new Set(items.map((it) => it.doc_id).filter((x): x is string => !!x))];
    const docStats: DocStat[] = docIds.length
      ? ((await db.execute(drSql`
          select i.source_document_id as id, count(*)::int as n, count(i.row_no)::int as n_rowno,
                 count(distinct i.row_no)::int as distinct_rows, max(i.row_no) as max_row,
                 (sum(i.sum) filter (where i.sum > 0))::text as rows_sum
            from source_document_items i
           where i.source_document_id in ${docIds}
           group by i.source_document_id`)) as unknown as DocStat[])
      : [];
    const docStatById = new Map(docStats.map((s) => [s.id, s]));

    const withItems = new Set(items.map((it) => it.delivery_id));
    const photoOnly = deliveries.filter((d) => !withItems.has(d.id));
    const photoIds = photoOnly.map((d) => d.id);
    const photoRecs: PhotoRecRow[] = photoIds.length
      ? ((await db.execute(drSql`
          select p.delivery_id, r.doc_number, r.doc_date::text as doc_date,
                 r.total_sum::text as total_sum, r.confidence::text as confidence,
                 r.items, r.created_at::text as created_at
            from delivery_photos p
            join photo_recognized_items r on r.delivery_photo_id = p.id
           where p.delivery_id in ${photoIds}
             and r.error_message is null
           order by r.created_at`)) as unknown as PhotoRecRow[])
      : [];

    // ── 1. Строки: в итог (есть сумма в документе) или без суммы ──────────
    const lines: Line[] = [];
    const noSum: Array<{ deliveryId: string; supplier: string; group: string }> = [];
    const docTotal = new Map<string, { total: number | null; vat: number | null }>();
    for (const it of items) {
      const d = deliveryById.get(it.delivery_id)!;
      const name = it.name_raw.replace(/\s+/g, ' ').trim();
      const supplier = (it.doc_supplier ?? d.supplier_name ?? '').trim();
      const docSum = toNum(it.sdi_sum);
      if (it.doc_id) {
        docTotal.set(it.doc_id, { total: toNum(it.doc_total), vat: toNum(it.doc_vat) });
      }
      if (docSum == null || docSum <= 0) {
        noSum.push({ deliveryId: d.id, supplier, group: groupOf(name) });
        continue;
      }
      const rate = toNum(it.sdi_vat_rate) ?? toNum(it.di_vat_rate);
      const vs = toNum(it.sdi_vat_sum);
      let exVat: number | null = null;
      if (vs != null) exVat = docSum - vs;
      else if (rate != null) exVat = docSum / (1 + rate / 100);
      // «Кол-во × цена» в отчёт не идёт — только считаем строки, где количество
      // прочитано с ошибкой (цена бывает и без НДС, и с НДС — годится любое совпадение).
      const qty = toNum(it.qty);
      const price = toNum(it.price);
      let calcOff = false;
      if (qty != null && price != null && price > 0) {
        const raw = qty * price;
        const withVat = raw * (rate != null ? 1 + rate / 100 : 1);
        const tol = Math.max(1, docSum * 0.01);
        calcOff = Math.abs(withVat - docSum) > tol && Math.abs(raw - docSum) > tol;
      }
      const num = it.doc_number?.trim() ?? '';
      lines.push({
        key: `${String(orderOf.get(d.id)).padStart(6, '0')}:${String(it.line_no).padStart(5, '0')}`,
        deliveryId: d.id,
        displayId: d.display_id,
        month: d.arrived_iso.slice(0, 7),
        docId: it.doc_id,
        docLabel: `${KIND_LABELS[it.doc_kind ?? ''] ?? 'документ'} № ${num || 'б/н'}`,
        logicalKey:
          it.doc_id && !NO_NUMBER.has(docNumberKey(num)) && supplierKey(supplier)
            ? `${supplierKey(supplier)}|${docNumberKey(num)}`
            : null,
        rowNo: it.row_no,
        supplier,
        group: groupOf(name),
        name,
        incl: round2(docSum),
        exVat: exVat != null ? round2(exVat) : null,
        calcOff,
      });
    }

    // ── 2. Повторы ────────────────────────────────────────────────────────
    // 2а. Документ целиком: тот же поставщик, номер и сумма строк, что у
    //     документа более ранней приёмки (или той же — загружен дважды).
    const byDoc = new Map<string, Line[]>();
    for (const l of lines) {
      if (!l.docId) continue;
      const arr = byDoc.get(l.docId) ?? [];
      arr.push(l);
      byDoc.set(l.docId, arr);
    }
    const docOrder = [...byDoc.entries()].sort((a, b) => a[1][0]!.key.localeCompare(b[1][0]!.key));
    const seenDoc = new Set<string>();
    const dupDocIds = new Set<string>();
    for (const [docId, ls] of docOrder) {
      const lk = ls[0]!.logicalKey;
      if (!lk) continue;
      const k = `${lk}|${Math.round(sumOf(ls, (l) => l.incl))}`;
      if (seenDoc.has(k)) dupDocIds.add(docId);
      else seenDoc.add(k);
    }
    const dupDocLines = lines.filter((l) => l.docId && dupDocIds.has(l.docId));
    let kept = lines.filter((l) => !(l.docId && dupDocIds.has(l.docId)));
    // 2б. Одинаковая строка: тот же документ (поставщик + номер), тот же
    //     напечатанный № позиции, название и сумма.
    const seenRow = new Set<string>();
    const dupRowLines: Line[] = [];
    kept = kept
      .sort((a, b) => a.key.localeCompare(b.key))
      .filter((l) => {
        if (!l.logicalKey || l.rowNo == null) return true;
        const k = `${l.logicalKey}|${l.rowNo}|${normName(l.name)}|${l.incl}`;
        if (seenRow.has(k)) {
          dupRowLines.push(l);
          return false;
        }
        seenRow.add(k);
        return true;
      });

    // ── 3. Сверка с итогом документа и недостающие строки ─────────────────
    const keptByDoc = new Map<string, Line[]>();
    for (const l of kept) {
      if (!l.docId) continue;
      const arr = keptByDoc.get(l.docId) ?? [];
      arr.push(l);
      keptByDoc.set(l.docId, arr);
    }
    // Части одного документа: тот же «поставщик + номер» в периоде или тот же
    // номер в той же приёмке (у части поставщик бывает не определён).
    const partsOfKey = new Map<string, number>();
    const numInDelivery = (l: Line) =>
      `${l.deliveryId}|${docNumberKey(l.docLabel.replace(/^.*№ /, ''))}`;
    for (const ls of keptByDoc.values()) {
      const f = ls[0]!;
      if (f.logicalKey) partsOfKey.set(f.logicalKey, (partsOfKey.get(f.logicalKey) ?? 0) + 1);
      partsOfKey.set(numInDelivery(f), (partsOfKey.get(numInDelivery(f)) ?? 0) + 1);
    }
    let docsWithTotal = 0;
    let docsTrimmed = 0;
    let docsMatched = 0; // совпало в допуске near(): до 1 ₽ или до 0,5 %
    let docsExact = 0; // из них — до рубля (округление строк)
    let sumMatched = 0;
    const added: Line[] = [];
    const ambiguous: Array<{ diff: number; rows: number; label: string; supplier: string }> = [];
    for (const [docId, ls] of keptByDoc) {
      const t = docTotal.get(docId);
      const r = sumOf(ls, (l) => l.incl);
      if (!t?.total || t.total <= 0) continue;
      docsWithTotal += 1;
      if (near(t.total, r)) {
        docsMatched += 1;
        if (Math.abs(t.total - r) <= 1) docsExact += 1;
        sumMatched += r;
        continue;
      }
      const st = docStatById.get(docId);
      const lk = ls[0]!.logicalKey;
      const single =
        (!lk || (partsOfKey.get(lk) ?? 1) === 1) &&
        (partsOfKey.get(numInDelivery(ls[0]!)) ?? 1) === 1;
      const docRows = toNum(st?.rows_sum) ?? r;
      const missing =
        st && st.max_row != null && st.n_rowno === st.n ? st.max_row - st.distinct_rows : 0;
      if (single && missing > 0 && t.total > docRows + 1 && totalVatConsistent(t.total, t.vat)) {
        // Не все строки распознаны: добавляем недостающее по итогу документа.
        const add = round2(t.total - docRows);
        const groupSums = new Map<string, number>();
        for (const l of ls) groupSums.set(l.group, (groupSums.get(l.group) ?? 0) + l.incl);
        const group = [...groupSums.entries()].sort((a, b) => b[1] - a[1])[0]![0];
        const f = ls[0]!;
        added.push({
          ...f,
          key: `${f.key}:z`,
          rowNo: null,
          group,
          name: `${f.docLabel}${f.supplier ? ` (${supplierShort(f.supplier)})` : ''}: позиции, не распознанные построчно — ${missing} из ${st!.max_row}`,
          incl: add,
          exVat: round2(add * (1 - t.vat! / t.total)),
          calcOff: false,
        });
        continue;
      }
      if (
        st &&
        toNum(st.rows_sum) != null &&
        near(t.total, toNum(st.rows_sum)!) &&
        r < toNum(st.rows_sum)!
      ) {
        // Документ сходится сам с собой, а в приёмке оставлены не все его строки —
        // это правка приёмки, а не ошибка чтения: учитываем оставленные.
        docsTrimmed += 1;
        continue;
      }
      ambiguous.push({
        diff: round2(t.total - r),
        rows: r,
        label: `${ls[0]!.docLabel} (${supplierShort(ls[0]!.supplier)}, #${ls[0]!.displayId})`,
        supplier: supplierShort(ls[0]!.supplier || 'поставщик не указан'),
      });
    }
    const finalLines = [...kept, ...added];

    // Без НДС: если у строки не прочитаны ни НДС, ни ставка — по доле НДС в итоге документа.
    for (const l of finalLines) {
      if (l.exVat != null || !l.docId) continue;
      const t = docTotal.get(l.docId);
      if (t?.total && t.total > 0 && t.vat != null && t.vat >= 0 && t.vat < t.total) {
        l.exVat = round2(l.incl * (1 - t.vat / t.total));
      }
    }
    const noVatLines = finalLines.filter((l) => l.exVat == null);

    // ── 4. Приёмки без строк: что видно на фото ───────────────────────────
    const countedNumbers = new Set(
      finalLines
        .map((l) => docNumberKey(l.docLabel.replace(/^.*№ /, '')))
        .filter((k) => k.length >= 3 && !NO_NUMBER.has(k)),
    );
    const recsByDelivery = new Map<string, PhotoRecRow[]>();
    for (const r of photoRecs) {
      const arr = recsByDelivery.get(r.delivery_id) ?? [];
      arr.push(r);
      recsByDelivery.set(r.delivery_id, arr);
    }
    let photoSum = 0;
    let photoAlreadyCounted = 0;
    let photoTop: { sum: number; label: string } | null = null;
    for (const d of photoOnly) {
      const byNumber = new Map<string, { sum: number; conf: number; at: string; number: string }>();
      const yearBefore = new Date(
        Date.UTC(
          +d.arrived_iso.slice(0, 4) - 1,
          +d.arrived_iso.slice(5, 7) - 1,
          +d.arrived_iso.slice(8, 10),
        ),
      )
        .toISOString()
        .slice(0, 10);
      for (const r of recsByDelivery.get(d.id) ?? []) {
        if (r.doc_date && r.doc_date < yearBefore) continue; // договор, а не накладная
        const arr = Array.isArray(r.items) ? (r.items as Array<Record<string, unknown>>) : [];
        let s = 0;
        for (const o of arr) {
          const sum = toNum(o.sum);
          const q = toNum(o.qty);
          const p = toNum(o.price);
          if (sum != null) s += sum;
          else if (q != null && p != null) s += q * p;
        }
        if (s === 0 && arr.length === 0) s = toNum(r.total_sum) ?? 0;
        const k = docNumberKey(r.doc_number);
        const prev = byNumber.get(k);
        const conf = toNum(r.confidence) ?? 0;
        // Один документ на нескольких фото — берём распознавание с большей суммой, затем увереннее.
        if (!prev || s > prev.sum || (s === prev.sum && conf > prev.conf)) {
          byNumber.set(k, { sum: s, conf, at: r.created_at, number: r.doc_number ?? '' });
        }
      }
      for (const [k, v] of byNumber) {
        if (v.sum <= 0) continue;
        if (countedNumbers.has(k)) {
          photoAlreadyCounted += 1;
          continue;
        }
        photoSum += v.sum;
        if (!photoTop || v.sum > photoTop.sum) {
          photoTop = {
            sum: v.sum,
            label: `документ № ${v.number.trim()} в приёмке #${d.display_id}`,
          };
        }
      }
    }

    // ── 5. Самопроверки ───────────────────────────────────────────────────
    const fail = (msg: string) => {
      throw new Error(`самопроверка: ${msg}`);
    };
    if (kept.length + dupDocLines.length + dupRowLines.length + noSum.length !== items.length) {
      fail('строки не сходятся');
    }
    if (withItems.size + photoOnly.length !== deliveries.length) fail('приёмки не сходятся');

    // ── 6. Свод: группа → вид материала ──────────────────────────────────
    type Pos = {
      name: string;
      suppliers: Map<string, number>;
      byMonth: Map<string, number>;
      incl: number;
    };
    type Grp = { name: string; byMonth: Map<string, number>; incl: number; pos: Map<string, Pos> };
    const groups = new Map<string, Grp>();
    for (const l of finalLines) {
      const g =
        groups.get(l.group) ??
        ({ name: l.group, byMonth: new Map(), incl: 0, pos: new Map() } as Grp);
      g.byMonth.set(l.month, (g.byMonth.get(l.month) ?? 0) + l.incl);
      g.incl += l.incl;
      // Добавленная по итогу документа позиция показывается как есть.
      const label = l.key.endsWith(':z') ? l.name : materialKind(l.name);
      const pk = normName(label);
      const p =
        g.pos.get(pk) ??
        ({ name: label, suppliers: new Map(), byMonth: new Map(), incl: 0 } as Pos);
      // Показываем вариант названия не капсом, если такой есть.
      if (capsFirstWord(p.name) && !capsFirstWord(label)) p.name = label;
      if (l.supplier) {
        const sup = supplierShort(l.supplier);
        p.suppliers.set(sup, (p.suppliers.get(sup) ?? 0) + l.incl);
      }
      p.byMonth.set(l.month, (p.byMonth.get(l.month) ?? 0) + l.incl);
      p.incl += l.incl;
      g.pos.set(pk, p);
      groups.set(l.group, g);
    }
    const grand = sumOf(finalLines, (l) => l.incl);
    const grandEx = sumOf(finalLines, (l) => l.exVat);
    const inclWithVat = sumOf(
      finalLines.filter((l) => l.exVat != null),
      (l) => l.incl,
    );
    const grandByMonth = new Map(
      months.map((m) => [
        m,
        sumOf(
          finalLines.filter((l) => l.month === m),
          (l) => l.incl,
        ),
      ]),
    );
    const groupList = [...groups.values()].sort((a, b) =>
      a.name === OTHER_GROUP ? 1 : b.name === OTHER_GROUP ? -1 : b.incl - a.incl,
    );
    if (Math.abs(sumOf(groupList, (g) => g.incl) - grand) > 0.05) fail('группы ≠ итог');

    // ── 7. Лист ───────────────────────────────────────────────────────────
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet(
      `${site.code} ${months.map((m) => monthName(m).slice(0, 3).toLowerCase()).join('–')}`.slice(
        0,
        31,
      ),
      {
        // Без outlineLevelRow Excel не рисует кнопки «1»/«2», даже если у строк есть уровень.
        properties: {
          outlineLevelRow: 1,
          outlineProperties: { summaryBelow: false, summaryRight: false },
        },
        views: [{ state: 'frozen', ySplit: 4 }],
      },
    );
    const monthCols = months.map((m, i) => ({ m, col: 3 + i }));
    const cInc = 3 + months.length;
    const cShare = cInc + 1;
    const nCols = cShare;
    ws.getColumn(1).width = 60;
    ws.getColumn(2).width = 30;
    for (let c = 3; c <= cInc; c++) ws.getColumn(c).width = 15;
    ws.getColumn(cShare).width = 8;

    const lastDay = new Date(Date.UTC(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10) - 1))
      .toISOString()
      .slice(0, 10);
    const now = new Date().toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' });
    const periodWords =
      months.length > 1
        ? `${monthName(months[0]!).toLowerCase()}–${monthName(months.at(-1)!).toLowerCase()} ${months.at(-1)!.slice(0, 4)}`
        : `${monthName(months[0]!).toLowerCase()} ${months[0]!.slice(0, 4)}`;

    const r1 = ws.getRow(1);
    r1.getCell(1).value = `${site.name}: суммы по материалам за ${periodWords}`;
    r1.font = { bold: true, size: 14 };
    ws.mergeCells(1, 1, 1, nCols);
    const r2 = ws.getRow(2);
    r2.getCell(1).value =
      `Приёмки ${isoToRu(from)}–${isoToRu(lastDay)} по дате прибытия: ${intRu(deliveries.length)}. ` +
      `Суммы с НДС — из документов поставщиков. Итого ${mln(grand)}: ` +
      months.map((m) => `${monthName(m).toLowerCase()} ${mln(grandByMonth.get(m)!)}`).join(', ') +
      `. Без НДС — ${mln(grandEx)} по позициям, где НДС указан (${mln(inclWithVat)} с НДС); ещё ${mln(grand - inclWithVat)} — по документам без выделенного НДС. ` +
      `Выгружено ${now}.`;
    r2.font = { color: { argb: 'FF444444' } };
    r2.alignment = { wrapText: true, vertical: 'top' };
    r2.height = 30;
    ws.mergeCells(2, 1, 2, nCols);

    const thin = { style: 'thin' as const, color: { argb: 'FFC9CED6' } };
    const BORDER = { top: thin, left: thin, bottom: thin, right: thin };
    const HEAD = 4;
    const hr = ws.getRow(HEAD);
    hr.getCell(1).value = 'Группа материалов / основные виды';
    hr.getCell(2).value = 'Поставщик';
    for (const { m, col } of monthCols) hr.getCell(col).value = `${monthName(m)}, ₽`;
    hr.getCell(cInc).value = 'Итого, ₽';
    hr.getCell(cShare).value = 'Доля';
    hr.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    hr.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    hr.height = 22;
    for (let c = 1; c <= nCols; c++) {
      hr.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF3E5671' } };
      hr.getCell(c).border = BORDER;
    }

    const MONEY = '#,##0';
    let rn = HEAD;
    const groupRowNums: number[] = [];
    const shownNames = new Set<string>(); // виды, показанные отдельной строкой
    const DETAIL_MIN_GROUP = 0.02; // виды показываем у групп от 2 % итога
    const TOP_N = 4;
    const MIN_SHARE = 0.03; // и только виды от 3 % группы
    for (const g of groupList) {
      rn += 1;
      groupRowNums.push(rn);
      const row = ws.getRow(rn);
      row.getCell(1).value = g.name;
      for (const { m, col } of monthCols)
        row.getCell(col).value = g.byMonth.has(m) ? round2(g.byMonth.get(m)!) : null;
      row.getCell(cInc).value = round2(g.incl);
      row.getCell(cShare).value = grand ? g.incl / grand : 0;
      row.font = { bold: true };
      for (let c = 1; c <= nCols; c++) {
        const cell = row.getCell(c);
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EDF3' } };
        cell.border = BORDER;
        if (c >= 3 && c <= cInc) cell.numFmt = MONEY;
      }
      row.getCell(cShare).numFmt = '0.0%';
      if (g.incl < grand * DETAIL_MIN_GROUP) continue;

      const pos = [...g.pos.values()].sort((a, b) => b.incl - a.incl);
      let shown = pos.filter((p, i) => i < TOP_N && p.incl >= g.incl * MIN_SHARE);
      if (pos.length - shown.length === 1) shown = pos; // одну оставшуюся показываем как есть
      const rest = pos.slice(shown.length);
      const posRows = shown.map((p) => {
        const sups = [...p.suppliers.entries()].sort((a, b) => b[1] - a[1]).map(([x]) => x);
        return {
          name: p.name,
          supplier: sups.length > 1 ? `${clip(sups[0]!, 22)} и др.` : clip(sups[0] ?? '', 30),
          byMonth: p.byMonth,
          incl: p.incl,
          rest: false,
        };
      });
      if (rest.length > 0) {
        const bm = new Map<string, number>();
        for (const p of rest) for (const [m, v] of p.byMonth) bm.set(m, (bm.get(m) ?? 0) + v);
        posRows.push({
          name: `прочее в группе (${intRu(rest.length)} видов)`,
          supplier: '',
          byMonth: bm,
          incl: rest.reduce((sm, p) => sm + p.incl, 0),
          rest: true,
        });
      }
      for (const p of posRows) {
        rn += 1;
        const pr = ws.getRow(rn);
        pr.outlineLevel = 1;
        if (!p.rest) shownNames.add(p.name);
        pr.getCell(1).value = clip(p.name, 70);
        pr.getCell(2).value = p.supplier;
        for (const { m, col } of monthCols)
          pr.getCell(col).value = p.byMonth.has(m) ? round2(p.byMonth.get(m)!) : null;
        pr.getCell(cInc).value = round2(p.incl);
        pr.font = { size: 10, color: { argb: p.rest ? 'FF7A7A7A' : 'FF262626' }, italic: p.rest };
        for (let c = 1; c <= nCols; c++) {
          const cell = pr.getCell(c);
          cell.border = BORDER;
          cell.alignment = { vertical: 'top', indent: c === 1 ? 2 : undefined };
          if (c >= 3 && c <= cInc) cell.numFmt = MONEY;
        }
      }
    }
    rn += 1;
    const tr = ws.getRow(rn);
    tr.getCell(1).value = 'Итого';
    const ref = (col: number) => groupRowNums.map((r) => `${colLetter(col)}${r}`).join(',');
    for (const { m, col } of monthCols)
      tr.getCell(col).value = { formula: `SUM(${ref(col)})`, result: grandByMonth.get(m)! };
    tr.getCell(cInc).value = { formula: `SUM(${ref(cInc)})`, result: grand };
    tr.getCell(cShare).value = 1;
    tr.font = { bold: true, size: 12 };
    for (let c = 1; c <= nCols; c++) {
      const cell = tr.getCell(c);
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD5DEE8' } };
      cell.border = { ...BORDER, top: { style: 'medium' as const, color: { argb: 'FF3E5671' } } };
      if (c >= 3 && c <= cInc) cell.numFmt = MONEY;
    }
    tr.getCell(cShare).numFmt = '0%';

    // ── Примечания ────────────────────────────────────────────────────────
    const keptDocs = new Set(finalLines.map((l) => l.docId).filter(Boolean)).size;
    const dupSum = sumOf([...dupDocLines, ...dupRowLines], (l) => l.incl);
    const dupDocCount = new Set(dupDocLines.map((l) => l.docId)).size;
    const addedSum = sumOf(added, (l) => l.incl);
    const ambUp = sumOf(
      ambiguous.filter((a) => a.diff > 0),
      (a) => a.diff,
    );
    const ambDown = sumOf(
      ambiguous.filter((a) => a.diff < 0),
      (a) => -a.diff,
    );
    const ambRows = sumOf(ambiguous, (a) => a.rows);
    const ambAbs = ambUp + ambDown;
    const ambBySup = new Map<string, { n: number; abs: number }>();
    for (const a of ambiguous) {
      const v = ambBySup.get(a.supplier) ?? { n: 0, abs: 0 };
      v.n += 1;
      v.abs += Math.abs(a.diff);
      ambBySup.set(a.supplier, v);
    }
    const ambTopEntry = [...ambBySup.entries()].sort((a, b) => b[1].abs - a[1].abs)[0];
    const ambTop =
      ambTopEntry && ambAbs > 0
        ? { supplier: ambTopEntry[0], n: ambTopEntry[1].n, share: ambTopEntry[1].abs / ambAbs }
        : null;
    const dupDocSum = sumOf(dupDocLines, (l) => l.incl);
    const dupRowSum = sumOf(dupRowLines, (l) => l.incl);
    const addedShown = added.filter((a) => shownNames.has(a.name));
    const addedHidden = added.filter((a) => !shownNames.has(a.name));
    const offLines = finalLines.filter((l) => l.calcOff);
    const noSumDeliveries = new Set(noSum.map((x) => x.deliveryId)).size;
    const noSumBySupplier = new Map<string, { n: number; groups: Map<string, number> }>();
    for (const x of noSum) {
      const k = supplierShort(x.supplier || 'поставщик не указан');
      const v = noSumBySupplier.get(k) ?? { n: 0, groups: new Map() };
      v.n += 1;
      v.groups.set(x.group, (v.groups.get(x.group) ?? 0) + 1);
      noSumBySupplier.set(k, v);
    }
    const topNoSum = [...noSumBySupplier.entries()]
      .sort((a, b) => b[1].n - a[1].n)
      .slice(0, 4)
      .map(([sup, v]) => {
        const g = [...v.groups.entries()].sort((a, b) => b[1] - a[1])[0]![0];
        return `${sup} (${g.toLowerCase()})`;
      });

    const notes: string[] = [
      `Как считано: сумма позиции — стоимость с НДС, напечатанная в документе поставщика (УПД, накладная); «кол-во × цена» не используется. Месяц — по дате прибытия машины. Группы — по ключевым словам в названии, внутри группы — основные виды материала; кнопки «1»/«2» слева сворачивают и разворачивают виды.`,
      `Проверка: у ${intRu(docsMatched)} из ${intRu(docsWithTotal)} документов (${Math.round((sumMatched / grand) * 100)} % суммы) сумма позиций совпала с итогом «Всего к оплате»: у ${intRu(docsExact)} — до рубля, у ${intRu(docsMatched - docsExact)} — с разницей не больше 0,5 %` +
        (docsTrimmed
          ? ` (ещё у ${docsTrimmed} док. в приёмке оставлены не все строки документа — учтены оставленные)`
          : '') +
        `. Учтены один раз: ${dupDocCount} повторно загруженных док. на ${mln(dupDocSum)}` +
        (dupRowLines.length
          ? ` и ${dupRowLines.length} задвоенные строки на ${mln(dupRowSum)}`
          : '') +
        '.' +
        (added.length
          ? ` У ${added.length} док. распознаны не все строки — недостающие ${mln(addedSum)} добавлены по итогу документа` +
            (addedShown.length
              ? `; отдельной строкой видны ${addedShown.map((a) => `${a.docLabel} (${supplierShort(a.supplier)}) — ${mln(a.incl)}`).join(', ')}`
              : '') +
            (addedHidden.length
              ? `${addedShown.length ? ', ещё' : ':'} ${addedHidden.length} док. на ${mln(sumOf(addedHidden, (a) => a.incl))} входят в суммы своих групп`
              : '') +
            '.'
          : ''),
      `Возможная неточность: у ${ambiguous.length} док. на ${mln(ambRows)} (${Math.round((ambRows / grand) * 100)} % суммы) итог «Всего к оплате» не равен сумме позиций — ошибка чтения в итоге или в строке, без скана не определить; взяты позиции. ` +
        `Если верны итоги, по одним документам сумма была бы больше на ${mln(ambUp)}, по другим меньше на ${mln(ambDown)}` +
        (ambTop
          ? `; больше всего расхождений у ${ambTop.supplier} — ${ambTop.n} док., ${Math.round(ambTop.share * 100)} % суммы расхождений`
          : '') +
        '. ' +
        `В ${intRu(offLines.length)} строках количество прочитано с ошибкой (обычно ×1000) — на сумму не влияет.`,
      `Не вошло (сумма неизвестна): ${intRu(noSum.length)} строк в ${intRu(noSumDeliveries)} приёмках — в документе нет цен, чаще всего ${topNoSum.join(', ')}. ` +
        `${intRu(photoOnly.length)} ${plural(photoOnly.length, 'приёмка', 'приёмки', 'приёмок')} без строк на портале, есть только фото документа: по фото распознано около ${mln(photoSum)} (не проверено)` +
        (photoTop && photoTop.sum >= photoSum * 0.25
          ? `, из них ${mln(photoTop.sum)} — ${photoTop.label}, на портал не загружен`
          : '') +
        '.',
    ];
    rn += 2;
    const nh = ws.getRow(rn);
    nh.getCell(1).value = 'Примечания';
    nh.font = { bold: true };
    for (const n of notes) {
      rn += 1;
      const row = ws.getRow(rn);
      row.getCell(1).value = n;
      row.font = { size: 9, color: { argb: 'FF444444' } };
      row.alignment = { wrapText: true, vertical: 'top' };
      ws.mergeCells(rn, 1, rn, nCols);
      // Объединённые ячейки Excel по высоте не подгоняет — считаем сами (≈ 190 знаков в строке).
      row.height = Math.max(13, Math.ceil(n.length / 190) * 12.5);
    }

    ws.pageSetup = {
      orientation: 'landscape',
      paperSize: 9,
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
      printTitlesRow: `${HEAD}:${HEAD}`,
      margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 },
    };

    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, Buffer.from(await wb.xlsx.writeBuffer()));

    // ── Консоль ───────────────────────────────────────────────────────────
    console.info(
      `Объект: ${site.code} · ${site.name}; период ${isoToRu(from)}–${isoToRu(lastDay)}`,
    );
    console.info(
      `Приёмок: ${deliveries.length} (со строками ${withItems.size}, только фото ${photoOnly.length})`,
    );
    console.info(
      `Строк: ${items.length} = в итоге ${kept.length} + повтор док. ${dupDocLines.length} + повтор строк ${dupRowLines.length} + без суммы ${noSum.length}; добавлено по итогу ${added.length}`,
    );
    for (const m of months) console.info(`${monthName(m)}: ${grandByMonth.get(m)!.toFixed(2)}`);
    console.info(`Итого: с НДС ${grand.toFixed(2)}, без НДС ${grandEx.toFixed(2)}`);
    console.info(
      `Без НДС не определено: ${noVatLines.length} строк, ${sumOf(noVatLines, (l) => l.incl).toFixed(2)}`,
    );
    for (const l of noVatLines.sort((a, b) => b.incl - a.incl).slice(0, 8))
      console.info(`    ${l.incl.toFixed(2)} ${l.name.slice(0, 60)} [${l.supplier}] ${l.docLabel}`);
    console.info(
      `Повторы: ${dupDocCount} док. + ${dupRowLines.length} строк = ${dupSum.toFixed(2)}; добавлено ${addedSum.toFixed(2)}; неясных ${ambiguous.length} (нетто ${(ambUp - ambDown).toFixed(2)})`,
    );
    for (const a of [...ambiguous].sort((x, y) => Math.abs(y.diff) - Math.abs(x.diff)).slice(0, 12))
      console.info(
        `  ? ${a.diff.toFixed(0).padStart(10)}  позиции ${a.rows.toFixed(0)}  ${a.label}`,
      );
    for (const a of added) console.info(`  + ${a.incl.toFixed(2)}  ${a.name}  [#${a.displayId}]`);
    console.info(
      `Сверка с итогом: ${docsMatched}/${docsWithTotal} док. (до рубля ${docsExact}), ${((sumMatched / grand) * 100).toFixed(1)} % суммы; документов в итоге ${keptDocs}; неясных по поставщикам: ${[
        ...ambBySup.entries(),
      ]
        .sort((x, y) => y[1].abs - x[1].abs)
        .slice(0, 4)
        .map(([k, v]) => `${k} ${v.n} док. ${((v.abs / ambAbs) * 100).toFixed(0)} %`)
        .join(', ')}`,
    );
    console.info(
      `Фото: ${photoSum.toFixed(2)} (уже учтено документов ${photoAlreadyCounted}); крупнейшее: ${photoTop ? `${photoTop.sum.toFixed(2)} ${photoTop.label}` : '—'}`,
    );
    for (const g of groupList)
      console.info(`  ${g.name}: ${g.incl.toFixed(2)} (${((g.incl / grand) * 100).toFixed(1)} %)`);
    if (process.argv.includes('--show-other')) {
      const other = finalLines
        .filter((l) => l.group === OTHER_GROUP)
        .sort((a, b) => b.incl - a.incl)
        .slice(0, 60);
      for (const l of other) console.info(`    ${l.incl.toFixed(2)}  ${l.name}  [${l.supplier}]`);
    }
    console.info(`Отчёт: ${out}`);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    return 1;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

const colLetter = (n: number) => {
  let s = '';
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
};

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
