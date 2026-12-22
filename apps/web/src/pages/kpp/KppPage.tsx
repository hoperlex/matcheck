import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Alert,
  Button,
  Col,
  Collapse,
  Dropdown,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Row,
  Select,
  Space,
  Spin,
  Switch,
  Tooltip,
  Typography,
  Upload,
  message,
} from 'antd';
import type { TableProps, UploadProps } from 'antd';
import dayjs from 'dayjs';
import {
  ArrowLeftOutlined,
  CameraOutlined,
  DeleteOutlined,
  DownOutlined,
  DownloadOutlined,
  PlusOutlined,
  UndoOutlined,
} from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  allowedDeliveryPurposes,
  deliveryRecipientKind,
  reconcileDeliveryPurpose,
} from '@matcheck/contracts';
import type {
  Counterparty,
  ResponsiblePerson,
  Delivery,
  DeliveryContractChanged,
  DeliveryContractResponse,
  DeliveryPurpose,
  DeliveryStatusCode,
  DeliverySupplierOrder,
  DeliverySupplierOrdersResponse,
  OperationSourceDocument,
  Site,
  SourceDocument,
  SourceDocumentDetail,
  Status,
  UnlinkSourceBody,
} from '@matcheck/contracts';
import { api, apiDownload, ApiError, ConflictError } from '../../services/api';
import { useAuthStore } from '../../stores/auth';
import { usePermissions } from '../../shared/hooks/usePermissions';
import { SYSTEM_SITE_ID } from '../../lib/db';
import { capturePhoto, onPhotoUploadSettled } from '../../services/photoPipeline';
import {
  applyLocalEdit,
  effectiveState,
  enqueueMutation,
  getDelivery,
  hardDeleteDelivery,
  dropLocalRecipient,
  markDeletion as markDeliveryDeletion,
  unmarkDeletion as unmarkDeliveryDeletion,
  upsertServerSnapshot,
} from '../../services/deliveries';
import { PendingDeletionTag } from '../../shared/ui/PendingDeletionTag';
import { runSync } from '../../services/sync';
import { flushMutation, withQueueLock, type MutationResult } from '../../services/mutationQueue';
import { describeEmptyNames } from '../../shared/utils/emptyItemNames';
import { sourceKindLabel } from '../../shared/utils/sourceKindLabel';
import { EditableItemName } from '../shared/EditableItemName';
import { itemNameLock } from '../shared/itemNameLock';
import { shouldReplaceItems } from '../shared/itemsHydration';
import { withDb } from '../../lib/db';
import { localCacheEnabled } from '../../lib/localCache';
import { reportPhotoCaptureError } from '../../services/photoCaptureError';
import { StickyPageHeader } from '../../shared/ui/StickyPageHeader';
import { InlineEditChip } from '../../shared/ui/InlineEditChip';
import {
  HEADER_BUTTON_CHIP_STYLE,
  HeaderAddButton,
  HeaderChip,
  HeaderRow,
  OperationHeader,
} from '../../shared/ui/HeaderChip';
import { FlagChip } from '../../shared/ui/FlagChip';
import { ReviewControls } from '../../shared/ui/ReviewControls';
import { DispatcherCheckControl } from '../../shared/ui/DispatcherCheckControl';
import { useBreakpoint } from '../../shared/hooks/useBreakpoint';
import { DeliveriesHistory } from './DeliveriesHistory';
import { SourceDocumentOriginalModal } from '../shared/SourceDocumentOriginalModal';
import { isManualUpd } from '../shared/edoOperator';
import { DeliverySourceLinkHistory } from './DeliverySourceLinkHistory';
import { ExpectedUpds } from './ExpectedUpds';
import { PhotoGallery, type GalleryPhoto } from './PhotoGallery';
import { PhotoViewedCounter } from './PhotoViewedCounter';
import { formatStageTime } from './stageTime';
import { SupplierChip, useSupplierDisplayName } from '../shared/SupplierChip';
import { RecipientSuggestionHint } from './RecipientSuggestionHint';
import { pickUpdSupplierName, updSupplierEditTarget } from '../shared/updSupplierName';
import { LinkSourceDocumentModal } from '../shared/LinkSourceDocumentModal';
import { LinkEdoDocumentModal, type EdoSection } from './LinkEdoDocumentModal';
import { LinkSupplierOrderModal } from './LinkSupplierOrderModal';
import { SupplierOrderChip } from './SupplierOrderChip';
import { DeliverySupplierOrdersBlock } from './DeliverySupplierOrdersBlock';
import { useDeliverySupplierOrders } from './useDeliverySupplierOrders';
import { ContractChip } from './ContractChip';
import { DocumentContractControl } from './DocumentContractControl';
import { contractQueryKeys, LinkContractModal } from './LinkContractModal';
import { useDeliveryContract } from './useDeliveryContract';
import { LinkedEdoChips, type LinkedEdoDocument } from './LinkedEdoChips';
import { computeVatSum, toNum } from './itemMoney';
import {
  invalidateEdoItems,
  invalidateEdoItemsOnMarksChange,
  useDeliveryEdoItems,
  type EdoItemsEntry,
} from './useDeliveryEdoItems';
import { useDeliveryEdoShared } from './useDeliveryEdoShared';
import { useReconciliationSources } from './useReconciliationSources';
import {
  buildReconViews,
  ReconCardLine,
  reconHasDiscrepancy,
  reconHasNotices,
  ReconNotices,
  ReconSectionBody,
  reconSectionColumns,
  withReconSummary,
} from './reconciliationColumns';
import { ShareEdoModal } from './ShareEdoModal';
import { edoMatchesForSection, edoMatchesWithoutSection } from './edoSectionMatches';
import { scanBlockHeading } from './edoComposition';
import { ExpenseDocumentMenu } from './ExpenseControls';
import {
  DeliveryEdoOnlyBlocks,
  DeliveryEdoSectionBody,
  edoCountLabel,
  useFactPanels,
} from './DeliveryEdoSectionBody';
import { parseDeliveryComment } from '../../shared/utils/parseDeliveryComment';
import {
  formatMoneyRu,
  inputNumberFormatterRu,
  inputNumberParserRu,
} from '../../shared/utils/formatRu';
import { PageTabs, type PageTabItem } from '../../shared/ui/PageTabs';
import { UnitSelect } from '../../shared/ui/UnitSelect';
import { operationsListQuery, readOperationsFilters } from '../operations/operationsQuery';
import {
  closedOperationListUrl,
  purgedOperationListUrl,
  savedOperationListUrl,
} from '../operations/savedOperationListUrl';
import { OperationItemsSections } from '../shared/OperationItemsSections';
import { OperationDocumentValidationAlert } from '../shared/OperationDocumentValidationAlert';
import { OperationDocumentsChips } from '../shared/OperationDocumentsChips';
import { advanceItemsVersion, countItemsByDocument } from '../shared/itemsVersion';
import { RecipientPicker } from './RecipientPicker';
import {
  DocumentRecipientChips,
  type DocumentPurposePatch,
  type DocumentRecipientPatch,
} from './DocumentRecipientChips';
import {
  DELIVERY_PURPOSE_LABELS,
  DELIVERY_PURPOSE_OPTIONS,
} from '../../shared/utils/deliveryPurpose';
import {
  PurposeDirectoryMark,
  purposeButtonColor,
  purposeDirectoryState,
  purposeMenuLabel,
} from './purposeDirectoryHint';

type DraftItem = {
  clientKey: string;
  // id строки на сервере (delivery_items.id). null — строка только что
  // добавлена в UI и ещё не сохранена. Кнопка удаления по нему выбирает
  // UX-режим (несохранённые удаляются сразу, сохранённые — через Popconfirm),
  // и он же уходит в save-payload: upsert устроен как DELETE + INSERT, и
  // сервер по этому id переносит происхождение строки (см. buildPatch).
  serverId: string | null;
  // Происхождение: документ, из которого приехала строка. По нему карточка
  // раскладывает материалы на блоки «Материалы · УПД № …». Для существующей
  // строки сервер значение из запроса игнорирует и берёт своё, для новой —
  // принимает, но только в пределах привязанных документов.
  sourceDocumentId: string | null;
  sourceDocumentItemId: string | null;
  lineNo: number;
  nameRaw: string;
  qtyPlanned: string | null;
  qtyActual: string | null;
  unit: string;
  materialId: string | null;
  // Поддержка ОС в позициях; стикер AssetTag отображается при itemKind='asset'.
  itemKind: 'material' | 'asset';
  assetId: string | null;
  inventoryNumber: string | null;
  serialNumber: string | null;
  volumeM3: string | null;
  massKg: string | null;
  // Финансовый снимок из УПД. vatSum пересчитывается на лету при сохранении
  // из (qtyActual ?? qtyPlanned) × price × vatRate / 100.
  price: string | null;
  vatRate: string | null;
  vatSum: string | null;
  volumeConfidence: 'low' | 'medium' | 'high' | null;
  groupName: string | null;
};

type ListTab = 'expected' | 'accepted';

const trimQty = (s: string) => (s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s);

function formatMolDate(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(d);
}

