// «Новое перемещение» и правка заявки — одна форма на все варианты, сверху вниз: объект →
// от кого → кому → материалы → «Что изменится». Стороны — МОЛ или подрядчик, в том числе на
// одном объекте (переход по документам, без вывоза). «Через Центральный склад» — пометка в
// документе: вопросов и движений не добавляет. Склад стороной в списках не предлагается;
// вопросы про него остались для заявок, созданных раньше.
//
// id заявки создаётся при открытии формы — повтор сохранения (двойное нажатие, обрыв
// связи) не заводит вторую заявку. Позиции — из остатков отправителя, вручную или из
// Excel; остаток каждой строки сверяет сервер (предпросмотр), сообщение — у своей строки.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Alert,
  Button,
  Checkbox,
  Input,
  InputNumber,
  Modal,
  Radio,
  Select,
  Space,
  Table,
  Tag,
  Typography,
  Upload,
  message,
} from 'antd';
import { DeleteOutlined, DownloadOutlined, PaperClipOutlined, PlusOutlined, UploadOutlined } from '@ant-design/icons';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  TRANSFER_ATTACHMENT_EXTENSIONS,
  TRANSFER_ATTACHMENT_MAX_BYTES,
  type Site,
  type Transfer,
  type WarehouseTransferOptions,
} from '@matcheck/contracts';
import { api } from '../../services/api';
import { downloadItemsTemplate, transfersApi, transfersKeys } from '../../services/transfers';
import { qtyRu } from '../../services/warehouses';
import { UnitSelect } from '../../shared/ui/UnitSelect';
import { usePermissions } from '../../shared/hooks/usePermissions';
import { DELIVERY_PURPOSE_LABELS } from '../../shared/utils/deliveryPurpose';
import { MaterialTypes } from '../warehouses/shared';
import { useBreakpoint } from '../../shared/hooks/useBreakpoint';
import { useSingleRun } from '../../shared/hooks/useSingleRun';
import { PhoneScale } from '../../shared/ui/PhoneScale';
import { CellText, PHONE_WORK_MODAL, topCell } from '../../shared/ui/workModal';
import { isSelfApproved, sentText, transferNoDate } from './transferLabels';
import { ChangesPreview, previewFailure } from './ChangesPreview';
import { SideSelect } from './SideSelect';
import { StockPickerModal, takenKey } from './StockPickerModal';
import { transferErrorText } from './TransferFactModals';
import { CENTRAL, holderTitle, isContractorRef, isMolRef, type SideRef } from './sides';
import {
  EMPTY_SIDES,
  blankItem,
  draftItemErrors,
  isBlankDraft,
  itemsFromCard,
  requestedTotal,
  shortageText,
  sideQuestions,
  sidesFromCard,
  sidesProblem,
  toSiteOf,
  transferBody,
  viaSiteOf,
  type DraftItem,
  type FormSides,
  type PreviewLine,
  type TransferFormInitial,
} from './transferForm';
import { molGroups, nameOfRef, useSideOptions } from './useSideOptions';

const ACCEPT = TRANSFER_ATTACHMENT_EXTENSIONS.map((e) => `.${e}`).join(',');

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setV(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return v;
}

/** Строка из предпросмотра и сколько по её позиции запрошено — на момент расчёта. */
type LineCheck = { line: PreviewLine; asked: ReturnType<typeof requestedTotal> };
const NO_CHECKS = new Map<string, LineCheck>();

/** Списки объектов: сжимаются, но стоят в одной строке — второй ничего не сдвигает. */
const SITE_SELECT = { flex: '1 1 220px', maxWidth: 320, minWidth: 0 } as const;
const PHONE_SITE_SELECT = { flex: '1 1 100%', minWidth: 0 } as const;

/** Место под первую строку занято заранее: с ней ничего ниже не сдвигается. */
const ONE_LINE_TABLE = 92;
const ONE_LINE_CHANGES = 140;

/** Ряд формы: подпись слева, поле справа. */
function Field({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    // На узком экране поле уходит под подпись.
    <div style={{ display: 'flex', flexWrap: 'wrap', columnGap: 12, marginBottom: 12 }}>
      <div style={{ flex: '0 0 132px', paddingTop: 5 }}>
        <Typography.Text strong>{label}</Typography.Text>
      </div>
      <div style={{ flex: '1 1 340px', minWidth: 0 }}>{children}</div>
    </div>
  );
}

function initialSides(
  editing: Transfer | null,
  initial: TransferFormInitial | undefined,
  member: WarehouseTransferOptions | undefined,
): FormSides {
  const given: Partial<FormSides> = editing ? sidesFromCard(editing) : (initial ?? {});
  const s: FormSides = {
    ...EMPTY_SIDES,
    fromSiteId: given.fromSiteId,
    toSiteId: given.toSiteId,
    sameSite: given.sameSite ?? !given.toSiteId,
    from: given.from ?? null,
    to: given.to ?? null,
    viaCentral: given.viaCentral ?? false,
    viaSiteId: given.viaSiteId ?? null,
    custody: given.custody ?? null,
    warehouseMolId: given.warehouseMolId ?? null,
  };
  if (member) {
    s.from = member.holder.holder;
    // Объект один — выбирать нечего.
    if (!s.fromSiteId && member.fromSites.length === 1) s.fromSiteId = member.fromSites[0]!.id;
  }
  return s;
}

