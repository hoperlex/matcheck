/**
 * Хеш содержимого перемещения для 1С. Устройство — как у приёмок (../content-hash.ts):
 * хешируется явный список полей, по которым 1С проводит документ; каждое поле ответа
 * обязано стоять ровно в одном из двух списков (test/onec-transfer-hash.test.ts).
 *
 * Ядро меняется только новой версией: она один раз вернёт в очередь всё выгруженное.
 */
import { createHash } from 'node:crypto';
import type { OnecTransferBody } from '@matcheck/contracts';
import { canonicalJson, coreProjector } from '../content-hash.js';

export const TRANSFER_HASH_VERSION = 1;
export const TRANSFER_HASH_VERSIONS: readonly number[] = [1];

const END = ['site.code', 'site.fotSiteId', 'holder.kind', 'holder.id', 'holder.inn'];

export const TRANSFER_CORE_PATHS: readonly string[] = [
  'id',
  'displayId',
  'receivedAt',
  'approved',
  'movements[].key',
  ...END.map((p) => `movements[].from.${p}`),
  ...END.map((p) => `movements[].to.${p}`),
  'movements[].lines[].id',
  'movements[].lines[].itemKind',
  'movements[].lines[].name',
  'movements[].lines[].unit',
  'movements[].lines[].qty',
  'movements[].lines[].inventoryNumber',
  'movements[].lines[].serialNumber',
  'movements[].lines[].purpose',
];

const NAME = 'название из справочника: переименование не должно заново рассылать проведённое';
const INFO = 'для сведения, на проводку не влияет';
const DERIVED = 'производное от полей ядра';
const NOT_CONTENT = 'не содержимое перемещения';

export const TRANSFER_EXCLUDED_PATHS: Readonly<Record<string, string>> = {
  documentDate: DERIVED,
  sameSite: DERIVED,
  viaCentral: INFO,
  discrepancy: INFO,
  shippedAt: INFO,
  vehiclePlate: INFO,
  shipmentDisplayId: INFO,
  deliveryDisplayId: INFO,
  'movements[].from.site.name': NAME,
  'movements[].from.holder.name': NAME,
  'movements[].to.site.name': NAME,
  'movements[].to.holder.name': NAME,
  'movements[].lines[].lineNo': 'порядок строк',
  'movements[].lines[].onecNames': 'подсказка для поиска номенклатуры; новая загрузка остатков её меняет',
  'movements[].lines[].okei': 'из справочника единиц, определяется единицей',
  'movements[].lines[].qtyRequested': INFO,
  'movements[].lines[].qtyShipped': INFO,
  'skippedLines[].name': INFO,
  'skippedLines[].unit': INFO,
  'skippedLines[].qty': INFO,
  'skippedLines[].reason': INFO,
  contentHash: NOT_CONTENT,
  hashVersion: NOT_CONTENT,
  'export.state': NOT_CONTENT,
  'export.exportedAt': NOT_CONTENT,
  'export.exportedHash': NOT_CONTENT,
  'export.queueReason': NOT_CONTENT,
  'export.lastError': NOT_CONTENT,
  'export.lastErrorAt': NOT_CONTENT,
};

const project = coreProjector(TRANSFER_CORE_PATHS);

export function transferContentHash(body: OnecTransferBody): string {
  return createHash('sha256')
    .update(`matcheck-onec-transfer-v${TRANSFER_HASH_VERSION}\n`)
    .update(canonicalJson(project(body)))
    .digest('hex');
}
