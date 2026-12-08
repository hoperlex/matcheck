/**
 * Ответ `POST /sorting/run` для тестов и стенда скриншотов: строки всех четырёх статусов,
 * категория без подкатегорий (group = subgroup), альтернатива с известным и с незнакомым
 * кодом, отладка с вызовами эмбеддингов и решений. Коды — по правилу транслита справочника
 * (`docs/MATERIAL_CATEGORIES.md`); данные нейтральные.
 */
import type { Classification, ClassificationItem } from '@matcheck/contracts';

const BETON = { code: 'beton_rastvor_puskovaya_smes', name: 'БЕТОН, РАСТВОР, ПУСКОВАЯ СМЕСЬ' };
const METALL = { code: 'metalloprokat', name: 'МЕТАЛЛОПРОКАТ' };
const ARMATURA = { code: 'armatura', name: 'АРМАТУРА' };
const OZELENENIE = { code: 'ozelenenie', name: 'ОЗЕЛЕНЕНИЕ' };

export const SORTING_ITEMS: ClassificationItem[] = [
  {
    rowKey: 'sdi:0001',
    n: 1,
    text: 'Бетон В25 П4 F150 W6',
    unit: 'м3',
    status: 'classified',
    group: BETON,
    subgroup: { code: 'beton', name: 'БЕТОН' },
    confidence: 0.93,
    alternatives: [{ subgroupCode: 'rastvor', confidence: 0.04 }],
    reason: null,
  },
  {
    rowKey: 'sdi:0002',
    n: 2,
    text: 'Арматура А500С d12',
    unit: 'т',
    status: 'classified',
    group: METALL,
    subgroup: ARMATURA,
    confidence: 0.88,
    alternatives: [{ subgroupCode: 'beton', confidence: 0.05 }],
    reason: null,
  },
  {
    rowKey: 'sdi:0003',
    n: 3,
    text: 'Раствор кладочный М150',
    unit: 'м3',
    status: 'low_confidence',
    group: BETON,
    subgroup: { code: 'rastvor', name: 'РАСТВОР' },
    confidence: 0.41,
    alternatives: [
      { subgroupCode: 'beton', confidence: 0.33 },
      { subgroupCode: 'suhie_smesi', confidence: 0.12 },
    ],
    reason: 'below_threshold',
  },
  {
    rowKey: 'sdi:0004',
    n: 4,
    text: 'Газон рулонный',
    unit: 'м2',
    status: 'classified',
    group: OZELENENIE,
    subgroup: OZELENENIE,
    confidence: 0.97,
    alternatives: [],
    reason: null,
  },
  {
    rowKey: 'sdi:0005',
    n: 5,
    text: 'Услуги манипулятора',
    unit: 'час',
    status: 'unclassified',
    group: null,
    subgroup: null,
    confidence: null,
    alternatives: [],
    reason: 'none',
  },
  {
    rowKey: 'sdi:0006',
    n: 6,
    text: 'Анкер клиновой 10х100',
    unit: null,
    status: 'error',
    group: null,
    subgroup: null,
    confidence: null,
    alternatives: [],
    reason: 'missing_answer',
  },
];

export function sortingClassification(over: Partial<Classification> = {}): Classification {
  return {
    status: 'ok',
    classifier: {
      service: 'openrouter_decisions',
      decisionModel: 'perplexity/pplx-decider-v1.2',
      embeddingModel: 'google/gemini-embedding-001',
      shortlistK: 8,
      directoryVersion: 'sha256:5f1c0e9a7b2d4c6e8f0a1b3c5d7e9f1a3b5c7d9e1f3a5b7c9d1e3f5a7b9c1d3e',
      activeOptions: 91,
      thresholdLowConfidence: 0.6,
    },
    summary: { total: 6, classified: 3, lowConfidence: 1, unclassified: 1, errors: 1 },
    items: SORTING_ITEMS,
    usage: { calls: 2, inputTokens: 1830, costUsd: 0.00006 },
    durationMs: 1400,
    error: null,
    ...over,
  };
}

export const SORTING_DEBUG: NonNullable<Classification['debug']> = {
  calls: [
    {
      kind: 'embeddings',
      purpose: 'rows',
      chunk: 0,
      url: 'https://openrouter.ai/api/v1/embeddings',
      model: 'google/gemini-embedding-001',
      request: {
        model: 'google/gemini-embedding-001',
        input: SORTING_ITEMS.map((i) => i.text),
      },
      response: { model: 'google/gemini-embedding-001', dimensions: 3072, rows: 6 },
      httpStatus: 200,
      attempts: 1,
      durationMs: 420,
      inputTokens: 96,
      costUsd: 0.000002,
      servedModel: 'google/gemini-embedding-001',
      error: null,
    },
    {
      kind: 'decisions',
      purpose: 'rows',
      chunk: 0,
      url: 'https://openrouter.ai/api/alpha/decisions',
      model: 'perplexity/pplx-decider-v1.2',
      request: {
        model: 'perplexity/pplx-decider-v1.2',
        state: SORTING_ITEMS.map((i) => ({ n: i.n, name: i.text, unit: i.unit })),
        questions: [{ id: 'q1', type: 'choice', criteria: ['beton', 'rastvor', 'none-of-these'] }],
      },
      response: {
        answers: [{ id: 'q1', choice: 'beton', probabilities: { beton: 0.93, rastvor: 0.04 } }],
        usage: { input_tokens: 1734, cost: 0.000058 },
      },
      httpStatus: 200,
      attempts: 2,
      durationMs: 960,
      inputTokens: 1734,
      costUsd: 0.000058,
      servedModel: 'perplexity/pplx-decider-v1.2-20261120',
      error: null,
    },
  ],
  shortlists: [
    {
      rowKey: 'sdi:0001',
      n: 1,
      options: [
        { code: 'beton', distance: 0.112 },
        { code: 'rastvor', distance: 0.204 },
      ],
    },
    {
      rowKey: 'sdi:0003',
      n: 3,
      options: [
        { code: 'rastvor', distance: 0.151 },
        { code: 'beton', distance: 0.163 },
        { code: 'suhie_smesi', distance: 0.198 },
      ],
    },
  ],
};
