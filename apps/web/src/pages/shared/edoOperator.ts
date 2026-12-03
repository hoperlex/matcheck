/**
 * Подписи операторов ЭДО. Сервер отдаёт код (`provider` учётки, `operator`
 * строки реестра); незнакомый код показывается как есть — новый оператор не
 * должен превращаться в «Диадок» по умолчанию.
 */
const LABELS: Record<string, string> = { diadoc: 'Диадок', sbis: 'СБИС', manual: 'вручную' };
/** Для «ленту …», «из …». */
const GENITIVE: Record<string, string> = { diadoc: 'Диадока', sbis: 'СБИС' };

export function edoOperatorLabel(provider: string | null | undefined): string {
  if (!provider) return 'ЭДО';
  return LABELS[provider] ?? provider;
}

export function edoOperatorGenitive(provider: string | null | undefined): string {
  if (!provider) return 'ЭДО';
  return GENITIVE[provider] ?? provider;
}

/**
 * УПД, загруженная диспетчером вместо УПД из ЭДО («Загрузить УПД» в окне
 * «+ ЭДО»). Сервер отдаёт её в списке привязок ЭДО с оператором `manual`:
 * ведёт она себя как УПД из ЭДО, но подписывать её «ЭДО» нельзя.
 */
export const MANUAL_UPD_OPERATOR = 'manual';

export function isManualUpd(operator: string | null | undefined): boolean {
  return operator === MANUAL_UPD_OPERATOR;
}
