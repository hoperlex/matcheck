// «Загрузить остатки» держателю (только admin): дата «на начало дня», файл по шаблону
// или строки вручную, «было → станет» по объектам, сохранение. Загрузка заменяет все
// остатки держателя на эту дату; пустая — обнуляет. Размер окна постоянный: новая строка,
// ошибка и ответ сервера ничего не сдвигают, прокручивается таблица.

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
import { downloadUploadTemplate, mskToday, ruDay, warehousesApi, warehousesKeys } from '../../services/warehouses';
import { useBreakpoint } from '../../shared/hooks/useBreakpoint';
import { UnitSelect } from '../../shared/ui/UnitSelect';
import { CellText, WORK_MODAL, topCell } from '../../shared/ui/workModal';
import { DELIVERY_PURPOSE_OPTIONS } from '../../shared/utils/deliveryPurpose';
import { transferErrorText as errorMessage } from '../transfers/TransferFactModals';

type Draft = {
  key: string;
  siteId: string | null;
  nameRaw: string;
  /** Код из справочника; '' — не выбрана. */
  unit: string;
  qty: string | null;
  itemKind: 'material' | 'asset';
  inventoryNumber: string | null;
  purpose: DeliveryPurpose | null;
  /** Ошибки из файла, кроме единицы, — пока строку не поправили. */
  fileErrors?: string[];
  /** Единица из файла не нашлась: как она написана и что показать, пока её не выбрали. */
  unitRaw?: string;
  unitError?: string;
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

/** Чего в строке ещё нет (новая строка — не ошибка) и что в ней неверно. С обоими не сохранить. */
function draftProblems(d: Draft): { missing: string[]; wrong: string[] } {
  const fromFile = [...(d.fileErrors ?? []), ...(d.unitError ? [d.unitError] : [])];
  if (fromFile.length) return { missing: [], wrong: fromFile };
  const missing: string[] = [];
  const wrong: string[] = [];
  if (!d.siteId) missing.push('объект');
  if (!d.nameRaw.trim()) missing.push('наименование');
  if (!d.unit.trim()) missing.push('единицу');
  if (d.qty === null) missing.push('количество');
  else if (!(Number(d.qty) > 0)) wrong.push('Количество больше нуля');
  else if (d.itemKind === 'asset' && Number(d.qty) !== 1) wrong.push('ОС — количество 1');
  return { missing, wrong };
}

type SiteCount = { id: string; code: string; positions: number };

/**
 * Сколько позиций числится на начало дня asOf — по ним видно, что загрузка обнулит. null —
 * ещё не известно. Загрузка на ту же дату заменяется целиком, поэтому «было» — её строки;
 * иначе — остатки на конец предыдущего дня, а в день начала учёта до неё ничего не было.
 */
function useBefore(holder: string, asOf: string, startDate: string): SiteCount[] | null {
  const uploads = useQuery({
    queryKey: warehousesKeys.uploads(holder),
    queryFn: () => warehousesApi.uploads(holder),
    staleTime: 0,
  });
  const first = asOf <= startDate;
  const q = { date: dayjs(asOf).subtract(1, 'day').format('YYYY-MM-DD'), limit: 1 };
  const previous = useQuery({
    queryKey: warehousesKeys.holder(holder, q),
    queryFn: () => warehousesApi.holder(holder, q),
    staleTime: 0,
    enabled: !first,
  });
  if (!uploads.data) return null;
  // Список — от новых к старым: первая неотменённая на эту дату и действует.
  const same = uploads.data.items.find((u) => u.asOfDate === asOf && !u.cancelledAt);
  if (same) return same.sites.map((s) => ({ id: s.id, code: s.code, positions: s.rows }));
  if (first) return [];
  return previous.data?.sites ?? null;
}

/** Таблица занимает остаток окна: прокручиваются только строки, всё над ними на месте. */
const TABLE_HEIGHT = 'calc(100dvh - 332px)';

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

  const narrow = useBreakpoint() === 'mobile';
  const problems = rows.map(draftProblems);
  const wrong = problems.filter((p) => p.wrong.length).length;
  const unfilled = problems.filter((p) => !p.wrong.length && p.missing.length).length;
  const blocked = wrong + unfilled > 0;
  const beforeSites = useBefore(holder.holder, asOf, startDate);

  const patch = (key: string, p: Partial<Draft>) =>
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...p, fileErrors: undefined } : r)));

  /**
   * Единица строки. Выбранная вместо незнакомой ставится и остальным строкам файла с тем же
   * написанием, где её ещё не выбрали. Снимается только ошибка единицы: другие ошибки этих
   * строк («Признак не распознан») человек мог и не видеть.
   */
  const setUnit = (key: string, unit: string) =>
    setRows((prev) => {
      const written = prev.find((r) => r.key === key)?.unitRaw?.toLowerCase();
      const same = (r: Draft) => !!unit && !!written && !!r.unitError && r.unitRaw?.toLowerCase() === written;
      return prev.map((r) => (r.key === key || same(r) ? { ...r, unit, unitError: undefined } : r));
    });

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
          unit: r.unitError ? '' : r.unit,
          qty: r.qty,
          itemKind: r.itemKind,
          inventoryNumber: r.inventoryNumber,
          purpose: r.purpose,
          fileErrors: r.errors.filter((e) => e !== r.unitError).map((e) => `Строка ${r.rowNo}: ${e}`),
          unitRaw: r.unitError ? r.unit : undefined,
          unitError: r.unitError ? `Строка ${r.rowNo}: ${r.unitError}` : undefined,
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
  const after = new Map<string, Set<string>>();
  rows.forEach((r, idx) => {
    const p = problems[idx]!;
    if (p.wrong.length || p.missing.length || !r.siteId) return;
    if (!after.has(r.siteId)) after.set(r.siteId, new Set());
    after.get(r.siteId)!.add(`${r.nameRaw.trim().toLowerCase()}|${r.unit}|${r.purpose ?? ''}|${r.inventoryNumber ?? ''}`);
  });
  const before = new Map((beforeSites ?? []).map((s) => [s.id, s] as const));
  const preview = [...new Set([...before.keys(), ...after.keys()])].map((id) => ({
    id,
    code: before.get(id)?.code ?? siteCode(id),
    // Пока не известно — «…», а не ноль: ноль читался бы как «обнулять нечего».
    before: beforeSites ? String(before.get(id)?.positions ?? 0) : '…',
    after: after.get(id)?.size ?? 0,
  }));

  const save = async () => {
    if (blocked) return;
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
            unit: r.unit,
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
      {...WORK_MODAL}
      title={`Загрузить остатки · ${holder.name}`}
      onCancel={onClose}
      maskClosable={false}
      destroyOnClose
      footer={
        <Space>
          {wrong ? (
            <Typography.Text type="danger">Строк с ошибками: {wrong}</Typography.Text>
          ) : unfilled ? (
            <Typography.Text type="secondary">Не заполнено строк: {unfilled}</Typography.Text>
          ) : null}
          <Button onClick={onClose}>Отмена</Button>
          <Button type="primary" loading={busy} disabled={blocked} onClick={() => void save()}>
            {rows.length ? 'Сохранить' : 'Сохранить пустую (обнулить)'}
          </Button>
        </Space>
      }
    >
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
      {/* Ошибка — на месте подсказки: таблица под ней не сдвигается. */}
      <Alert
        type={error ? 'error' : 'info'}
        showIcon
        style={{ marginBottom: 12 }}
        message={
          error ??
          'Загрузка заменяет все остатки на эту дату: объекты и позиции, которых здесь нет, станут нулём. Ошибочную загрузку можно отменить в «Истории загрузок».'
        }
      />
      <Space wrap size={[16, 0]} style={{ marginBottom: 12 }}>
        <Typography.Text strong>Проверка:</Typography.Text>
        {preview.map((p) => (
          <Typography.Text key={p.id} type={p.after === 0 ? 'warning' : undefined}>
            {p.code} — было {p.before} → станет {p.after} поз.
          </Typography.Text>
        ))}
        {preview.length ? null : (
          <Typography.Text type="secondary">
            {beforeSites ? 'сейчас ничего не числится' : 'считаем, что числится сейчас…'}
          </Typography.Text>
        )}
      </Space>
      <Table<Draft>
        rowKey="key"
        size="small"
        pagination={false}
        dataSource={rows}
        tableLayout="fixed"
        // На узком экране поля над таблицей занимают несколько строк — там прокручивается окно.
        scroll={{ y: narrow ? undefined : TABLE_HEIGHT, x: 1204 }}
        locale={{ emptyText: 'Выберите файл или добавьте строки вручную' }}
        rowClassName={(_, idx) => (problems[idx]?.wrong.length ? 'matcheck-upload-row-error' : '')}
        columns={[
          { title: '#', key: 'n', width: 44, onCell: topCell, render: (_, __, idx) => <CellText>{idx + 1}</CellText> },
          {
            title: 'Объект',
            key: 'site',
            width: 200,
            onCell: topCell,
            render: (_, r) => (
              <Select
                showSearch
                optionFilterProp="label"
                style={{ width: '100%' }}
                value={r.siteId ?? undefined}
                onChange={(v) => patch(r.key, { siteId: v })}
                options={siteOptions}
                placeholder="Объект"
              />
            ),
          },
          {
            title: 'Наименование',
            key: 'name',
            onCell: topCell,
            render: (_, r, idx) => (
              <div>
                <Input
                  aria-label="Наименование"
                  value={r.nameRaw}
                  maxLength={500}
                  onChange={(e) => patch(r.key, { nameRaw: e.target.value })}
                />
                {problems[idx]?.wrong.length ? (
                  <Typography.Text type="danger" style={{ fontSize: 12 }}>
                    {problems[idx]!.wrong.join('; ')}
                  </Typography.Text>
                ) : problems[idx]?.missing.length ? (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    Заполните: {problems[idx]!.missing.join(', ')}
                  </Typography.Text>
                ) : r.unitRaw ? (
                  // На месте снятой ошибки: строка не меняет высоту, видно, что заменено.
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    Единица в файле: «{r.unitRaw}»
                  </Typography.Text>
                ) : null}
              </div>
            ),
          },
          {
            title: 'Ед.',
            key: 'unit',
            width: 100,
            onCell: topCell,
            render: (_, r) => (
              <UnitSelect
                aria-label="Единица"
                size="middle"
                style={{ width: '100%' }}
                value={r.unit || null}
                onChange={(v) => setUnit(r.key, v ?? '')}
              />
            ),
          },
          {
            title: 'Кол-во',
            key: 'qty',
            width: 110,
            onCell: topCell,
            render: (_, r) => (
              <InputNumber
                aria-label="Количество"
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
            width: 130,
            onCell: topCell,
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
            onCell: topCell,
            render: (_, r) =>
              r.itemKind === 'asset' ? (
                <Input value={r.inventoryNumber ?? ''} onChange={(e) => patch(r.key, { inventoryNumber: e.target.value })} />
              ) : (
                <CellText>—</CellText>
              ),
          },
          {
            title: 'Признак',
            key: 'purpose',
            width: 215,
            onCell: topCell,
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
            width: 48,
            onCell: topCell,
            render: (_, r) => (
              <Button
                size="small"
                type="text"
                danger
                style={{ marginTop: 4 }}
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
