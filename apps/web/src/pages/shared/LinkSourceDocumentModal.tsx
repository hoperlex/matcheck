import { useMemo, useState } from 'react';
import { ConfigProvider, Modal, Space, Switch, Table, Tag, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import type {
  SourceDirection,
  SourceDocument,
  SourceDocumentListResponseSchema,
} from '@matcheck/contracts';
import type { z } from 'zod';
import { api } from '../../services/api';
import { documentPartyColumns } from '../../shared/ui/documentPartyColumns';
import { useColumnTools, type ToolColumn } from '../../shared/ui/columnTools';
import { useBreakpoint } from '../../shared/hooks/useBreakpoint';
import { useAuthStore } from '../../stores/auth';
import { footerWithError } from '../../shared/ui/workModal';
import { keepWhileSearching } from '../../shared/utils/keepWhileSearching';

type List = z.infer<typeof SourceDocumentListResponseSchema>;

/**
 * Модалка ручной привязки УПД к приёмке/отгрузке «Без документа».
 * Видна только admin/manager (фильтрация по роли — на стороне вызывающей формы).
 * Показывает только непривязанные УПД нужного направления; по умолчанию
 * фильтрует по siteId приёмки/отгрузки, но даёт переключатель «все объекты».
 */
export function LinkSourceDocumentModal({
  open,
  onCancel,
  onPick,
  direction,
  siteId,
  busy,
  error,
}: {
  open: boolean;
  onCancel: () => void;
  onPick: (upd: SourceDocument) => void;
  direction: SourceDirection;
  siteId: string | null;
  busy?: boolean;
  error?: string | null;
}) {
  const [allSites, setAllSites] = useState(false);
  // «Мои» — оставить только УПД, загруженные текущим пользователем
  // (createdByUserId === user.id). По умолчанию выключено — менеджеру
  // обычно нужно видеть весь пул, но при большом списке этот фильтр
  // помогает быстро найти «свои» УПД. EDO/mail-полученные документы
  // имеют createdByUserId=null и при включённом «Мои» отфильтруются.
  const [onlyMine, setOnlyMine] = useState(false);
  // «Несколько поставок» — показывать в том числе уже привязанные УПД,
  // чтобы менеджер мог использовать одну УПД для нескольких приёмок/
  // отгрузок (сценарий: одна УПД на 50 т арматуры доставлена 4-5
  // рейсами). После миграции 0063 UNIQUE по source_document_id снят —
  // бэк больше не блокирует повторную привязку. По умолчанию выключено
  // (поведение 1:1 как раньше). См. комментарий к assertSourcesAvailable*.
  const [multiple, setMultiple] = useState(false);
  const currentUserId = useAuthStore((s) => s.user?.id ?? null);
  const bp = useBreakpoint();

  // Кешируем РАЗНЫЕ ключи под выключенным/включенным «Несколько поставок»
  // — потому что бэк возвращает разные подмножества (unaccepted vs all).
  const listKey = ['source-documents', 'link-upd', direction, multiple ? 'all' : 'unaccepted'] as const;
  const list = useQuery({
    queryKey: listKey,
    queryFn: () => {
      const qs = new URLSearchParams({
        kind: 'upd,transport_waybill,os2_transfer',
        direction,
        // multiple=true → показываем ВСЕ УПД направления (включая уже
        // привязанные к другим приёмкам). По умолчанию unaccepted=true
        // (только свободные) — UX как раньше.
        unaccepted: multiple ? 'false' : 'true',
        limit: '200',
      });
      return api.get<List>(`/source-documents?${qs.toString()}`);
    },
    enabled: open,
    placeholderData: keepWhileSearching(listKey, 3),
  });
  /** Идёт привязка или на экране ещё прежний список — нажимать на строку нельзя. */
  const locked = busy || list.isPlaceholderData;

  const items = list.data?.items ?? [];
  const filtered = useMemo(() => {
    let result = items;
    // Фильтр по объекту (как раньше): УПД того же siteId либо без siteId.
    if (!allSites && siteId) {
      result = result.filter((r) => r.siteId === siteId || r.siteId === null);
    }
    // Фильтр «Мои»: только УПД, загруженные текущим юзером. Если в
    // current user нет id (что не должно случаться при открытой модалке) —
    // фильтр пропускается, чтобы не показать пустой список.
    if (onlyMine && currentUserId) {
      result = result.filter((r) => r.createdByUserId === currentUserId);
    }
    return result;
  }, [items, siteId, allSites, onlyMine, currentUserId]);

  const columns: ToolColumn<SourceDocument>[] = [
    {
      title: 'Номер',
      dataIndex: 'docNumber',
      render: (v: string | null) => <Tag color="blue">{v ?? '— без номера —'}</Tag>,
      tools: { text: (r) => r.docNumber },
    },
    {
      title: 'Дата',
      dataIndex: 'docDate',
      render: (v: string | null) => v ?? '—',
    },
    // Единый набор сторон — как в «Документах» и «Ожидаемых».
    ...documentPartyColumns<SourceDocument>((r) => r),
    {
      title: 'Объект',
      key: 'site',
      render: (_: unknown, r: SourceDocument) => r.siteName ?? '—',
    },
    {
      title: 'Сумма',
      key: 'total',
      render: (_: unknown, r: SourceDocument) => (r.totalSum ? `${r.totalSum} ₽` : '—'),
      tools: { sortValue: (r) => (r.totalSum ? Number(r.totalSum) : null) },
    },
  ];
  // Сортировка и фильтр в колонках — только если сервер отдал все документы
  // (limit 200; в режиме «Несколько поставок» их обычно больше) и не на
  // телефоне, где модалку открывают ради одного тапа по строке.
  const listComplete = (list.data?.total ?? 0) <= items.length;
  const tools = useColumnTools<SourceDocument>({
    columns,
    items: filtered,
    enabled: bp === 'desktop' && listComplete,
  });

  return (
    <Modal
      open={open}
      onCancel={onCancel}
      title="Привязать УПД"
      width="95vw"
      style={{ maxWidth: 'none' }}
      // Высота постоянная (ModalLookStyle): смена переключателя окно не двигает.
      rootClassName="mc-modal-fill"
      styles={{
        // Скролл идёт ВНУТРИ таблицы (scroll.y ниже), а не на уровне body или
        // страницы. overflow не прячем: на невысоком экране пусть лучше появится
        // скролл тела, чем срежется пагинация.
        body: { padding: '12px 16px', display: 'flex', flexDirection: 'column' },
      }}
      footer={error ? footerWithError(error)(null) : null}
      destroyOnClose
      maskClosable={false}
      keyboard={false}
    >
      <Space direction="vertical" size="middle" style={{ width: '100%', flex: 1, minHeight: 0 }}>
        <Space size={24} wrap>
          {siteId ? (
            <Space>
              <Switch checked={allSites} onChange={setAllSites} disabled={busy} />
              <Typography.Text>Показать УПД всех объектов</Typography.Text>
            </Space>
          ) : null}
          {currentUserId ? (
            <Space>
              <Switch checked={onlyMine} onChange={setOnlyMine} disabled={busy} />
              <Typography.Text>Мои</Typography.Text>
            </Space>
          ) : null}
          <Space>
            <Switch checked={multiple} onChange={setMultiple} disabled={busy} />
            <Typography.Text>Несколько поставок</Typography.Text>
          </Space>
        </Space>
        {/* Здесь кликабельна вся строка, и модалку открывают в том числе с
            телефона (КПП, Отгрузка). С общей плотностью (6px) строка была бы
            ~34px — мало для пальца, поэтому на мобильной ширине возвращаем
            крупные отступы: 14px дают ~49px. На десктопе плотность общая. */}
        <ConfigProvider
          theme={{ components: { Table: { cellPaddingBlock: bp === 'mobile' ? 14 : 6 } } }}
        >
          <Table<SourceDocument>
            rowKey="id"
            dataSource={filtered}
            loading={list.isLoading || locked}
            pagination={{ pageSize: 50, showSizeChanger: false }}
            showSorterTooltip={false}
            // Скролл внутри tbody — фиксируем высоту с учётом высот шапки
            // модалки, switch'а «все объекты», заголовка таблицы и пагинации.
            // ~250px суммарно, остальное — данные.
            scroll={{ y: 'calc(100dvh - 260px)' }}
            onRow={(r) => ({
              onClick: () => {
                if (!locked) onPick(r);
              },
              style: { cursor: locked ? 'progress' : 'pointer' },
            })}
            locale={{
              emptyText: list.isLoading
                ? 'Загрузка…'
                : 'Нет свободных УПД для привязки',
            }}
            onChange={tools.onChange}
            columns={tools.columns}
          />
        </ConfigProvider>
        {bp === 'desktop' && !listComplete && (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            Показаны первые {items.length} из {list.data?.total} — сортировка и фильтры в
            заголовках отключены
          </Typography.Text>
        )}
      </Space>
    </Modal>
  );
}
