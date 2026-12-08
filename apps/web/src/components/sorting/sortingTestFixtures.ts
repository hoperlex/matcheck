/**
 * Ответ `POST /sorting/run` для тестов и стенда скриншотов — два захода (план
 * `temp/material-groups/plan-two-pass.md`, ред. 3, раздел 6): строки всех четырёх итогов,
 * категория без подкатегорий, подкатегория «нет подходящей», «низкая уверенность» на заходе 1
 * (`none_preferred`) и на заходе 2, «ниже отсечки» на заходе 1, ошибка захода 1, пустое
 * наименование; альтернативы с известным и с незнакомым кодом; отладка с вызовами обоих
 * заходов. Коды — по правилу транслита справочника (`docs/MATERIAL_CATEGORIES.md`); данные
 * нейтральные.
 */
import type { Classification, ClassificationItem, ClassificationStep } from '@matcheck/contracts';

export const BETON_RASTVOR = {
  code: 'beton_rastvor_puskovaya_smes',
  name: 'БЕТОН, РАСТВОР, ПУСКОВАЯ СМЕСЬ',
};
export const BETON = { code: 'beton', name: 'БЕТОН' };
export const RASTVOR = { code: 'rastvor', name: 'РАСТВОР' };
export const METALL = { code: 'metalloprokat', name: 'МЕТАЛЛОПРОКАТ' };
export const ARMATURA = { code: 'armatura', name: 'АРМАТУРА' };
export const OZELENENIE = { code: 'ozelenenie', name: 'ОЗЕЛЕНЕНИЕ' };
export const SANTEKHNIKA = { code: 'santekhnika', name: 'САНТЕХНИКА' };
export const SETKA = { code: 'setka', name: 'СЕТКА' };

/** Шаг захода: по умолчанию «уверенно» без выбора — поля задаёт тест. */
export function classificationStep(over: Partial<ClassificationStep> = {}): ClassificationStep {
  return {
    status: 'classified',
    choice: null,
    confidence: null,
    candidate: null,
    alternatives: [],
    noneConfidence: null,
    reason: null,
    ...over,
  };
}

/** Строка ответа: по умолчанию в модель не уходила (оба шага null) — поля задаёт тест. */
export function classificationItem(
  over: Partial<ClassificationItem> & Pick<ClassificationItem, 'n'>,
): ClassificationItem {
  return {
    rowKey: `sdi:${String(over.n).padStart(4, '0')}`,
    text: `Строка ${over.n}`,
    unit: 'шт',
    status: 'classified',
    reason: null,
    group: null,
    subgroup: null,
    category: null,
    subcategory: null,
    subcategorySkipped: null,
    ...over,
  };
}

export const SORTING_ITEMS: ClassificationItem[] = [
  // Категория и подкатегория «уверенно».
  classificationItem({
    n: 1,
    text: 'Бетон В25 П4 F150 W6',
    unit: 'м3',
    group: BETON_RASTVOR,
    subgroup: BETON,
    category: classificationStep({
      choice: BETON_RASTVOR,
      confidence: 0.96,
      alternatives: [{ code: ARMATURA.code, confidence: 0.02 }],
      noneConfidence: 0.01,
    }),
    subcategory: classificationStep({
      choice: BETON,
      confidence: 0.93,
      alternatives: [{ code: RASTVOR.code, confidence: 0.04 }],
    }),
  }),
  // Категория без подкатегорий: заход 2 не идёт.
  classificationItem({
    n: 2,
    text: 'Арматура А500С d12',
    unit: 'т',
    group: ARMATURA,
    category: classificationStep({
      choice: ARMATURA,
      confidence: 0.88,
      alternatives: [{ code: METALL.code, confidence: 0.09 }],
    }),
    subcategorySkipped: 'no_subcategories',
  }),
  // Подкатегория ниже порога — итог «низкая уверенность» по заходу 2; альтернативы захода 2 —
  // известная (БЕТОН) и незнакомая (suhie_smesi).
  classificationItem({
    n: 3,
    text: 'Раствор кладочный М150',
    unit: 'м3',
    status: 'low_confidence',
    reason: 'below_threshold',
    group: BETON_RASTVOR,
    subgroup: RASTVOR,
    category: classificationStep({ choice: BETON_RASTVOR, confidence: 0.9 }),
    subcategory: classificationStep({
      status: 'low_confidence',
      choice: RASTVOR,
      confidence: 0.41,
      reason: 'below_threshold',
      alternatives: [
        { code: BETON.code, confidence: 0.33 },
        { code: 'suhie_smesi', confidence: 0.12 },
      ],
    }),
  }),
  // Модель выбрала «нет подходящего», но категория прошла отсечку — «низкая уверенность».
  classificationItem({
    n: 4,
    text: 'Газон рулонный',
    unit: 'м2',
    status: 'low_confidence',
    reason: 'none_preferred',
    group: OZELENENIE,
    category: classificationStep({
      status: 'low_confidence',
      choice: OZELENENIE,
      confidence: 0.15,
      reason: 'none_preferred',
      noneConfidence: 0.8,
    }),
    subcategorySkipped: 'no_subcategories',
  }),
  // Лучшая категория ниже отсечки — «не определено», заход 2 не идёт.
  classificationItem({
    n: 5,
    text: 'Услуги манипулятора',
    unit: 'час',
    status: 'unclassified',
    reason: 'below_floor',
    category: classificationStep({
      status: 'unclassified',
      candidate: { ...SETKA, confidence: 0.01 },
      noneConfidence: 0.97,
      reason: 'below_floor',
    }),
    subcategorySkipped: 'category_not_assigned',
  }),
  // Ответ захода 1 не годится — ошибка.
  classificationItem({
    n: 6,
    text: 'Анкер клиновой 10х100',
    unit: null,
    status: 'error',
    reason: 'missing_answer',
    category: classificationStep({ status: 'error', reason: 'missing_answer' }),
    subcategorySkipped: 'category_not_assigned',
  }),
  // Подкатегория «нет подходящего» — остаётся категория, итог «уверенно».
  classificationItem({
    n: 7,
    text: 'Кран шаровой 1/2" ВВ',
    group: SANTEKHNIKA,
    category: classificationStep({ choice: SANTEKHNIKA, confidence: 0.92 }),
    subcategory: classificationStep({
      status: 'unclassified',
      reason: 'none',
      noneConfidence: 0.7,
    }),
  }),
  // Пустое наименование — в модель не уходила.
  classificationItem({
    n: 8,
    text: '',
    unit: null,
    status: 'unclassified',
    reason: 'empty_name',
  }),
];

