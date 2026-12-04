import {
  suspectPriceIncludesVat,
  suspectPackPriceScale,
  suspectQtyPriceSwap,
  suspectSumEqualsQty,
  suspectUnitCodeAsQty,
  suspectUnitPriceOne,
} from '@matcheck/contracts';
import { isPersistentUpdWarning } from '@matcheck/contracts';
import type { UpdCheck, UpdValidation, UpdWarning } from '@matcheck/contracts';
import { consigneeCopyUnverified } from '../sourceDocuments/party-directory-guard.js';

// Duck-typed вход: подходит и для UpdPdfParsed (LLM/локальный PDF-парсер),
// и для UpdParsed (XML). Поля с одинаковыми именами — qty, price, sum,
// vatRate, vatSum, totalSum, vatSum (на документе) — везде хранятся как
// number | null. itemsCount пока есть только в UpdPdfParsed.
export type UpdLikeForValidation = {
  totalSum?: number | null;
  vatSum?: number | null;
  itemsCount?: number | null;
  items: ReadonlyArray<{
    // Номер позиции, НАПЕЧАТАННЫЙ в графе 1 бланка (не наш порядковый индекс).
    // Есть только у свежераспознанных документов: в БД он не хранится, поэтому
    // на live-пересчёте и ручной правке проверка последовательности спит.
    rowNo?: number | null;
    qty?: number | null;
    /** Условное обозначение единицы (графа 2а) — для проверки на код из графы 2. */
    unit?: string | null;
    /**
     * Наименование строкой — только для подозрения на цену упаковки: фасовку
     * поставщик объявляет в самом названии («200 шт/уп»). Необязательное: у
     * live-пересчёта и XML-пути его нет, и проверка там просто спит.
     */
    nameRaw?: string | null;
    price?: number | null;
    sum?: number | null;
    vatRate?: number | null;
    vatSum?: number | null;
  }>;
  /**
   * Стороны и сырая графа 4 — только для предупреждения о скопированном
   * грузополучателе. Необязательные: XML-путь и live-пересчёт по строкам из БД
   * их не передают, и проверка там просто спит.
   */
  recipient?: { inn?: string | null; kpp?: string | null; name?: string | null } | null;
  consignee?: { inn?: string | null; kpp?: string | null; name?: string | null } | null;
  consigneeRaw?: string | null;
};

/**
 * Порог уверенности, ниже которого распознанным реквизитам не доверяем.
 *
 * Защита от галлюцинаций на плохих сканах: на размытом фото модель может
 * «придумать» ИНН, номер и дату, случайно совпасть с чужим УПД и вызвать
 * ложного «Дубликата». Порог 0.6 эмпирический: выше 0.7 теряется часть
 * нормально распознанных сканов, ниже 0.5 проскакивают галлюцинации (на мусоре
 * модель часто возвращает ровно 0.5).
 *
 * Живёт здесь, а не в worker.ts: тот исполняемый — импорт из скрипта или роута
 * поднял бы второго воркера прямо в чужом процессе.
 */
export const MIN_DEDUP_CONFIDENCE = 0.6;

const ROW_TOLERANCE = 0.01;

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

function sumNullable(values: ReadonlyArray<number | null | undefined>): number {
  let acc = 0;
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) acc += v;
  }
  return round2(acc);
}

/**
 * Эффективная налоговая ставка документа из шапочных totalSum/vatSum:
 *   rate = vatSum / (totalSum − vatSum) × 100
 *
 * Используется как fallback в `row_qty_price`, когда LLM не извлекла
 * vatRate по конкретной строке (графа 7 формы УПД часто визуально
 * совпадает у всех строк, и LLM иногда заполняет её только на одной).
 * Возвращает null, если данных шапки не хватает или они некорректны.
 */
function effectiveDocVatRate(
  totalSum: number | null | undefined,
  vatSum: number | null | undefined,
): number | null {
  if (totalSum == null || vatSum == null) return null;
  if (vatSum <= 0) return 0;
  const base = totalSum - vatSum;
  if (base <= 0) return null;
  return (vatSum / base) * 100;
}

