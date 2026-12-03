import { FilterSelect } from '../../shared/ui/FilterSelect';

// 4 значения «Тип отгрузки» (shipments.purpose, миграция 0050).
// Источник правды — ShipmentPage.PURPOSE_OPTIONS. Дублирую сюда, чтобы
// не тянуть импорт из крупного lazy-модуля ShipmentPage в фильтры списка.
export const PURPOSE_VALUES = [
  'Вывоз материала',
  'Перемещение на объект',
  'Вывоз мусора',
  'Другое',
] as const;
export type ShipmentPurpose = (typeof PURPOSE_VALUES)[number];

// 4 признака «Признаки» — общие для приёмки и отгрузки.
// Внутри multi-select — AND (требование задачи): «ОС + УПД» =
// есть и ОС, и УПД.
//   assets  — позиция/документ с itemKind='asset' или флаг isAssets,
//             выставленный инспектором в мобиле на 1-м этапе.
//   waybill — привязан source_document с kind='transport_waybill' или
//             'os2_transfer' (ТТН / ОС-2).
//   upd     — привязан source_document с kind='upd' (УПД).
//   transit — флаг inTransit, выставленный инспектором в мобиле
//             на 1-м этапе. У delivery и shipment поля симметричны
//             (миграции 0051 in_transit, 0065 is_assets).
//   doc_attention — разбор документа нашёл расхождение ИЛИ подозрение.
//             Источников три: связанные документы, документы в происхождении
//             позиций и сверка фото документа. Третий не лишний: у 73 приёмок
//             за месяц сигнал есть только там, документа к ним не привязано.
//   edo     — только у приёмки: привязана УПД из Диадока или СБИС
//             (delivery_edo_matches). У отгрузок таких привязок нет, поэтому
//             общий набор FEATURE_VALUES её не содержит.
//   legal_manual — только у приёмки: УПД загружена вручную вместо ЭДО
//             («Загрузить УПД» в окне «+ ЭДО»). В «edo» такие не входят.
export const FEATURE_VALUES = ['assets', 'waybill', 'upd', 'transit', 'doc_attention'] as const;
export const DELIVERY_FEATURE_VALUES = [...FEATURE_VALUES, 'edo', 'legal_manual'] as const;
export type OperationFeature = (typeof DELIVERY_FEATURE_VALUES)[number];
// Обратно-совместимое имя для существующих импортов в ShipmentsHistory.
export type ShipmentFeature = OperationFeature;

const FEATURE_LABELS: Record<OperationFeature, string> = {
  assets: 'ОС',
  waybill: 'Накладные',
  upd: 'УПД',
  transit: 'Транзит',
  // Не «Расхождение»: признак включает и подозрения, у которых арифметика
  // сошлась. Название обещает ровно то, что фильтр отбирает.
  doc_attention: 'Требует проверки',
  edo: 'УПД из ЭДО/СБИС',
  legal_manual: 'УПД вручную',
};

export interface ShipmentFeatureFiltersValue {
  purposes: ShipmentPurpose[];
  features: OperationFeature[];
}

interface Props {
  value: ShipmentFeatureFiltersValue;
  onChange: (patch: Partial<ShipmentFeatureFiltersValue>) => void;
  // Селект «Тип отгрузки» (purpose) — только для отгрузки; у приёмки
  // такого семантического поля нет. По умолчанию true для обратной
  // совместимости с уже существующим вызовом из ShipmentsHistory.
  showPurpose?: boolean;
  // Подмножество признаков, доступных в этом списке. На Ожидаемых
  // (source_documents без поставки) transit/assets смыслово не
  // определены — не показываем их, чтобы пользователь не видел
  // «фильтр работает, но всегда возвращает пусто». По умолчанию —
  // все 4 признака.
  availableFeatures?: ReadonlyArray<OperationFeature>;
}

/**
 * Компактные мультиселекты «Тип отгрузки» и «Признаки» — рендерятся
 * в строке фильтров через ListFilters.tail. На приёмке передаётся
 * showPurpose={false} (там нет purpose-поля у модели). У обоих типов
 * операций «Признаки» работают по симметричным полям delivery/shipment
 * (in_transit, is_assets, item_kind='asset', linked source_documents).
 * Оба поля — общий FilterSelect: фиксированная ширина и «+N» вместо
 * responsive-режима, из-за которого панель пересчитывала ширину на каждый
 * ресайз и дрожала (см. комментарий в FilterSelect).
 */
export function ShipmentFeatureFilters({
  value,
  onChange,
  showPurpose = true,
  availableFeatures = FEATURE_VALUES,
}: Props) {
  const featureOptions = availableFeatures.map((f) => ({
    value: f,
    label: FEATURE_LABELS[f],
  }));
  return (
    <>
      {showPurpose && (
        <FilterSelect
          mode="multiple"
          width={200}
          placeholder="Тип отгрузки"
          value={value.purposes}
          onChange={(v: ShipmentPurpose[]) => onChange({ purposes: v })}
          options={PURPOSE_VALUES.map((p) => ({ value: p, label: p }))}
        />
      )}
      <FilterSelect
        mode="multiple"
        width={180}
        placeholder="Признаки"
        value={value.features}
        onChange={(v: OperationFeature[]) => onChange({ features: v })}
        options={featureOptions}
      />
    </>
  );
}
