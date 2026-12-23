// Переход на одном объекте (0177) внутри системы — обычная пара «приёмка + отгрузка», но
// не приезд и не вывоз машины. Один предикат для всех списков, счётчиков и отчётов по
// операциям и для выдачи планшету; книга «Складов» эти пары учитывает, карточка по
// прямой ссылке открывается.
//
// Кто читает операции и что решено:
//  - «Операции» (списки, счётчики, корзина, выгрузки), отчёты, /sync (дельта и сверка) —
//    исключены этим предикатом;
//  - 1С, «Диспетчер», ЭДО-экспорт — исключают любые перемещения (transfer_id IS NOT NULL);
//  - EstiMat — отказывает любому перемещению; сверка, договоры, документы, машины — идут от
//    документов, которых у перехода нет;
//  - проверки «используется ли запись справочника» (объект, контрагент) — считают всё.

import { sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

const SAME_SITE = (col: string) =>
  `(${col} IS NULL OR NOT EXISTS (SELECT 1 FROM transfers sst WHERE sst.id = ${col} AND sst.from_site_id = sst.to_site_id))`;

/** Для сырого SQL: alias — псевдоним deliveries или shipments в запросе. */
export const notSameSiteTransferRaw = (alias: 'd' | 's'): string => SAME_SITE(`${alias}.transfer_id`);

/** Для drizzle: колонка transfer_id приёмки или отгрузки. */
export const notSameSiteTransfer = (col: AnyPgColumn): SQL =>
  sql`(${col} is null or not exists (select 1 from transfers sst where sst.id = ${col} and sst.from_site_id = sst.to_site_id))`;
