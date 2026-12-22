import { useEffect, useRef } from 'react';
import { Button, Popconfirm, Space, Tag, Tooltip, Typography, message } from 'antd';
import { ArrowRightOutlined, CheckSquareFilled, CheckSquareOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DispatcherState } from '@matcheck/contracts';
import { api } from '../../services/api';
import { useAuthStore } from '../../stores/auth';
import { usePermissions } from '../hooks/usePermissions';
import { isDispatcherRole } from '../utils/dispatcherRoles';
import { formatDateRu } from '../utils/formatRu';
import { DISPATCHER_COLOR, DISPATCHER_STALE_COLOR } from './operationStatusIcon';

/**
 * Два этапа диспетчера в карточке приёмки — рядом с «Проверено» мониторинга.
 *
 *   ① «УПД есть»  — диспетчер знает, что УПД есть (в ЭДО или на руках);
 *                   PATCH …/dispatcher-check. Снимается, пока нет ②.
 *   ② «Проверено» — УПД (из ЭДО или загруженная вручную) и признак проверены;
 *                   с этого момента приёмка уходит в 1С ровно в проверенном
 *                   виде. POST/DELETE …/dispatcher-verify.
 *
 * Право — «Проверка» по приёмкам (как раньше у «Диспетчер»). Состояние ② —
 * GET …/dispatcher: причины, почему ② недоступна, предупреждения и отпечаток,
 * который уходит с нажатием (изменилось между просмотром и нажатием — 409).
 */

// Симметрично гейту на бэке (PATCH /deliveries/:id/dispatcher-check).
const MATURE = new Set(['filled', 'confirmed_mol']);

const time = (iso: string) => `${formatDateRu(iso)} ${new Date(iso).toTimeString().slice(0, 5)}`;

export const dispatcherStateKey = (id: string) => ['deliveries', id, 'dispatcher'] as const;

// Пока категории строк УПД определяются (причина `categories_pending`), состояние ② перечитывается
// само: диспетчер без SSE (роль `monitor`) иначе не увидел бы, что причина снялась.
const CATEGORIES_POLL_MS = 5_000;

