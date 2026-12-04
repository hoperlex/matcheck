import { useState } from 'react';
import { Alert, Button, List, Modal, Popconfirm, Space, Typography, message } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuthStore } from '../stores/auth';
import {
  canManageLegacyQueue,
  inspectLegacyQueue,
  transferLegacyQueue,
  type LegacyQueueItem,
} from '../services/legacyQueue';
import { runSync } from '../services/sync';
import { formatDateRu } from '../shared/utils/formatRu';

export const LEGACY_QUEUE_QUERY_KEY = ['local', 'legacy-queue'] as const;
const DISMISS_KEY = 'matcheck.legacyQueue.dismissed';

/** 1 изменение, 2 изменения, 5 изменений. */
export function pluralRu(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

function countText(mutations: number, photos: number): string {
  const parts: string[] = [];
  if (mutations > 0) {
    parts.push(
      `${mutations} ${pluralRu(mutations, 'неотправленное изменение', 'неотправленных изменения', 'неотправленных изменений')}`,
    );
  }
  if (photos > 0) {
    parts.push(
      `${photos} ${pluralRu(photos, 'неотправленное фото', 'неотправленных фото', 'неотправленных фото')}`,
    );
  }
  return parts.join(' и ');
}

export function legacyItemText(item: LegacyQueueItem): string {
  const noun = item.kind === 'shipment' ? 'отгрузка' : 'приёмка';
  const nounGen = item.kind === 'shipment' ? 'отгрузки' : 'приёмки';
  const date = formatDateRu(new Date(item.createdAt).toISOString());
  const title = item.displayId > 0 ? `${noun} №${item.displayId}` : `новая ${noun}`;
  if (item.action === 'delete') {
    return item.displayId > 0
      ? `удаление ${nounGen} №${item.displayId} от ${date}`
      : `удаление ${nounGen} от ${date}`;
  }
  return `${title} от ${date}`;
}

function readDismissed(): boolean {
  try {
    return window.sessionStorage.getItem(DISMISS_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * Неотправленное из прежней общей базы браузера (services/legacyQueue.ts).
 *
 * Всем — только счётчик: от чьего имени сделаны эти правки, новая сборка не
 * знает, поэтому сама их не отправляет и не стирает. Тому, кто последним
 * работал в браузере до обновления, и администратору — «Посмотреть» и
 * «Перенести в мою очередь» с подтверждением: перенесённое уйдёт на сервер от
 * имени переносящего.
 */
export function LegacyQueueBanner(): JSX.Element | null {
  const user = useAuthStore((s) => s.user);
  const qc = useQueryClient();
  const [dismissed, setDismissed] = useState(readDismissed);
  const [viewOpen, setViewOpen] = useState(false);
  const [moving, setMoving] = useState(false);

  const info = useQuery({
    queryKey: [...LEGACY_QUEUE_QUERY_KEY, user?.id ?? null],
    queryFn: inspectLegacyQueue,
    enabled: !!user,
    staleTime: Infinity,
    retry: false,
  });

  const data = info.data;
  if (!user || !data || dismissed) return null;
  const canManage = canManageLegacyQueue(data, user);
  const summary = countText(data.mutations, data.photos);

  const dismiss = () => {
    try {
      window.sessionStorage.setItem(DISMISS_KEY, '1');
    } catch {
      /* скрываем до перезагрузки */
    }
    setDismissed(true);
  };

  const transfer = async () => {
    setMoving(true);
    try {
      const r = await transferLegacyQueue(user.id);
      message.success(
        `Перенесено в вашу очередь: ${countText(r.mutations, r.photos) || 'нечего переносить'}`,
      );
      setViewOpen(false);
      await qc.invalidateQueries({ queryKey: LEGACY_QUEUE_QUERY_KEY });
      // Перенесённое уходит обычным проходом очереди — от имени переносящего.
      void runSync();
    } catch {
      message.error('Не удалось перенести изменения. Попробуйте ещё раз.');
    } finally {
      setMoving(false);
    }
  };

  const transferButton = (
    <Popconfirm
      title="Перенести в вашу очередь?"
      description={`${summary} уйдут на сервер от вашего имени при следующей синхронизации.`}
      okText="Перенести"
      cancelText="Отмена"
      onConfirm={() => void transfer()}
    >
      <Button size="small" type="primary" loading={moving}>
        Перенести в мою очередь
      </Button>
    </Popconfirm>
  );

  return (
    <>
      <Alert
        type="warning"
        showIcon
        style={{ marginBottom: 12 }}
        message={
          canManage ? `${summary} до обновления` : `В браузере ${summary}, сделанных до обновления.`
        }
        description={
          canManage
            ? 'Они остались в прежней общей базе браузера и сами не отправятся.'
            : 'Перенести их может тот, кто работал в этом браузере до обновления, или администратор.'
        }
        action={
          <Space direction="vertical" size={4} align="end">
            {canManage ? (
              <>
                <Button size="small" onClick={() => setViewOpen(true)}>
                  Посмотреть
                </Button>
                {transferButton}
              </>
            ) : null}
            <Button size="small" type="text" onClick={dismiss}>
              {canManage ? 'Оставить' : 'Скрыть'}
            </Button>
          </Space>
        }
      />
      {canManage ? (
        <Modal
          open={viewOpen}
          title="Неотправленное до обновления"
          onCancel={() => setViewOpen(false)}
          footer={[
            <Button key="close" onClick={() => setViewOpen(false)}>
              Закрыть
            </Button>,
            <span key="transfer">{transferButton}</span>,
          ]}
        >
          <List
            size="small"
            dataSource={data.items}
            locale={{ emptyText: 'Правок нет — только фото' }}
            renderItem={(item) => <List.Item>{legacyItemText(item)}</List.Item>}
          />
          {data.photos > 0 ? (
            <Typography.Paragraph type="secondary" style={{ marginTop: 8, marginBottom: 0 }}>
              Плюс {countText(0, data.photos)}.
            </Typography.Paragraph>
          ) : null}
        </Modal>
      ) : null}
    </>
  );
}