export function sortingClassification(over: Partial<Classification> = {}): Classification {
  return {
    status: 'ok',
    classifier: {
      service: 'openrouter_decisions',
      decisionModel: 'perplexity/pplx-decider-v1.2',
      directoryVersion: 'sha256:5f1c0e9a7b2d4c6e8f0a1b3c5d7e9f1a3b5c7d9e1f3a5b7c9d1e3f5a7b9c1d3e',
      categories: 31,
      subcategories: 80,
      thresholds: {
        category: { floor: 0.02, lowConfidence: 0.6 },
        subcategory: { floor: 0.02, lowConfidence: 0.6 },
      },
    },
    summary: { total: 8, classified: 3, lowConfidence: 2, unclassified: 2, errors: 1 },
    items: SORTING_ITEMS,
    usage: {
      calls: 2,
      inputTokens: 4830,
      costUsd: 0.00016,
      callsByPass: { category: 1, subcategory: 1 },
    },
    durationMs: 1400,
    error: null,
    ...over,
  };
}

const sent = SORTING_ITEMS.filter((i) => i.text !== '');

export const SORTING_DEBUG: NonNullable<Classification['debug']> = {
  calls: [
    {
      purpose: 'category',
      chunk: 0,
      url: 'https://openrouter.ai/api/alpha/decisions',
      model: 'perplexity/pplx-decider-v1.2',
      request: {
        model: 'perplexity/pplx-decider-v1.2',
        state: { rows: sent.map((i) => ({ n: i.n, name: i.text, unit: i.unit })) },
        questions: [
          {
            id: 'r1',
            type: 'choice',
            criteria: [BETON_RASTVOR.code, METALL.code, 'none-of-these'],
          },
        ],
      },
      response: {
        answers: [
          {
            id: 'r1',
            choice: BETON_RASTVOR.code,
            probabilities: { [BETON_RASTVOR.code]: 0.96, [METALL.code]: 0.02 },
          },
        ],
        usage: { input_tokens: 3900, cost: 0.00013 },
      },
      httpStatus: 200,
      attempts: 2,
      durationMs: 960,
      inputTokens: 3900,
      costUsd: 0.00013,
      servedModel: 'perplexity/pplx-decider-v1.2-20261120',
      error: null,
    },
    {
      purpose: 'subcategory',
      chunk: 0,
      url: 'https://openrouter.ai/api/alpha/decisions',
      model: 'perplexity/pplx-decider-v1.2',
      request: {
        model: 'perplexity/pplx-decider-v1.2',
        state: { rows: [{ n: 1, name: 'Бетон В25 П4 F150 W6', unit: 'м3' }] },
        questions: [
          { id: 'r1', type: 'choice', criteria: [BETON.code, RASTVOR.code, 'none-of-these'] },
        ],
      },
      response: {
        answers: [{ id: 'r1', choice: BETON.code, probabilities: { beton: 0.93, rastvor: 0.04 } }],
        usage: { input_tokens: 930, cost: 0.00003 },
      },
      httpStatus: 200,
      attempts: 1,
      durationMs: 440,
      inputTokens: 930,
      costUsd: 0.00003,
      servedModel: 'perplexity/pplx-decider-v1.2-20261120',
      error: null,
    },
  ],
};