export function DispatcherCheckControl({
  id,
  statusCode,
  checkedAt,
  checkedByUserEmail,
  pendingDeletion,
  onState,
  onOnlyExpenses,
}: {
  id: string;
  statusCode: string;
  checkedAt: string | null | undefined;
  checkedByUserEmail: string | null | undefined;
  pendingDeletion: boolean;
  /**
   * Пришло (новое) состояние ②. Карточка сверяет по нему версии правок «доп. услуга / материал»
   * с закэшированными строками УПД: состояние перечитывается при фокусе, строки — нет.
   */
  onState?: (state: DispatcherState) => void;
  /** ② отказала с причиной `only_expenses` (422): строки УПД в карточке нужно перечитать. */
  onOnlyExpenses?: () => void;
}) {
  const { can } = usePermissions();
  // Ячейка «Проверка» и роль из allow-list маршрутов (admin/manager/monitor): выданное инспектору
  // review показало бы ② и ответило бы 403.
  const role = useAuthStore((s) => s.user?.role);
  const canManage = isDispatcherRole(role) && can('operations.deliveries', 'review');
  const qc = useQueryClient();

  // Ключ под ['deliveries', …]: любое обновление приёмки (своё, SSE) перечитает
  // и состояние этапов.
  const state = useQuery({
    queryKey: dispatcherStateKey(id),
    queryFn: () => api.get<DispatcherState>(`/deliveries/${id}/dispatcher`),
    enabled: canManage,
    retry: false,
    // Интервал только пока в последнем ответе есть `categories_pending`; причина снялась
    // (или ответа нет / он без списка причин) — опроса нет.
    refetchInterval: (query) =>
      query.state.data?.blockers?.some((b) => b.code === 'categories_pending')
        ? CATEGORIES_POLL_MS
        : false,
  });

  // Колбэки карточки — через ref: новая функция на каждый рендер не должна повторять вызов.
  const onStateRef = useRef(onState);
  onStateRef.current = onState;
  const onOnlyExpensesRef = useRef(onOnlyExpenses);
  onOnlyExpensesRef.current = onOnlyExpenses;
  useEffect(() => {
    if (state.data && Array.isArray(state.data.legalUpds)) onStateRef.current?.(state.data);
  }, [state.data]);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['deliveries'] });
  };

  const stage1 = useMutation({
    mutationFn: (checked: boolean) => api.patch<unknown>(`/deliveries/${id}/dispatcher-check`, { checked }),
    onSuccess: (_data, checked) => {
      message.success(checked ? '«УПД есть» отмечено' : '«УПД есть» снято');
      refresh();
    },
    onError: (err: Error) => message.error(err.message),
  });

  const verify = useMutation({
    mutationFn: (fingerprint: string) =>
      api.post<DispatcherState>(`/deliveries/${id}/dispatcher-verify`, { expectedFingerprint: fingerprint }),
    onSuccess: () => {
      message.success('Проверено — приёмка готова для 1С');
      refresh();
    },
    onError: (err: Error) => {
      message.error(err.message);
      // 422 `only_expenses`: к приёмке привязаны только доп. услуги. Состояние ② перечитает
      // `refresh`, строки УПД — карточка (там состав мог быть неизвестен до чтения файла).
      if ((err as { code?: string }).code === 'only_expenses') onOnlyExpensesRef.current?.();
      refresh();
    },
  });

  const unverify = useMutation({
    mutationFn: () => api.delete<DispatcherState>(`/deliveries/${id}/dispatcher-verify`),
    onSuccess: () => {
      message.success('«Проверено» снято');
      refresh();
    },
    onError: (err: Error) => message.error(err.message),
  });

  // Поля этапов в DTO пустые у ролей без права — показывать нечего.
  if (!canManage) return null;

  // Ответ без отпечатка (сбой, старый сервер) — ② не предлагаем, списки пустые.
  const data = state.data && typeof state.data.fingerprint === 'string' ? state.data : undefined;
  const verified = data?.stage2 ?? null;
  const stale = verified?.stale === true;
  const busy = stage1.isPending || verify.isPending || unverify.isPending;

  // ① — как прежняя отметка «Диспетчер»; снять нельзя при ②.
  const checked = !!checkedAt;
  const stage1Disabled = !MATURE.has(statusCode) || pendingDeletion || busy || (checked && !!verified);
  const stage1Tooltip = pendingDeletion
    ? 'Документ помечен на удаление — отметка недоступна'
    : !MATURE.has(statusCode)
      ? 'Отметка доступна только для оформленных записей'
      : checked && verified
        ? 'Сначала снимите ② «Проверено»'
        : '';
  const stage1Button = (
    <Button
      size="small"
      type={checked ? 'primary' : 'default'}
      icon={<CheckSquareOutlined />}
      disabled={stage1Disabled}
      loading={stage1.isPending}
      onClick={checked ? undefined : () => stage1.mutate(true)}
    >
      ① УПД есть
    </Button>
  );

  // ② — недоступна с причинами; свежая — снять; устарела или нет — поставить.
  const blockers = data?.blockers ?? [];
  const warnings = data?.warnings ?? [];
  const legalUpds = data?.legalUpds ?? [];
  // ② уже стоит, а к приёмке привязаны только УПД доп. услуг (правку сделали после проверки или УПД
  // «только услуги» привязали позже): новая ② недоступна — предупреждаем рядом с отметкой.
  const onlyExpenses = blockers.find((b) => b.code === 'only_expenses');
  const canVerify = !!data && blockers.length === 0 && !busy;
  const stage2Button = (
    <Button
      size="small"
      type={verified && !stale ? 'primary' : 'default'}
      icon={<CheckSquareFilled style={stale ? { color: DISPATCHER_STALE_COLOR } : undefined} />}
      disabled={!data || busy || (!verified && blockers.length > 0) || (stale && blockers.length > 0)}
      loading={verify.isPending || unverify.isPending || state.isLoading}
      style={verified && !stale ? { background: DISPATCHER_COLOR, borderColor: DISPATCHER_COLOR } : undefined}
    >
      ② Проверено
    </Button>
  );
  let stage2: JSX.Element;
  if (verified && !stale) {
    stage2 = (
      <Popconfirm
        title="Снять «Проверено»?"
        description="Приёмка не уйдёт в 1С, пока её не отметят снова. Уже выгруженное в 1С останется как было."
        okText="Снять"
        cancelText="Отмена"
        onConfirm={() => unverify.mutate()}
      >
        {stage2Button}
      </Popconfirm>
    );
  } else if (canVerify) {
    stage2 = (
      <Popconfirm
        title="Отметить «Проверено»? Приёмка уйдёт в 1С"
        description={
          <div style={{ maxWidth: 380 }}>
            <Typography.Paragraph style={{ marginBottom: warnings.length ? 6 : 0 }}>
              В 1С уйдут признак и строки УПД — {legalUpds.map((u) => u.label).join(', ')}.
              Факт со сканов не уходит.
            </Typography.Paragraph>
            {warnings.map((w) => (
              <Typography.Paragraph key={w.message} type="warning" style={{ marginBottom: 4 }}>
                ⚠ {w.message}
              </Typography.Paragraph>
            ))}
          </div>
        }
        okText="Проверено"
        cancelText="Отмена"
        onConfirm={() => verify.mutate(data!.fingerprint)}
      >
        {stage2Button}
      </Popconfirm>
    );
  } else {
    stage2 = (
      <Tooltip
        title={
          blockers.length ? (
            <div>
              {blockers.map((b) => (
                <div key={b.message}>• {b.message}</div>
              ))}
            </div>
          ) : state.isError ? (
            'Состояние не загрузилось — обновите карточку'
          ) : (
            ''
          )
        }
      >
        <span>{stage2Button}</span>
      </Tooltip>
    );
  }

  return (
    <Space size={8} align="center" wrap>
      <Typography.Text type="secondary">Диспетчер:</Typography.Text>
      <Tooltip title={stage1Tooltip}>
        {checked && !stage1Disabled ? (
          <Popconfirm
            title="Снять «УПД есть»?"
            okText="Снять"
            cancelText="Отмена"
            onConfirm={() => stage1.mutate(false)}
          >
            {stage1Button}
          </Popconfirm>
        ) : (
          <span>{stage1Button}</span>
        )}
      </Tooltip>
      <ArrowRightOutlined style={{ color: '#bfbfbf', fontSize: 11 }} />
      {stage2}
      {verified ? (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {time(verified.at)}
          {verified.byEmail ? ` · ${verified.byEmail}` : ''}
        </Typography.Text>
      ) : checkedAt ? (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {time(checkedAt)}
          {checkedByUserEmail ? ` · ${checkedByUserEmail}` : ''}
        </Typography.Text>
      ) : (
        <Typography.Text type="secondary">диспетчер не отметил</Typography.Text>
      )}
      {verified && onlyExpenses && (
        <Tooltip title={onlyExpenses.message}>
          <span>
            <Typography.Text type="warning" style={{ fontSize: 12 }}>
              после проверки к приёмке привязаны только доп. услуги
            </Typography.Text>
          </span>
        </Tooltip>
      )}
      {stale && (
        <Tooltip title="После «Проверено» поменялось то, что уходит в 1С (признак, получатель, договор, УПД или её строки). Проверьте и отметьте ② снова — до этого изменения в 1С не уйдут.">
          <Tag color="orange" style={{ marginInlineEnd: 0 }}>
            Изменено после проверки
          </Tag>
        </Tooltip>
      )}
    </Space>
  );
}