function newKey(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Компактный inline-label для полей шапки. Мелкий шрифт, серый цвет —
 * заметен, но не съедает место как antd Form.Item label или Card title.
 */

/**
 * Edit-режим приёмки. Прежде это была отдельная страница `/kpp?delivery=…`,
 * сейчас может рендериться внутри большой `<Modal>` на `/operations`
 * (см. OperationsPage). Пропс `embedded=true` скрывает внутренний
 * заголовок (Title + back-button) — Modal рисует свой.
 *
 * Списочный режим переехал в OperationsPage; KppPage без edit-параметров
 * редиректит сюда через KppGuard в router.tsx.
 */
export default function KppPage({ embedded = false }: { embedded?: boolean }) {
  const navigate = useNavigate();
  const isDesktop = useBreakpoint() === 'desktop';
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  const deliveryId = params.get('delivery');
  const fromAccepted = params.get('from') === 'accepted';
  const tab: ListTab = params.get('tab') === 'accepted' ? 'accepted' : 'expected';
  // replace: «Назад» браузера после закрытия не должен снова открывать карточку.
  const closeDelivery = () =>
    navigate(closedOperationListUrl(params, 'delivery'), { replace: true });
  // Режим «новой несохранённой формы»: запись в IDB/БД ещё не создана.
  // UUID лежит в deliveryId, а флаг new=1 отключает deliveryQuery и активирует
  // ветку creation в save-mutation (первый «Сохранить» создаёт документ filled).
  const isNew = params.get('new') === '1';
  // «Новая приёмка → Ручной внос»: приёмка без машины одним этапом, как форма
  // «Ручной внос» на планшете. «Сохранить» создаёт её сразу «Подтверждено МОЛ».
  const isManualNew = isNew && params.get('manual') === '1';
  const updIdFromUrl = params.get('upd');

  // Для inspector_kpp объект фиксирован значением из БД; селект блокируется,
  // а сервер всё равно перепишет siteId в запросе на сохранение.
  const authUser = useAuthStore((s) => s.user);
  const isInspector = authUser?.role === 'inspector_kpp';
  const inspectorSiteId = isInspector ? (authUser?.siteId ?? null) : null;
  const inspectorWithoutSite = isInspector && !inspectorSiteId;
  // Подрядчик: read-only + справочники закрыты. Не грузим справочные запросы,
  // чипы disabled, кнопки записи/загрузки фото скрыты; имена берём из DTO.
  const isContractor = authUser?.role === 'contractor';

  // Права редактора — по матрице. Отдельные возможности там, где у маршрута
  // свой allow-list: флаги, привязка УПД и подстановка поставщика открыты уже
  // admin/manager, а загрузка кадра — ещё и инспектору. Спрашивать одну ячейку
  // мало: роль с выданным create, но без edit, увидела бы правку, а с одним
  // edit — загрузку фото; часть кнопок отвечала бы 403.
  const { can, hasCapability } = usePermissions();
  const canEditDelivery = can('operations.deliveries', 'edit');
  const canChoosePurpose =
    ['admin', 'manager', 'monitor'].includes(authUser?.role ?? '') &&
    can('operations.deliveries', 'review');
  const canEditFlags = canEditDelivery && hasCapability('operations.edit.flags');
  const canLinkUpd = canEditDelivery && hasCapability('operations.edit.link_source');
  const canUnlinkUpd = canEditDelivery && hasCapability('operations.edit.unlink_source');
  const canPickSupplier = canEditDelivery && hasCapability('operations.edit.supplier_directory');
  // Подрядчик выбирается из справочника заказчика через from-directory —
  // у маршрута свой allow-list (admin/manager + расширение правки).
  const canPickContractor = hasCapability('operations.edit.contractor_directory');
  // Общий получатель сохраняется сразу (PATCH /deliveries/:id/recipient) — у
  // существующей приёмки и при праве. Возможность общая с отгрузками и
  // выдаётся за любой из маршрутов, поэтому нужна и правка самой страницы (как
  // у canEditFlags). Черновик и роль без права — прежний режим: выбор живёт в
  // форме до «Сохранить» (жалоба мониторинга 18.11.2026 — там он и терялся).
  const recipientImmediate =
    !!deliveryId && !isNew && canEditDelivery && hasCapability('operations.edit.recipient');
  // Заказы поставщикам из EstiMat: видны всем, кто видит карточку, кроме
  // подрядчика (суммы и поставщики заказа — не для него); привязывают те, кому
  // открыт маршрут привязки (admin/manager и расширение правки).
  const canViewSupplierOrders = !isContractor && hasCapability('operations.view.supplier_orders');
  const canLinkSupplierOrder =
    canEditDelivery && !isContractor && hasCapability('operations.edit.supplier_order');
  // Договор 1С: виден всем, кто видит карточку, кроме подрядчика; выбирают те,
  // кому открыт маршрут выбора (admin/manager и Мониторинг с правом правки).
  const canViewContract = !isContractor && hasCapability('operations.view.contract');
  const canLinkContract = canEditDelivery && !isContractor && hasCapability('operations.edit.contract');
  // Поставщик привязанного УПД правится в самом документе — правом карточки
  // документа, как стороны (PATCH /source-documents/:id, documents.list:edit):
  // админ и Мониторинг с выданной ячейкой.
  const canEditUpdSupplier = can('documents.list', 'edit') && !isContractor;
  const canUploadPhoto =
    can('operations.deliveries', 'create') && hasCapability('operations.photo.upload');

  /**
   * Просмотр оригинала документа поверх карточки.
   *
   * Данные (originalDoc) и видимость (originalOpen) разделены намеренно:
   * rc-dialog вызывает afterClose только при переходе open true→false. Если
   * закрытие сразу обнуляет документ, компонент размонтируется без перехода —
   * фокус не вернётся на внешнюю модалку, и следующий ESC не закроет приёмку.
   */
  const [originalDoc, setOriginalDoc] = useState<OperationSourceDocument | null>(null);
  const [originalOpen, setOriginalOpen] = useState(false);
  const openOriginalDocument = (document: OperationSourceDocument) => {
    setOriginalDoc(document);
    setOriginalOpen(true);
  };
  /**
   * Узел внутри модалки «Приёмка». Нужен, чтобы после закрытия вложенного
   * окна вернуть фокус на её .ant-modal-wrap (см. PhotoGallery): и триггер в
   * Popover, и сама Modal живут в порталах, поэтому найти внешнюю обёртку
   * через closest от них нельзя.
   */
  const formRootRef = useRef<HTMLDivElement>(null);

  const [items, setItems] = useState<DraftItem[]>([]);
  /**
   * В форме есть правка позиций, которую сервер ещё не подтвердил.
   *
   * Карточка поллит /deliveries/:id раз в 5 секунд, и у приёмки в
   * confirmed_mol любой сдвиг серверного updatedAt перегидратирует items с
   * новыми clientKey. Пока человек печатает, это стирает набранное прямо
   * из-под рук. Сбрасываем только по подтверждению сервера (server_acked):
   * после локальной постановки в очередь снимок ещё старый, и следующий
   * поллинг вернул бы прежний текст.
   */
  const itemsDirtyRef = useRef(false);
  // То же для получателя в прежнем режиме «до Сохранить»: пока выбор не ушёл
  // на сервер, перечитка формы его не трогает. В режиме «сразу» не нужен —
  // там получатель всегда с сервера.
  const recipientDirtyRef = useRef(false);
  // Версия приёмки, которой соответствуют строки формы (см. shared/itemsVersion.ts).
  // Её, а не версию поллинга, отправляют «Сохранить» и отвязка с удалением.
  const itemsVersionRef = useRef<number | null>(null);
  // Inline-edit названия материала: clientKey строки в режиме правки. Само
  // правило «можно ли править» — в pages/shared/itemNameLock.ts, общее для
  // таблицы, карточного режима и отгрузки. Держать состояние здесь, а не внутри
  // ячейки, обязательно: гидратация пересоздаёт clientKey строк.
  const [editingNameKey, setEditingNameKey] = useState<string | null>(null);
  const [plate, setPlate] = useState('');
  const [comment, setComment] = useState('');
  const [siteId, setSiteId] = useState<string | null>(inspectorSiteId);
  // Получатель приёмки: подрядчик ИЛИ МОЛ собственной бригады. CHECK на сервере
  // не позволяет заполнить оба одновременно. Переключатель — Segmented в карточке.
  const [recipientKind, setRecipientKind] = useState<'counterparty' | 'mol'>('counterparty');
  const [contractorId, setContractorId] = useState<string | null>(null);
  // Имя подрядчика, только что выбранного из справочника: операционный список
  // перезапрашивается после резолюции, и до ответа чип показал бы старое имя.
  // Привязано к id — устаревшее значение ни с чем не совпадёт, сброс не нужен.
  const [pickedContractor, setPickedContractor] = useState<{ id: string; name: string } | null>(
    null,
  );
  const [recipientMolId, setRecipientMolId] = useState<string | null>(null);
  // Выбор признака до сохранения нового получателя. Обычная правка уже
  // сохранённого получателя по-прежнему идёт точечным PATCH.
  const [pendingPurpose, setPendingPurpose] = useState<DeliveryPurpose | null>(null);
  const [selectedUpd, setSelectedUpd] = useState<SourceDocument | null>(null);
  const [linkUpdOpen, setLinkUpdOpen] = useState(false);
  const [linkHistoryOpen, setLinkHistoryOpen] = useState(false);
  const [linkEdoOpen, setLinkEdoOpen] = useState(false);
  const [linkOrderOpen, setLinkOrderOpen] = useState(false);
  // Окно выбора договора 1С: для какой области открыто. documentId = null —
  // общий договор приёмки, иначе — договор документа (режим «разные
  // получатели»); edoMatchId — договор УПД из ЭДО без скана (тот же режим,
  // 0152); label — «УПД № …» для заголовка окна.
  const [contractTarget, setContractTarget] = useState<{
    documentId: string | null;
    edoMatchId?: string | null;
    label: string | null;
  } | null>(null);
  // Блок материалов, к которому подбирается УПД из ЭДО; null — к приёмке
  // целиком. При закрытии не сбрасывается, чтобы заголовок окна не менялся
  // во время анимации — следующее открытие всё равно его задаёт.
  const [linkEdoSection, setLinkEdoSection] = useState<EdoSection | null>(null);
  // «К другим приёмкам»: данные и видимость раздельно — данные чистятся в
  // afterClose, иначе окно размонтировалось бы без анимации закрытия.
  const [shareEdo, setShareEdo] = useState<LinkedEdoDocument | null>(null);
  const [shareEdoOpen, setShareEdoOpen] = useState(false);
  const [linkUpdError, setLinkUpdError] = useState<string | null>(null);
  const [linkEdoError, setLinkEdoError] = useState<string | null>(null);

  // Эти хуки должны быть ДО любых early-return'ов ниже по компоненту
  // (см. строки `if (deliveryId && !loadedDelivery) return …` и
  // `if (deliveryId) return …`). Иначе порядок хуков меняется между
  // list- и edit-режимом и React даёт error #310 (Rendered fewer hooks
  // than during the previous render). `trashOn` / `isAdminUser` —
  // derived, не хуки, но логически живут вместе с useEffect ниже.
  const [exporting, setExporting] = useState(false);
  const trashOn = params.get('trash') === '1';
  const isAdminUser = authUser?.role === 'admin';
  // Корзина — только для admin. Если manager введёт ?trash=1 в URL руками,
  // сбрасываем параметр (DeliveriesHistory читает trash из URL).
  useEffect(() => {
    if (!isAdminUser && trashOn) {
      const p = new URLSearchParams(params);
      p.delete('trash');
      setParams(p, { replace: true });
    }
  }, [isAdminUser, trashOn, params, setParams]);

  // ID приёмки, для которой уже выполнили первичную гидратацию формы из server data.
  // Защищает локальные правки (plate/comment/items) от затирания при рефетче
  // ['deliveries', id] — рефетч происходит, например, после загрузки/удаления фото.
  const hydratedIdRef = useRef<string | null>(null);

  // Сбрасываем локальное состояние при выходе из формы. Для inspector_kpp
  // siteId восстанавливается из назначенного объекта (не очищается).
  useEffect(() => {
    if (!deliveryId) {
      itemsDirtyRef.current = false;
      itemsVersionRef.current = null;
      setItems([]);
      setPlate('');
      setComment('');
      setSiteId(inspectorSiteId);
      setRecipientKind('counterparty');
      setContractorId(null);
      setRecipientMolId(null);
      setSelectedUpd(null);
      hydratedIdRef.current = null;
    }
  }, [deliveryId, inspectorSiteId]);

  const sitesQuery = useQuery({
    queryKey: ['sites', { activeOnly: true, limit: 200 }],
    queryFn: () => api.get<{ items: Site[]; total: number }>('/sites?activeOnly=true&limit=200'),
    enabled: !isContractor,
  });

  const counterpartiesQuery = useQuery({
    queryKey: ['counterparties', 'contractor'],
    queryFn: () =>
      api.get<{ items: Counterparty[]; total: number }>(
        '/counterparties?limit=500&role=contractor',
      ),
    enabled: !isContractor,
  });
  // Все активные МОЛ: зеркало ФОТ и заведённые вручную в Справочники → МОЛ
  // (кладовщики, которых в ФОТ нет). Тот же запрос и ключ кэша, что у
  // ResponsiblePersonSelect в документах.
  const responsiblePersonsQuery = useQuery({
    queryKey: ['responsible-persons', 'active'],
    queryFn: () =>
      api.get<{ items: ResponsiblePerson[]; total: number }>(
        '/responsible-persons?activeOnly=true&limit=500',
      ),
    enabled: !isContractor,
  });

  const sites = sitesQuery.data?.items ?? [];
  const counterparties = counterpartiesQuery.data?.items ?? [];
  const responsiblePersons = responsiblePersonsQuery.data?.items ?? [];

  const deliveryQuery = useQuery({
    queryKey: ['deliveries', deliveryId],
    queryFn: async (): Promise<Delivery> => {
      if (!deliveryId) throw new Error('no delivery id');
      try {
        const remote = await api.get<Delivery>(`/deliveries/${deliveryId}`);
        await upsertServerSnapshot([remote]);
        return remote;
      } catch (err) {
        // Offline или 404 — отдаём локальный snapshot, если он есть
        const local = await getDelivery(deliveryId);
        const eff = local ? effectiveState(local) : null;
        if (eff) return eff;
        throw err;
      }
    },
    // В режиме isNew записи на сервере и в IDB ещё нет — запрос дал бы 404
    // и завис бы в isLoading. Форма работает только с локальным state.
    enabled: !!deliveryId && !isNew,
    // Пока форма приёмки открыта — поллим каждые 5 сек. Это гарантированный
    // fallback к SSE-инвалидации (см. services/invalidation.ts): в проде
    // events-stream может молчать из-за прокси/буферизации/cookie, а ждать
    // 60-секундный syncLoop для прихода stage2-комментария, обновлённых
    // материалов или статуса confirmed_mol от мобильного — слишком долго.
    // Запросы /deliveries/:id лёгкие; react-query сам остановит polling,
    // когда вкладка скрыта (refetchIntervalInBackground=false по умолчанию).
    refetchInterval: 5000,
  });

  const edoMatchesQuery = useQuery({
    queryKey: ['delivery-edo-matches', deliveryId],
    queryFn: () => api.get<{ items: LinkedEdoDocument[] }>(`/deliveries/${deliveryId}/edo-matches`),
    enabled: !!deliveryId && !isNew && canLinkUpd,
  });
  // Заказы EstiMat — свой запрос с опросом раз в 30 с (см. хук).
  const supplierOrdersQuery = useDeliverySupplierOrders(
    deliveryId,
    !isNew && canViewSupplierOrders,
  );
  // Договор 1С — свой запрос с опросом раз в 30 с (см. хук).
  const contractQuery = useDeliveryContract(deliveryId, !isNew && canViewContract);
  const contract = contractQuery.data?.contract ?? null;
  // Строки УПД из ЭДО — основной список блока материалов (DeliveryEdoSectionBody).
  // Запрос на каждую привязку; без привязок (и без права на них) — ни одного.
  const edoItemsByMatch = useDeliveryEdoItems(deliveryId, edoMatchesQuery.data?.items ?? []);
  // Та же УПД в других приёмках — их факт для строки «Факт по всем».
  const edoShared = useDeliveryEdoShared(deliveryId, edoMatchesQuery.data?.items ?? []);
  // Подблок «Факт приёмки» в блоке с ЭДО: раскрыт или нет (см. useFactPanels).
  const factPanels = useFactPanels();

  // Лёгкие count-запросы для счётчиков на вкладках Ожидаемые/Принятые.
  // ОБЯЗАТЕЛЬНО объявляются вместе с остальными хуками — выше любых early
  // return'ов формы. Иначе при переходе между списком и карточкой меняется
  // количество вызванных хуков (React error #300). limit=1 — сервер вернёт
  // только total, тело ответа крошечное.
  const expectedCountQuery = useQuery({
    queryKey: ['source-documents', 'unaccepted-upd-count', 'inbound'],
    queryFn: () =>
      api.get<{ total: number }>(
        '/source-documents?kind=upd,transport_waybill,os2_transfer&direction=inbound&unaccepted=true&limit=1',
      ),
  });
  const acceptedCountQuery = useQuery({
    queryKey: ['deliveries', 'count', 'active'],
    queryFn: () => api.get<{ total: number }>('/deliveries?limit=1'),
  });

  // Детали УПД для преднаполнения формы в режиме isNew. Сначала пробуем IndexedDB
  // (его наполняет pullSync), при пустом кеше — серверный fallback. Грузится один
  // раз на updIdFromUrl, после чего гидратация заполняет items/contractor/site.
  const newFromUpdQuery = useQuery({
    // ОТДЕЛЬНЫЙ ключ от ['source-document', id]: там queryFn всегда ходит в
    // сеть, а здесь сначала читается снимок из IndexedDB (его наполняет
    // pullSync) — это работает офлайн на планшете КПП. Один ключ на два разных
    // queryFn означал бы, что содержимое кэша зависит от того, какой компонент
    // смонтировался первым.
    queryKey: ['source-document-offline', updIdFromUrl],
    queryFn: async (): Promise<SourceDocumentDetail> => {
      if (!updIdFromUrl) throw new Error('no upd id');
      const cached = localCacheEnabled()
        ? await withDb((dbi) => dbi.get('source_documents', updIdFromUrl))
        : undefined;
      if (cached) return cached;
      return await api.get<SourceDocumentDetail>(`/source-documents/${updIdFromUrl}`);
    },
    enabled: isNew && !!updIdFromUrl,
  });

  // Производное значение: react-query — единственный источник истины для
  // загруженной приёмки. Использование useState + setLoadedDelivery в useEffect
  // приводило к гонке рендера (data уже есть, isLoading=false, но state ещё null).
  // В режиме isNew серверной записи ещё нет — собираем «виртуальный» Delivery
  // из дефолтов, чтобы существующий JSX (status, photos, version и т. д.) работал
  // без переписки. Фактические items/plate/comment живут в локальном state формы.
  const virtualDelivery: Delivery | null = useMemo(() => {
    if (!isNew || !deliveryId) return null;
    // До первого «Сохранить» статус виртуальной приёмки — not_filled
    // независимо от наличия УПД. Признак «без документа» отображается
    // отдельным тегом и вычисляется из sourceDocumentIds.
    const initialStatus: Status = {
      id: '',
      entityType: 'delivery',
      code: 'not_filled',
      label: 'Не оформлена',
      color: 'orange',
      sortOrder: 10,
    };
    return {
      id: deliveryId,
      // displayId назначается БД при INSERT через sequence (см. миграцию
      // 0059). У виртуальной (ещё не сохранённой) приёмки его нет;
      // ставим 0 как маркер «не присвоено», UI просто не показывает
      // «#0» в заголовке для isNew (см. OperationsPage title).
      displayId: 0,
      status: initialStatus,
      siteId: inspectorSiteId ?? SYSTEM_SITE_ID,
      supplierId: null,
      contractorId: null,
      recipientMolId: null,
      vehiclePlate: null,
      driverName: null,
      arrivedAt: null,
      inspectorId: authUser?.id ?? null,
      comment: null,
      inTransit: false,
      isAssets: false,
      isManual: isManualNew,
      confirmedByMolUserId: null,
      confirmedByMolUserEmail: null,
      confirmedByMolAt: null,
      pendingDeletionAt: null,
      pendingDeletionByUserId: null,
      pendingDeletionByUserEmail: null,
      pendingDeletionReason: null,
      version: 0,
      sourceDocumentIds: updIdFromUrl ? [updIdFromUrl] : [],
      sourceShipmentId: null,
      sourceShipmentShippedAt: null,
      sourceShipmentSiteId: null,
      sourceShipmentSiteCode: null,
      items: [],
      photos: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }, [isNew, isManualNew, deliveryId, inspectorSiteId, updIdFromUrl, authUser?.id]);
  const loadedDelivery: Delivery | null = virtualDelivery ?? deliveryQuery.data ?? null;
  // Ручной внос: без машины и госномера (сервер ставит флаг только при создании).
  const isManualEntry = isManualNew || loadedDelivery?.isManual === true;

  // Локальные IDB-записи фото для приёмки. Параллельно с серверным delivery.photos:
  // свежеснятое фото появляется в IDB немедленно (через capturePhoto), а в delivery.photos —
  // только после S3-upload + следующего pullSync. Чтобы превью не «пропадало» между этими
  // моментами, мерджим оба источника по id.
  const localPhotosQuery = useQuery({
    queryKey: ['photos-local', 'delivery', deliveryId],
    queryFn: async (): Promise<GalleryPhoto[]> => {
      if (!deliveryId || !localCacheEnabled()) return [];
      const all = await withDb((dbi) =>
        dbi.transaction('photos').store.index('byDelivery').getAll(deliveryId),
      );
      return all
        .filter((p) => p.operationKind === 'delivery')
        .map((p) => ({
          id: p.id,
          kind: p.kind,
          stage: p.stage,
          s3Key: p.s3Key ?? '',
          thumbS3Key: p.thumbS3Key ?? null,
          contentHash: p.contentHash ?? null,
          takenAt: new Date(p.takenAt).toISOString(),
          // Раньше здесь безусловно проставлялось непустое значение, чтобы
          // PhotoThumb не рисовал «Загружается…» поверх готового превью. Побочный
          // эффект: провалившаяся отправка выглядела как успешная, и фото молча
          // оставалось только в браузере. Теперь честно: подтверждено — только
          // когда реально уехало. Состояние «есть blob, но ещё не ушло» галерея
          // различает по localThumb и lastUploadError.
          uploadedAt: p.uploaded ? new Date(p.takenAt).toISOString() : null,
          uploadState: p.uploadState,
          uploadAttempts: p.uploadAttempts,
          nextRetryAt: p.nextRetryAt,
          lastUploadError: p.lastUploadError,
        }));
    },
    enabled: !!deliveryId,
  });

  // Фоновый цикл retryPendingUploads (из runSync) меняет локальный id на
  // серверный, ничего не зная про react-query. Без этой подписки после удачного
  // фонового ретрая в галерее оставались бы сразу два фото: серверное и
  // осиротевшая локальная копия под старым id.
  useEffect(() => {
    if (!deliveryId) return;
    return onPhotoUploadSettled((operationKind, operationId) => {
      if (operationKind !== 'delivery' || operationId !== deliveryId) return;
      void queryClient.invalidateQueries({ queryKey: ['photos-local', 'delivery', deliveryId] });
      void queryClient.invalidateQueries({ queryKey: ['deliveries', deliveryId] });
    });
  }, [deliveryId, queryClient]);

  // В статусе confirmed_mol приёмка фактически read-only от мобилы —
  // юзер на портале её не редактирует. Поэтому при любом серверном
  // обновлении (поллинг ловит новый updatedAt) безопасно пересинхронизировать
  // local state: items/comment/plate/получатель. Без этого после Завершить
  // 2 Этап в мобиле материалы на портале «замораживались» до F5, хотя фото
  // и распарсенный comment подхватывались автоматически.
  const lastSyncedUpdatedAtRef = useRef<string | null>(null);
  // Госномер и комментарий, какими их последний раз взяли с сервера. Перечитка
  // заменяет поле, только если человек его не менял: иначе PATCH соседнего чипа
  // (признак, флаги, получатель), сдвинувший updatedAt, стирал набранное.
  const hydratedHeaderRef = useRef<{ plate: string; comment: string } | null>(null);

  useEffect(() => {
    const d = deliveryQuery.data;
    if (!d) return;

    // Условие гидратации:
    // 1) первая загрузка приёмки (deliveryId сменился);
    // 2) приёмка в confirmed_mol И серверный updatedAt сдвинулся —
    //    мобила что-то изменила (items, comment, поля), нужно подхватить.
    const isFirstHydration = hydratedIdRef.current !== d.id;
    const isReadOnlyConfirmed = d.status.code === 'confirmed_mol';
    const hasNewServerSnapshot =
      isReadOnlyConfirmed && lastSyncedUpdatedAtRef.current !== d.updatedAt;

    if (isFirstHydration || hasNewServerSnapshot) {
      // Другая приёмка — прежняя правка к ней отношения не имеет.
      if (isFirstHydration) itemsDirtyRef.current = false;
      hydratedIdRef.current = d.id;
      lastSyncedUpdatedAtRef.current = d.updatedAt;
      if (isFirstHydration) setPendingPurpose(null);
      const serverPlate = d.vehiclePlate ?? '';
      const serverComment = d.comment ?? '';
      const prevHeader = isFirstHydration ? null : hydratedHeaderRef.current;
      if (prevHeader) {
        setPlate((cur) => (cur === prevHeader.plate ? serverPlate : cur));
        setComment((cur) => (cur === prevHeader.comment ? serverComment : cur));
      } else {
        setPlate(serverPlate);
        setComment(serverComment);
      }
      hydratedHeaderRef.current = { plate: serverPlate, comment: serverComment };
      // siteId/contractorId подхватываются один раз — последующее редактирование
      // ведётся через локальный state. Для inspector_kpp siteId всегда фиксирован
      // на назначенном объекте.
      if (isInspector) {
        setSiteId(inspectorSiteId);
      } else {
        setSiteId((prev) => prev ?? (d.siteId === SYSTEM_SITE_ID ? null : d.siteId));
      }
      // Восстановление получателя: если в БД заполнен recipientMolId — это МОЛ,
      // иначе counterparty (даже если contractorId = null). Значение сервера
      // берётся целиком — прежнее `prev ??` при смене вида оставляло старое и
      // сбрасывало выбор человека. Несохранённый выбор (режим «до Сохранить»)
      // не трогаем; в режиме «сразу» получателя ведёт эффект синхронизации
      // (иначе опрос со старым снимком посреди PATCH откатил бы выбранное).
      if (isFirstHydration) recipientDirtyRef.current = false;
      if (!recipientImmediate && !recipientDirtyRef.current) {
        if (d.recipientMolId) {
          setRecipientKind('mol');
          setRecipientMolId(d.recipientMolId);
          setContractorId(null);
        } else {
          setRecipientKind('counterparty');
          setContractorId(d.contractorId ?? null);
          setRecipientMolId(null);
        }
      }
      // Позиции не трогаем, пока в форме есть неотправленная правка: иначе
      // поллинг стирает набранный текст (правило — shared/itemsHydration.ts).
      if (
        shouldReplaceItems({
          isFirstHydration,
          hasNewServerSnapshot,
          hasUnsavedItemEdits: itemsDirtyRef.current,
        })
      ) {
        itemsVersionRef.current = d.version;
        setItems(
          d.items.map((it, idx) => ({
            clientKey: newKey(),
            serverId: it.id,
            sourceDocumentId: it.sourceDocumentId ?? null,
            sourceDocumentItemId: it.sourceDocumentItemId ?? null,
            lineNo: idx + 1,
            nameRaw: it.nameRaw,
            qtyPlanned: it.qtyPlanned,
            qtyActual: it.qtyActual,
            unit: it.unit,
            materialId: it.materialId,
            itemKind: it.itemKind,
            assetId: it.assetId,
            inventoryNumber: it.inventoryNumber,
            serialNumber: it.serialNumber,
            volumeM3: it.volumeM3 ?? null,
            massKg: it.massKg ?? null,
            price: it.price ?? null,
            vatRate: it.vatRate ?? null,
            vatSum: it.vatSum ?? null,
            volumeConfidence: it.volumeConfidence ?? null,
            groupName: it.groupName ?? null,
          })),
        );
      }
    }
    // Подгрузка выбранного УПД идемпотентна по флагу !selectedUpd — оставляем
    // вне условия гидратации, чтобы она сработала и после первого получения данных,
    // и после смены selectedUpd.
    // Документ, который больше не привязан (отвязали или открыли другую приёмку
    // без закрытия карточки), тоже перечитываем: по нему чип «Поставщик»
    // показывает имя из УПД, а сброс selectedUpd есть только при закрытии.
    if (
      d.sourceDocumentIds.length > 0 &&
      (!selectedUpd || !d.sourceDocumentIds.includes(selectedUpd.id))
    ) {
      api
        .get<SourceDocument>(`/source-documents/${d.sourceDocumentIds[0]}`)
        .then(setSelectedUpd)
        .catch(() => undefined);
    }
  }, [deliveryQuery.data, selectedUpd, isInspector, inspectorSiteId, recipientImmediate]);

  // Гидратация формы в режиме isNew по выбранному УПД. items/contractorId/siteId
  // подставляются из SourceDocumentDetail один раз — далее редактирование идёт
  // через локальный state. hydratedIdRef защищает от повторного затирания
  // пользовательских правок при рефетче (тот же приём, что и для серверного d).
  useEffect(() => {
    if (!isNew || !deliveryId) return;
    const detail = newFromUpdQuery.data;
    if (!detail) return;
    if (hydratedIdRef.current === deliveryId) return;
    hydratedIdRef.current = deliveryId;
    setPendingPurpose(null);
    setSelectedUpd(detail);
    if (!isInspector) {
      setSiteId((prev) => prev ?? (detail.siteId === SYSTEM_SITE_ID ? null : detail.siteId));
    }
    // Получатель из УПД (диспетчер указал при загрузке): МОЛ имеет приоритет
    // над контрагентом, симметрично восстановлению из БД выше.
    if (detail.recipientMolId) {
      setRecipientKind('mol');
      setRecipientMolId((prev) => prev ?? detail.recipientMolId);
      setContractorId(null);
    } else {
      setContractorId((prev) => prev ?? detail.contractorId ?? null);
    }
    setItems(
      detail.items.map((it, idx) => ({
        clientKey: newKey(),
        // Это items УПД (sourceDocument), а не БД-строки приёмки.
        // На момент prefill приёмки эти строки ещё не сохранены как
        // delivery_items — serverId=null до первого сохранения.
        serverId: null,
        // Происхождение проставляем сразу: приёмка создаётся из этого
        // документа, и без него сервер запишет строки как «без привязки» —
        // createDelivery берёт происхождение только из запроса.
        sourceDocumentId: detail.id,
        sourceDocumentItemId: it.id,
        lineNo: idx + 1,
        nameRaw: it.nameRaw,
        qtyPlanned: it.qty,
        qtyActual: it.qty,
        unit: it.unit,
        materialId: it.materialId ?? null,
        itemKind: 'material' as const,
        assetId: null,
        inventoryNumber: null,
        serialNumber: null,
        volumeM3: it.volumeM3 ?? null,
        massKg: it.massKg ?? null,
        price: it.price ?? null,
        vatRate: it.vatRate ?? null,
        vatSum: it.vatSum ?? null,
        volumeConfidence: it.volumeConfidence ?? null,
        groupName: it.groupName ?? null,
      })),
    );
  }, [isNew, deliveryId, newFromUpdQuery.data, isInspector]);

  /**
   * Открывает форму новой пустой приёмки. UUID генерируется клиентом и кладётся в URL
   * под флагом new=1. Запись в IndexedDB и на сервере появится только при первом
   * нажатии «Сохранить» — до этого момента форма существует только как React state.
   */
  const createBlank = () => {
    if (inspectorWithoutSite) {
      message.error('Объект не назначен — обратитесь к администратору');
      return;
    }
    const id = crypto.randomUUID();
    setPendingPurpose(null);
    navigate(`/operations?type=delivery&delivery=${id}&new=1`);
  };

  /**
   * Открывает форму новой приёмки, преднаполненной из выбранного УПД. Детали УПД
   * (items, supplierId, contractorId) подгружаются уже внутри формы по флагу new=1
   * и updIdFromUrl. Черновик в IDB/БД до явного «Сохранить» не создаётся.
   */
  const createFromUpd = (upd: SourceDocument) => {
    if (inspectorWithoutSite) {
      message.error('Объект не назначен — обратитесь к администратору');
      return;
    }
    const id = crypto.randomUUID();
    setPendingPurpose(null);
    navigate(`/operations?type=delivery&delivery=${id}&new=1&upd=${upd.id}`);
  };

  // Фабрика photoProps под конкретный stage ('before' = 1 Этап,
  // 'after' = 2 Этап). Веб даёт менеджеру явный выбор этапа, чтобы он
  // мог добавить фото в правильный раздел независимо от статуса
  // приёмки (раньше stage маппился по status.code — но это путало,
  // если статус приёмки ещё не дошёл до confirmed_mol, а нужно
  // дослать фото 2 Этапа после фактической подписи МОЛ).
  const makePhotoProps = (stage: 'before' | 'after'): UploadProps => ({
    accept: 'image/*',
    capture: 'environment',
    showUploadList: false,
    beforeUpload: async (file) => {
      if (!deliveryId) return false;
      try {
        const { uploadPromise } = await capturePhoto(
          'delivery',
          deliveryId,
          file,
          // Тип по этапу, симметрично мобиле: 1 Этап (before) — «cargo»
          // (груз/документ), 2 Этап (after) — «vehicle» (машина). Это же
          // включает подпись «Груз/машина» в галерее 2 Этапа (showLabels).
          stage === 'after' ? 'vehicle' : 'cargo',
          stage,
          // Новая форма до первого «Сохранить»: записи нет ни на сервере, ни в
          // IndexedDB — фото ждёт создания приёмки (см. operationAwaitsCreation).
          { operationIsNew: isNew },
        );
        // Локальный список фото перечитывается сразу из IDB, серверный delivery.photos —
        // после отправки и следующего pullSync. Галерея мерджит оба источника по id.
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ['photos-local', 'delivery', deliveryId] }),
          queryClient.invalidateQueries({ queryKey: ['deliveries', deliveryId] }),
        ]);
        // Тост — по факту отправки, а не по факту сохранения в IDB. Раньше здесь
        // безусловно писалось «Фото добавлено», и провалившаяся загрузка выглядела
        // успешной. Инвалидацию делает подписка onPhotoUploadSettled ниже — она
        // отрабатывает и на успехе, и на ошибке, и на фоновом ретрае.
        void uploadPromise.then((outcome) => {
          if (outcome.ok) {
            message.success(`Фото добавлено к ${stage === 'before' ? '1 Этапу' : '2 Этапу'}`);
          } else if ('deferred' in outcome) {
            message.info('Фото сохранено в браузере, отправится после сохранения приёмки');
          } else {
            message.error('Фото сохранено в браузере, но не отправлено — повторим автоматически');
          }
        });
        void runSync();
      } catch (err) {
        message.error(reportPhotoCaptureError(err, { operationKind: 'delivery', stage }));
      }
      return false;
    },
  });

  const photoPropsStage1 = makePhotoProps('before');
  const photoPropsStage2 = makePhotoProps('after');
  // Кнопка «Добавить фото: 2 этап» доступна, как только 1 Этап оформлен
  // (status filled), и остаётся доступной после подтверждения МОЛ
  // (confirmed_mol). Это даёт менеджеру дослать фото 2 Этапа с портала
  // (например, «машина уже уехала»), не дожидаясь подписи МОЛ. В not_filled
  // (1 Этап ещё не сдан) кнопка остаётся заблокированной.
  const stage2Enabled =
    loadedDelivery?.status.code === 'filled' || loadedDelivery?.status.code === 'confirmed_mol';

  const updateField = (key: string, patch: Partial<DraftItem>) => {
    itemsDirtyRef.current = true;
    setItems((prev) => prev.map((it) => (it.clientKey === key ? { ...it, ...patch } : it)));
  };

  // Удаление строки материала из локального state. Сохранение приёмки
  // (POST /deliveries) делает wipe-and-reinsert по deliveryId, поэтому
  // удаление здесь автоматически прорастает на сервер при следующем save.
  // Для несохранённых (serverId=null) строк удаляется сразу — у пользователя
  // нет данных, которые он мог бы потерять. Для сохранённых вызывающий код
  // обязан показать Popconfirm (см. ниже в колонке actions).
  const removeItem = (key: string) => {
    itemsDirtyRef.current = true;
    setItems((prev) => prev.filter((it) => it.clientKey !== key));
  };

  // «Удалить материалы» в блоке отвязанного документа: строки, оставленные при
  // отвязке, уходят разом. Применяется так же, как корзина у строки, —
  // следующим «Сохранить».
  const removeSectionItems = (sourceDocumentId: string) => {
    itemsDirtyRef.current = true;
    setItems((prev) => prev.filter((it) => it.sourceDocumentId !== sourceDocumentId));
  };

  /**
   * Новая строка материала. `sourceDocumentId` — блок, в который её добавили:
   * кнопка живёт в заголовке блока документа, и позиция, которой не хватило в
   * распознавании этой УПД, должна остаться под её подписью. Сервер примет
   * такое происхождение только для связанного документа, поэтому у блоков
   * отвязанных документов кнопки нет.
   */
  const addItem = (sourceDocumentId: string | null = null) => {
    itemsDirtyRef.current = true;
    setItems((prev) => [
      ...prev,
      {
        clientKey: newKey(),
        serverId: null,
        sourceDocumentId,
        sourceDocumentItemId: null,
        // Номер — от максимума, а не от длины списка: после удаления строки
        // длина повторяет уже занятый номер, и в БД оказывались две строки с
        // одним line_no. Порядок выдачи (ORDER BY line_no) переставал быть
        // определённым, и строки прыгали между рефетчами.
        lineNo: prev.reduce((max, it) => Math.max(max, it.lineNo), 0) + 1,
        nameRaw: '',
        qtyPlanned: null,
        qtyActual: null,
        unit: 'шт',
        materialId: null,
        itemKind: 'material',
        assetId: null,
        inventoryNumber: null,
        serialNumber: null,
        volumeM3: null,
        massKg: null,
        price: null,
        vatRate: null,
        vatSum: null,
        volumeConfidence: null,
        groupName: null,
      },
    ]);
  };

  const buildPatch = (nextCode: DeliveryStatusCode): Partial<Delivery> => {
    if (!loadedDelivery) throw new Error('Приёмка ещё не загружена');
    const nextStatus: Status = { ...loadedDelivery.status, code: nextCode };
    // Если серверный comment структурирован (multiline «1 Этап:…/2 Этап:…»
    // от мобильного клиента), отправляем его как есть, минуя local state.
    // Иначе мы рискуем затереть свежее обновление от мобилы (2 Этап,
    // дописанный после открытия страницы): refetch не обновляет local
    // state, save отправил бы устаревший текст.
    const serverComment = loadedDelivery.comment ?? '';
    const serverParsed = parseDeliveryComment(serverComment);
    const effectiveComment = serverParsed.hasStructure ? serverComment || null : comment || null;
    // Ручной внос — один момент на приход и подтверждение (как на планшете).
    // При повторном «Сохранить» офлайн applyLocalEdit оставит первый (keepIfSet).
    const operationAt = new Date().toISOString();
    return {
      status: nextStatus,
      siteId: siteId ?? loadedDelivery.siteId,
      // Поставщик — собственное поле операции: его правит чип «Поставщик»
      // (PATCH /supplier-from-directory). Из документа он берётся только при
      // создании приёмки из УПД; у существующей перезаписывать его «первым
      // документом» нельзя — документов может быть несколько.
      supplierId: (isNew ? selectedUpd?.supplierId : null) ?? loadedDelivery.supplierId ?? null,
      // В режиме «сразу» получателя в правке нет: он уже записан отдельным
      // PATCH, и upsert уйдёт с keepRecipient (services/deliveries.ts) — форма,
      // устаревшая хоть на секунду, не вернёт прежнее значение.
      ...(!recipientImmediate && {
        contractorId: recipientKind === 'counterparty' ? contractorId : null,
        recipientMolId: recipientKind === 'mol' ? recipientMolId : null,
      }),
      ...(pendingPurpose !== null && canChoosePurpose && { purpose: pendingPurpose }),
      vehiclePlate: isManualNew ? null : plate || null,
      arrivedAt: isManualNew ? operationAt : (loadedDelivery.arrivedAt ?? operationAt),
      ...(isManualNew && { isManual: true, confirmedByMolAt: operationAt }),
      comment: effectiveComment,
      // Набор связей существующей приёмки upsert на сервере не меняет, но это
      // же значение ложится в локальный overlay — и до отправки очереди
      // карточка показывала бы один документ из четырёх (видно офлайн).
      // Ветка с selectedUpd нужна только первому сохранению новой приёмки:
      // createDelivery берёт связи из запроса.
      sourceDocumentIds: isNew && selectedUpd ? [selectedUpd.id] : loadedDelivery.sourceDocumentIds,
      // Фильтра пустых названий здесь больше нет: он молча удалял позицию
      // вместе с количеством, ценой и привязкой к документу. Инвариант держат
      // проверка в persistStatus и trim().min(1) в контракте.
      items: items.map((i) => {
        const computed = computeVatSum(i);
        return {
          // Существующая строка уходит со СВОИМ id из БД, а не со свежим
          // случайным. Upsert позиций устроен как DELETE + INSERT, и сервер
          // по этому id переносит происхождение строки (source_document_id,
          // см. domain/operations/item-origin.ts). Со случайным id сервер
          // строку не узнаёт и вынужден сопоставлять её по названию, единице
          // и номеру — а переименование или сдвиг номера после удаления
          // соседней строки такое сопоставление рвут, и привязка к УПД
          // теряется. В БД присланный id не пишется (его генерирует
          // Postgres), так что для новой строки годится любой валидный uuid.
          id: i.serverId ?? crypto.randomUUID(),
          // Происхождение новой строки: сервер примет его только в пределах
          // документов, привязанных к приёмке; у существующей строки возьмёт
          // сохранённое и присланное проигнорирует.
          sourceDocumentId: i.sourceDocumentId,
          sourceDocumentItemId: i.sourceDocumentItemId,
          itemKind: i.itemKind,
          materialId: i.itemKind === 'asset' ? null : i.materialId,
          assetId: i.itemKind === 'asset' ? i.assetId : null,
          inventoryNumber: i.inventoryNumber,
          serialNumber: i.serialNumber,
          nameRaw: i.nameRaw,
          qtyPlanned: i.qtyPlanned,
          qtyActual: i.qtyActual,
          unit: i.unit,
          comment: null,
          lineNo: i.lineNo,
          volumeM3: i.volumeM3,
          massKg: i.massKg,
          price: i.price,
          vatRate: i.vatRate,
          vatSum: computed !== null ? computed.toFixed(2) : (i.vatSum ?? null),
          volumeConfidence: i.volumeConfidence,
          groupName: i.groupName,
        };
      }),
    };
  };

  /**
   * Сохранение приёмки. Возвращает ИСХОД отправки, а не void: «Сохранено»
   * нельзя показывать, пока сервер не подтвердил запись — при конфликте версий
   * правка не применяется, и молчаливый зелёный тост врал бы человеку.
   *
   * Проверка пустых названий живёт здесь, а не на кнопке «Сохранить»: этот же
   * persistStatus вызывает подтверждение МОЛ, и проверка на одной кнопке
   * оставила бы вторую дверь открытой.
   */
  const persistStatus = async (nextCode: DeliveryStatusCode): Promise<MutationResult> => {
    if (!loadedDelivery) throw new Error('Приёмка ещё не загружена');
    const emptyNames = describeEmptyNames({ items, documents: sectionDocuments });
    if (emptyNames.length > 0) {
      throw new Error(`Заполните название материала — ${emptyNames.join('; ')}`);
    }
    const patch = buildPatch(nextCode);
    // Новый ручной внос/вынос: момент операции первого «Сохранить» не
    // перезаписывается повторным — в очередь уйдёт первый (как на планшете).
    if (isManualNew)
      await applyLocalEdit(loadedDelivery.id, patch, ['arrivedAt', 'confirmedByMolAt']);
    else await applyLocalEdit(loadedDelivery.id, patch);
    const mutationId = crypto.randomUUID();
    await enqueueMutation({
      id: mutationId,
      kind: 'delivery_upsert',
      entityId: loadedDelivery.id,
      // Версия строк формы, а не поллинга (см. shared/itemsVersion.ts). У нового
      // черновика её нет — сервер для создания версию не сверяет.
      baseVersion: itemsVersionRef.current ?? loadedDelivery.version,
      payload: null,
    });
    const result = await flushMutation(mutationId);
    if (result.outcome === 'server_acked') {
      itemsDirtyRef.current = false;
      recipientDirtyRef.current = false;
      // Ждём свежий snapshot через pullSync. Без него invalidateQueries в
      // onSuccess делает refetch /deliveries раньше, чем изменения доехали, и
      // таблица показывает старый siteId/contractorId до F5.
      await runSync();
    }
    return result;
  };

  /**
   * Общая реакция на исход сохранения. Успех уводит в список, всё остальное
   * оставляет человека в карточке — правка ещё не на сервере, и уходить с ней
   * нельзя.
   */
  const handlePersistResult = (result: MutationResult, successText: string): void => {
    if (result.outcome === 'server_acked') {
      message.success(successText);
      void queryClient.invalidateQueries({ queryKey: ['deliveries'] });
      void queryClient.invalidateQueries({ queryKey: ['reports', 'operations-counters'] });
      // replace: «Назад» не должен снова открывать форму — у новой приёмки
      // это была бы форма с уже использованным id.
      navigate(savedOperationListUrl(params, 'delivery'), { replace: true });
      return;
    }
    if (result.outcome === 'queued') {
      message.warning('Сохранено на устройстве. Отправим на сервер, как появится связь');
      return;
    }
    if (result.outcome === 'conflict') {
      message.error('Приёмку изменили на другом устройстве. Откройте карточку заново');
      return;
    }
    message.error(result.error?.message ?? 'Сервер отклонил сохранение');
  };

  const save = useMutation({
    mutationFn: async () => {
      if (!loadedDelivery) throw new Error('Приёмка ещё не загружена');
      // Обычное «Сохранить» не должно «понижать» подтверждённый документ.
      // Без УПД оформить как filled нельзя — сервер всё равно понизит,
      // но локальный optimistic-state должен совпадать.
      //
      // Наличие документов берём из списка связей приёмки, а не из загруженного
      // selectedUpd: у мультидок-приёмки он лишь один из нескольких, а после
      // отвязки последнего документа оставался бы загруженным и держал filled.
      // Сервер понижение всё равно отбивает (status-guard), но локальный
      // optimistic-state показал бы «Не оформлена» до следующего pullSync.
      // Ручной внос — один этап: сразу «Подтверждено МОЛ», как на планшете.
      if (isManualNew) return persistStatus('confirmed_mol');
      const currentCode = loadedDelivery.status.code as DeliveryStatusCode;
      const hasDocuments =
        (isNew ? selectedUpd !== null : loadedDelivery.sourceDocumentIds.length > 0) ||
        currentCode === 'filled';
      const nextCode: DeliveryStatusCode =
        currentCode === 'confirmed_mol' ? 'confirmed_mol' : hasDocuments ? 'filled' : 'not_filled';
      return persistStatus(nextCode);
    },
    onSuccess: (result) => handlePersistResult(result, 'Приёмка сохранена'),
    onError: (err: Error) => message.error(err.message),
  });

  const confirmMol = useMutation({
    mutationFn: async () => persistStatus('confirmed_mol'),
    onSuccess: (result) => handlePersistResult(result, 'Приёмка подтверждена МОЛ'),
    onError: (err: Error) => message.error(err.message),
  });

  // Ручная привязка УПД к существующей приёмке (только admin/manager).
  // Использует выделенный endpoint POST /deliveries/:id/link-source —
  // он атомарно (1) INSERT в delivery_sources и (2) MERGE items УПД к
  // существующим (с дедупом по nameRaw+unit+qty), НЕ удаляя ручные
  // материалы и НЕ меняя статус приёмки (важно для приёмок, уже
  // подтверждённых МОЛ через мобильное приложение). Старый путь POST
  // /deliveries с items:[] делал destructive replace и сбрасывал
  // подтверждение МОЛ — это уничтожало строки, добавленные в мобиле
  // на 1/2 этапах. IDB не трогаем: операция на портале, локальный
  // snapshot инспектора обновится при следующем pullSync.
  const linkUpd = useMutation({
    mutationFn: async (upd: {
      id: string;
      /** Осознанная вторая приёмка по уже занятой машине — после подтверждения. */
      allowSecondOperation?: boolean;
    }): Promise<Delivery> => {
      if (!loadedDelivery) throw new Error('Приёмка ещё не загружена');
      return await api.post<Delivery>(`/deliveries/${loadedDelivery.id}/link-source`, {
        sourceDocumentId: upd.id,
        ...(upd.allowSecondOperation ? { allowSecondOperation: true } : {}),
      });
    },
    onSuccess: async (dto, upd) => {
      await upsertServerSnapshot([dto]);
      message.success('УПД привязана');
      void queryClient.invalidateQueries({ queryKey: ['delivery-source-link-events', dto.id] });
      invalidateContractInns();
      setLinkUpdOpen(false);
      setLinkUpdError(null);
      // Раньше здесь стоял hydratedIdRef.current = null — принудительная
      // перегидратация формы серверным снимком. Пока кнопка «Привязать» была
      // видна только у приёмки без документов, правок в таблице обычно не было.
      // Теперь документ можно добавить к уже заполненной приёмке, и сброс
      // затирал бы несохранённые «Факт»/цены. Поэтому домерживаем: link-source
      // вставляет строки строго в конец, поэтому достаточно добавить те, чьих
      // serverId ещё нет в форме.
      //
      // Только строки привязанного документа: чужие (сохранение планшета или
      // другой вкладки) молча влились бы в форму, а удалённые в ней, но ещё не
      // сохранённые строки вернулись бы. С этим ограничением форма при ответе
      // на «версия + 1» в точности повторяет сервер, и версию можно сдвинуть.
      setItems((prev) => {
        const known = new Set(prev.map((it) => it.serverId).filter((id): id is string => !!id));
        const added = dto.items
          .filter((it) => it.sourceDocumentId === upd.id && !known.has(it.id))
          .map((it, idx) => ({
            clientKey: newKey(),
            serverId: it.id,
            sourceDocumentId: it.sourceDocumentId ?? null,
            sourceDocumentItemId: it.sourceDocumentItemId ?? null,
            lineNo: prev.reduce((max, r) => Math.max(max, r.lineNo), 0) + idx + 1,
            nameRaw: it.nameRaw,
            qtyPlanned: it.qtyPlanned,
            qtyActual: it.qtyActual,
            unit: it.unit,
            materialId: it.materialId,
            itemKind: it.itemKind,
            assetId: it.assetId,
            inventoryNumber: it.inventoryNumber,
            serialNumber: it.serialNumber,
            volumeM3: it.volumeM3 ?? null,
            massKg: it.massKg ?? null,
            price: it.price ?? null,
            vatRate: it.vatRate ?? null,
            vatSum: it.vatSum ?? null,
            volumeConfidence: it.volumeConfidence ?? null,
            groupName: it.groupName ?? null,
          }));
        return added.length > 0 ? [...prev, ...added] : prev;
      });
      itemsVersionRef.current = advanceItemsVersion(itemsVersionRef.current, dto.version);
      void queryClient.invalidateQueries({ queryKey: ['deliveries', deliveryId] });
      void queryClient.invalidateQueries({ queryKey: ['deliveries'] });
      void queryClient.invalidateQueries({ queryKey: ['reports', 'operations-counters'] });
      void queryClient.invalidateQueries({ queryKey: ['source-documents'] });
    },
    onError: (err: Error, upd) => {
      // Машина документа уже в другой приёмке (протокол «одна машина — одна
      // приёмка»): вторую — только осознанно, после подтверждения.
      if (err instanceof ApiError && err.code === 'group_claimed' && !upd.allowSecondOperation) {
        Modal.confirm({
          title: err.message,
          content: 'Привязать документ и к этой приёмке? Машина окажется в двух приёмках.',
          okText: 'Всё равно привязать',
          cancelText: 'Отмена',
          onOk: () => linkUpd.mutate({ ...upd, allowSecondOperation: true }),
        });
        return;
      }
      setLinkUpdError(err.message);
    },
  });

  const pickSourceDocument = (document: SourceDocument) => {
    if (!loadedDelivery) return;

    const warnings: string[] = [];
    const received = dayjs(loadedDelivery.arrivedAt ?? loadedDelivery.createdAt);
    if (document.docDate) {
      const issued = dayjs(document.docDate);
      if (issued.isAfter(received, 'day')) {
        warnings.push(
          `Дата документа ${issued.format('DD.MM.YYYY')} позже даты приёмки ${received.format('DD.MM.YYYY')}.`,
        );
      }
    }
    if (
      loadedDelivery.supplierId &&
      document.supplierId &&
      loadedDelivery.supplierId !== document.supplierId
    ) {
      warnings.push('Поставщик в документе отличается от поставщика приёмки.');
    }
    if (warnings.length === 0) {
      linkUpd.mutate(document);
      return;
    }

    Modal.confirm({
      title: 'Проверьте документ перед привязкой',
      content: (
        <ul>
          {warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      ),
      okText: 'Всё равно привязать',
      cancelText: 'Вернуться к списку',
      onOk: () => linkUpd.mutate(document),
    });
  };

  const linkEdo = useMutation({
    mutationFn: async ({
      candidate,
      sectionDocumentId,
    }: {
      candidate: { id: string; source: 'import' | 'export' };
      sectionDocumentId: string | null;
    }) => {
      if (!loadedDelivery) throw new Error('Приёмка ещё не загружена');
      return api.post(`/deliveries/${loadedDelivery.id}/edo-matches`, {
        documentId: candidate.id,
        source: candidate.source,
        sectionDocumentId,
      });
    },
    onSuccess: () => {
      message.success('УПД из ЭДО сопоставлена с приёмкой');
      setLinkEdoOpen(false);
      setLinkEdoError(null);
      invalidateContractInns();
      void queryClient.invalidateQueries({ queryKey: ['delivery-edo-matches', deliveryId] });
      void queryClient.invalidateQueries({ queryKey: ['delivery-edo-candidates', deliveryId] });
      void queryClient.invalidateQueries({ queryKey: ['deliveries', deliveryId] });
      // Суммы списка считаются по УПД из ЭДО — список обновляется сразу, а не
      // при следующем запросе.
      void queryClient.invalidateQueries({ queryKey: ['deliveries'] });
    },
    onError: (err: Error) => setLinkEdoError(err.message),
  });

  const unlinkEdo = useMutation({
    mutationFn: async (document: LinkedEdoDocument) => {
      if (!loadedDelivery) throw new Error('Приёмка ещё не загружена');
      return api.delete(`/deliveries/${loadedDelivery.id}/edo-matches/${document.id}`);
    },
    onSuccess: () => {
      message.success('Связь с УПД из ЭДО удалена');
      invalidateContractInns();
      void queryClient.invalidateQueries({ queryKey: ['delivery-edo-matches', deliveryId] });
      void queryClient.invalidateQueries({ queryKey: ['delivery-edo-candidates', deliveryId] });
      void queryClient.invalidateQueries({ queryKey: ['deliveries', deliveryId] });
      // Суммы списка считаются по УПД из ЭДО — список обновляется сразу, а не
      // при следующем запросе.
      void queryClient.invalidateQueries({ queryKey: ['deliveries'] });
    },
    onError: (err: Error) => message.error(err.message),
  });

  const unlinkSupplierOrder = useMutation({
    mutationFn: (order: DeliverySupplierOrder) =>
      api.delete<DeliverySupplierOrdersResponse>(
        `/deliveries/${deliveryId}/supplier-orders/${order.id}`,
      ),
    onSuccess: (data) => {
      message.success('Заказ отвязан');
      queryClient.setQueryData(['delivery-supplier-orders', deliveryId], data);
      void queryClient.invalidateQueries({
        queryKey: ['delivery-supplier-order-candidates', deliveryId],
      });
    },
    onError: (err: Error) => message.error(err.message),
  });

  // Договор приёмки: отвязка с договором, который человек видел в момент
  // открытия подтверждения (ContractChip фиксирует его сам). 409 — договор уже
  // поменяли: показываем текущий и перечитываем.
  const contractKeys = contractQueryKeys(deliveryId);
  const unlinkContract = useMutation({
    mutationFn: ({
      expected,
      documentId,
      edoMatchId = null,
    }: {
      expected: string;
      documentId: string | null;
      edoMatchId?: string | null;
    }) => {
      const qs = new URLSearchParams({ expectedContractId: expected });
      if (edoMatchId) qs.set('edoMatchId', edoMatchId);
      else if (documentId) qs.set('documentId', documentId);
      return api.delete<DeliveryContractResponse>(`/deliveries/${deliveryId}/contract?${qs.toString()}`);
    },
    onSuccess: (data) => {
      message.success('Договор отвязан');
      queryClient.setQueryData(contractKeys.contract, data);
      void queryClient.invalidateQueries({ queryKey: contractKeys.candidates });
    },
    onError: (err: Error) => {
      void queryClient.invalidateQueries({ queryKey: contractKeys.contract });
      void queryClient.invalidateQueries({ queryKey: contractKeys.candidates });
      if (err instanceof ApiError && err.status === 409 && err.code === 'contract_changed') {
        const now = (err.payload as DeliveryContractChanged | undefined)?.current;
        message.warning(
          now
            ? `Договор уже изменил другой пользователь: «${now.name}». Карточка обновлена.`
            : 'Договор уже отвязал другой пользователь. Карточка обновлена.',
        );
        return;
      }
      message.error(err.message);
    },
  });
  // Документы приёмки — источник ИНН поставщика: после их смены метки
  // «поставщик приёмки» в окне подбора договора устарели бы.
  function invalidateContractInns() {
    void queryClient.invalidateQueries({ queryKey: contractKeys.candidates });
    void queryClient.invalidateQueries({ queryKey: contractKeys.contract });
  }

  const openLinkEdo = (section: EdoSection | null) => {
    setLinkEdoError(null);
    setLinkEdoSection(section);
    setLinkEdoOpen(true);
  };

  const openEdoFile = async (document: LinkedEdoDocument) => {
    if (!loadedDelivery) return;
    const tab = window.open('about:blank', '_blank');
    try {
      const file = await api.get<{ url: string }>(
        `/deliveries/${loadedDelivery.id}/edo-matches/${document.id}/file`,
      );
      if (tab) tab.location.href = file.url;
      else window.location.assign(file.url);
    } catch (err) {
      tab?.close();
      message.error(err instanceof Error ? err.message : 'Не удалось открыть файл УПД');
    }
  };

  // Отвязка документа. С галочкой «удалить строки» сервер удаляет весь блок
  // документа, и те же строки убираются из формы — без перегидратации, чтобы не
  // затереть несохранённые правки в других строках. Без фильтра «Сохранить»
  // вернул бы удалённые строки в «без привязки». Без галочки позиции остаются:
  // строка могла быть уже проверена инспектором, а «откуда она взялась» — данные.
  //
  // Удаление идёт с версией строк формы: счётчик в окне посчитан по ней, и
  // сервер ответит 409, если с тех пор приёмку меняли.
  const unlinkUpd = useMutation({
    mutationFn: async ({
      doc,
      deleteItems,
    }: {
      doc: OperationSourceDocument;
      deleteItems: boolean;
    }): Promise<Delivery> => {
      if (!loadedDelivery) throw new Error('Приёмка ещё не загружена');
      const body: UnlinkSourceBody = { sourceDocumentId: doc.id };
      if (deleteItems) {
        body.deleteItems = true;
        body.baseVersion = itemsVersionRef.current ?? loadedDelivery.version;
      }
      return await api.post<Delivery>(`/deliveries/${loadedDelivery.id}/unlink-source`, body);
    },
    onSuccess: async (dto, { doc, deleteItems }) => {
      await upsertServerSnapshot([dto]);
      if (deleteItems) setItems((prev) => prev.filter((it) => it.sourceDocumentId !== doc.id));
      itemsVersionRef.current = advanceItemsVersion(itemsVersionRef.current, dto.version);
      message.success(deleteItems ? 'Документ отвязан, его материалы удалены' : 'Документ отвязан');
      void queryClient.invalidateQueries({ queryKey: ['delivery-source-link-events', dto.id] });
      invalidateContractInns();
      void queryClient.invalidateQueries({ queryKey: ['deliveries', deliveryId] });
      void queryClient.invalidateQueries({ queryKey: ['deliveries'] });
      void queryClient.invalidateQueries({ queryKey: ['reports', 'operations-counters'] });
      void queryClient.invalidateQueries({ queryKey: ['source-documents'] });
      // Сервер обнуляет блок у УПД из ЭДО этого документа: без перечитки её
      // строки остались бы в отвязанном блоке, а не ушли в отдельный.
      void queryClient.invalidateQueries({ queryKey: ['delivery-edo-matches', deliveryId] });
    },
    onError: (err: Error) => {
      message.error(
        err instanceof ConflictError
          ? 'Приёмку изменили на другом устройстве. Откройте карточку заново'
          : err.message,
      );
    },
  });

  // Точечный PATCH флагов inTransit/isAssets через
  // /api/v1/deliveries/:id/flags (backend меняет ТОЛЬКО эти поля и
  // updated_at). НЕ запускает items wipe-and-reinsert, как полный
  // POST /deliveries, и не зависит от local-state appearance items.
  const patchFlags = useMutation({
    mutationFn: async (patch: { inTransit?: boolean; isAssets?: boolean }) => {
      if (!loadedDelivery) throw new Error('Приёмка ещё не загружена');
      return api.patch<Delivery>(`/deliveries/${loadedDelivery.id}/flags`, patch);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['deliveries', deliveryId] });
      void queryClient.invalidateQueries({ queryKey: ['deliveries'] });
    },
    onError: (err: Error) => message.error(err.message),
  });

  // Точечные PATCH признака и получателей отвечают полной карточкой. Её и
  // кладём в кэш: раньше ответ выбрасывали и ждали повторный GET карточки
  // (вторая полная сборка DTO на сервере + запись в IDB), а префиксная
  // инвалидация ['deliveries'] заодно перечитывала список «Принятые» под окном —
  // тумблер «Разные получатели» перерисовывался только после всего этого.
  // Опрос карточки, начатый до PATCH, отменяем, чтобы он не вернул старое
  // состояние поверх ответа. Списки перечитываются в фоне.
  const beforeDeliveryPatch = () =>
    queryClient.cancelQueries({ queryKey: ['deliveries', deliveryId], exact: true });
  const applyDeliveryResponse = (dto: Delivery) => {
    queryClient.setQueryData(['deliveries', deliveryId], dto);
    // Снимок для офлайна — как в queryFn карточки; сбой IDB не мешает экрану.
    void upsertServerSnapshot([dto]).catch(() => undefined);
    void queryClient.invalidateQueries({
      queryKey: ['deliveries'],
      predicate: (q) => q.queryKey[1] !== deliveryId,
    });
    // Признак приёмки / документа (и получатель, и режим «Разные получатели», которые его
    // пересчитывают) решает, показывает ли сервер категории строк УПД: «Материалы подрядчика» —
    // нет. Строки УПД кэшируются навсегда и SSE этого не заметит — перечитываем явно.
    void invalidateEdoItems(queryClient, deliveryId);
  };

  const patchPurpose = useMutation({
    mutationFn: async (purpose: DeliveryPurpose) => {
      if (!loadedDelivery) throw new Error('Приёмка ещё не загружена');
      return api.patch<Delivery>(`/deliveries/${loadedDelivery.id}/purpose`, { purpose });
    },
    onMutate: beforeDeliveryPatch,
    onSuccess: (dto) => {
      message.success('Признак сохранён');
      applyDeliveryResponse(dto);
    },
    onError: (err: Error) => message.error(err.message),
  });

  /**
   * Общий получатель — сразу (режим recipientImmediate). Перед PATCH под замком
   * очереди убираем выбор получателя из неотправленной правки: иначе старое
   * «Сохранить» из очереди ушло бы после PATCH без keepRecipient и вернуло бы
   * прежнего. Начатая отправка закончится раньше — порядок «старый upsert →
   * PATCH». Пока запрос идёт, чип, подсказка, «Признак», «Сохранить» и
   * «Подтвердить» заблокированы: второй выбор не обгонит первый.
   */
  const saveRecipient = useMutation({
    mutationFn: async (
      body: { contractorId: string } | { recipientMolId: string } | { none: true },
    ) => {
      if (!loadedDelivery) throw new Error('Приёмка ещё не загружена');
      const id = loadedDelivery.id;
      await withQueueLock(() => dropLocalRecipient(id));
      return api.patch<Delivery>(`/deliveries/${id}/recipient`, body);
    },
    onMutate: beforeDeliveryPatch,
    onSuccess: (dto) => {
      message.success('Получатель сохранён');
      applyDeliveryResponse(dto);
    },
    // Блоком, без возврата: message.error отдаёт thenable, который React Query
    // ждёт до закрытия сообщения (~3 с) — всё это время мутация считалась бы
    // идущей, и чип с «Сохранить» стояли бы заблокированными.
    onError: (err: Error) => {
      message.error(err.message);
    },
  });

  // Режим «сразу»: получатель формы — всегда серверный. Пока PATCH идёт, чип
  // показывает выбранное (оптимистично); ответ или ошибка вернут сюда
  // серверное значение — при ошибке это и есть откат.
  const serverContractorId = loadedDelivery?.contractorId ?? null;
  const serverRecipientMolId = loadedDelivery?.recipientMolId ?? null;
  const recipientSavePending = saveRecipient.isPending;
  const deliveryLoaded = loadedDelivery !== null;
  const syncRecipientFromServer = useCallback(() => {
    if (serverRecipientMolId) {
      setRecipientKind('mol');
      setRecipientMolId(serverRecipientMolId);
      setContractorId(null);
    } else {
      setRecipientKind('counterparty');
      setContractorId(serverContractorId);
      setRecipientMolId(null);
    }
  }, [serverContractorId, serverRecipientMolId]);
  useEffect(() => {
    if (!recipientImmediate || recipientSavePending || !deliveryLoaded) return;
    syncRecipientFromServer();
  }, [recipientImmediate, recipientSavePending, syncRecipientFromServer, deliveryLoaded]);

  // Окно чипа закрылось выбором (а не кликом мимо) — серверное значение
  // возвращать не нужно: его принесёт ответ PATCH.
  const recipientPickedRef = useRef(false);
  /**
   * Выбор получателя в чипе или «Подставить». Режим «сразу» — PATCH (тот же
   * получатель, что на сервере, не пишем); иначе выбор остаётся в форме до
   * «Сохранить», и перечитка формы его не трогает.
   */
  const pickRecipient = (
    body: { contractorId: string } | { recipientMolId: string } | { none: true },
  ) => {
    if (!recipientImmediate) {
      recipientDirtyRef.current = true;
      return;
    }
    recipientPickedRef.current = true;
    const next = {
      contractorId: 'contractorId' in body ? body.contractorId : null,
      recipientMolId: 'recipientMolId' in body ? body.recipientMolId : null,
    };
    if (next.contractorId === serverContractorId && next.recipientMolId === serverRecipientMolId)
      return;
    saveRecipient.mutate(body);
  };

  const patchRecipientMode = useMutation({
    mutationFn: async (perDocument: boolean) => {
      if (!loadedDelivery) throw new Error('Приёмка ещё не загружена');
      return api.patch<Delivery>(`/deliveries/${loadedDelivery.id}/recipient-mode`, {
        perDocument,
      });
    },
    onMutate: beforeDeliveryPatch,
    onSuccess: (dto) => {
      applyDeliveryResponse(dto);
      // Выключение снимает договоры документов — блок договоров перечитать.
      void queryClient.invalidateQueries({ queryKey: ['delivery-contract', deliveryId] });
      void queryClient.invalidateQueries({ queryKey: ['delivery-contract-candidates', deliveryId] });
    },
    onError: (err: Error) => message.error(err.message),
  });

  const patchDocumentRecipient = useMutation({
    mutationFn: async ({ docId, patch }: { docId: string; patch: DocumentRecipientPatch }) => {
      if (!loadedDelivery) throw new Error('Приёмка ещё не загружена');
      return api.patch<Delivery>(
        `/deliveries/${loadedDelivery.id}/sources/${docId}/recipient`,
        patch,
      );
    },
    onMutate: beforeDeliveryPatch,
    onSuccess: applyDeliveryResponse,
    onError: (err: Error) => message.error(err.message),
  });

  const patchDocumentPurpose = useMutation({
    mutationFn: async ({ docId, patch }: { docId: string; patch: DocumentPurposePatch }) => {
      if (!loadedDelivery) throw new Error('Приёмка ещё не загружена');
      return api.patch<Delivery>(
        `/deliveries/${loadedDelivery.id}/sources/${docId}/purpose`,
        patch,
      );
    },
    onMutate: beforeDeliveryPatch,
    onSuccess: applyDeliveryResponse,
    onError: (err: Error) => message.error(err.message),
  });

  // УПД из ЭДО без скана — документ того же режима (0152): те же тела запросов.
  const patchEdoRecipient = useMutation({
    mutationFn: async ({ matchId, patch }: { matchId: string; patch: DocumentRecipientPatch }) => {
      if (!loadedDelivery) throw new Error('Приёмка ещё не загружена');
      return api.patch<Delivery>(
        `/deliveries/${loadedDelivery.id}/edo-matches/${matchId}/recipient`,
        patch,
      );
    },
    onMutate: beforeDeliveryPatch,
    onSuccess: applyDeliveryResponse,
    onError: (err: Error) => message.error(err.message),
  });

  const patchEdoPurpose = useMutation({
    mutationFn: async ({ matchId, patch }: { matchId: string; patch: DocumentPurposePatch }) => {
      if (!loadedDelivery) throw new Error('Приёмка ещё не загружена');
      return api.patch<Delivery>(
        `/deliveries/${loadedDelivery.id}/edo-matches/${matchId}/purpose`,
        patch,
      );
    },
    onMutate: beforeDeliveryPatch,
    onSuccess: applyDeliveryResponse,
    onError: (err: Error) => message.error(err.message),
  });

  const markDel = useMutation({
    mutationFn: async (reason: string | null) => {
      if (!loadedDelivery) throw new Error('Приёмка ещё не загружена');
      return markDeliveryDeletion(loadedDelivery.id, reason);
    },
    onSuccess: () => {
      message.success('Помечено на удаление');
      void queryClient.invalidateQueries({ queryKey: ['deliveries', deliveryId] });
      void queryClient.invalidateQueries({ queryKey: ['deliveries'] });
      void queryClient.invalidateQueries({ queryKey: ['reports', 'operations-counters'] });
    },
    onError: (err: Error) => message.error(err.message),
  });

  const unmarkDel = useMutation({
    mutationFn: async () => {
      if (!loadedDelivery) throw new Error('Приёмка ещё не загружена');
      return unmarkDeliveryDeletion(loadedDelivery.id);
    },
    onSuccess: () => {
      message.success('Пометка снята');
      void queryClient.invalidateQueries({ queryKey: ['deliveries', deliveryId] });
      void queryClient.invalidateQueries({ queryKey: ['deliveries'] });
      void queryClient.invalidateQueries({ queryKey: ['reports', 'operations-counters'] });
    },
    onError: (err: Error) => message.error(err.message),
  });

  const hardDel = useMutation({
    mutationFn: async () => {
      if (!loadedDelivery) throw new Error('Приёмка ещё не загружена');
      return hardDeleteDelivery(loadedDelivery.id);
    },
    onSuccess: () => {
      message.success('Приёмка удалена');
      void queryClient.invalidateQueries({ queryKey: ['deliveries'] });
      void queryClient.invalidateQueries({ queryKey: ['reports', 'operations-counters'] });
      void queryClient.invalidateQueries({ queryKey: ['source-documents'] });
      // В корзину «Принятых» — с теми же фильтрами списка.
      navigate(purgedOperationListUrl(params, 'delivery'), { replace: true });
    },
    onError: (err: Error) => message.error(err.message),
  });

  const [markReason, setMarkReason] = useState('');

  // Мерджим серверные photos и локальные IDB-записи по id. Это покрывает оба сценария:
  // (а) черновик ещё не на сервере — фото есть только локально;
  // (б) фото только что снято и ещё не подтянуто очередным pullSync.
  // Документы приёмки для шапки и блоков материалов. Сервер отдаёт и связанные,
  // и те, что остались только в происхождении позиций после отвязки: шапка
  // считает номера и суммы по linked, блоки подписываются по всем.
  const sectionDocuments: OperationSourceDocument[] = useMemo(() => {
    const fromServer = loadedDelivery?.sourceDocuments ?? [];
    if (fromServer.length > 0) return fromServer;
    // Черновик «из УПД» ещё не сохранён — сводки с сервера нет, но документ уже
    // выбран. Без этой ветки строки префилла попали бы в блок «неизвестный
    // документ»: их происхождение проставлено, а подписать его нечем.
    if (selectedUpd) {
      return [
        {
          id: selectedUpd.id,
          kind: selectedUpd.kind,
          status: selectedUpd.status,
          docNumber: selectedUpd.docNumber ?? null,
          docDate: selectedUpd.docDate ?? null,
          expectedDate: selectedUpd.expectedDate ?? null,
          totalSum: selectedUpd.totalSum ?? null,
          vatSum: selectedUpd.vatSum ?? null,
          linked: true,
        },
      ];
    }
    return [];
  }, [loadedDelivery?.sourceDocuments, selectedUpd]);

  /**
   * Позиции документов, к которым относятся проблемные строки сверки.
   *
   * Ключ — `sourceDocumentItemId`, а НЕ номер строки: приёмка нумерует свои
   * позиции сама, и на боевых данных её `lineNo` совпадает с номером строки
   * документа лишь у 77% строк. По номеру подсветка красила бы чужую строку.
   */
  const problemItemIds = useMemo(() => {
    const ids = new Set<string>();
    for (const doc of sectionDocuments) {
      for (const id of doc.validation?.problemItemIds ?? []) ids.add(id);
    }
    return ids;
  }, [sectionDocuments]);

  /**
   * Сверка строк УПД: распознанный документ («План») ↔ факт ↔ ЭДО (+ фото и
   * более полная загрузка того же УПД). Источники — с сервера, выводы — здесь,
   * по ТЕКУЩИМ строкам формы: набранный факт сразу меняет теги.
   *
   * Отпечаток карточки в ключе запроса перечитывает источники, когда опрос
   * карточки увидел изменение (подтверждение МОЛ, привязки) — и при молчащем
   * SSE. Подрядчику сверка не показывается: в ней цены и УПД из ЭДО.
   */
  const reconRevision = [
    loadedDelivery?.updatedAt ?? '',
    loadedDelivery?.status?.code ?? '',
    (loadedDelivery?.sourceDocumentIds ?? []).join(','),
    (edoMatchesQuery.data?.items ?? []).map((m) => m.id).join(','),
  ].join('|');
  const reconSources = useReconciliationSources(deliveryId, {
    enabled: !isNew && !isContractor,
    revision: reconRevision,
  });
  const reconViews = useMemo(() => buildReconViews(reconSources, items), [reconSources, items]);

  /** Имена позиций по id строки документа — чтобы плашка называла их словами. */
  const itemNameByDocumentItemId = useMemo(() => {
    const map = new Map<string, string>();
    for (const it of items) {
      if (it.sourceDocumentItemId && it.nameRaw) map.set(it.sourceDocumentItemId, it.nameRaw);
    }
    return map;
  }, [items]);

  /**
   * Сколько документов у приёмки по её же списку связей. Нужен офлайн-режиму:
   * снимок от /sync поля sourceDocuments не несёт, и шапка иначе показала бы
   * «— без УПД —» у приёмки с четырьмя УПД.
   */
  const offlineDocumentCount = loadedDelivery?.sourceDocumentIds.length ?? 0;

  /** Шапка считает только по связанным: иначе «Отвязать» выглядит несработавшим. */
  const linkedDocuments = useMemo(
    () => sectionDocuments.filter((d) => d.linked),
    [sectionDocuments],
  );

  /** Строки формы по документам — счётчик галочки «удалить» в окне отвязки. */
  const itemCountByDocumentId = useMemo(() => countItemsByDocument(items), [items]);

  const mergedPhotos: GalleryPhoto[] = useMemo(() => {
    const server = loadedDelivery?.photos ?? [];
    const local = localPhotosQuery.data ?? [];
    const localIds = new Set(local.map((lp) => lp.id));
    return [
      // Серверные orphan (uploadedAt=null) без локальной IDB-записи не показываем:
      // это чужая незавершённая загрузка или «мёртвый» orphan (S3-confirm не прошёл /
      // фото удалено локально) — иначе плитка «Загружается…» висит до часового cleanup.
      // Свою активную загрузку показывает локальная запись ниже (превью из blob).
      ...server.filter((sp) => sp.uploadedAt !== null || localIds.has(sp.id)),
      ...local.filter((lp) => !server.some((sp) => sp.id === lp.id)),
    ];
  }, [loadedDelivery?.photos, localPhotosQuery.data]);
  const photosCount = mergedPhotos.length;
  // Разделение «До» (1-й этап на КПП) / «После» (после подтверждения МОЛ).
  // Источник истины — поле stage, проставляемое мобильным клиентом при
  // загрузке. Старые фото и фото с веба без явного этапа считаем «До».
  const beforePhotos = useMemo(
    () => mergedPhotos.filter((p) => p.stage !== 'after'),
    [mergedPhotos],
  );
  const afterPhotos = useMemo(
    () => mergedPhotos.filter((p) => p.stage === 'after'),
    [mergedPhotos],
  );
  // Имя поставщика (counterparty.name) для чипа в шапке. Хук вызывается
  // безусловно — это требование React rules-of-hooks. Получает supplierId
  // у delivery (null до загрузки) и список counterparties для лукапа.
  const supplierDisplayName =
    useSupplierDisplayName(loadedDelivery?.supplierId ?? null, counterparties) ??
    // Fallback на имя из DTO (сервер резолвит через JOIN) — нужно роли contractor,
    // у которой справочник /counterparties закрыт и counterparties пуст.
    loadedDelivery?.supplierName ??
    // У распознанного УПД поставщик живёт в самом документе, а
    // deliveries.supplier_id остаётся NULL — тот же fallback, что в таблице.
    pickUpdSupplierName(selectedUpd, loadedDelivery?.sourceDocumentIds ?? []);
  // Какой документ правит чип «Поставщик» при привязанном УПД (null — никакой).
  const updSupplierEdit = updSupplierEditTarget({
    sourceDocumentIds: loadedDelivery?.sourceDocumentIds ?? [],
    ownSupplierId: loadedDelivery?.supplierId,
    selectedUpd,
    canEdit: canEditUpdSupplier,
  });
  const verifyReason: string | null = (() => {
    const reasons: string[] = [];
    if (!siteId) reasons.push('Выберите объект');
    // У ручного вноса машины нет — на планшете поля госномера там нет вовсе.
    if (!isManualEntry && !plate.trim()) reasons.push('Заполните госномер');
    if (photosCount === 0) reasons.push('Сделайте хотя бы одно фото');
    return reasons.length ? reasons.join(' · ') : null;
  })();

  type Column = NonNullable<TableProps<DraftItem>['columns']>[number];
  const columns: Column[] = useMemo(
    () => [
      {
        title: '№',
        key: 'idx',
        width: 56,
        render: (_: unknown, __: DraftItem, idx: number) => idx + 1,
      },
      {
        title: 'Название',
        dataIndex: 'nameRaw',
        render: (_: unknown, r: DraftItem) => (
          <EditableItemName
            value={r.nameRaw}
            onChange={(next) => updateField(r.clientKey, { nameRaw: next })}
            disabledReason={itemNameLock({ canEdit: canEditDelivery, materialId: r.materialId })}
            editing={editingNameKey === r.clientKey}
            onStartEdit={() => setEditingNameKey(r.clientKey)}
            onStopEdit={() => setEditingNameKey(null)}
          />
        ),
      },
      {
        title: 'План',
        // По ключам 'qtyPlanned'/'qtyActual' сверка (reconciliationColumns)
        // ставит подпись «на фото» и колонку «ЭДО».
        key: 'qtyPlanned',
        width: 110,
        render: (_: unknown, r: DraftItem) => (
          <InputNumber
            size="small"
            min={0}
            style={{ width: '100%' }}
            value={r.qtyPlanned !== null && r.qtyPlanned !== '' ? Number(r.qtyPlanned) : null}
            onChange={(v) =>
              updateField(r.clientKey, {
                qtyPlanned: v !== null && v !== undefined ? String(v) : null,
              })
            }
          />
        ),
      },
      {
        title: 'Факт',
        key: 'qtyActual',
        width: 130,
        render: (_: unknown, r: DraftItem) => (
          <InputNumber
            size="small"
            min={0}
            style={{ width: '100%' }}
            value={r.qtyActual !== null && r.qtyActual !== '' ? Number(r.qtyActual) : null}
            onChange={(v) =>
              updateField(r.clientKey, {
                qtyActual: v !== null && v !== undefined ? String(v) : null,
              })
            }
          />
        ),
      },
      {
        title: 'Ед.',
        width: 100,
        render: (_: unknown, r: DraftItem) => (
          <UnitSelect
            value={r.unit}
            onChange={(v) => updateField(r.clientKey, { unit: v ?? '' })}
            style={{ width: '100%' }}
          />
        ),
      },
      {
        title: 'Цена',
        width: 160,
        render: (_: unknown, r: DraftItem) => (
          <InputNumber
            size="small"
            min={0}
            style={{ width: '100%' }}
            value={r.price !== null && r.price !== '' ? Number(r.price) : null}
            onChange={(v) =>
              updateField(r.clientKey, {
                price: v !== null && v !== undefined ? String(v) : null,
              })
            }
            decimalSeparator=","
            formatter={inputNumberFormatterRu}
            parser={inputNumberParserRu}
            addonAfter="₽"
          />
        ),
      },
      {
        title: 'Сумма НДС',
        width: 170,
        render: (_: unknown, r: DraftItem) => {
          // По умолчанию значение — auto-compute (qty × price × vatRate / 100).
          // Если пользователь ввёл руками — value сохраняется в r.vatSum и
          // показывается как override. При очистке поля (null) возвращается
          // к computed на следующем рендере.
          const stored = r.vatSum !== null && r.vatSum !== '' ? Number(r.vatSum) : null;
          const value = stored ?? computeVatSum(r);
          return (
            <InputNumber
              size="small"
              min={0}
              style={{ width: '100%' }}
              value={value}
              onChange={(v) =>
                updateField(r.clientKey, {
                  vatSum: v !== null && v !== undefined ? String(v) : null,
                })
              }
              decimalSeparator=","
              formatter={inputNumberFormatterRu}
              parser={inputNumberParserRu}
              addonAfter="₽"
            />
          );
        },
      },
      {
        // Сумма (без НДС) = qty × price. Только read-only отображение, чтобы
        // пользователь видел итог по строке как в Истории поступлений.
        // Редактируется через qty/price, не отдельно.
        title: 'Сумма',
        width: 140,
        align: 'right' as const,
        render: (_: unknown, r: DraftItem) => {
          const qty = toNum(r.qtyActual) ?? toNum(r.qtyPlanned);
          const price = toNum(r.price);
          if (qty === null || price === null) return '—';
          return formatMoneyRu(qty * price);
        },
      },
      {
        // Удаление строки материала. Для несохранённых строк (serverId=null,
        // только что добавлены через «+ Материал» или прилетели из УПД-prefill)
        // — удаление сразу, без подтверждения: пользователь не теряет данных.
        // Для сохранённых строк (есть serverId из БД) — Popconfirm, потому
        // что удаление можно «закрепить» только повторным сохранением, и
        // случайный клик стоит дороже.
        title: '',
        key: 'actions',
        width: 56,
        align: 'center' as const,
        render: (_: unknown, r: DraftItem) => {
          // Подрядчик — read-only: удаление строк материалов недоступно.
          if (isContractor) return null;
          const btn = (
            <Button
              type="text"
              danger
              size="small"
              icon={<DeleteOutlined />}
              aria-label="Удалить строку"
            />
          );
          if (r.serverId) {
            return (
              <Popconfirm
                title="Удалить строку?"
                description="Изменение применится после сохранения приёмки."
                okText="Удалить"
                cancelText="Отмена"
                okButtonProps={{ danger: true }}
                onConfirm={() => removeItem(r.clientKey)}
              >
                {btn}
              </Popconfirm>
            );
          }
          return (
            <Button
              type="text"
              danger
              size="small"
              icon={<DeleteOutlined />}
              aria-label="Удалить строку"
              onClick={() => removeItem(r.clientKey)}
            />
          );
        },
      },
    ],
    [editingNameKey, isContractor, canEditDelivery],
  );

  const cardRender = (r: DraftItem, displayNo: number) => {
    const priceNum = toNum(r.price);
    const vatNum = computeVatSum(r);
    return (
      <div style={{ width: '100%' }}>
        <Typography.Text strong>№{displayNo}</Typography.Text>
        <EditableItemName
          variant="card"
          value={r.nameRaw}
          onChange={(next) => updateField(r.clientKey, { nameRaw: next })}
          disabledReason={itemNameLock({ canEdit: canEditDelivery, materialId: r.materialId })}
          editing={editingNameKey === r.clientKey}
          onStartEdit={() => setEditingNameKey(r.clientKey)}
          onStopEdit={() => setEditingNameKey(null)}
        />
        <Row gutter={[8, 8]} style={{ marginTop: 8 }}>
          <Col span={8}>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              План
            </Typography.Text>
            <div>{r.qtyPlanned !== null && r.qtyPlanned !== '' ? trimQty(r.qtyPlanned) : '—'}</div>
          </Col>
          <Col span={10}>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              Факт
            </Typography.Text>
            <InputNumber
              min={0}
              style={{ width: '100%' }}
              value={r.qtyActual !== null && r.qtyActual !== '' ? Number(r.qtyActual) : null}
              onChange={(v) =>
                updateField(r.clientKey, {
                  qtyActual: v !== null && v !== undefined ? String(v) : null,
                })
              }
            />
          </Col>
          <Col span={6}>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              Ед.
            </Typography.Text>
            <Input
              value={r.unit}
              onChange={(e) => updateField(r.clientKey, { unit: e.target.value })}
            />
          </Col>
        </Row>
        <Row gutter={[8, 8]} style={{ marginTop: 8 }}>
          <Col span={12}>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              Цена
            </Typography.Text>
            <div>{formatMoneyRu(priceNum)}</div>
          </Col>
          <Col span={12}>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              Сумма НДС
            </Typography.Text>
            <div>{formatMoneyRu(vatNum)}</div>
          </Col>
        </Row>
        <ReconCardLine
          view={r.sourceDocumentId ? reconViews.get(r.sourceDocumentId) : undefined}
          rowKey={r.clientKey}
        />
      </div>
    );
  };

  // ──────────── список / форма ────────────

  if (deliveryId && !loadedDelivery) {
    if (deliveryQuery.isError) {
      return (
        <Alert
          type="error"
          showIcon
          message="Не удалось загрузить приёмку"
          description={(deliveryQuery.error as Error)?.message ?? 'Неизвестная ошибка'}
        />
      );
    }
    return (
      <div style={{ display: 'flex', justifyContent: 'center', padding: 48 }}>
        <Spin size="large" />
      </div>
    );
  }

  // === Режим формы (открыта приёмка) ===
  if (deliveryId) {
    // «deliveryId есть ⇒ приёмка загружена» следует из early-return выше, но
    // это корреляция двух переменных, и TypeScript её не выводит. Ветка
    // недостижима: при незагруженной приёмке выше уже отрисован спиннер.
    if (!loadedDelivery) return null;
    const pendingAt = loadedDelivery?.pendingDeletionAt ?? null;
    const isPending = pendingAt !== null;
    // В режиме «сразу» несохранённого получателя не бывает: выбор пишется
    // PATCH-ем, а на время запроса всё зависящее от него заблокировано.
    const recipientDirty =
      !recipientImmediate &&
      ((recipientKind === 'counterparty' ? contractorId : null) !== loadedDelivery.contractorId ||
        (recipientKind === 'mol' ? recipientMolId : null) !== loadedDelivery.recipientMolId);
    // Тумблер «Разные получатели» и получатель строки УПД — по возможности,
    // а не по роли: Мониторинг получает её выданным «Редактировать».
    const canEditDocumentRecipient =
      canEditDelivery && hasCapability('operations.edit.document_recipient');
    // УПД из ЭДО без скана — документы того же режима (0152); сервер отдаёт
    // их только при включённом режиме.
    const edoDocuments = loadedDelivery.edoDocuments ?? [];
    const ownDocumentPurposeExists =
      (loadedDelivery.documentRecipients ?? []).some((x) => x.ownPurpose) ||
      edoDocuments.some((x) => x.ownPurpose);
    // Любой PATCH настроек документа (скан или УПД из ЭДО) — чипы ждут ответа.
    // Общий получатель тоже: он согласует наследуемые признаки документов.
    const documentPatchPending =
      patchDocumentRecipient.isPending ||
      patchDocumentPurpose.isPending ||
      patchEdoRecipient.isPending ||
      patchEdoPurpose.isPending ||
      saveRecipient.isPending;
    // Договоры 1С документов (режим «разные получатели»): id документа → договор.
    const documentContracts = new Map(
      (contractQuery.data?.documents ?? []).map((x) => [x.documentId, x.contract] as const),
    );
    // То же для УПД из ЭДО без скана: id связи → договор.
    const edoContracts = new Map(
      (contractQuery.data?.edoDocuments ?? []).map((x) => [x.edoMatchId, x.contract] as const),
    );
    // Выбирать договор можно, только когда справочник не пуст (импорт был).
    const canPickContract =
      canLinkContract &&
      !isNew &&
      !isPending &&
      !loadedDelivery.sourceShipmentId &&
      (contractQuery.data?.catalog.total ?? 0) > 0;
    // Документы, которые потеряют свои настройки при выключении режима:
    // свой получатель или признак (documentRecipients — только такие) и свой договор.
    const ownDocumentSettingsCount =
      new Set([
        ...(loadedDelivery.documentRecipients ?? []).map((x) => x.sourceDocumentId),
        ...documentContracts.keys(),
      ]).size +
      new Set([
        ...edoDocuments.filter((x) => x.ownRecipient || x.ownPurpose).map((x) => x.matchId),
        ...edoContracts.keys(),
      ]).size;
    const supplierOrders = supplierOrdersQuery.data?.items ?? [];
    // УПД из ЭДО: привязанные к блоку показываются в его заголовке, остальные —
    // в шапке. Блок, которого нет среди связанных документов, тоже шапка:
    // чип не должен пропасть ни при каком составе блоков.
    const edoMatches = edoMatchesQuery.data?.items ?? [];
    const headerEdoMatches = edoMatchesWithoutSection(edoMatches, linkedDocuments);
    const edoEntries = (matches: readonly LinkedEdoDocument[]): EdoItemsEntry[] =>
      matches.flatMap((m) => {
        const entry = edoItemsByMatch.get(m.id);
        return entry ? [entry] : [];
      });
    // УПД из ЭДО блока — ровно обратное headerEdoMatches (edoSectionMatches.ts).
    const sectionEdoEntries = (doc: OperationSourceDocument | null): EdoItemsEntry[] =>
      edoEntries(edoMatchesForSection(doc, edoMatches));
    const edoSectionKeys = linkedDocuments
      .filter((d) => edoMatchesForSection(d, edoMatches).length > 0)
      .map((d) => d.id);
    // Та же УПД — к другим приёмкам объекта: те же условия, что у «+ УПД из ЭДО».
    const shareEdoTo =
      canLinkUpd && !isPending && !loadedDelivery.sourceShipmentId
        ? (document: LinkedEdoDocument) => {
            setShareEdo(document);
            setShareEdoOpen(true);
          }
        : undefined;
    const isAdmin = authUser?.role === 'admin';
    const canUnmark = isAdmin || authUser?.id === (loadedDelivery?.pendingDeletionByUserId ?? null);
    return (
      <Space
        ref={formRootRef}
        direction="vertical"
        size="middle"
        style={{ width: '100%', paddingBottom: isDesktop ? 0 : 96 }}
      >
        {!embedded && (
          <Space style={{ width: '100%' }} align="center">
            {fromAccepted && (
              <Button type="text" icon={<ArrowLeftOutlined />} onClick={closeDelivery} />
            )}
            <Typography.Title level={3} style={{ margin: 0 }}>
              {isNew ? 'Новая приёмка' : 'Приёмка'}
            </Typography.Title>
            {isPending && loadedDelivery && (
              <PendingDeletionTag
                at={loadedDelivery.pendingDeletionAt}
                byEmail={loadedDelivery.pendingDeletionByUserEmail}
                reason={loadedDelivery.pendingDeletionReason}
              />
            )}
          </Space>
        )}
        {/* Внутри модалки тоже нужен PendingDeletionTag, если документ на
            удалении — Modal сам рисует общий заголовок, но статус «помечен
            на удаление» важно показать рядом с формой. */}
        {embedded && isPending && loadedDelivery && (
          <PendingDeletionTag
            at={loadedDelivery.pendingDeletionAt}
            byEmail={loadedDelivery.pendingDeletionByUserEmail}
            reason={loadedDelivery.pendingDeletionReason}
          />
        )}

        {isPending && loadedDelivery && (
          <Alert
            type="warning"
            showIcon
            message="Документ помечен на удаление"
            description={
              <Space direction="vertical" size={4} style={{ width: '100%' }}>
                <Typography.Text>
                  Пометил: {loadedDelivery.pendingDeletionByUserEmail ?? '—'} ·{' '}
                  {formatMolDate(loadedDelivery.pendingDeletionAt)}
                </Typography.Text>
                {loadedDelivery.pendingDeletionReason && (
                  <Typography.Text type="secondary">
                    Причина: {loadedDelivery.pendingDeletionReason}
                  </Typography.Text>
                )}
                <Space wrap>
                  {canUnmark && (
                    <Button
                      icon={<UndoOutlined />}
                      loading={unmarkDel.isPending}
                      onClick={() => unmarkDel.mutate()}
                    >
                      Восстановить
                    </Button>
                  )}
                  {isAdmin && (
                    <Popconfirm
                      title="Удалить навсегда?"
                      description="Запись, фото и связи с УПД будут стёрты. УПД вернётся в «Ожидаемые»."
                      okText="Да, удалить"
                      cancelText="Нет"
                      okButtonProps={{ danger: true }}
                      onConfirm={() => hardDel.mutate()}
                    >
                      <Button danger icon={<DeleteOutlined />} loading={hardDel.isPending}>
                        Удалить навсегда
                      </Button>
                    </Popconfirm>
                  )}
                </Space>
              </Space>
            }
          />
        )}

        {/* Inline-шапка из чипов: клик по чипу открывает Popover с редактором
            (Select/Input). Экономит ~50-80px вертикально по сравнению с
            grid + label — больше места под Фото и Материалы.
            Ряды по смыслу (OperationHeader): Приёмка / Документы / ЭДО / Учёт.
            Не помещается — ряд переносится внутри себя, под свою подпись;
            на узкой карточке подпись встаёт над плашками. */}
        {(() => {
          const siteLabel = (() => {
            const s = sites.find((x) => x.id === siteId);
            if (s) return `${s.code} · ${s.name}`;
            // Fallback на DTO-имя (справочник /sites закрыт для contractor).
            return loadedDelivery?.siteName ?? null;
          })();
          // Имя из DTO — только пока выбран тот же подрядчик, что сохранён:
          // иначе после очистки или замены чип показывал бы прежнего.
          const contractorName = contractorId
            ? ((pickedContractor?.id === contractorId ? pickedContractor.name : null) ??
              counterparties.find((x) => x.id === contractorId)?.name ??
              (loadedDelivery?.contractorId === contractorId
                ? loadedDelivery.contractorName
                : null) ??
              null)
            : null;
          const recipientLabel = (() => {
            if (recipientKind === 'counterparty') {
              return contractorName ? `Подрядчик: ${contractorName}` : null;
            }
            const m = responsiblePersons.find((x) => x.id === recipientMolId);
            return m ? `МОЛ: ${m.fullName}` : null;
          })();
          return (
            <OperationHeader>
              <HeaderRow label="Приёмка">
                <InlineEditChip
                  label="Объект"
                  value={siteLabel}
                  required
                  disabled={isInspector || isContractor}
                  width={320}
                >
                  {(close) => (
                    <Select<string>
                      autoFocus
                      style={{ width: '100%' }}
                      placeholder="Выберите объект"
                      value={siteId ?? undefined}
                      onChange={(v) => {
                        setSiteId(v);
                        close();
                      }}
                      showSearch
                      optionFilterProp="label"
                      loading={sitesQuery.isLoading}
                      options={sites.map((s) => ({
                        value: s.id,
                        label: `${s.code} · ${s.name}`,
                      }))}
                      notFoundContent={
                        <Typography.Text type="secondary">
                          Объектов нет — заведите в Справочниках
                        </Typography.Text>
                      }
                    />
                  )}
                </InlineEditChip>

                <InlineEditChip
                  label={
                    loadedDelivery?.recipientsPerDocument ? 'Получатель (общий)' : 'Получатель'
                  }
                  value={recipientLabel}
                  disabled={isContractor || !canEditDelivery || saveRecipient.isPending}
                  width={320}
                  // Режим «сразу»: окно открывается с серверным получателем, а
                  // закрытое без выбора (сменили только «Подрядчик / МОЛ»)
                  // возвращает его — иначе чип показывал бы «не указан», хотя
                  // на сервере получатель есть.
                  onOpenChange={
                    recipientImmediate
                      ? (open) => {
                          if (open) recipientPickedRef.current = false;
                          if (!recipientPickedRef.current && !saveRecipient.isPending)
                            syncRecipientFromServer();
                        }
                      : undefined
                  }
                >
                  {(close) => (
                    <RecipientPicker
                      kind={recipientKind}
                      onKindChange={(next) => {
                        setPendingPurpose(null);
                        setRecipientKind(next);
                        if (next === 'counterparty') setRecipientMolId(null);
                        else setContractorId(null);
                        if (!recipientImmediate) recipientDirtyRef.current = true;
                      }}
                      contractorId={contractorId}
                      contractorName={contractorName}
                      recipientMolId={recipientMolId}
                      canPickContractor={canPickContractor}
                      mols={responsiblePersons}
                      molsLoading={responsiblePersonsQuery.isLoading}
                      onContractorChange={(id, name) => {
                        setPendingPurpose(null);
                        if (id && name) setPickedContractor({ id, name });
                        setContractorId(id);
                        pickRecipient(id ? { contractorId: id } : { none: true });
                        close();
                      }}
                      onMolChange={(id) => {
                        setPendingPurpose(null);
                        setRecipientMolId(id);
                        pickRecipient(id ? { recipientMolId: id } : { none: true });
                        close();
                      }}
                    />
                  )}
                </InlineEditChip>

                {/* Документы режима — сканы и УПД из ЭДО без скана (приёмка 22973:
                    две УПД из Диадока). Включённый режим держит тумблер, даже
                    если документ остался один, — иначе его нечем выключить. */}
                {(loadedDelivery.recipientsPerDocument ||
                  (loadedDelivery.recipientDocumentCount ??
                    loadedDelivery.sourceDocumentIds.length) >= 2) && (
                  <Tooltip
                    title={
                      loadedDelivery.recipientsPerDocument &&
                      ownDocumentPurposeExists &&
                      !canChoosePurpose
                        ? 'Для сброса собственных признаков нужно право проверки'
                        : undefined
                    }
                  >
                    {/* Тумблер в плашке — того же вида, что соседние. */}
                    <HeaderChip onClick={(event) => event.stopPropagation()}>
                      {loadedDelivery.recipientsPerDocument ? (
                        <Popconfirm
                          title="Выключить разные получатели?"
                          description={`У ${ownDocumentSettingsCount} документов свой получатель, признак или договор — сбросить?`}
                          okText="Сбросить"
                          cancelText="Отмена"
                          onConfirm={() => patchRecipientMode.mutate(false)}
                        >
                          <Switch
                            size="small"
                            // Пока PATCH идёт, тумблер уже в новом положении.
                            checked={
                              !(
                                patchRecipientMode.isPending &&
                                patchRecipientMode.variables === false
                              )
                            }
                            loading={patchRecipientMode.isPending}
                            disabled={
                              !canEditDocumentRecipient ||
                              isPending ||
                              patchRecipientMode.isPending ||
                              (ownDocumentPurposeExists && !canChoosePurpose)
                            }
                          />
                        </Popconfirm>
                      ) : (
                        <Switch
                          size="small"
                          checked={
                            patchRecipientMode.isPending && patchRecipientMode.variables === true
                          }
                          loading={patchRecipientMode.isPending}
                          disabled={
                            !canEditDocumentRecipient || isPending || patchRecipientMode.isPending
                          }
                          onChange={() => patchRecipientMode.mutate(true)}
                        />
                      )}
                      <span style={{ marginInlineStart: 6 }}>Разные получатели по документам</span>
                    </HeaderChip>
                  </Tooltip>
                )}

                {/* Подсказка получателя по сторонам документов (приёмка 21514).
                    Только у существующей приёмки с документами и только пока
                    получатель пуст: подставляет человек, сохраняет обычной
                    кнопкой — тем же путём, что ручной выбор в чипе выше. */}
                {loadedDelivery &&
                  deliveryId &&
                  !isNew &&
                  canPickContractor &&
                  !isContractor &&
                  recipientKind === 'counterparty' &&
                  !contractorId &&
                  !recipientMolId &&
                  (loadedDelivery.sourceDocumentIds?.length ?? 0) > 0 && (
                    <RecipientSuggestionHint
                      deliveryId={deliveryId}
                      sourceDocumentIds={loadedDelivery.sourceDocumentIds}
                      onApply={(cp) => {
                        setPendingPurpose(null);
                        setPickedContractor({ id: cp.id, name: cp.name });
                        setContractorId(cp.id);
                        // Тот же путь, что ручной выбор в чипе: в режиме «сразу»
                        // подставленный подрядчик пишется PATCH-ем, а не ждёт
                        // «Сохранить» (buildPatch в этом режиме получателя не шлёт).
                        pickRecipient({ contractorId: cp.id });
                      }}
                    />
                  )}

                {/* Чип «Поставщик»: симметрично с отгрузкой. Если у приёмки
                    привязана УПД (sourceDocumentIds.length > 0), имя
                    поставщика приходит из УПД (приоритет УПД, см. бэк endpoint
                    /supplier-from-directory), и поправить его можно только в
                    самом основном документе — с правом карточки документа.
                    Иначе менеджер выбирает из Справочника → Поставщики. */}
                {/* У нового ручного вноса поставщика нет: чип сохраняет отдельным
                    запросом, а записи на сервере ещё нет (404). После создания —
                    в карточке как обычно. */}
                {loadedDelivery && deliveryId && !isManualNew && (
                  <SupplierChip
                    entity="delivery"
                    entityId={deliveryId}
                    hasUpd={(loadedDelivery.sourceDocumentIds?.length ?? 0) > 0}
                    displayName={supplierDisplayName}
                    invalidateQueryKey={['deliveries', deliveryId]}
                    disabled={!canPickSupplier}
                    updEdit={
                      updSupplierEdit ? { ...updSupplierEdit, onSaved: setSelectedUpd } : undefined
                    }
                  />
                )}

                {isManualEntry && <HeaderChip color="cyan">Ручной внос</HeaderChip>}

                {!isManualNew && (
                  <InlineEditChip
                    label="Госномер"
                    value={plate || null}
                    placeholder={isManualEntry ? '— без машины —' : '— не указан —'}
                    width={200}
                  >
                    {(close) => (
                      <Input
                        autoFocus
                        size="small"
                        placeholder="А123ВВ77"
                        value={plate}
                        onChange={(e) => setPlate(e.target.value.toUpperCase())}
                        onPressEnter={close}
                        onBlur={close}
                        autoCapitalize="characters"
                      />
                    )}
                  </InlineEditChip>
                )}
              </HeaderRow>
              <HeaderRow label="Документы">
                {/* УПД / Перемещение — read-only чип: значение приходит из УПД
                    (либо при создании, либо после привязки), inline-редактирования
                    тут нет. Tag-стиль как у read-only ViewModal. */}
                {loadedDelivery?.sourceShipmentId ? (
                  <>
                    <HeaderChip
                      color="geekblue"
                      label="Перемещение"
                      value={`с объекта ${loadedDelivery.sourceShipmentSiteCode ?? '—'}`}
                    />
                    {/* Время событий — с часами, как было (formatMolDate). */}
                    <HeaderChip
                      label="Отгружено"
                      value={formatMolDate(loadedDelivery.sourceShipmentShippedAt)}
                    />
                    <HeaderChip label="Принято" value={formatMolDate(loadedDelivery.arrivedAt)} />
                  </>
                ) : linkedDocuments.length > 0 || loadedDelivery?.edoSummary ? (
                  <>
                    {/* Все связанные документы поставки: номера через запятую по
                        видам, даты и сумма — по всем сразу. Полный список с
                        кнопкой «Отвязать» открывается кликом по чипу. С УПД из
                        ЭДО номер, дата и сумма — по ЭДО (edoSummary). */}
                    <OperationDocumentsChips
                      documents={linkedDocuments}
                      edoSummary={loadedDelivery?.edoSummary}
                      onUnlink={
                        canUnlinkUpd
                          ? (doc, { deleteItems }) => unlinkUpd.mutate({ doc, deleteItems })
                          : undefined
                      }
                      itemCountByDocumentId={itemCountByDocumentId}
                      onOpenOriginal={embedded ? openOriginalDocument : undefined}
                      unlinkPending={unlinkUpd.isPending}
                    />
                  </>
                ) : offlineDocumentCount > 0 ? (
                  // Офлайн-снимок от /sync сводку документов не содержит: честно
                  // говорим, сколько их, вместо «— без УПД —».
                  <HeaderChip label="Документов" value={offlineDocumentCount} strong={false} />
                ) : (
                  <HeaderChip>— без УПД —</HeaderChip>
                )}
                {/* «Документ» — добавить ещё одну УПД или накладную. Раньше кнопка
                    исчезала, как только был привязан хоть один документ, и добрать
                    второй документ поставки из карточки было нельзя. */}
                {canLinkUpd && !isNew && !loadedDelivery?.sourceShipmentId && (
                  <>
                    <HeaderAddButton
                      onClick={() => {
                        setLinkUpdError(null);
                        setLinkUpdOpen(true);
                      }}
                    >
                      + Документ
                    </HeaderAddButton>
                    {!isPending && (
                      <HeaderAddButton onClick={() => openLinkEdo(null)}>
                        + УПД из ЭДО
                      </HeaderAddButton>
                    )}
                  </>
                )}
                {canLinkUpd && !isNew && (
                  <Button type="link" size="small" onClick={() => setLinkHistoryOpen(true)}>
                    История привязок
                  </Button>
                )}
              </HeaderRow>
              {canLinkUpd && headerEdoMatches.length > 0 && (
                <HeaderRow label="ЭДО">
                  <LinkedEdoChips
                    deliveryId={loadedDelivery?.id ?? null}
                    documents={headerEdoMatches}
                    photos={loadedDelivery?.photos ?? []}
                    unlinkDisabled={unlinkEdo.isPending || isPending}
                    onUnlink={(document) => unlinkEdo.mutate(document)}
                    onOpenOriginal={(document) => void openEdoFile(document)}
                    onShare={shareEdoTo}
                  />
                </HeaderRow>
              )}
              <HeaderRow label="Учёт">
                {/* Договор 1С. Чип — выбранный договор (оранжевый, если что-то не
                    сходится), «+ Договор» — окно подбора. Кнопки нет, пока
                    справочник пуст (импорт не делали): пустое окно ничего не даст. */}
                {canViewContract && (
                  <ContractChip
                    contract={contract}
                    label={loadedDelivery?.recipientsPerDocument ? 'Договор (общий)' : 'Договор'}
                    onUnlink={
                      canLinkContract && !isPending
                        ? (expected) => unlinkContract.mutate({ expected, documentId: null })
                        : undefined
                    }
                    onReplace={
                      canLinkContract && !isPending && !loadedDelivery?.sourceShipmentId
                        ? () => setContractTarget({ documentId: null, label: null })
                        : undefined
                    }
                    unlinkPending={unlinkContract.isPending}
                  />
                )}
                {canPickContract && !contract && (
                  <HeaderAddButton
                    onClick={() => setContractTarget({ documentId: null, label: null })}
                  >
                    {loadedDelivery?.recipientsPerDocument ? '+ Договор (общий)' : '+ Договор'}
                  </HeaderAddButton>
                )}
                {canChoosePurpose &&
                  (() => {
                    // При несохранённом получателе выбор остаётся в форме и уйдёт
                    // вместе с ним в одном upsert. Для сохранённого получателя
                    // признак по-прежнему меняется точечным PATCH.
                    const savedKind = deliveryRecipientKind(loadedDelivery);
                    // В режиме «сразу» получатель формы — серверный: признак
                    // меняется точечным PATCH, пока запрос получателя не идёт.
                    const formRecipient = recipientImmediate
                      ? {
                          contractorId: loadedDelivery.contractorId,
                          recipientMolId: loadedDelivery.recipientMolId,
                        }
                      : {
                          contractorId: recipientKind === 'counterparty' ? contractorId : null,
                          recipientMolId: recipientKind === 'mol' ? recipientMolId : null,
                        };
                    const recipientDirty =
                      (formRecipient.contractorId ?? null) !== loadedDelivery.contractorId ||
                      (formRecipient.recipientMolId ?? null) !== loadedDelivery.recipientMolId;
                    const purposeLocked =
                      isPending || patchPurpose.isPending || saveRecipient.isPending;
                    const shown =
                      pendingPurpose ??
                      (recipientDirty
                        ? reconcileDeliveryPurpose(
                            savedKind,
                            deliveryRecipientKind(formRecipient),
                            loadedDelivery.purpose ?? null,
                          )
                        : (loadedDelivery.purpose ?? null));
                    const allowed = allowedDeliveryPurposes(deliveryRecipientKind(formRecipient));
                    // Справочник «Объекты и вид»: подсказка относится к СОХРАНЁННОЙ паре
                    // подрядчик × объект — пока получатель или объект формы не
                    // сохранены, её не показываем (сервер пересчитает при записи).
                    const siteDirty = siteId !== null && siteId !== loadedDelivery.siteId;
                    const hint = recipientDirty || siteDirty ? null : loadedDelivery.purposeHint;
                    const dirState = purposeDirectoryState(
                      hint,
                      shown,
                      pendingPurpose === null && loadedDelivery.purposeFromDirectory === true,
                    );
                    const dirColor = purposeButtonColor(hint, dirState);
                    const button = (
                      <Button
                        size="small"
                        className="mc-chip"
                        style={HEADER_BUTTON_CHIP_STYLE}
                        loading={patchPurpose.isPending}
                        disabled={purposeLocked}
                        {...(dirColor && { color: dirColor, variant: 'outlined' as const })}
                      >
                        {/* Вид плашки: подпись серым, значение жирным. Остаётся
                            кнопкой — у неё состояние disabled и загрузка. Один
                            span, иначе antd разносит части на свой gap 8px. */}
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          <span style={{ fontSize: 11, opacity: 0.65 }}>
                            Признак{loadedDelivery.recipientsPerDocument ? ' (общий)' : ''}:
                          </span>{' '}
                          <strong style={{ fontWeight: 600 }}>
                            {shown ? DELIVERY_PURPOSE_LABELS[shown] : '—'}
                          </strong>
                          <DownOutlined style={{ fontSize: 10 }} />
                        </span>
                      </Button>
                    );
                    return (
                      <>
                        <Dropdown
                          menu={{
                            items: DELIVERY_PURPOSE_OPTIONS.filter((o) =>
                              allowed.includes(o.key),
                            ).map((o) => ({
                              key: o.key,
                              label: purposeMenuLabel(o.key, o.label, hint),
                            })),
                            selectedKeys: shown ? [shown] : [],
                            onClick: ({ key }) => {
                              if (isNew || recipientDirty || pendingPurpose !== null) {
                                setPendingPurpose(key as DeliveryPurpose);
                              } else {
                                patchPurpose.mutate(key as DeliveryPurpose);
                              }
                            },
                          }}
                          disabled={purposeLocked}
                          trigger={['click']}
                        >
                          {button}
                        </Dropdown>
                        <PurposeDirectoryMark hint={hint} state={dirState} />
                      </>
                    );
                  })()}
                {!canChoosePurpose && loadedDelivery.purpose && (
                  <HeaderChip
                    label={`Признак${loadedDelivery.recipientsPerDocument ? ' (общий)' : ''}`}
                    value={DELIVERY_PURPOSE_LABELS[loadedDelivery.purpose]}
                  />
                )}
                {!canChoosePurpose && loadedDelivery.purpose && (
                  <PurposeDirectoryMark
                    hint={loadedDelivery.purposeHint}
                    state={purposeDirectoryState(
                      loadedDelivery.purposeHint,
                      loadedDelivery.purpose,
                      loadedDelivery.purposeFromDirectory === true,
                    )}
                  />
                )}
                {/* Транзит — admin/manager могут поставить/снять прямо
                    с портала (PATCH /deliveries/:id/flags). Inspector_kpp
                    видит только цветной чип при true (как раньше), править
                    не может — для него поле редактируется чекбоксом «Транзит»
                    на 1 этапе в мобиле. См. миграцию 0051 + новый FlagChip. */}
                {loadedDelivery && !isManualNew && (
                  <FlagChip
                    label="Транзит"
                    emoji="🚚"
                    color="orange"
                    value={loadedDelivery.inTransit}
                    disabled={!canEditFlags || patchFlags.isPending}
                    loading={patchFlags.isPending}
                    onChange={(next) => patchFlags.mutate({ inTransit: next })}
                  />
                )}
                {/* ОС — флаг «основные средства», рядом с Транзитом.
                    Источник на 1 этапе мобилы — чекбокс «ОС». См. миграцию
                    0065. Менеджер правит ошибочные значения с портала. */}
                {loadedDelivery && !isManualNew && (
                  <FlagChip
                    label="ОС"
                    emoji="📦"
                    color="purple"
                    value={loadedDelivery.isAssets}
                    disabled={!canEditFlags || patchFlags.isPending}
                    loading={patchFlags.isPending}
                    onChange={(next) => patchFlags.mutate({ isAssets: next })}
                  />
                )}
                {/* Заказы поставщикам из EstiMat. Чип — привязанные заказы (цвет по
                    худшему состоянию визы), «+ Заказ» — окно подбора. Кнопки нет,
                    пока синхронизация не включена: пустое окно ничего не даст. */}
                <SupplierOrderChip
                  orders={supplierOrders}
                  onUnlink={
                    canLinkSupplierOrder && !isPending
                      ? (order) => unlinkSupplierOrder.mutate(order)
                      : undefined
                  }
                  unlinkPending={unlinkSupplierOrder.isPending}
                />
                {canLinkSupplierOrder &&
                  !isNew &&
                  !isPending &&
                  !loadedDelivery?.sourceShipmentId &&
                  supplierOrdersQuery.data?.sync.enabled && (
                    <HeaderAddButton onClick={() => setLinkOrderOpen(true)}>
                      + Заказ
                    </HeaderAddButton>
                  )}
              </HeaderRow>
            </OperationHeader>
          );
        })()}

        {/* Отметка проверки качества. Компонент сам гейтит видимость по роли
            (admin/manager/monitor) — для inspector_kpp и contractor вернёт
            null. В режиме isNew не показываем: записи ещё нет на сервере,
            PATCH /deliveries/:id/review дал бы 404. */}
        {!isNew && loadedDelivery && (
          <Space wrap size={[16, 4]} align="start">
            <ReviewControls
              entityType="delivery"
              id={loadedDelivery.id}
              statusCode={loadedDelivery.status.code}
              reviewState={loadedDelivery.reviewState}
              reviewNote={loadedDelivery.reviewNote}
              reviewedByUserEmail={loadedDelivery.reviewedByUserEmail}
              reviewedAt={loadedDelivery.reviewedAt}
              updatedAt={loadedDelivery.updatedAt}
              pendingDeletion={isPending}
            />
            <DispatcherCheckControl
              id={loadedDelivery.id}
              statusCode={loadedDelivery.status.code}
              checkedAt={loadedDelivery.dispatcherCheckedAt}
              checkedByUserEmail={loadedDelivery.dispatcherCheckedByUserEmail}
              pendingDeletion={isPending}
              // Правку «доп. услуга / материал» мог сделать другой человек или другая приёмка той же
              // УПД: версия правок в состоянии ② разошлась с кэшем — строки этой привязки перечитать.
              onState={(state) =>
                invalidateEdoItemsOnMarksChange(queryClient, loadedDelivery.id, state.legalUpds)
              }
              // ② отказала «только доп. услуги»: состав у карточки мог быть `unknown` (лёгкий режим) —
              // строки перечитываются (чтение заодно индексирует документ).
              onOnlyExpenses={() => void invalidateEdoItems(queryClient, loadedDelivery.id)}
            />
          </Space>
        )}

        <LinkSourceDocumentModal
          open={linkUpdOpen}
          onCancel={() => {
            if (!linkUpd.isPending) setLinkUpdOpen(false);
          }}
          onPick={pickSourceDocument}
          direction="inbound"
          siteId={
            loadedDelivery?.siteId === SYSTEM_SITE_ID ? null : (loadedDelivery?.siteId ?? null)
          }
          busy={linkUpd.isPending}
          error={linkUpdError}
        />

        {canLinkUpd && !isNew && (
          <DeliverySourceLinkHistory
            deliveryId={loadedDelivery.id}
            open={linkHistoryOpen}
            onClose={() => setLinkHistoryOpen(false)}
          />
        )}

        <LinkSupplierOrderModal
          open={linkOrderOpen}
          deliveryId={loadedDelivery?.id ?? null}
          onClose={() => setLinkOrderOpen(false)}
        />

        <LinkContractModal
          open={contractTarget !== null}
          deliveryId={loadedDelivery?.id ?? null}
          documentId={contractTarget?.documentId ?? null}
          edoMatchId={contractTarget?.edoMatchId ?? null}
          documentLabel={contractTarget?.label ?? null}
          current={
            contractTarget?.edoMatchId
              ? (edoContracts.get(contractTarget.edoMatchId) ?? null)
              : contractTarget?.documentId
                ? (documentContracts.get(contractTarget.documentId) ?? null)
                : contract
          }
          onClose={() => setContractTarget(null)}
        />

        <LinkEdoDocumentModal
          open={linkEdoOpen}
          deliveryId={loadedDelivery?.id ?? null}
          busy={linkEdo.isPending}
          error={linkEdoError}
          deliveryItems={
            linkEdoSection
              ? (loadedDelivery?.items ?? []).filter(
                  (item) => item.sourceDocumentId === linkEdoSection.id,
                )
              : (loadedDelivery?.items ?? [])
          }
          deliveryPhotos={loadedDelivery?.photos ?? []}
          section={linkEdoSection}
          onLegalUpdUploaded={() => {
            setLinkEdoOpen(false);
            setLinkEdoError(null);
            void queryClient.invalidateQueries({ queryKey: ['delivery-edo-matches', deliveryId] });
            void queryClient.invalidateQueries({ queryKey: ['deliveries', deliveryId] });
            void queryClient.invalidateQueries({ queryKey: ['deliveries'] });
          }}
          onCancel={() => {
            if (!linkEdo.isPending) setLinkEdoOpen(false);
          }}
          onPick={(candidate) =>
            linkEdo.mutate({ candidate, sectionDocumentId: linkEdoSection?.id ?? null })
          }
        />

        <ShareEdoModal
          open={shareEdoOpen}
          anchorDeliveryId={loadedDelivery?.id ?? null}
          document={
            shareEdo && {
              source: shareEdo.source,
              id: shareEdo.documentId,
              docNumber: shareEdo.docNumber,
              docDate: shareEdo.docDate,
              operator: shareEdo.operator,
            }
          }
          onCancel={() => setShareEdoOpen(false)}
          onDone={() => setShareEdoOpen(false)}
          afterClose={() => setShareEdo(null)}
        />

        <SourceDocumentOriginalModal
          documentId={originalDoc?.id ?? null}
          open={originalOpen}
          onClose={() => setOriginalOpen(false)}
          afterClose={() => {
            // Порядок важен: сначала фокус на внешнюю модалку, потом очистка
            // данных. rc-dialog отдаёт фокус на document.body, и без этого
            // следующий ESC не доходит до «Приёмки». В полноэкранном режиме
            // closest вернёт null, focus — no-op.
            formRootRef.current
              ?.closest<HTMLElement>('.ant-modal-wrap')
              ?.focus({ preventScroll: true });
            setOriginalDoc(null);
          }}
        />

        {/* Отдельная карточка «Дата поставки» убрана: значение теперь
            показывается inline под УПД (см. шапку выше). Дата поставки —
            атрибут УПД, в edit-режиме приёмки она read-only. */}

        <Collapse
          size="small"
          // Если фото уже есть — свёрнут, экономит экранное пространство.
          // Если нет — раскрыт, чтобы пользователь сразу увидел «Снять фото»
          // (без этого Save disabled и не понятно почему — фото обязательно).
          defaultActiveKey={photosCount === 0 ? ['photos'] : []}
          items={[
            {
              key: 'photos',
              label: `Фото${photosCount ? ` (${photosCount})` : ''}`,
              children: (
                <Space direction="vertical" size="middle" style={{ width: '100%' }}>
                  {/* Загрузка кадра — право «Создавать» плюс возможность маршрута
                      (у presign/confirm свой allow-list, шире правки). */}
                  {canUploadPhoto && (
                    <Space wrap>
                      <Upload {...photoPropsStage1}>
                        <Button size="large" icon={<CameraOutlined />}>
                          Добавить фото: 1 этап
                        </Button>
                      </Upload>
                      {/* 2 этап — доступен с момента, как 1 Этап оформлен
                        (status filled), и далее в confirmed_mol. Заблокирован
                        только пока приёмка не оформлена (not_filled). Подсказку
                        в tooltip оставляем видимой, чтобы было понятно, почему
                        кнопка disabled. */}
                      <Tooltip
                        title={stage2Enabled ? null : '2 Этап доступен после оформления 1 этапа'}
                      >
                        <Upload {...photoPropsStage2} disabled={!stage2Enabled}>
                          <Button size="large" icon={<CameraOutlined />} disabled={!stage2Enabled}>
                            Добавить фото: 2 этап
                          </Button>
                        </Upload>
                      </Tooltip>
                      {photosCount === 0 && (
                        <Typography.Text type="secondary">
                          Хотя бы одно фото нужно для сохранения.
                        </Typography.Text>
                      )}
                    </Space>
                  )}
                  {deliveryId && loadedDelivery && (
                    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
                      <div>
                        <Typography.Text strong>
                          1 Этап {beforePhotos.length > 0 && `(${beforePhotos.length})`}
                        </Typography.Text>
                        {/* Время этапа справа от подписи. Берётся от фото
                            машины/груза (то время, что отображается на
                            watermark кадра); если фото машины нет — от
                            последнего документа. См. stageTime.ts. */}
                        {(() => {
                          const t = formatStageTime(beforePhotos);
                          return t ? (
                            <Typography.Text type="secondary" style={{ marginInlineStart: 8 }}>
                              Время: {t}
                            </Typography.Text>
                          ) : null;
                        })()}
                        <PhotoViewedCounter photos={beforePhotos} />
                        <div style={{ marginTop: 8 }}>
                          {beforePhotos.length > 0 ? (
                            <PhotoGallery
                              deliveryId={deliveryId}
                              photos={beforePhotos}
                              readOnly={isContractor}
                            />
                          ) : (
                            <Typography.Text type="secondary">
                              Фото 1-го этапа ещё нет.
                            </Typography.Text>
                          )}
                        </div>
                      </div>
                      <div>
                        <Typography.Text strong>
                          2 Этап {afterPhotos.length > 0 && `(${afterPhotos.length})`}
                        </Typography.Text>
                        {(() => {
                          const t = formatStageTime(afterPhotos);
                          return t ? (
                            <Typography.Text type="secondary" style={{ marginInlineStart: 8 }}>
                              Время: {t}
                            </Typography.Text>
                          ) : null;
                        })()}
                        <PhotoViewedCounter photos={afterPhotos} />
                        <div style={{ marginTop: 8 }}>
                          {afterPhotos.length > 0 ? (
                            <PhotoGallery
                              deliveryId={deliveryId}
                              photos={afterPhotos}
                              readOnly={isContractor}
                            />
                          ) : (
                            <Typography.Text type="secondary">
                              {loadedDelivery.status.code === 'confirmed_mol'
                                ? 'Фото 2-го этапа ещё нет.'
                                : 'МОЛ ещё не подтвердил приёмку.'}
                            </Typography.Text>
                          )}
                        </div>
                      </div>
                    </Space>
                  )}
                </Space>
              ),
            },
          ]}
        />

        {/* Сверка документа — НАД блоками материалов: блоки по умолчанию
            свёрнуты, и подсветка проблемных строк внутри них не видна, пока
            блок не раскрыт. Плашка поэтому самодостаточна. */}
        <OperationDocumentValidationAlert
          documents={sectionDocuments}
          itemNameByDocumentItemId={itemNameByDocumentItemId}
        />

        {/* Материалы — сворачиваемыми блоками, по одному на документ поставки
            (см. OperationItemsSections). Раньше здесь был один плоский список,
            и при нескольких УПД было не понять, чьи это строки. */}
        <OperationItemsSections<DraftItem>
          constrainExtra={!!loadedDelivery.recipientsPerDocument}
          items={items}
          documents={sectionDocuments}
          problemItemIds={problemItemIds}
          columns={columns}
          cardRender={cardRender}
          onAddItem={
            isContractor
              ? undefined
              : (docId) => {
                  addItem(docId);
                  // Новая строка ложится в факт: в блоке с ЭДО он мог быть
                  // свёрнут, и строка оказалась бы невидимой.
                  if (docId) factPanels.rowAdded(docId);
                }
          }
          // Права — как у корзины строки: подрядчику удаление недоступно.
          onRemoveSection={isContractor ? undefined : removeSectionItems}
          autoOpenKeys={edoSectionKeys}
          // Сверка строк УПД (reconciliationColumns): колонки «ЭДО» и «Сверка»,
          // сводка в заголовке, серые строки «нет в распознанном документе».
          // Блок без ЭДО, фото и более полной загрузки — прежний.
          sectionColumns={(section) =>
            reconSectionColumns(
              columns,
              section.document ? reconViews.get(section.document.id) : undefined,
            )
          }
          sectionLabel={(section, defaultLabel) => {
            const doc = section.document;
            const entries = sectionEdoEntries(doc);
            const recon = doc ? reconViews.get(doc.id) : undefined;
            if (!doc || entries.length === 0) return withReconSummary(defaultLabel, recon);
            // УПД, загруженная вручную вместо ЭДО, — «вручную»; хоть одна из ЭДО — «ЭДО».
            const source = entries.every((entry) => isManualUpd(entry.match.operator))
              ? 'вручную'
              : 'ЭДО';
            // Тип УПД по УПД блока, кроме «только доп. услуги»: отдельная «Доставка» блок
            // материалов не описывает (привязана только она — прежнее «Материалы» с пометкой).
            const { heading, note } = scanBlockHeading(entries);
            return withReconSummary(
              `${heading} · ${sourceKindLabel(doc.kind)} № ${doc.docNumber ?? 'без номера'} · ${source}${edoCountLabel(entries)}${note ? ` · ${note}` : ''}`,
              recon,
            );
          }}
          renderSectionBody={(section, table) => {
            const doc = section.document;
            const entries = sectionEdoEntries(doc);
            const recon = doc ? reconViews.get(doc.id) : undefined;
            if (!doc || entries.length === 0) {
              return recon ? <ReconSectionBody view={recon} table={table} /> : table;
            }
            // Недобор позиций («N из M») и замечания сверки — подписью факта:
            // заголовок блока теперь считает строки ЭДО.
            const total = doc.itemsCount;
            const covered = doc.coveredItemsCount;
            const short = total != null && covered != null && covered < total;
            const problems = section.items.filter(
              (r) => r.sourceDocumentItemId && problemItemIds.has(r.sourceDocumentItemId),
            ).length;
            const caption = `Факт приёмки — распознано со скана (${short ? `${covered} из ${total}` : section.items.length})${problems ? ` · ⚠ строк с замечаниями сверки: ${problems}` : ''}`;
            return (
              <DeliveryEdoSectionBody
                deliveryId={loadedDelivery.id}
                entries={entries}
                factTable={
                  recon ? <ReconSectionBody view={recon} table={table} notices={false} /> : table
                }
                factRows={section.items}
                factCaption={caption}
                // Расхождения сверки — в таблице факта: свёрнутой её бы не увидели.
                factOpen={factPanels.isOpen(doc.id, entries, reconHasDiscrepancy(recon))}
                onFactOpenChange={(open) => factPanels.setOpen(doc.id, open)}
                photos={loadedDelivery.photos ?? []}
                onOpenXml={(match) => void openEdoFile(match)}
                shared={edoShared}
                notice={reconHasNotices(recon) ? <ReconNotices view={recon} /> : undefined}
              />
            );
          }}
          sectionExtra={(section) => {
            const doc = section.document;
            // Только блок связанного документа: отвязанный сервер не примет.
            if (!doc?.linked) return null;
            const own = edoMatchesForSection(doc, edoMatches);
            const canPick = canLinkUpd && !isNew && !isPending && !loadedDelivery.sourceShipmentId;
            return (
              <>
                {!isNew && (
                  <Button
                    size="small"
                    type="link"
                    aria-label={`Оригинал ${sourceKindLabel(doc.kind)}${doc.docNumber ? ` № ${doc.docNumber}` : ''}`}
                    onClick={() => openOriginalDocument(doc)}
                  >
                    Оригинал
                  </Button>
                )}
                {loadedDelivery.recipientsPerDocument && (
                  <DocumentRecipientChips
                    delivery={loadedDelivery}
                    docId={doc.id}
                    canEditRecipient={canEditDocumentRecipient}
                    canPickContractor={canPickContractor}
                    canEditPurpose={canChoosePurpose}
                    disabled={recipientDirty || isPending || documentPatchPending}
                    mols={responsiblePersons}
                    molsLoading={responsiblePersonsQuery.isLoading}
                    onRecipient={(patch) => patchDocumentRecipient.mutate({ docId: doc.id, patch })}
                    onPurpose={(patch) => patchDocumentPurpose.mutate({ docId: doc.id, patch })}
                  />
                )}
                {loadedDelivery.recipientsPerDocument && canViewContract && (
                  <DocumentContractControl
                    own={documentContracts.get(doc.id) ?? null}
                    general={contract}
                    canLink={canPickContract}
                    onPick={() =>
                      setContractTarget({
                        documentId: doc.id,
                        label: `${sourceKindLabel(doc.kind)} № ${doc.docNumber ?? 'без номера'}`,
                      })
                    }
                    onUnlink={(expected) => unlinkContract.mutate({ expected, documentId: doc.id })}
                    unlinkPending={unlinkContract.isPending}
                  />
                )}
                {sectionEdoEntries(doc).map((entry) => (
                  <ExpenseDocumentMenu
                    key={entry.match.id}
                    deliveryId={loadedDelivery.id}
                    entry={entry}
                    withNumber={own.length > 1}
                  />
                ))}
                {canLinkUpd && own.length > 0 && (
                  <LinkedEdoChips
                    deliveryId={loadedDelivery.id}
                    documents={own}
                    photos={loadedDelivery.photos ?? []}
                    unlinkDisabled={unlinkEdo.isPending || isPending}
                    onUnlink={(document) => unlinkEdo.mutate(document)}
                    onOpenOriginal={(document) => void openEdoFile(document)}
                    onShare={shareEdoTo}
                  />
                )}
                {canPick && (
                  <HeaderAddButton
                    onClick={() =>
                      openLinkEdo({
                        id: doc.id,
                        label: `${sourceKindLabel(doc.kind)} № ${doc.docNumber ?? 'без номера'}`,
                      })
                    }
                  >
                    + ЭДО
                  </HeaderAddButton>
                )}
              </>
            );
          }}
          emptyHint="Материалы можно не добавлять — приёмка сохранится со статусом «Не оформлена». Чтобы оформить, добавьте строки вручную или выберите УПД."
        />

        {/* УПД из ЭДО без блока бумажного документа — свои блоки строк ЭДО. */}
        {canLinkUpd && (
          <DeliveryEdoOnlyBlocks
            deliveryId={loadedDelivery.id}
            entries={edoEntries(headerEdoMatches)}
            photos={loadedDelivery.photos ?? []}
            onOpenXml={(match) => void openEdoFile(match)}
            shared={edoShared}
            factRows={items}
            otherEdoOnDelivery={edoMatches.length > 1}
            // Режим «Разные получатели»: УПД из ЭДО без скана — документ режима
            // (0152), те же получатель, признак и договор, что у блока скана.
            // Связь, которой ещё нет в edoDocuments (DTO не перечитан), чипов
            // не получает: сервер её примет, но показать нечего.
            extra={(match) => {
              if (!loadedDelivery.recipientsPerDocument) return null;
              if (!edoDocuments.some((x) => x.matchId === match.id)) return null;
              const label = isManualUpd(match.operator)
                ? `УПД № ${match.docNumber ?? 'без номера'} (вручную)`
                : `УПД № ${match.docNumber ?? 'без номера'} из ЭДО`;
              return (
                <>
                  <DocumentRecipientChips
                    delivery={loadedDelivery}
                    edoMatchId={match.id}
                    canEditRecipient={canEditDocumentRecipient}
                    canPickContractor={canPickContractor}
                    canEditPurpose={canChoosePurpose}
                    disabled={recipientDirty || isPending || documentPatchPending}
                    mols={responsiblePersons}
                    molsLoading={responsiblePersonsQuery.isLoading}
                    onRecipient={(patch) => patchEdoRecipient.mutate({ matchId: match.id, patch })}
                    onPurpose={(patch) => patchEdoPurpose.mutate({ matchId: match.id, patch })}
                  />
                  {canViewContract && (
                    <DocumentContractControl
                      own={edoContracts.get(match.id) ?? null}
                      general={contract}
                      canLink={canPickContract}
                      onPick={() =>
                        setContractTarget({ documentId: null, edoMatchId: match.id, label })
                      }
                      onUnlink={(expected) =>
                        unlinkContract.mutate({ expected, documentId: null, edoMatchId: match.id })
                      }
                      unlinkPending={unlinkContract.isPending}
                    />
                  )}
                </>
              );
            }}
          />
        )}

        {/* Заказ EstiMat: что заказано, у кого, для кого и согласован ли. */}
        <DeliverySupplierOrdersBlock deliveryId={loadedDelivery.id} orders={supplierOrders} />

        {(() => {
          // Мобильный пишет comment как multiline с маркерами «1 Этап: "…"»,
          // «2 Этап: "…"», «Примечание: …» (см. parseDeliveryComment). Если
          // маркеры найдены — рендерим read-only-секции по этапам. Иначе
          // (приёмка, созданная/правленая с веба) — оставляем общий textarea.
          //
          // Источник для парсинга — серверный loadedDelivery.comment (он
          // обновляется при refetch каждые 5 сек), а не local state `comment`:
          // последний фиксируется при первой гидратации и не подтягивает
          // обновления от мобилы (например 2 Этап, дописанный после
          // открытия страницы — иначе появляется только после F5).
          const sourceComment =
            loadedDelivery?.comment !== undefined && loadedDelivery?.comment !== null
              ? loadedDelivery.comment
              : comment;
          const parsed = parseDeliveryComment(sourceComment);
          if (parsed.hasStructure) {
            const empty = <Typography.Text type="secondary">— нет —</Typography.Text>;
            return (
              <Collapse
                size="small"
                // Свёрнут по умолчанию, как и Фото — экономия места в Modal.
                defaultActiveKey={[]}
                items={[
                  {
                    key: 'comment',
                    label: 'Комментарий',
                    children: (
                      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
                        <div>
                          <Typography.Text strong>1 Этап</Typography.Text>
                          <div style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>
                            {parsed.stage1 ?? empty}
                          </div>
                        </div>
                        <div>
                          <Typography.Text strong>2 Этап</Typography.Text>
                          <div style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>
                            {parsed.stage2 ?? empty}
                          </div>
                        </div>
                        {parsed.note !== null && (
                          <div>
                            <Typography.Text strong>Примечание</Typography.Text>
                            <div style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>
                              {parsed.note}
                            </div>
                          </div>
                        )}
                      </Space>
                    ),
                  },
                ]}
              />
            );
          }
          return (
            <Collapse
              size="small"
              items={[
                {
                  key: 'comment',
                  label: 'Комментарий',
                  children: (
                    <Input.TextArea
                      rows={3}
                      value={comment}
                      onChange={(e) => setComment(e.target.value)}
                      disabled={isContractor}
                    />
                  ),
                },
              ]}
            />
          );
        })()}

        {(() => {
          const isConfirmed = loadedDelivery.status.code === 'confirmed_mol';
          const confirmTooltip = isNew
            ? 'Сначала сохраните приёмку, затем можно подтверждать МОЛ'
            : isConfirmed
              ? `Подтверждено: ${loadedDelivery.confirmedByMolUserEmail ?? '—'}, ${formatMolDate(loadedDelivery.confirmedByMolAt)}`
              : (verifyReason ?? 'Подтвердить документ как МОЛ');
          // Помеченный документ — read-only: блокируем Save и Подтвердить МОЛ.
          // Пока сохраняется получатель, «Сохранить» ждёт: upsert и так идёт с
          // keepRecipient, но порядок запросов от этого не зависит.
          const saveDisabled = !!verifyReason || isPending || saveRecipient.isPending;
          // В режиме isNew подтверждение МОЛ недоступно — сначала должна
          // появиться сохранённая запись со статусом filled.
          const confirmDisabled =
            isNew || isConfirmed || !!verifyReason || isPending || saveRecipient.isPending;
          // «Удалить» в UI = soft-delete (mark-deletion на бэке): запись
          // уходит в корзину, можно восстановить. Доступно для filled/
          // confirmed_mol в активном режиме.
          const canMarkDeletion =
            !isPending &&
            !isContractor &&
            (loadedDelivery.status.code === 'filled' ||
              loadedDelivery.status.code === 'confirmed_mol');
          const markBlock = canMarkDeletion ? (
            <Popconfirm
              title="Удалить?"
              description={
                <Input.TextArea
                  placeholder="Причина (необязательно)"
                  rows={2}
                  maxLength={500}
                  value={markReason}
                  onChange={(e) => setMarkReason(e.target.value)}
                />
              }
              okText="Удалить"
              okButtonProps={{ danger: true }}
              cancelText="Нет"
              onConfirm={() => {
                const reason = markReason.trim() || null;
                markDel.mutate(reason);
                setMarkReason('');
              }}
            >
              <Button danger icon={<DeleteOutlined />} loading={markDel.isPending}>
                Удалить
              </Button>
            </Popconfirm>
          ) : null;
          return isDesktop ? (
            <div
              style={{
                position: 'sticky',
                bottom: 0,
                marginTop: 8,
                padding: '12px 0',
                background: '#f5f5f5',
                display: 'flex',
                flexWrap: 'wrap',
                justifyContent: 'flex-end',
                alignItems: 'center',
                gap: 8,
                zIndex: 5,
              }}
            >
              {/* Явное сообщение почему Save может быть disabled — раньше
                  пользователь видел причину только при наведении на кнопку
                  (Tooltip), что плохо обнаружимо. Теперь оранжевый тег
                  светится рядом, если есть незакрытые требования. */}
              {verifyReason && (
                <Typography.Text type="warning" style={{ marginRight: 'auto', fontSize: 12 }}>
                  ⚠ {verifyReason}
                </Typography.Text>
              )}
              <Button onClick={closeDelivery}>Отмена</Button>
              {markBlock}
              {!isContractor && (
                <>
                  <Tooltip title={verifyReason ?? ''} placement="top">
                    <span style={{ display: 'inline-flex' }}>
                      <Button
                        type="primary"
                        loading={save.isPending}
                        disabled={saveDisabled}
                        onClick={() => save.mutate()}
                      >
                        Сохранить
                      </Button>
                    </span>
                  </Tooltip>
                  {/* Ручной внос — один этап: «Сохранить» уже подтверждает МОЛ. */}
                  {!isManualNew && (
                    <Tooltip title={confirmTooltip} placement="top">
                      <span style={{ display: 'inline-flex' }}>
                        <Button
                          loading={confirmMol.isPending}
                          disabled={confirmDisabled}
                          onClick={() => confirmMol.mutate()}
                        >
                          Подтвердить МОЛ
                        </Button>
                      </span>
                    </Tooltip>
                  )}
                </>
              )}
            </div>
          ) : (
            <div
              style={{
                position: 'fixed',
                left: 0,
                right: 0,
                bottom: 0,
                padding: 12,
                background: '#fff',
                borderTop: '1px solid #f0f0f0',
                zIndex: 100,
                display: 'flex',
                gap: 8,
              }}
            >
              <Button size="large" style={{ flex: 1 }} onClick={closeDelivery}>
                Отмена
              </Button>
              {markBlock && <span style={{ flex: 1, display: 'inline-flex' }}>{markBlock}</span>}
              {!isContractor && (
                <>
                  <Tooltip title={verifyReason ?? ''} placement="top">
                    <span style={{ flex: 1, display: 'inline-flex' }}>
                      <Button
                        type="primary"
                        size="large"
                        style={{ flex: 1 }}
                        loading={save.isPending}
                        disabled={saveDisabled}
                        onClick={() => save.mutate()}
                      >
                        Сохранить
                      </Button>
                    </span>
                  </Tooltip>
                  {!isManualNew && (
                    <Tooltip title={confirmTooltip} placement="top">
                      <span style={{ flex: 1, display: 'inline-flex' }}>
                        <Button
                          size="large"
                          style={{ flex: 1 }}
                          loading={confirmMol.isPending}
                          disabled={confirmDisabled}
                          onClick={() => confirmMol.mutate()}
                        >
                          Подтвердить МОЛ
                        </Button>
                      </span>
                    </Tooltip>
                  )}
                </>
              )}
            </div>
          );
        })()}
      </Space>
    );
  }

  // === Режим списка (нет deliveryId) ===
  // expectedCountQuery / acceptedCountQuery объявлены выше, рядом с
  // остальными хуками — иначе React error #300 при переходе со списка
  // на форму приёмки.

  const handleTabChange = (key: string) => {
    // Сохраняем переключатель trash при смене вкладки: пользователь мог
    // прийти в Принятые с включённым trash и хочет вернуться без потери.
    const next = new URLSearchParams(params);
    if (key === 'expected') {
      next.delete('tab');
    } else {
      next.set('tab', 'accepted');
    }
    setParams(next, { replace: true });
  };

  const listTabs: PageTabItem[] = [
    { key: 'expected', label: 'Ожидаемые', count: expectedCountQuery.data?.total ?? null },
    { key: 'accepted', label: 'Принятые', count: acceptedCountQuery.data?.total ?? null },
  ];

  const createButton = (
    <Button
      type="primary"
      icon={<PlusOutlined />}
      onClick={createBlank}
      disabled={inspectorWithoutSite}
    >
      Новая приёмка
    </Button>
  );

  // Экспорт в Excel — зависит от активной вкладки:
  //  - «Ожидаемые» → source-documents с direction=inbound + unaccepted=true;
  //  - «Принятые» → deliveries c теми же фильтрами что в DeliveriesHistory.
  // Фильтры контрагент/поставщик/объект/номер берутся из URL params (их пишут
  // дочерние компоненты), статус/авто/trash — тоже из URL (только для accepted).
  async function handleExportExcel() {
    try {
      setExporting(true);
      let path: string;
      let fallback: string;
      const today = new Date().toISOString().slice(0, 10);
      if (tab === 'expected') {
        // «Ожидаемые» — это документы, а не приёмки: у них свой набор
        // фильтров и своего периода на вкладке пока нет.
        const qs = new URLSearchParams();
        const contractor = params.get('contractor');
        const supplier = params.get('supplier');
        const site = params.get('site');
        const qVal = params.get('q')?.trim();
        if (contractor) qs.set('contractorIds', contractor);
        if (supplier) qs.set('supplierIds', supplier);
        if (site) qs.set('siteIds', site);
        if (qVal) qs.set('q', qVal);
        qs.set('direction', 'inbound');
        qs.set('unaccepted', 'true');
        // Тот же набор типов, что показывает таблица: без него в файл
        // попадали ещё и заявки, которых на экране нет.
        qs.set('kind', 'upd,transport_waybill,os2_transfer');
        path = `/source-documents/export.xlsx?${qs.toString()}`;
        fallback = `documents-expected-inbound-${today}.xlsx`;
      } else {
        // Ровно те же параметры, что уходят в таблицу «Принятые», — включая
        // выбранный период. Раньше даты в выгрузку не попадали вовсе, и файл
        // приходил за всё время вместо запрошенного месяца.
        const qs = operationsListQuery(readOperationsFilters(params), {
          kind: 'delivery',
          trash: params.get('trash') === '1',
        });
        path = `/deliveries/export.xlsx?${qs.toString()}`;
        fallback = `deliveries-${today}.xlsx`;
      }

      const { blob, filename } = await apiDownload(path);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename || fallback;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      message.error((err as Error).message);
    } finally {
      setExporting(false);
    }
  }

  const exportButton = (
    <Button icon={<DownloadOutlined />} onClick={handleExportExcel} loading={exporting}>
      Экспорт Excel
    </Button>
  );
  const headerExtras = (
    <Space size={8}>
      {createButton}
      {exportButton}
    </Space>
  );

  // Переключатель «Удалённые» вынесен в верхнюю строку (рядом с Title) —
  // чтобы место под ним было зарезервировано всегда и фильтры/таблица не
  // прыгали по вертикали при смене вкладок. На вкладке «Ожидаемые»
  // переключатель не имеет смысла (там source-documents, не deliveries) —
  // прячем через visibility:hidden, место остаётся.
  // trashOn / isAdminUser / useEffect(trash-сброс) подняты в начало
  // компонента (до early returns) — см. там же.
  const setTrash = (next: boolean) => {
    const p = new URLSearchParams(params);
    if (next) p.set('trash', '1');
    else p.delete('trash');
    // Включение «Удалённых» только в Принятые имеет смысл — переключаем туда.
    if (next) p.set('tab', 'accepted');
    setParams(p, { replace: true });
  };
  const trashSwitchVisible = tab === 'accepted' && isAdminUser;

  // Жёсткий запрет ренда списка приёмок внутри модалки «Операции».
  //
  // KppPage внутри Modal живёт по URL ?delivery=UUID — если она тут, форма
  // отрисовалась ещё на L1160 (`if (deliveryId) return <Form>`). До этой
  // ветки мы доходим только когда deliveryId отсутствует. На «своей»
  // странице /kpp это нормально — показываем список. Но в embedded-режиме
  // (внутри antd Modal) список рисовать НЕЛЬЗЯ:
  //
  // При закрытии модалки (afterClose) родитель OperationsPage чистит URL
  // от ?delivery= и сбрасывает isClosing. React делает один re-render,
  // в котором KppPage ВНУТРИ Modal на 1 кадр оказывается без deliveryId —
  // antd размонтирует children только следующим кадром. Без этого guard'а
  // на тот кадр пользователь видит «вспышку таблицы» поверх затемнения.
  //
  // null здесь безопасен: формы без id всё равно нет, а Modal уже
  // закрывается — рисовать в нём нечего.
  if (embedded) return null;

  return (
    <StickyPageHeader
      header={
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            width: '100%',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
            <Typography.Title level={3} style={{ margin: 0 }}>
              Приёмка
            </Typography.Title>
            {/* Табы «Ожидаемые/Принятые» — в одной строке с заголовком,
                чтобы освободить вертикальное пространство и поднять таблицу.
                Дочерние компоненты больше не рендерят свой <PageTabs>. */}
            <PageTabs items={listTabs} activeKey={tab} onChange={handleTabChange} />
          </div>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              visibility: trashSwitchVisible ? 'visible' : 'hidden',
            }}
          >
            <Switch checked={trashOn} onChange={(checked) => setTrash(checked)} />
            <Typography.Text type={trashOn ? undefined : 'secondary'}>Удалённые</Typography.Text>
          </div>
        </div>
      }
    >
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        {inspectorWithoutSite && (
          <Alert
            type="warning"
            showIcon
            message="Объект не назначен"
            description="Чтобы видеть приёмки и создавать новые, обратитесь к администратору — он должен назначить вам объект на странице «Администрирование → Пользователи»."
          />
        )}

        {tab === 'expected' ? (
          // tabs/activeTab/onTabChange больше не передаём — PageTabs живёт
          // в шапке KppPage (рядом с заголовком), чтобы освободить
          // вертикальное место для таблицы.
          <ExpectedUpds onOpen={createFromUpd} filtersExtra={headerExtras} />
        ) : (
          <DeliveriesHistory
            onOpen={(id) => navigate(`/operations?type=delivery&delivery=${id}&from=accepted`)}
            filtersExtra={headerExtras}
          />
        )}
      </Space>
    </StickyPageHeader>
  );
}