/**
 * Итог документа (и НДС, если он есть) побайтно равен сумме последней строки,
 * строк больше одной, а их сумма с итогом не сходится.
 *
 * Почерк документа, у которого строка «Всего к оплате» не видна — чаще всего не
 * сфотографирован второй лист, — и модель берёт итогом последнюю позицию. Один
 * документ из одной строки сюда не попадает: там итог законно равен строке.
 */
export function totalEqualsLastRow(parsed: UpdLikeForValidation): boolean {
  const items = parsed.items;
  if (items.length < 2) return false;
  const total = parsed.totalSum ?? null;
  const last = items[items.length - 1]!;
  if (total == null || last.sum == null) return false;
  if (round2(total) !== round2(last.sum)) return false;
  const vat = parsed.vatSum ?? null;
  if (vat != null && (last.vatSum == null || round2(vat) !== round2(last.vatSum))) return false;
  const itemsSum = sumNullable(items.map((i) => i.sum ?? null));
  const tolerance = Math.max(ROW_TOLERANCE, items.length * ROW_TOLERANCE);
  return Math.abs(round2(total) - itemsSum) > tolerance;
}

/**
 * Опции сверки.
 *
 * `detectRecognitionWarnings` включает эвристику подозрения на перестановку
 * количества и цены. По умолчанию ВЫКЛЮЧЕНА: этот же валидатор обслуживает
 * XML-путь и сравнение вариантов разбора, где точная дробная цена — норма
 * поставщика, а не признак ошибки модели. Включать только там, где числа
 * пришли от LLM.
 */
export type ValidateUpdOptions = {
  detectRecognitionWarnings?: boolean;
  /**
   * Предъявлять ли подозрение на цену упаковки (`price_is_pack_price`).
   *
   * Отдельным ключом, а не внутри detectRecognitionWarnings: признак новый и
   * едет за рубильником UPD_SCALE_WARNINGS, а валидатор обязан остаться чистым —
   * его зовут XML-путь, сравнение вариантов разбора и бэктест-скрипты, где env
   * нет вовсе.
   */
  detectPackPriceScale?: boolean;
};

