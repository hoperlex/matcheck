// «Загрузить остатки» держателю (только admin): дата «на начало дня», файл по шаблону
// или строки вручную, «было → станет» по объектам, сохранение. Загрузка заменяет все
// остатки держателя на эту дату; пустая — обнуляет.

import { useMemo, useState } from 'react';
import {
  Alert,
  Button,
  DatePicker,
  Input,
  InputNumber,
  Modal,
  Select,
  Space,
  Table,
  Typography,
  Upload,
  message,
} from 'antd';
import { DeleteOutlined, DownloadOutlined, PlusOutlined, UploadOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { useQuery } from '@tanstack/react-query';
import type { DeliveryPurpose, Site, WarehouseHolder, WarehouseUploadParseResponse } from '@matcheck/contracts';
import { api } from '../../services/api';
import { downloadUploadTemplate, mskToday, ruDay, warehousesApi } from '../../services/warehouses';
import { DELIVERY_PURPOSE_OPTIONS } from '../../shared/utils/deliveryPurpose';
import { transferErrorText as errorMessage } from '../transfers/TransferFactModals';

type Draft = {
  key: string;
  siteId: string | null;
  nameRaw: string;
  unit: string;
  qty: string | null;
  itemKind: 'material' | 'asset';
  inventoryNumber: string | null;
  purpose: DeliveryPurpose | null;
  /** Ошибки из файла — пока строку не поправили. */
  fileErrors?: string[];
  warnings?: string[];
};

const blank = (): Draft => ({
  key: crypto.randomUUID(),
  siteId: null,
  nameRaw: '',
  unit: 'шт',
  qty: null,
  itemKind: 'material',
  inventoryNumber: null,
  purpose: null,
});

function draftErrors(d: Draft): string[] {
  if (d.fileErrors?.length) return d.fileErrors;
  const out: string[] = [];
  if (!d.siteId) out.push('Нет объекта');
  if (!d.nameRaw.trim()) out.push('Нет наименования');
  if (!d.unit.trim()) out.push('Нет единицы');
  const q = d.qty === null ? NaN : Number(d.qty);
  if (!(q > 0)) out.push('Количество больше нуля');
  if (d.itemKind === 'asset' && q !== 1) out.push('ОС — количество 1');
  return out;
}

export function HolderUploadModal({
  holder,
  startDate,
  onClose,
  onSaved,
}: {
  holder: WarehouseHolder;
  startDate: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const uploadId = useMemo(() => crypto.randomUUID(), []);
  const [asOf, setAsOf] = useState(mskToday() >= startDate ? mskToday() : startDate);
  const [rows, setRows] = useState<Draft[]>([]);
  const [parsed, setParsed] = useState<WarehouseUploadParseResponse | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [defaultSite, setDefaultSite] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sites = useQuery({
    queryKey: ['sites', { activeOnly: true, limit: 500 }],
    queryFn: () => api.get<{ items: Site[]; total: number }>('/sites?activeOnly=true&limit=500'),
  });
  const siteOptions = (sites.data?.items ?? []).map((s) => ({ value: s.id, label: `${s.code} · ${s.name}` }));
  const siteCode = (id: string | null) => sites.data?.items.find((s) => s.id === id)?.code ?? '—';

  const errorsOf = rows.map(draftErrors);
  const invalid = errorsOf.filter((e) => e.length).length;

  const patch = (key: string, p: Partial<Draft>) =>
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...p, fileErrors: undefined } : r)));

  const readFile = async (file: File) => {
    setBusy(true);
    setError(null);
    try {
      const res = await warehousesApi.parseUpload(holder.holder, file, { asOfDate: asOf, siteId: defaultSite });
      setParsed(res);
      setFileName(file.name);
      setRows(
        res.rows.map((r) => ({
          key: crypto.randomUUID(),
          siteId: r.siteId,
          nameRaw: r.nameRaw,
          unit: r.unit,
          qty: r.qty,
          itemKind: r.itemKind,
          inventoryNumber: r.inventoryNumber,
          purpose: r.purpose,
          fileErrors: r.errors.length ? r.errors.map((e) => `Строка ${r.rowNo}: ${e}`) : undefined,
          warnings: r.warnings,
        })),
      );
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
    return false;
  };

  /** «Было → станет» по объектам: «было» — от сервера, «станет» — по строкам формы. */
  const preview = useMemo(() => {
    const after = new Map<string, Set<string>>();
    rows.forEach((r, idx) => {
      if (errorsOf[idx]!.length || !r.siteId) return;
      if (!after.has(r.siteId)) after.set(r.siteId, new Set());
      after.get(r.siteId)!.add(`${r.nameRaw.trim().toLowerCase()}|${r.unit}|${r.purpose ?? ''}|${r.inventoryNumber ?? ''}`);
    });
    const before = new Map((parsed?.preview ?? []).map((p) => [p.id, p.before] as const));
    const ids = new Set([...before.keys(), ...after.keys()]);
    return [...ids].map((id) => ({ id, code: siteCode(id), before: before.get(id) ?? 0, after: after.get(id)?.size ?? 0 }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, parsed, sites.data]);

  const save = async () => {
    if (invalid) return;
    const doSave = async () => {
      setBusy(true);
      setError(null);
      try {
        await warehousesApi.saveUpload(holder.holder, {
          id: uploadId,
          asOfDate: asOf,
          fileName,
          sha256: parsed?.sha256 ?? null,
          rows: rows.map((r) => ({
            siteId: r.siteId!,
            nameRaw: r.nameRaw.trim(),
            unit: r.unit.trim(),
            qty: r.qty!,
            itemKind: r.itemKind,
            inventoryNumber: r.inventoryNumber?.trim() || null,
            serialNumber: null,
            purpose: r.purpose,
          })),
        });
        message.success(rows.length ? `Остатки на ${ruDay(asOf)} сохранены` : `Остатки на ${ruDay(asOf)} обнулены`);
        onSaved();
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setBusy(false);
      }
    };
    if (rows.length === 0) {
      Modal.confirm({
        title: 'Сохранить пустую загрузку?',
        content: `Все остатки «${holder.name}» на ${ruDay(asOf)} станут нулём.`,
        okText: 'Обнулить',
        okButtonProps: { danger: true },
        cancelText: 'Отмена',
        onOk: doSave,
      });
      return;
    }
    await doSave();
  };

  return (
    <Modal
      open
      width={1100}
      title={`Загрузить остатки · ${holder.name}`}
      onCancel={onClose}
      maskClosable={false}
      destroyOnClose
      footer={
        <Space>
          {invalid ? <Typography.Text type="danger">Строк с ошибками: {invalid}</Typography.Text> : null}
          <Button onClick={onClose}>Отмена</Button>
          <Button type="primary" loading={busy} disabled={invalid > 0} onClick={() => void save()}>
            {rows.length ? 'Сохранить' : 'Сохранить пустую (обнулить)'}
          </Button>
        </Space>
      }
    >
      {error ? <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} /> : null}
      <Space wrap style={{ marginBottom: 12 }}>
        <Typography.Text>Остатки на начало дня:</Typography.Text>
        <DatePicker
          allowClear={false}
          format="DD.MM.YYYY"
          value={dayjs(asOf)}
          disabledDate={(d) => d.isBefore(dayjs(startDate), 'day') || d.isAfter(dayjs(mskToday()), 'day')}
          onChange={(d) => d && setAsOf(d.format('YYYY-MM-DD'))}
        />
        <Button icon={<DownloadOutlined />} onClick={() => void downloadUploadTemplate()}>
          Шаблон Excel
        </Button>
        <Select
          allowClear
          showSearch
          optionFilterProp="label"
          placeholder="Объект, если в файле его нет"
          style={{ width: 260 }}
          value={defaultSite}
          onChange={setDefaultSite}
          options={siteOptions}
        />
        <Upload accept=".xlsx" showUploadList={false} beforeUpload={(f) => readFile(f)} disabled={busy}>
          <Button icon={<UploadOutlined />} loading={busy}>
            Выбрать файл
          </Button>
        </Upload>
        <Button icon={<PlusOutlined />} onClick={() => setRows((p) => [...p, { ...blank(), siteId: defaultSite ?? null }])}>
          Строка
        </Button>
      </Space>
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 12 }}
        message="Загрузка заменяет все остатки на эту дату: объекты и позиции, которых здесь нет, станут нулём. Ошибочную загрузку можно отменить в «Истории загрузок»."
      />
      {preview.length ? (
        <Space wrap style={{ marginBottom: 12 }}>
          <Typography.Text strong>Проверка:</Typography.Text>
          {preview.map((p) => (
            <Typography.Text key={p.id}>
              {p.code} — было {p.before} → станет {p.after} поз.
            </Typography.Text>
          ))}
        </Space>
      ) : null}
      <Table<Draft>
        rowKey="key"
        size="small"
        pagination={false}
        dataSource={rows}
        scroll={{ y: 380 }}
        locale={{ emptyText: 'Выберите файл или добавьте строки вручную' }}
        rowClassName={(_, idx) => (errorsOf[idx]?.length ? 'matcheck-upload-row-error' : '')}
        columns={[
          { title: '#', key: 'n', width: 40, render: (_, __, idx) => idx + 1 },
          {
            title: 'Объект',
            key: 'site',
            width: 170,
            render: (_, r) => (
              <Select
                showSearch
                optionFilterProp="label"
                style={{ width: '100%' }}
                value={r.siteId ?? undefined}
                onChange={(v) => patch(r.key, { siteId: v })}
                options={siteOptions}
                placeholder={r.siteId ? siteCode(r.siteId) : 'Объект'}
              />
            ),
          },
          {
            title: 'Наименование',
            key: 'name',
            render: (_, r, idx) => (
              <div>
                <Input value={r.nameRaw} maxLength={500} onChange={(e) => patch(r.key, { nameRaw: e.target.value })} />
                {errorsOf[idx]?.length ? (
                  <Typography.Text type="danger" style={{ fontSize: 12 }}>
                    {errorsOf[idx]!.join('; ')}
                  </Typography.Text>
                ) : r.warnings?.length ? (
                  <Typography.Text type="warning" style={{ fontSize: 12 }}>
                    {r.warnings.join('; ')}
                  </Typography.Text>
                ) : null}
              </div>
            ),
          },
          {
            title: 'Ед.',
            key: 'unit',
            width: 90,
            render: (_, r) => <Input value={r.unit} maxLength={16} onChange={(e) => patch(r.key, { unit: e.target.value })} />,
          },
          {
            title: 'Кол-во',
            key: 'qty',
            width: 110,
            render: (_, r) => (
              <InputNumber
                min={0}
                decimalSeparator=","
                style={{ width: '100%' }}
                value={r.qty === null ? null : Number(r.qty)}
                onChange={(v) => patch(r.key, { qty: v === null || v === undefined ? null : String(v) })}
              />
            ),
          },
          {
            title: 'Тип',
            key: 'kind',
            width: 110,
            render: (_, r) => (
              <Select
                style={{ width: '100%' }}
                value={r.itemKind}
                onChange={(v) => patch(r.key, { itemKind: v, ...(v === 'asset' ? { qty: '1' } : {}) })}
                options={[
                  { value: 'material', label: 'Материал' },
                  { value: 'asset', label: 'ОС' },
                ]}
              />
            ),
          },
          {
            title: 'Инв. №',
            key: 'inv',
            width: 110,
            render: (_, r) =>
              r.itemKind === 'asset' ? (
                <Input value={r.inventoryNumber ?? ''} onChange={(e) => patch(r.key, { inventoryNumber: e.target.value })} />
              ) : (
                '—'
              ),
          },
          {
            title: 'Признак',
            key: 'purpose',
            width: 170,
            render: (_, r) => (
              <Select
                allowClear
                style={{ width: '100%' }}
                value={r.purpose ?? undefined}
                onChange={(v) => patch(r.key, { purpose: v ?? null })}
                options={DELIVERY_PURPOSE_OPTIONS.map((o) => ({ value: o.key, label: o.label }))}
                placeholder="—"
              />
            ),
          },
          {
            key: 'del',
            width: 40,
            render: (_, r) => (
              <Button
                size="small"
                type="text"
                danger
                icon={<DeleteOutlined />}
                aria-label="Удалить строку"
                onClick={() => setRows((p) => p.filter((x) => x.key !== r.key))}
              />
            ),
          },
        ]}
      />
      <style>{`.matcheck-upload-row-error > td { background: #fff1f0 !important; }`}</style>
    </Modal>
  );
}
