import { Tag, Tooltip } from 'antd';
import { useNavigate } from 'react-router-dom';

/**
 * Тег перемещения в списках и карточках операций (0172): «Перемещение № N»
 * (клик — карточка заявки), повторное оформление и автоотгрузка — пометкой.
 * Старая отгрузка «Перемещение на объект» без заявки — «Перемещение (старое)».
 */
export function TransferTag({
  transfer,
  legacyPurpose,
}: {
  transfer?: { id: string; displayId: number; duplicate: boolean; auto?: boolean } | null;
  legacyPurpose?: string | null;
}): JSX.Element | null {
  const navigate = useNavigate();
  if (transfer) {
    const suffix = transfer.duplicate ? ' · повтор' : transfer.auto ? ' · по приёмке' : '';
    return (
      <Tooltip
        title={
          transfer.duplicate
            ? 'Повторное оформление — для сверки, в учёт не идёт'
            : 'Открыть заявку на перемещение'
        }
      >
        <Tag
          color={transfer.duplicate ? 'purple' : 'cyan'}
          style={{ cursor: 'pointer', marginInlineEnd: 0 }}
          onClick={(e) => {
            e.stopPropagation();
            navigate(`/operations?type=transfer&transfer=${transfer.id}`);
          }}
        >
          Перемещение №{'\u00a0'}
          {transfer.displayId}
          {suffix}
        </Tag>
      </Tooltip>
    );
  }
  if (legacyPurpose === 'Перемещение на объект') {
    return (
      <Tooltip title="Оформлено до заявок на перемещение: получатель не указан">
        <Tag style={{ marginInlineEnd: 0 }}>Перемещение (старое)</Tag>
      </Tooltip>
    );
  }
  return null;
}