export function validateUpdTotals(
  parsed: UpdLikeForValidation,
  opts: ValidateUpdOptions = {},
): UpdValidation {
  const checks: UpdCheck[] = [];
  const warnings: UpdWarning[] = [];
  const items = parsed.items;
  const rowCount = items.length;
  const totalsTolerance = Math.max(ROW_TOLERANCE, rowCount * ROW_TOLERANCE);
  const docVatRate = effectiveDocVatRate(parsed.totalSum, parsed.vatSum);

  // 1) Σ items.sum vs totalSum.
  //
  // База сравнения — С НДС. После промпта v6 (миграция 0060):
  //   - item.sum  = графа 9 формы УПД «Стоимость с налогом — всего» по строке;
  //   - totalSum  = графа 9 итоговой строки «Всего к оплате» (с НДС).
  // То есть и слагаемые, и шапочный итог — на одной налоговой базе,
  // приводить ничего не надо. Раньше items.sum были «без НДС» (графа 5),
  // и валидатор вычитал vatSum из totalSum, чтобы сверять на «без НДС»;
  // после v6 такая компенсация стабильно даёт false-positive на любом УПД
  // с НДС > 0 (см. рапорт пользователя: 1 065 688.20 vs 1 300 139.60 =
  // ровно vatSum). XML-парсер также давно отдаёт items.sum «с НДС», так
  // что новая логика симметрична для обоих источников.
  {
    const totalSum = parsed.totalSum ?? null;
    if (totalSum == null) {
      checks.push({
        name: 'sum_total',
        scope: 'document',
        expected: null,
        actual: null,
        diff: null,
        tolerance: totalsTolerance,
        ok: true,
        skipReason: 'no_expected',
      });
    } else {
      const expected = round2(totalSum);
      const actual = sumNullable(items.map((i) => i.sum ?? null));
      const diff = round2(Math.abs(expected - actual));
      checks.push({
        name: 'sum_total',
        scope: 'document',
        expected,
        actual,
        diff,
        tolerance: totalsTolerance,
        ok: diff <= totalsTolerance,
      });
    }
  }

  // 2) Σ items.vatSum vs vatSum (документа).
  //
  // PDF-флоу больше не извлекает vatSum по позициям (см. UpdPdfItemSchema:
  // поля убраны намеренно, чтобы LLM сосредоточилась на qty/price/sum).
  // В этом случае все items.vatSum пусты, sumNullable даёт 0, и сравнение
  // с шапочным vatSum > 0 всегда давало false-positive. Скипаем check,
  // когда нечего сравнивать. Для XML-флоу items.vatSum по-прежнему
  // заполняется парсером, и check работает как раньше.
  {
    const expected = parsed.vatSum ?? null;
    const hasAnyItemVat = items.some((i) => i.vatSum != null);
    if (expected == null) {
      checks.push({
        name: 'vat_total',
        scope: 'document',
        expected: null,
        actual: null,
        diff: null,
        tolerance: totalsTolerance,
        ok: true,
        skipReason: 'no_expected',
      });
    } else if (!hasAnyItemVat) {
      checks.push({
        name: 'vat_total',
        scope: 'document',
        expected: round2(expected),
        actual: null,
        diff: null,
        tolerance: totalsTolerance,
        ok: true,
        skipReason: 'no_actual',
      });
    } else {
      const actual = sumNullable(items.map((i) => i.vatSum ?? null));
      const diff = round2(Math.abs(expected - actual));
      // Тот же рублёвый допуск, что и построчно: слагаемые здесь — те самые
      // построчные суммы налога, и их копеечные округления складываются.
      const vatTolerance = round2(Math.max(1, Math.abs(expected) * 0.001));
      checks.push({
        name: 'vat_total',
        scope: 'document',
        expected: round2(expected),
        actual,
        diff,
        tolerance: vatTolerance,
        ok: diff <= vatTolerance,
      });
    }
  }

  // 3) Кол-во позиций («Всего наименований» в шапке) vs items.length.
  {
    const expected = parsed.itemsCount ?? null;
    if (expected == null) {
      checks.push({
        name: 'items_count',
        scope: 'document',
        expected: null,
        actual: rowCount,
        diff: null,
        tolerance: 0,
        ok: true,
        skipReason: 'no_expected',
      });
    } else {
      const diff = Math.abs(expected - rowCount);
      checks.push({
        name: 'items_count',
        scope: 'document',
        expected,
        actual: rowCount,
        diff,
        tolerance: 0,
        ok: diff === 0,
      });
    }
  }

  // 3a) Непрерывность напечатанных номеров позиций.
  //
  // Зачем отдельно от items_count: тот сверяется с надписью «Всего
  // наименований», а её нет в большинстве бланков — на бою проверка
  // пропускалась в 343 случаях из 360. Номера же напечатаны всегда, и по ним
  // видно ровно то, чего не видит арифметика: пропала строка при переносе
  // длинного наименования или задвоилась позиция.
  {
    const printed = items
      .map((i) => i.rowNo ?? null)
      .filter((n): n is number => n != null && Number.isInteger(n));
    // Номера есть не у всех строк — сверять нечего. Так бывает законно: в
    // бланке встречаются подпозиции «1а», «2а», их номер числом не выражается и
    // приходит null. Считать это расхождением значило бы красить документ там,
    // где ошибки нет.
    // rowCount === 0 — позиций нет вовсе, и сверять непрерывность не с чем.
    // Без этой ветки Math.max() ниже получал пустой массив, возвращал
    // -Infinity, условие maxNo === rowCount не выполнялось никогда, и документ
    // без единой позиции получал плашку «строка потеряна или задвоена —
    // ожидается 0.00, по факту 0.00» (на бою — 3 документа за 30 дней).
    if (rowCount === 0 || printed.length < rowCount) {
      checks.push({
        name: 'items_sequence',
        scope: 'document',
        expected: null,
        actual: rowCount,
        diff: null,
        tolerance: 0,
        ok: true,
        skipReason: 'no_expected',
      });
    } else {
      const unique = new Set(printed);
      const maxNo = Math.max(...printed);
      const sequential = unique.size === rowCount && maxNo === rowCount;
      checks.push({
        name: 'items_sequence',
        scope: 'document',
        expected: rowCount,
        actual: unique.size,
        diff: Math.abs(maxNo - rowCount),
        tolerance: 0,
        ok: sequential,
      });
    }
  }

  // 4) Построчно: qty × price ≈ sum / (1 + vatRate/100).
  //
  // После промпта v7 (миграция 0061) price берётся строго из графы 4
  // формы УПД («Цена за единицу измерения», БЕЗ НДС), а sum — из графы 9
  // (С НДС). Базы разные, поэтому qty × price нельзя сравнивать с sum
  // напрямую — нужно сначала привести sum к базе «без НДС»:
  //   expectedBase = sum × 100 / (100 + vatRate)
  // Если vatRate не извлечён (XML без ставки или строка «Без НДС» с
  // vatRate = null) — считаем, что НДС нет и sum = база без НДС.
  //
  // Tolerance — max(1₽, 0.1% от expectedBase). Причина: поставщики
  // печатают цену округлённой до 2 знаков (например, 65.4918 → 65.49),
  // а сумму строки считают по неокруглённой. Жёсткий tolerance в копейку
  // давал false-positive почти на каждом реальном УПД. Расхождения
  // «реальной» ошибки (перепутаны колонки, qty распознано как код
  // товара) — в десятки раз больше суммы, чувствительность сохраняется.
  items.forEach((it, idx) => {
    const row = idx + 1;
    const qty = it.qty ?? null;
    const price = it.price ?? null;
    const sum = it.sum ?? null;
    const vatRate = it.vatRate ?? null;
    // qty отсутствует (null) ИЛИ равен 0 — строка без количества (услуга:
    // доставка, погрузка; в графе 3 формы УПД прочерк). Сверка qty × price
    // для неё бессмысленна: 0 × price = 0 никогда не сойдётся с ненулевой
    // базой из графы 5/9 → давало ложный «Расхождения в суммах». Товарные
    // строки всегда имеют qty > 0, поэтому реальные ошибки не маскируются;
    // общий итог по документу проверяют sum_total/vat_total.
    if (qty == null || qty === 0 || price == null || sum == null) {
      checks.push({
        name: 'row_qty_price',
        scope: { row },
        expected: sum,
        actual: qty != null && price != null ? round2(qty * price) : null,
        diff: null,
        tolerance: ROW_TOLERANCE,
        ok: true,
        skipReason: sum == null ? 'no_expected' : 'no_actual',
      });
      return;
    }
    // Если LLM не извлекла vatRate по конкретной строке, берём
    // эффективную ставку всего документа из шапки. Это покрывает
    // типовой случай «УПД с одним НДС на все строки».
    const effectiveRate = vatRate ?? docVatRate;
    const baseFromSum =
      effectiveRate != null && effectiveRate > 0
        ? round2((sum * 100) / (100 + effectiveRate))
        : round2(sum);
    const actual = round2(qty * price);
    const diff = round2(Math.abs(baseFromSum - actual));
    const tolerance = round2(Math.max(1, Math.abs(baseFromSum) * 0.001));
    const ok = diff <= tolerance;
    checks.push({
      name: 'row_qty_price',
      scope: { row },
      expected: baseFromSum,
      actual,
      diff,
      tolerance,
      ok,
    });
    // Подозрение на перестановку предъявляем только там, где арифметика
    // сошлась: если строка уже не сходится, у оператора есть сигнал получше, а
    // второй ярлык на той же строке только запутает.
    if (opts.detectRecognitionWarnings && ok && suspectQtyPriceSwap({ qty, price })) {
      warnings.push({ name: 'qty_price_swap', scope: { row } });
    }
    // Цена упаковки при штучном количестве — тоже только на сошедшейся строке:
    // перенос множителя произведение не меняет, поэтому арифметика молчит, а на
    // уже красной строке второй ярлык только запутает. Правило «одна строка —
    // один ярлык» соблюдается порядком: перестановка предъявляется первой.
    else if (
      opts.detectRecognitionWarnings &&
      opts.detectPackPriceScale === true &&
      ok &&
      suspectPackPriceScale({ qty, price, unit: it.unit ?? null, nameRaw: it.nameRaw ?? null })
    ) {
      warnings.push({ name: 'price_is_pack_price', scope: { row } });
    }
    // Цена взята с НДС: произведение сошлось со стоимостью С налогом вместо
    // стоимости без него. Предъявляем только там, где обычная сверка НЕ
    // сошлась (`!ok`) — если строка и так сходится, цена прочитана верно, и
    // второй ярлык только запутает. Строчный vatSum здесь, а не эффективная
    // ставка документа: признак держится на том, что налог выделен верно,
    // а это проверяется по фактическому значению.
    if (
      opts.detectRecognitionWarnings &&
      !ok &&
      suspectPriceIncludesVat({
        qty,
        price,
        sum,
        vatSum: it.vatSum ?? null,
        vatRate: effectiveRate,
      })
    ) {
      warnings.push({ name: 'price_includes_vat', scope: { row } });
    }
  });

  // Подозрения на подставленные деньги там, где в бланке их нет.
  //
  // Отдельным проходом, а не внутри цикла выше: тот считает арифметику и
  // пропускает строки без цены (`skipReason: no_actual`) — то есть ровно те,
  // где перенос количества в сумму и случается. Эти два признака не про
  // сходимость, а про происхождение чисел.
  if (opts.detectRecognitionWarnings) {
    items.forEach((it, idx) => {
      const row = idx + 1;
      const item = { qty: it.qty ?? null, price: it.price ?? null, sum: it.sum ?? null };
      // Код единицы вместо количества — проверяется первым: он объясняет и
      // задранное количество, и заниженную цену одной причиной, тогда как
      // остальные признаки увидели бы только следствие.
      if (suspectUnitCodeAsQty({ qty: it.qty ?? null, unit: it.unit ?? null })) {
        warnings.push({ name: 'unit_code_as_qty', scope: { row } });
        return;
      }
      if (suspectSumEqualsQty(item)) {
        warnings.push({ name: 'sum_equals_qty', scope: { row } });
        // Один ярлык на строку: при цене 1 второй признак сработал бы тоже, но
        // говорил бы оператору о том же самом.
        return;
      }
      if (suspectUnitPriceOne(item)) {
        warnings.push({ name: 'unit_price_one', scope: { row } });
      }
    });
  }

  // Итог документа побайтно равен последней строке — см. total_equals_last_row
  // в контракте. Только отметка: числа не меняются.
  if (opts.detectRecognitionWarnings && totalEqualsLastRow(parsed)) {
    warnings.push({ name: 'total_equals_last_row', scope: 'document' });
  }

  // Грузополучатель повторяет покупателя, а сырая графа 4 этого не
  // подтверждает. Проверка документа целиком, поэтому scope: 'document'.
  if (
    opts.detectRecognitionWarnings &&
    consigneeCopyUnverified({
      consignee: parsed.consignee ?? null,
      recipient: parsed.recipient ?? null,
      raw: parsed.consigneeRaw ?? null,
    })
  ) {
    warnings.push({ name: 'consignee_copy_unverified', scope: 'document' });
  }

  // 5) Построчно: vatSum ≈ sum × vatRate / (100 + vatRate).
  //
  // sum после промпта v6 — С НДС (графа 9), поэтому НДС извлекается как
  // sum × rate / (100 + rate), а не sum × rate / 100 (последнее работает
  // только когда sum — база «без НДС»). Например, sum=1056 с НДС 20% →
  // vatSum = 1056 × 20 / 120 = 176; формула «× rate / 100» давала бы
  // 211.20 и стабильный false-positive.
  items.forEach((it, idx) => {
    const row = idx + 1;
    const sum = it.sum ?? null;
    const vatRate = it.vatRate ?? null;
    const vatSum = it.vatSum ?? null;
    const computeActual = (s: number, r: number): number =>
      round2((s * r) / (100 + r));
    if (sum == null || vatRate == null || vatSum == null) {
      checks.push({
        name: 'row_vat_rate',
        scope: { row },
        expected: vatSum,
        actual: sum != null && vatRate != null ? computeActual(sum, vatRate) : null,
        diff: null,
        tolerance: ROW_TOLERANCE,
        ok: true,
        skipReason: vatSum == null ? 'no_expected' : 'no_actual',
      });
      return;
    }
    const actual = computeActual(sum, vatRate);
    const diff = round2(Math.abs(vatSum - actual));
    // Тот же допуск, что у row_qty_price: max(1₽, 0.1%). Копейка не годится —
    // поставщики считают НДС от неокруглённой базы, и на копеечных остатках
    // проверка краснела бы на здоровых документах. На боевых данных за трое
    // суток из 1107 проверяемых строк с копеечным допуском не сходились 27, с
    // рублёвым — 19: именно они и есть реальные дефекты распознавания.
    const tolerance = round2(Math.max(1, Math.abs(actual) * 0.001));
    checks.push({
      name: 'row_vat_rate',
      scope: { row },
      expected: round2(vatSum),
      actual,
      diff,
      tolerance,
      ok: diff <= tolerance,
    });
  });

  // warnings в hasMismatch не входят намеренно: подозрение не должно менять
  // parseErrorCode, попадать в failedChecks и запускать второй проход.
  const hasMismatch = checks.some((c) => !c.ok);
  return {
    hasMismatch,
    checkedAt: new Date().toISOString(),
    checks,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/**
 * Переносит пакетные предупреждения из прошлого снимка validation в новый.
 *
 * Зачем. validateUpdTotals пересчитывает validation с нуля по items и шапке —
 * так и задумано для арифметических подозрений: логика валидатора меняется, и
 * документ не должен носить устаревший вердикт. Но пакетные предупреждения
 * («в файле были неразобранные страницы», «номеру со страницы не нашлось
 * документа») вычислить по items невозможно в принципе: они относятся к
 * нарезке пакета, а не к числам документа. Без переноса они исчезали бы при
 * первом же повторном разборе или ручной правке.
 *
 * Вызывать НА ГРАНИЦЕ ЗАПИСИ — там, где новый validation отправляется в базу
 * или в ответ, — а не после каждого вызова валидатора: у создания документа
 * из XML прошлого снимка нет вовсе, и переносить там нечего.
 *
 * Чистый no-op, когда устойчивых предупреждений в прошлом снимке не было:
 * возвращает тот же объект, не создавая лишних полей.
 */
export function mergePersistentUpdWarnings(
  previous: UpdValidation | null | undefined,
  next: UpdValidation,
): UpdValidation {
  const carried = (previous?.warnings ?? []).filter((w) => isPersistentUpdWarning(w.name));
  if (carried.length === 0) return next;

  // Дубли возможны: пересчёт мог сам выставить то же имя (например, аудит
  // нумерации отработал в этом же проходе). Ключ — имя + область.
  const seen = new Set(
    (next.warnings ?? []).map((w) => `${w.name}|${JSON.stringify(w.scope)}`),
  );
  const merged: UpdWarning[] = [...(next.warnings ?? [])];
  for (const w of carried) {
    const key = `${w.name}|${JSON.stringify(w.scope)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(w);
  }
  return { ...next, warnings: merged };
}