export function TransferFormModal(props: Parameters<typeof FormWindow>[0]) {
  return (
    <PhoneScale>
      <FormWindow {...props} />
    </PhoneScale>
  );
}

function FormWindow({
  editing,
  initial,
  lockFrom = false,
  onClose,
  onSaved,
  member,
}: {
  editing: Transfer | null;
  initial?: TransferFormInitial;
  /** «Объект» и «От кого» зафиксированы: форма открыта с отмеченными позициями держателя. */
  lockFrom?: boolean;
  /**
   * Режим «Пользователя» (склады): отправитель — он сам, списки объектов, получателей и
   * единиц — из GET /warehouses/me/transfer-options. Общие справочники (/sites,
   * /responsible-persons, /units) ему закрыты и не запрашиваются.
   */
  member?: WarehouseTransferOptions;
  onClose: () => void;
  /** text — что стало с заявкой («Отправлено, подтверждает …»): сообщает тот, кто открыл форму. */
  onSaved: (card: Transfer, text: string) => void;
}) {
  const newId = useMemo(() => crypto.randomUUID(), []);
  const phone = useBreakpoint() === 'mobile';
  // «Создать заново»: объекты у созданной заявки не меняются, поэтому при сохранении
  // прежняя отменяется, а новая создаётся с введёнными данными.
  const [replacing, setReplacing] = useState(false);
  const updating = editing && !replacing ? editing : null;
  const [sides, setSides] = useState<FormSides>(() => initialSides(editing, initial, member));
  const [comment, setComment] = useState<string>(editing?.comment ?? initial?.comment ?? '');
  const [items, setItems] = useState<DraftItem[]>(() => (editing ? itemsFromCard(editing) : (initial?.items ?? [])));
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const once = useSingleRun();
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  // На телефоне необязательное свёрнуто; заполненное (правка, копия) видно сразу.
  const [extraOpen, setExtraOpen] = useState(() => sides.viaCentral || !!comment);
  const [confirm, confirmHolder] = Modal.useModal();
  const { can, canView } = usePermissions();
  const stockAllowed = canView('warehouses');
  const canPick = !!member || stockAllowed;

  const sitesLocked = !!updating;
  // «Создать заново» отменяет прежнюю заявку и создаёт новую: нужны оба права.
  const canReplace = !!updating?.allowedActions.cancel && (!!member || can('operations.transfers', 'create'));
  const fromLocked = lockFrom && !replacing;
  const central = sides.from === CENTRAL;
  const toSiteId = toSiteOf(sides);
  const givenNames = useMemo(
    () => (editing ? sidesFromCard(editing).names : (initial?.names ?? {})),
    [editing, initial],
  );
  const namesFor = (refs: (SideRef | null | undefined)[]) =>
    Object.fromEntries(refs.flatMap((r) => (r && givenNames[r] ? [[r, givenNames[r]]] : [])));
  const fromNames = useMemo(() => namesFor([sides.from]), [sides.from, givenNames]); // eslint-disable-line react-hooks/exhaustive-deps
  const toNames = useMemo(() => namesFor([sides.to]), [sides.to, givenNames]); // eslint-disable-line react-hooks/exhaustive-deps
  const molRef = sides.warehouseMolId ? `mol:${sides.warehouseMolId}` : null;
  const molNames = useMemo(() => namesFor([molRef]), [molRef, givenNames]); // eslint-disable-line react-hooks/exhaustive-deps

  const filled = useMemo(() => items.filter((i) => !isBlankDraft(i)), [items]);
  const ask = sideQuestions(sides, filled);
  const fromOptions = useSideOptions(sides.fromSiteId, { member, names: fromNames });
  const toOptions = useSideOptions(toSiteId, { member, names: toNames });
  const warehouseOptions = useSideOptions(ask.askMol ? ask.warehouseSiteId : undefined, { member, names: molNames });

  const sites = useQuery({
    queryKey: ['sites', { activeOnly: true, limit: 200 }],
    queryFn: () => api.get<{ items: Site[]; total: number }>('/sites?activeOnly=true&limit=200'),
    enabled: !member,
  });
  const knownSites = useMemo(() => {
    const list = [
      ...(member ? [...member.fromSites, ...member.toSites] : (sites.data?.items ?? [])),
      ...(editing ? [editing.from.site, editing.to.site] : (initial?.sites ?? [])),
    ];
    return new Map(list.map((s) => [s.id, s] as const));
  }, [member, sites.data, editing, initial]);
  const siteOption = (s: { id: string; code: string; name: string }) => ({ value: s.id, label: `${s.code} · ${s.name}` });
  const withCurrent = (list: { id: string; code: string; name: string }[], id: string | undefined) => {
    const cur = id && !list.some((s) => s.id === id) ? knownSites.get(id) : undefined;
    return [...(cur ? [cur] : []), ...list].map(siteOption);
  };
  const fromSiteOptions = withCurrent(member ? member.fromSites : (sites.data?.items ?? []), sides.fromSiteId);
  const toSiteOptions = withCurrent(member ? member.toSites : (sites.data?.items ?? []), sides.toSiteId).filter(
    (o) => o.value !== sides.fromSiteId,
  );
  const codeOf = (id: string | undefined) => (id ? knownSites.get(id)?.code : undefined);

  /**
   * Сменился отправитель: позиции из его остатков у нового — чужие, их убираем (с
   * предупреждением); вписанные вручную и из Excel остаются, но без держателя.
   */
  const changeSender = (next: Partial<FormSides>) => {
    const apply = () => {
      setSides((p) => {
        const s = { ...p, ...next };
        // Прежние ответы относились к другому отправителю.
        s.custody = null;
        if (s.sameSite && s.from && s.from === s.to) s.to = null;
        if (s.from === CENTRAL) s.viaCentral = false;
        return s;
      });
      setItems((p) =>
        p
          .filter((i) => !i.sourceKey)
          .map((i) => ({ ...i, holder: null, holderName: null, fromStorage: null })),
      );
    };
    const own = items.filter((i) => i.sourceKey).length;
    if (!own) return apply();
    void confirm.confirm({
      title: 'Сменить отправителя?',
      content: `Выбранные из остатков позиции (${own}) уберутся из заявки: они числятся за прежним отправителем.`,
      okText: 'Сменить',
      cancelText: 'Не менять',
      onOk: apply,
    });
  };

  const changeFromSite = (id: string) =>
    changeSender({
      fromSiteId: id,
      from: member ? sides.from : null,
      ...(sides.sameSite ? { to: null, warehouseMolId: null } : {}),
      ...(sides.toSiteId === id ? { toSiteId: undefined, to: null } : {}),
      viaSiteId: null,
    });

  const patch = (key: string, p: Partial<DraftItem>) =>
    setItems((prev) =>
      prev.map((i) => {
        if (i.key !== key) return i;
        const next = { ...i, ...p, importErrors: undefined };
        if (p.itemKind === 'asset' && (next.qty === null || next.qty === '')) next.qty = '1';
        return next;
      }),
    );

  const rowErrors = new Map(
    filled.map((i) => [i.key, i.importErrors?.length ? i.importErrors : draftItemErrors(i, { central })] as const),
  );
  const localErrors = [...rowErrors.values()].filter((e) => e.length > 0).length;
  const problem = sidesProblem(sides, filled);

  // ─── «Что изменится» и остаток по строкам — с сервера ─────────────────────
  const body = !problem && !localErrors && filled.length ? transferBody(sides, filled, '') : null;
  const bodyKey = body
    ? JSON.stringify({ ...body, ...(editing ? { transferId: editing.id } : {}) })
    : '';
  const sentKey = useDebounced(bodyKey, 400);
  const preview = useQuery({
    queryKey: transfersKeys.preview(sentKey),
    queryFn: () => transfersApi.preview(JSON.parse(sentKey) as Parameters<typeof transfersApi.preview>[0]),
    enabled: !!sentKey && sentKey === bodyKey,
    retry: false,
    gcTime: 60_000,
    // Прежний расчёт стоит на месте, пока не пришёл новый: блок не пропадает при вводе.
    placeholderData: keepPreviousData,
    // Остаток мог освободиться (чужую заявку отменили) — форма узнаёт об этом сама.
    refetchInterval: 20_000,
    refetchOnWindowFocus: true,
  });
  const failure = problem ? null : previewFailure(preview);
  const lines =
    !!bodyKey && sentKey === bodyKey && !preview.isPlaceholderData && !failure ? preview.data?.lines : undefined;
  const fresh = lines
    ? new Map(
        filled.flatMap((i, n) =>
          lines[n] ? [[i.key, { line: lines[n], asked: requestedTotal(filled, lines, n) }] as const] : [],
        ),
      )
    : null;
  // Пока идёт пересчёт, «Доступно», подсказка и запрет отправки держатся по прежнему ответу —
  // только при тех же сторонах: у другого человека остаток другой.
  const sidesKey = [sides.fromSiteId, toSiteId, sides.from, sides.to].join('|');
  const last = useRef({ sidesKey, checks: NO_CHECKS });
  useEffect(() => {
    if (fresh) last.current = { sidesKey, checks: fresh };
  });
  const checks = fresh ?? (!failure && last.current.sidesKey === sidesKey ? last.current.checks : NO_CHECKS);
  const checkOf = (i: DraftItem): LineCheck | undefined => {
    const c = checks.get(i.key);
    // Позицию уже выбрали — просьба «выберите нужную» отпала, не дожидаясь ответа.
    return c?.line.status === 'ambiguous' && i.sourceKey ? undefined : c;
  };
  const blocks = (l: PreviewLine | undefined) =>
    l?.status === 'ambiguous' || (l?.status === 'not_enough' && sides.sameSite);
  const stockErrors = filled.filter((i) => blocks(checkOf(i)?.line)).length;
  const invalidRows = localErrors + stockErrors;
  const waiting = problem
    ? problem
    : filled.length === 0
      ? 'Добавьте материалы'
      : invalidRows > 0
        ? `Исправьте строки с ошибками: ${invalidRows}`
        : null;

  const importExcel = async (file: File) => {
    setImporting(true);
    setError(null);
    try {
      const res = await transfersApi.importItems(file);
      const imported: DraftItem[] = res.rows.map((r) => ({
        key: crypto.randomUUID(),
        itemKind: r.itemKind,
        nameRaw: r.nameRaw,
        unit: r.unit,
        qty: r.qty,
        inventoryNumber: r.inventoryNumber,
        serialNumber: r.serialNumber,
        comment: r.comment,
        importErrors: r.errors.length ? r.errors.map((e) => `Строка ${r.rowNo}: ${e}`) : undefined,
      }));
      setItems((prev) => [...prev.filter((i) => !isBlankDraft(i)), ...imported]);
      if (res.withErrors) {
        message.warning(`Загружено строк: ${res.rows.length}, с ошибками: ${res.withErrors} — исправьте их или удалите`);
      } else {
        message.success(`Загружено строк: ${res.rows.length}`);
      }
    } catch (err) {
      setError(transferErrorText(err));
    } finally {
      setImporting(false);
    }
    return false;
  };

  const save = async () => {
    if (waiting) return;
    setBusy(true);
    setError(null);
    const input = transferBody(sides, filled, comment);
    try {
      let card: Transfer;
      if (updating) {
        card = await transfersApi.update(updating.id, { ...input, baseVersion: updating.version });
      } else {
        // Прежнюю отменяем, только если новая пройдёт: предпросмотр считает остаток без
        // её резерва. Повтор после обрыва безопасен: отменённая второй раз не отменяется.
        if (editing) {
          const check = await transfersApi.preview({ ...input, transferId: editing.id });
          if (check.lines.some(blocks)) {
            await preview.refetch();
            setError('Материала не хватает — прежняя заявка не отменена. Исправьте отмеченные строки.');
            return;
          }
          await transfersApi.cancel(editing.id, 'Создана заново');
        }
        card = await transfersApi.create({ id: newId, ...input, items: input.items.map((i) => ({ ...i, ...(editing ? { id: undefined } : {}) })) });
      }
      for (const f of files) {
        try {
          card = await transfersApi.addAttachment(card.id, f);
        } catch (err) {
          message.error(`Файл «${f.name}» не загружен: ${transferErrorText(err)}. Приложите его в карточке.`);
        }
      }
      onSaved(card, sentText(card, !!updating));
    } catch (err) {
      setError(transferErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  const senderName = member?.holder.name ?? nameOfRef(fromOptions.groups, sides.from);
  const contractorName =
    isContractorRef(sides.from) && senderName ? senderName : 'подрядчиком';
  const warehouseCode = codeOf(ask.warehouseSiteId);
  const molExcluded = [ask.warehouseSiteId === sides.fromSiteId ? sides.from : null];

  const lineNote = (i: DraftItem): ReactNode => {
    const errors = rowErrors.get(i.key);
    if (errors?.length) return <Note type="danger">{errors.join('; ')}</Note>;
    const check = checkOf(i);
    if (!check) return null;
    const l = check.line;
    if (l.status === 'ambiguous') {
      return (
        <div>
          <Note type="danger">Подходит несколько позиций — выберите нужную</Note>
          <Select
            size="small"
            aria-label="Уточнить позицию"
            style={{ width: '100%' }}
            placeholder="Выберите позицию из остатков"
            value={null}
            onChange={(key: string | null) => {
              const c = l.candidates.find((x) => x.key === key);
              if (!c) return;
              patch(i.key, {
                sourceKey: c.key,
                nameRaw: c.name,
                unit: c.unit,
                purpose: c.purpose,
                inventoryNumber: c.inventoryNumber ?? i.inventoryNumber,
                available: c.available,
              });
            }}
            options={l.candidates.map((c) => ({
              value: c.key,
              label: [
                c.name,
                c.inventoryNumber ? `инв. ${c.inventoryNumber}` : null,
                c.purpose ? DELIVERY_PURPOSE_LABELS[c.purpose] : null,
                `доступно ${qtyRu(c.available)}`,
              ]
                .filter(Boolean)
                .join(' · '),
            }))}
          />
        </div>
      );
    }
    if (l.status === 'not_enough') {
      const text = shortageText(l.available, check.asked);
      return sides.sameSite ? (
        <Note type="danger">{text}</Note>
      ) : (
        <Note type="warning">{text} — отправить можно, но у отправителя останется минус</Note>
      );
    }
    if (l.status === 'unknown') {
      return <Note type="secondary">Нет в остатках отправителя: у него появится минус, пока не заведён приход</Note>;
    }
    if (!i.sourceKey) {
      return (
        <Note type="secondary">
          Нашли в остатках{l.purpose ? ` · ${DELIVERY_PURPOSE_LABELS[l.purpose]}` : ''}
        </Note>
      );
    }
    return null;
  };

  const lineColumns = [
    { title: '#', key: 'n', width: 40, render: (_: unknown, i: DraftItem) => <CellText>{filled.indexOf(i) + 1 || ''}</CellText> },
    {
      title: 'Наименование',
      key: 'name',
      render: (_: unknown, i: DraftItem) => (
        <div>
          {i.sourceKey ? (
            <CellText>
              {i.nameRaw}
              {i.inventoryNumber ? <Typography.Text type="secondary"> · инв. {i.inventoryNumber}</Typography.Text> : null}
              {i.purpose ? <Tag style={{ marginLeft: 6 }}>{DELIVERY_PURPOSE_LABELS[i.purpose]}</Tag> : null}
            </CellText>
          ) : (
            <>
              <Input
                aria-label="Наименование"
                placeholder="Наименование"
                value={i.nameRaw}
                onChange={(e) => patch(i.key, { nameRaw: e.target.value })}
                maxLength={500}
              />
              {i.itemKind === 'asset' ? (
                <Space.Compact style={{ width: '100%', marginTop: 4 }}>
                  <Input
                    placeholder="Инв. №"
                    value={i.inventoryNumber ?? ''}
                    onChange={(e) => patch(i.key, { inventoryNumber: e.target.value })}
                  />
                  <Input
                    placeholder="Сер. №"
                    value={i.serialNumber ?? ''}
                    onChange={(e) => patch(i.key, { serialNumber: e.target.value })}
                  />
                </Space.Compact>
              ) : null}
            </>
          )}
          {lineNote(i)}
        </div>
      ),
    },
    ...(central
      ? [
          {
            title: 'Чья позиция',
            key: 'holder',
            width: 230,
            render: (_: unknown, i: DraftItem) =>
              i.sourceKey && i.holder ? (
                <CellText>
                  {holderTitle({ kind: isMolRef(i.holder) ? 'mol' : 'contractor', name: i.holderName ?? nameOfRef(fromOptions.groups, i.holder) ?? '…' })}
                  {i.fromStorage ? (
                    <div>
                      <Tag color="cyan">с хранения</Tag>
                    </div>
                  ) : null}
                </CellText>
              ) : (
                <>
                  <SideSelect
                    ariaLabel="Чья позиция"
                    placeholder="Чья позиция"
                    value={i.holder ?? null}
                    groups={fromOptions.groups
                      .map((g) => ({ ...g, options: g.options.filter((o) => o.value !== CENTRAL) }))
                      .filter((g) => g.options.length > 0)}
                    onChange={(ref) => patch(i.key, { holder: ref, holderName: null, fromStorage: null })}
                  />
                  {isContractorRef(i.holder) ? (
                    <Select
                      aria-label="Откуда берётся"
                      style={{ width: '100%', marginTop: 4 }}
                      placeholder="Откуда берётся"
                      value={i.fromStorage == null ? undefined : i.fromStorage ? 'stored' : 'free'}
                      onChange={(v) => patch(i.key, { fromStorage: v === 'stored' })}
                      options={[
                        { value: 'stored', label: 'с хранения на складе' },
                        { value: 'free', label: 'у подрядчика' },
                      ]}
                    />
                  ) : null}
                </>
              ),
          },
        ]
      : []),
    {
      title: 'Тип',
      key: 'kind',
      width: 150,
      render: (_: unknown, i: DraftItem) => {
        const types = checkOf(i)?.line.types ?? i.types ?? [];
        if (i.sourceKey) {
          return <CellText>{types.length || i.itemKind === 'material' ? <MaterialTypes types={types} /> : 'ОС'}</CellText>;
        }
        return (
          <>
            <Select
              aria-label="Материал или ОС"
              style={{ width: '100%' }}
              value={i.itemKind}
              onChange={(v) => patch(i.key, { itemKind: v, ...(v === 'asset' ? { qty: '1' } : {}) })}
              options={[
                { value: 'material', label: 'Материал' },
                { value: 'asset', label: 'ОС' },
              ]}
            />
            {types.length ? <MaterialTypes types={types} /> : null}
          </>
        );
      },
    },
    {
      title: 'Ед.',
      key: 'unit',
      width: 100,
      render: (_: unknown, i: DraftItem) =>
        i.sourceKey ? (
          <CellText>{i.unit}</CellText>
        ) : (
          <UnitSelect
            size={phone ? 'large' : 'middle'}
            value={i.unit}
            onChange={(v) => patch(i.key, { unit: v })}
            style={{ width: '100%' }}
            units={member?.units}
          />
        ),
    },
    {
      title: 'Доступно',
      key: 'available',
      width: 95,
      align: 'right' as const,
      render: (_: unknown, i: DraftItem) => {
        const l = checkOf(i)?.line;
        return <CellText>{l ? qtyRu(l.available) : i.sourceKey ? qtyRu(i.available) : '—'}</CellText>;
      },
    },
    {
      title: 'Передать',
      key: 'qty',
      width: 115,
      render: (_: unknown, i: DraftItem) => (
        <InputNumber
          aria-label="Передать"
          min={0}
          decimalSeparator=","
          style={{ width: '100%' }}
          status={blocks(checkOf(i)?.line) ? 'error' : undefined}
          disabled={i.itemKind === 'asset'}
          value={i.qty === null ? null : Number(i.qty)}
          onChange={(v) => patch(i.key, { qty: v === null || v === undefined ? null : String(v) })}
        />
      ),
    },
    {
      title: 'Комментарий',
      key: 'comment',
      width: 150,
      render: (_: unknown, i: DraftItem) => (
        <Input
          aria-label="Комментарий к строке"
          value={i.comment ?? ''}
          onChange={(e) => patch(i.key, { comment: e.target.value })}
          maxLength={1000}
        />
      ),
    },
    {
      key: 'del',
      width: 40,
      render: (_: unknown, i: DraftItem) => (
        <Button
          size={phone ? 'large' : 'small'}
          type="text"
          danger
          icon={<DeleteOutlined />}
          aria-label="Удалить строку"
          style={phone ? { margin: '-4px 0' } : { marginTop: 4 }}
          onClick={() => setItems((p) => p.filter((x) => x.key !== i.key))}
        />
      ),
    },
  ];

  const viaField = (
    <div style={{ marginTop: 8 }}>
      <Checkbox
        checked={sides.viaCentral}
        // Видна сразу, чтобы не появляться под рукой; ставится, когда выбраны обе стороны.
        disabled={!ask.viaAllowed}
        onChange={(e) => setSides((p) => ({ ...p, viaCentral: e.target.checked, viaSiteId: null }))}
      >
        Через Центральный склад
      </Checkbox>
      {ask.viaAllowed && sides.viaCentral && !sides.sameSite ? (
        <Radio.Group
          aria-label="Склад объекта"
          style={{ marginLeft: 16 }}
          value={viaSiteOf(sides)}
          onChange={(e) => setSides((p) => ({ ...p, viaSiteId: e.target.value as string }))}
        >
          <Radio value={sides.fromSiteId}>склад {codeOf(sides.fromSiteId)}</Radio>
          <Radio value={sides.toSiteId}>склад {codeOf(sides.toSiteId)}</Radio>
        </Radio.Group>
      ) : null}
    </div>
  );

  const excelButtons = (
    <>
      <Upload accept=".xlsx" showUploadList={false} beforeUpload={(f) => importExcel(f)} disabled={importing}>
        <Button icon={<UploadOutlined />} loading={importing}>
          Из Excel
        </Button>
      </Upload>
      <Button type="link" icon={<DownloadOutlined />} onClick={() => void downloadItemsTemplate()}>
        Скачать шаблон
      </Button>
    </>
  );

  const hint = waiting ? (
    <Typography.Text type={invalidRows > 0 && !problem ? 'danger' : 'secondary'}>{waiting}</Typography.Text>
  ) : null;
  const again = updating && updating.approvedAt && !isSelfApproved(updating);
  const sendButton = (
    <Button type="primary" loading={busy} disabled={!!waiting} style={again && phone ? { whiteSpace: 'normal', height: 'auto' } : undefined} onClick={() => void once(save)}>
      {again ? 'Сохранить и отправить на повторное подтверждение' : updating ? 'Сохранить' : 'Отправить'}
    </Button>
  );

  /** Ячейка строки по столбцу таблицы: карточка на телефоне — те же поля, что на компьютере. */
  const cell = (key: string, i: DraftItem) => lineColumns.find((c) => c.key === key)?.render(undefined, i);
  const phoneItems = items.map((i) => {
    const bad = rowErrors.get(i.key)?.length || blocks(checkOf(i)?.line);
    const l = checkOf(i)?.line;
    const available = l ? l.available : i.sourceKey ? i.available : null;
    return (
      <div
        key={i.key}
        data-testid="transfer-line"
        style={{ border: `1px solid ${bad ? '#ff7875' : '#dadce0'}`, background: bad ? '#fff1f0' : '#fff', borderRadius: 8, padding: '6px 4px 12px 12px', marginBottom: 8 }}
      >
        <div style={{ display: 'flex', gap: 4 }}>
          <div style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{cell('name', i)}</div>
          {cell('del', i)}
        </div>
        <div style={{ paddingRight: 8 }}>
          {central ? <div style={{ marginTop: 8 }}>{cell('holder', i)}</div> : null}
          {i.sourceKey ? null : (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 8 }}>
              <div>{cell('kind', i)}</div>
              <div>{cell('unit', i)}</div>
            </div>
          )}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 }}>
            <span>Передать</span>
            <div style={{ flex: '0 1 130px' }}>{cell('qty', i)}</div>
            <span>{i.unit}</span>
            {available === null || available === undefined ? null : (
              <Typography.Text type="secondary" style={{ marginLeft: 'auto', textAlign: 'right' }}>
                из {qtyRu(available)}
              </Typography.Text>
            )}
          </div>
          {i.comment ? <div style={{ marginTop: 8 }}>{cell('comment', i)}</div> : null}
        </div>
      </div>
    );
  });

  const startReplacing = () =>
    void confirm.confirm({
      title: 'Создать заявку заново?',
      content:
        'Объекты у созданной заявки не меняются. Выберите другие объекты — при отправке заявка отменится, а новая создастся с этими материалами. Приложенные файлы нужно будет приложить снова.',
      okText: 'Продолжить',
      cancelText: 'Назад',
      onOk: () => setReplacing(true),
    });

  return (
    <Modal
      open
      {...PHONE_WORK_MODAL}
      title={
        updating
          ? `Правка заявки ${transferNoDate(updating)}`
          : editing
            ? `Новое перемещение вместо ${transferNoDate(editing)}`
            : 'Новое перемещение'
      }
      onCancel={onClose}
      maskClosable={false}
      destroyOnClose
      footer={
        <>
          {/* У кнопок, а не сверху: видно при любой прокрутке, и поля не сдвигаются. */}
          {error ? (
            <Alert type="error" showIcon message={error} style={{ marginBottom: 12, textAlign: 'left' }} />
          ) : null}
          {phone ? (
            // Закрывает окно крестик; внизу — одна кнопка и чего не хватает, чтобы отправить.
            <div style={{ flex: '1 0 100%', display: 'grid', gap: 8, textAlign: 'center' }}>
              {hint}
              {sendButton}
            </div>
          ) : (
            <Space>
              {hint}
              <Button onClick={onClose}>Отмена</Button>
              {sendButton}
            </Space>
          )}
        </>
      }
    >
      {confirmHolder}

      <Field label="Объект">
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px 16px' }}>
          <Select
            aria-label="Объект"
            showSearch
            placeholder="Выберите объект"
            style={phone ? PHONE_SITE_SELECT : SITE_SELECT}
            value={sides.fromSiteId}
            onChange={changeFromSite}
            options={fromSiteOptions}
            optionFilterProp="label"
            loading={!member && sites.isLoading}
            disabled={fromLocked || sitesLocked}
          />
          <Radio.Group
            value={sides.sameSite ? 'same' : 'other'}
            disabled={sitesLocked}
            style={phone ? { display: 'grid', gap: 12, padding: '4px 0' } : undefined}
            onChange={(e) =>
              setSides((p) => ({
                ...p,
                sameSite: e.target.value === 'same',
                toSiteId: undefined,
                to: null,
                viaSiteId: null,
                warehouseMolId: null,
              }))
            }
          >
            <Radio value="same">на этом же объекте, по документам</Radio>
            <Radio value="other">на другой объект</Radio>
          </Radio.Group>
          {sides.sameSite ? (
            // Место второго списка: без него первый менял бы ширину.
            phone ? null : <div style={SITE_SELECT} />
          ) : (
            <Select
              aria-label="На какой объект"
              showSearch
              placeholder="На какой объект"
              style={phone ? PHONE_SITE_SELECT : SITE_SELECT}
              value={sides.toSiteId}
              onChange={(v: string) =>
                setSides((p) => ({ ...p, toSiteId: v, to: isContractorRef(p.to) ? null : p.to, viaSiteId: null }))
              }
              options={toSiteOptions}
              optionFilterProp="label"
              loading={!member && sites.isLoading}
              disabled={sitesLocked}
            />
          )}
        </div>
        {sitesLocked ? (
          <div>
            <Typography.Text type="secondary">Объекты у созданной заявки не меняются. </Typography.Text>
            {canReplace ? (
              <Button type="link" size="small" style={{ padding: 0 }} onClick={startReplacing}>
                Создать заново на других объектах
              </Button>
            ) : null}
          </div>
        ) : null}
      </Field>

      {/* На телефоне «Пользователь» и так знает, что отдаёт сам. */}
      {phone && member ? null : (
      <Field label="От кого">
        {member ? (
          <div style={{ paddingTop: 5 }}>
            {isMolRef(sides.from) ? `МОЛ ${member.holder.name}` : member.holder.name}
            <Typography.Text type="secondary"> (вы)</Typography.Text>
          </div>
        ) : (
          <SideSelect
            ariaLabel="От кого"
            placeholder={sides.fromSiteId ? 'МОЛ или подрядчик' : 'Сначала выберите объект'}
            style={{ maxWidth: 520 }}
            value={sides.from}
            groups={fromOptions.groups}
            loading={fromOptions.loading}
            failed={fromOptions.failed}
            disabled={!sides.fromSiteId || fromLocked}
            onChange={(ref) => changeSender({ from: ref })}
          />
        )}
      </Field>
      )}

      <Field label="Кому">
        <SideSelect
          ariaLabel="Кому"
          placeholder={toSiteId ? 'МОЛ или подрядчик' : 'Сначала выберите объект'}
          style={{ maxWidth: 520 }}
          value={sides.to}
          groups={toOptions.groups}
          loading={toOptions.loading}
          failed={toOptions.failed}
          disabled={!toSiteId}
          exclude={sides.sameSite ? sides.from : null}
          onChange={(ref) =>
            setSides((p) => ({ ...p, to: ref, ...(ref === CENTRAL ? { viaCentral: false, viaSiteId: null } : {}) }))
          }
        />
        {phone ? null : viaField}
      </Field>

      {ask.askCustody ? (
        <Field label="На складе">
          <Radio.Group
            aria-label="За кем числится на складе"
            style={{ paddingTop: 5 }}
            value={sides.custody}
            onChange={(e) => setSides((p) => ({ ...p, custody: e.target.value as FormSides['custody'] }))}
          >
            <Space direction="vertical" size={4}>
              <Radio value="owner">
                материал остаётся за {contractorName} — склад только хранит
              </Radio>
              <Radio value="su10">материал передаётся СУ-10 — числится на МОЛ склада</Radio>
            </Space>
          </Radio.Group>
        </Field>
      ) : null}

      {ask.askMol ? (
        <Field label="МОЛ склада">
          <SideSelect
            ariaLabel="МОЛ склада"
            placeholder={ask.molRequired ? 'Кто принимает на склад' : 'Можно оставить тому, кто подтвердит'}
            style={{ maxWidth: 520 }}
            allowClear
            value={molRef}
            groups={molGroups(warehouseOptions.groups, molExcluded)}
            loading={warehouseOptions.loading}
            failed={warehouseOptions.failed}
            onChange={(ref) => setSides((p) => ({ ...p, warehouseMolId: ref ? ref.slice(4) : null }))}
          />
          <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12 }}>
            На него запишется материал, пришедший на Центральный склад {warehouseCode ?? ''}
            {ask.molRequired ? '. Обязательно: рейс могут принять до подтверждения' : ''}
          </Typography.Text>
        </Field>
      ) : null}

      <Field label="Материалы">
        <Space wrap style={{ marginBottom: 8 }}>
          {canPick ? (
            <Button type="primary" ghost icon={<PlusOutlined />} disabled={!sides.from || !sides.fromSiteId} onClick={() => setPickerOpen(true)}>
              Выбрать из остатков
            </Button>
          ) : null}
          <Button icon={<PlusOutlined />} onClick={() => setItems((p) => [...p, blankItem()])}>
            Добавить вручную
          </Button>
          {phone ? null : excelButtons}
        </Space>
      </Field>
      {phone ? phoneItems : (
      <Table<DraftItem>
        rowKey="key"
        size="small"
        pagination={items.length > 100 ? { pageSize: 100, showSizeChanger: false } : false}
        dataSource={items}
        // Без scroll.y: прокрутка одна — у окна. Ширина столбцов не зависит от введённого.
        scroll={{ x: central ? 1080 : 900 }}
        tableLayout="fixed"
        style={{ minHeight: ONE_LINE_TABLE }}
        rowClassName={(i) =>
          rowErrors.get(i.key)?.length || blocks(checkOf(i)?.line) ? 'matcheck-transfer-row-error' : ''
        }
        locale={{
          emptyText: canPick
            ? 'Выберите из остатков отправителя, впишите вручную или загрузите из Excel'
            : 'Впишите материалы вручную или загрузите из Excel',
        }}
        columns={lineColumns.map((c) => ({ ...c, onCell: topCell }))}
      />
      )}
      <style>{`.matcheck-transfer-row-error > td { background: #fff1f0 !important; }`}</style>

      {/* На телефоне пустого блока нет: он только отодвигал бы кнопки. */}
      {phone && (problem || !filled.length) ? null : (
      <div style={{ margin: '16px 0', minHeight: phone ? undefined : ONE_LINE_CHANGES }}>
        <Typography.Title level={5} style={{ marginTop: 0 }}>
          Что изменится
        </Typography.Title>
        <ChangesPreview
          data={problem || !filled.length ? undefined : preview.data}
          stale={preview.isPlaceholderData}
          error={failure ? transferErrorText(failure) : null}
          siteCode={codeOf(sides.fromSiteId)}
          hint="Появится, когда выбраны стороны и материалы"
        />
      </div>
      )}

      {phone && !extraOpen ? (
        <Button type="link" icon={<PlusOutlined />} style={{ paddingInline: 0 }} onClick={() => setExtraOpen(true)}>
          Комментарий, документы и другое
        </Button>
      ) : null}
      {phone && !extraOpen ? null : (
      <>
      {phone ? <div style={{ marginBottom: 12 }}>{viaField}</div> : null}
      <Field label="Комментарий">
        <Input.TextArea
          placeholder="Необязательно"
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          autoSize={{ minRows: 1, maxRows: 3 }}
          maxLength={2000}
        />
      </Field>

      {updating ? null : (
        <Field label="Документы">
          <Space wrap>
            <Upload
              accept={ACCEPT}
              multiple
              showUploadList={false}
              beforeUpload={(f) => {
                if (f.size > TRANSFER_ATTACHMENT_MAX_BYTES) message.error(`«${f.name}» больше 20 МБ`);
                else setFiles((p) => [...p, f]);
                return false;
              }}
            >
              <Button icon={<PaperClipOutlined />}>Приложить файл</Button>
            </Upload>
            <Typography.Text type="secondary">необязательно: накладная, ведомость (PDF, фото, Excel)</Typography.Text>
          </Space>
          {files.map((f, idx) => (
            <div key={`${f.name}-${idx}`}>
              <PaperClipOutlined /> {f.name}{' '}
              <Button size="small" type="link" danger onClick={() => setFiles((p) => p.filter((_, j) => j !== idx))}>
                убрать
              </Button>
            </div>
          ))}
        </Field>
      )}
      {phone ? <Space wrap>{excelButtons}</Space> : null}
      </>
      )}

      {pickerOpen && sides.from && sides.fromSiteId ? (
        <StockPickerModal
          from={sides.from}
          me={!!member}
          siteId={sides.fromSiteId}
          title={
            central
              ? `Центральный склад ${codeOf(sides.fromSiteId) ?? ''}: выберите материалы`
              : `${senderName ?? 'Отправитель'} · ${codeOf(sides.fromSiteId) ?? ''}: выберите материалы`
          }
          taken={new Set(items.map((i) => takenKey(i, sides.from!)).filter((k): k is string => !!k))}
          onClose={() => setPickerOpen(false)}
          onPick={(picked) => {
            setItems((prev) => [...prev.filter((i) => !isBlankDraft(i)), ...picked]);
            setPickerOpen(false);
          }}
        />
      ) : null}
    </Modal>
  );
}

function Note({ type, children }: { type: 'danger' | 'warning' | 'secondary'; children: ReactNode }) {
  return (
    <div>
      <Typography.Text type={type} style={{ fontSize: 12 }}>
        {children}
      </Typography.Text>
    </div>
  );
}
