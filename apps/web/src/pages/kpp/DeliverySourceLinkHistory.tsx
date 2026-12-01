import { Alert, Modal, Table } from 'antd';
import { useQuery } from '@tanstack/react-query';
import type { DeliverySourceLinkEventsResponse } from '@matcheck/contracts';
import { api } from '../../services/api';
import { formatDateTimeRu } from '../../shared/utils/formatRu';

type LinkEvent = DeliverySourceLinkEventsResponse['items'][number];

export function DeliverySourceLinkHistory({
  deliveryId,
  open,
  onClose,
}: {
  deliveryId: string;
  open: boolean;
  onClose: () => void;
}) {
  const history = useQuery({
    queryKey: ['delivery-source-link-events', deliveryId],
    queryFn: () =>
      api.get<DeliverySourceLinkEventsResponse>(`/deliveries/${deliveryId}/source-link-events`),
    enabled: open,
  });
  const rows = history.data?.items ?? [];

  return (
    <Modal title="История привязок" open={open} onCancel={onClose} footer={null} width={720}>
      {history.isError ? (
        <Alert type="error" showIcon message="Не удалось загрузить историю привязок" />
      ) : (
        <Table<LinkEvent>
          size="small"
          rowKey="id"
          dataSource={rows}
          loading={history.isPending}
          locale={{ emptyText: 'Записей о привязках пока нет' }}
          pagination={{ pageSize: 10, hideOnSinglePage: true, showSizeChanger: false }}
          scroll={{ x: 480 }}
          footer={rows.length === 100 ? () => 'Последние 100 записей' : undefined}
          columns={[
            {
              title: 'Когда',
              dataIndex: 'createdAt',
              render: (date: string) => formatDateTimeRu(date),
            },
            {
              title: 'Действие',
              dataIndex: 'action',
              render: (action: LinkEvent['action']) =>
                action === 'linked' ? 'Привязка' : 'Отвязка',
            },
            {
              title: 'Документ',
              render: (_, event) => event.docNumber || event.sourceDocumentId.slice(0, 8),
            },
            { title: 'Кто', dataIndex: 'actorName', render: (name: string | null) => name || '—' },
          ]}
        />
      )}
    </Modal>
  );
}
