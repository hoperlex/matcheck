// Блокировка ФИО при записи в справочник МОЛ: общая для «Справочники → МОЛ» и импорта из 1С.

import { sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/**
 * Сериализует создание/правку МОЛ с одним ФИО: проверка «такой уже есть» и
 * запись идут под одной advisory-блокировкой, иначе два одновременных POST
 * заводят две ручные записи. Ключ — ФИО в нижнем регистре без крайних
 * пробелов (toLowerCase в JS кириллицу понимает всегда, поэтому одинаковые
 * ФИО в разном регистре берут одну блокировку).
 *
 * Уникального индекса по ФИО нет намеренно: архивная ФОТ-запись и новая
 * ручная с тем же ФИО обязаны уживаться (человек выпал из ФОТ, а принимать
 * материал продолжает). Инвариант «не больше одного активного МОЛ с ФИО»
 * держат POST и PATCH routes/responsiblePersons.ts; синк ФОТ вставляет только
 * ФОТ-записи, импорт остатков из 1С — только выключенные.
 */
export async function lockMolName(tx: Tx, fullName: string): Promise<void> {
  const key = `responsible_person:${fullName.trim().toLowerCase()}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`);
}
