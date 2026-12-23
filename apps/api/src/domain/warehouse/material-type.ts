// Тип материала по счёту 1С (таблица владельца 23.12.2026, план
// temp/transfers-v2/plan-2026-12-23.md, «Тип материала»). Единственное место, где счёт
// превращается в тип: в базе хранится счёт (warehouse_upload_items.account_code), наружу
// отдаётся только тип. По названию материала тип не угадываем.

import { MATERIAL_TYPES, type MaterialType } from '@matcheck/contracts';

/** «М» в 10.М — кириллица, как в 1С. 01.00 и 10.01 — «Строительные» (ответ владельца 23.12). */
const TYPE_ACCOUNTS: Record<MaterialType, readonly string[]> = {
  construction_equipment: ['01.00', '01.01', '01.03', '01.04', '01.05', '01.07', '01.10', '01.11'],
  office_equipment: ['01.08', '01.09'],
  construction_materials: [
    '10.00',
    '10.01',
    '10.02',
    '10.03',
    '10.04',
    '10.05',
    '10.08',
    '10.10.1',
    '10.10.2',
    '10.М',
  ],
  office_materials: ['10.06'],
  low_value: ['10.09'],
  workwear: ['10.10.3'],
};

const TYPE_BY_ACCOUNT = new Map<string, MaterialType>(
  MATERIAL_TYPES.flatMap((t) => TYPE_ACCOUNTS[t].map((a) => [a, t] as const)),
);

/** Все счета, у которых есть тип. */
export const TYPED_ACCOUNTS: readonly string[] = [...TYPE_BY_ACCOUNT.keys()];

/** Длина колонки account_code. */
export const ACCOUNT_CODE_MAX = 16;

/** Счёт для записи: без пробелов по краям, латинская «M» в 10.M — кириллицей. */
export function normalizeAccount(raw: string | null | undefined): string | null {
  const s = (raw ?? '').trim();
  if (!s || s.length > ACCOUNT_CODE_MAX) return null;
  return s === '10.M' ? '10.М' : s;
}

export function accountsOfType(type: MaterialType): readonly string[] {
  return TYPE_ACCOUNTS[type];
}

export function typeOfAccount(account: string | null | undefined): MaterialType | null {
  const a = normalizeAccount(account);
  return a ? (TYPE_BY_ACCOUNT.get(a) ?? null) : null;
}

/** Типы по счетам позиции: без повторов, в порядке MATERIAL_TYPES. */
export function typesOfAccounts(accounts: readonly string[] | null | undefined): MaterialType[] {
  const found = new Set((accounts ?? []).map(typeOfAccount));
  return MATERIAL_TYPES.filter((t) => found.has(t));
}
