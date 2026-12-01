import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Modal, Select, Space, Spin, Typography } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { RdRunDetail, RdRunSummary, RdRunsResponse } from '@matcheck/contracts';
import { ApiError } from '../../../services/api';
import {
  RD_POLL_MS,
  cancelRdRun,
  createRdDraft,
  fetchRdResult,
  fetchRdRun,
  fetchRdRuns,
  isRdDeleted,
  isRdTransientError,
  rdErrorText,
  rdResultKey,
  rdRunKey,
  rdRunSummary,
  rdRunsKey,
  sendRdRun,
} from '../../../services/rdExtraction';
import { fmtDateTime, rdErrorLabel, rdErrorName, rdStateLabel } from './rdLabels';
import { parseRdStatus } from './rdResultParse';
import { RdPreview } from './RdPreview';
import { RdResultTabs } from './RdResultTabs';
import { RdRunProgress } from './RdRunProgress';
import { RdServiceTab } from './RdServiceTab';

const TERMINAL_RD_STATES = new Set(['completed', 'failed', 'canceled', 'expired']);

/**
 * Подпись прогона в выборе: дата и в каком он состоянии. У завершённого прогона
 * важнее, есть ли результат (`hasResult` из списка): после неудачных `GET /result`
 * состояние RD остаётся `completed`, но «Готово» там писать нельзя, а отменённая нами
 * заявка без результата приходит с `errorCode: null` — по коду ошибки результат не угадать.
 */
export function runOptionLabel(r: RdRunSummary): string {
  let status: string;
  if (r.phase === 'draft') {
    status = 'черновик';
  } else if (r.phase === 'submitted') {
    status = r.rdState ? rdStateLabel(r.rdState) : 'отправлен';
  } else if (!r.hasResult) {
    if (r.rdState === 'canceled') status = 'отменена';
    else status = r.errorCode ? `ошибка: ${rdErrorName(r.errorCode)}` : 'без результата';
  } else if (r.rdState && TERMINAL_RD_STATES.has(r.rdState)) {
    status = r.rdState === 'canceled' ? 'отменена, результат есть' : rdStateLabel(r.rdState);
  } else {
    status = 'завершён';
  }
  return `${fmtDateTime(r.createdAt)} · ${status}`;
}

/** Сообщение над содержимым окна: ошибка действия или пояснение. */
interface Banner {
  type: 'error' | 'warning';
  text: string;
}

// ───────────────────────────── завершённый прогон ─────────────────────────────

function FinishedView({
  run,
  open,
  rdAvailable,
  creating,
  onNewRun,
}: {
  run: RdRunDetail;
  open: boolean;
  /** RD настроен: можно начать новый прогон. Нет — прошлые результаты остаются доступны. */
  rdAvailable: boolean;
  creating: boolean;
  onNewRun: () => void;
}) {
  // Результат забираем один раз: он неизменяем (ETag), а тело может быть большим
  // и содержит данные документа — после закрытия окна его в памяти не держим.
  const resultQ = useQuery({
    queryKey: rdResultKey(run.id),
    queryFn: () => fetchRdResult(run.id),
    enabled: open && run.hasResult,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const newRunButton = rdAvailable ? (
    <Button type="primary" loading={creating} disabled={creating} onClick={onNewRun}>
      Новый прогон
    </Button>
  ) : null;

  if (!run.hasResult) {
    const status = parseRdStatus(run.lastStatus);
    const canceled = (run.rdState ?? status.state) === 'canceled';
    const code = run.errorCode ?? status.error?.code ?? null;
    const text = run.errorMessage ?? status.error?.message ?? null;
    return (
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        <Alert
          type={canceled ? 'warning' : 'error'}
          showIcon
          message={canceled ? 'Заявка отменена, результата нет' : 'Прогон завершён без результата'}
          description={
            code || text ? (
              <>
                {code && <div>{rdErrorLabel(code)}</div>}
                {text && <div>{text}</div>}
              </>
            ) : undefined
          }
        />
        {newRunButton && <div>{newRunButton}</div>}
        <RdServiceTab run={run} status={status} result={null} />
      </Space>
    );
  }

  if (resultQ.isLoading || (!resultQ.data && !resultQ.isError)) {
    return (
      <div style={{ textAlign: 'center', padding: 24 }}>
        <Spin /> <Typography.Text type="secondary">Загружаем результат…</Typography.Text>
      </div>
    );
  }
  if (resultQ.isError || !resultQ.data) {
    return (
      <Alert
        type="error"
        showIcon
        message="Не удалось получить результат"
        description={rdErrorText(resultQ.error)}
        action={<Button onClick={() => void resultQ.refetch()}>Повторить</Button>}
      />
    );
  }
  return (
    <Space direction="vertical" size={8} style={{ width: '100%' }}>
      {newRunButton && <div>{newRunButton}</div>}
      <RdResultTabs run={run} resultRaw={resultQ.data.resultRaw} />
    </Space>
  );
}

// ───────────────────────────── выбранный прогон ─────────────────────────────

function RdRunView({
  runId,
  documentId,
  open,
  rdAvailable,
  sending,
  rebuilding,
  cancelling,
  banner,
  onDismissBanner,
  onSend,
  onNewDraft,
  onCancel,
  onGone,
}: {
  runId: string;
  documentId: string;
  open: boolean;
  rdAvailable: boolean;
  sending: boolean;
  rebuilding: boolean;
  cancelling: boolean;
  banner: Banner | null;
  onDismissBanner: () => void;
  onSend: (runId: string) => void;
  onNewDraft: () => void;
  onCancel: (runId: string) => void;
  /** Сервер ответил 404: прогона больше нет (заменён или удалён в другой вкладке). */
  onGone: (runId: string) => void;
}) {
  const qc = useQueryClient();
  // Своя пересборка или удаление черновика: сервер удаляет этот прогон до ответа (и ещё может
  // отменять заявку в RD до 10 с), так что опрос в это время получил бы 404 по прогону, который
  // мы же и убираем. Пока мутация идёт, прогон не опрашиваем и 404 не считаем «удалили в другой вкладке».
  const paused = rebuilding || cancelling;
  const q = useQuery({
    queryKey: rdRunKey(runId),
    queryFn: () => fetchRdRun(runId),
    enabled: open && !paused,
    staleTime: 2000,
    retry: false,
    // Опрос раз в 5 с, пока прогон не завершён и окно открыто. Черновик опрашиваем тоже
    // (запрос — одно чтение БД, в RD сервер за ним не ходит): так видно отправку из второй
    // вкладки, смену подсказки, срок 24 ч и — главное — отправку, ответ на которую потерялся.
    // Прогон удалён (404) — опрашивать нечего. Фоновая вкладка не опрашивается (дефолт
    // react-query). Таймаут, обрыв сети и 5xx опрос не останавливают — в том числе когда
    // самая первая загрузка не удалась: следующая попытка через 5 с, без ручного «Повторить».
    refetchInterval: (query) => {
      const err = query.state.error;
      if (err instanceof ApiError && err.status === 404) return false;
      const data = query.state.data;
      if (data) return data.phase !== 'finished' ? RD_POLL_MS : false;
      return err && isRdTransientError(err) ? RD_POLL_MS : false;
    },
  });
  const run = q.data;
  const gone = q.error instanceof ApiError && q.error.status === 404;

  const onGoneRef = useRef(onGone);
  onGoneRef.current = onGone;
  useEffect(() => {
    if (gone && !paused) onGoneRef.current(runId);
  }, [gone, runId, paused]);

  // Список прогонов в шапке показывает состояние каждого: подправляем его по ответу
  // опроса, без лишнего запроса.
  const phase = run?.phase;
  const rdState = run?.rdState;
  const finishedAt = run?.finishedAt;
  const errorCode = run?.errorCode;
  const hasResult = run?.hasResult;
  useEffect(() => {
    if (!run) return;
    const summary = rdRunSummary(run);
    qc.setQueryData<RdRunsResponse>(rdRunsKey(documentId), (old) => {
      if (!old) return old;
      const current = old.runs.find((r) => r.id === run.id);
      if (
        !current ||
        (current.phase === summary.phase &&
          current.rdState === summary.rdState &&
          current.finishedAt === summary.finishedAt &&
          current.errorCode === summary.errorCode &&
          current.hasResult === summary.hasResult)
      ) {
        return old;
      }
      return { ...old, runs: old.runs.map((r) => (r.id === run.id ? summary : r)) };
    });
    // Зависим от полей summary, а не от всего `run`: иначе эффект шёл бы на каждый опрос.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, rdState, finishedAt, errorCode, hasResult, documentId, qc]);

  if (gone) {
    // Прогона нет: ни превью, ни «Отправить» не показываем, пока родитель обновит список.
    return (
      <div style={{ textAlign: 'center', padding: 24 }}>
        <Spin />
      </div>
    );
  }

  if (!run) {
    if (q.isError && !isRdTransientError(q.error)) {
      return (
        <Alert
          type="error"
          showIcon
          message="Не удалось загрузить прогон"
          description={rdErrorText(q.error, 'poll')}
          action={<Button onClick={() => void q.refetch()}>Повторить</Button>}
        />
      );
    }
    if (q.isError) {
      // Временный сбой на первой загрузке: опрос повторит запрос сам.
      return (
        <Alert
          type="info"
          showIcon
          icon={<Spin size="small" />}
          message={rdErrorText(q.error, 'poll')}
          description="Загрузка повторится автоматически."
        />
      );
    }
    return (
      <div style={{ textAlign: 'center', padding: 24 }}>
        <Spin />
      </div>
    );
  }

  // Причина отказа — один раз: если сервер уже записал её в прогон (черновик с ошибкой
  // отправки), отдельную плашку с тем же текстом не повторяем.
  const showBanner = banner && banner.text !== run.errorMessage;

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      {showBanner && (
        <Alert
          type={banner.type}
          showIcon
          closable
          onClose={onDismissBanner}
          message={banner.text}
        />
      )}
      {q.isError && (
        <Alert
          type="warning"
          showIcon
          message={rdErrorText(q.error, 'poll')}
          description={
            isRdTransientError(q.error) ? 'Состояние обновится при следующем опросе.' : undefined
          }
        />
      )}
      {run.phase === 'draft' && (
        <RdPreview
          run={run}
          rdAvailable={rdAvailable}
          sending={sending}
          rebuilding={rebuilding}
          deleting={cancelling}
          onSend={() => onSend(run.id)}
          onRebuild={onNewDraft}
          onDelete={() => onCancel(run.id)}
        />
      )}
      {run.phase === 'submitted' && (
        <RdRunProgress run={run} cancelling={cancelling} onCancel={() => onCancel(run.id)} />
      )}
      {run.phase === 'finished' && (
        <FinishedView
          run={run}
          open={open}
          rdAvailable={rdAvailable}
          creating={rebuilding}
          onNewRun={onNewDraft}
        />
      )}
    </Space>
  );
}

// ───────────────────────────── окно ─────────────────────────────

/**
 * Служебное окно «Распознать в RD» (только admin): прогоны документа, превью
 * запроса, ход заявки, результат. RD не участвует в боевом конвейере, документ
 * и его позиции окно не меняет.
 *
 * Закрытие — только крестиком (`keyboard={false}`, `maskClosable={false}`,
 * как у карточки). Запросы идут, только пока окно открыто.
 */
export function RdExtractionModal({
  sourceDocumentId,
  open,
  onClose,
}: {
  sourceDocumentId: string | null;
  open: boolean;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const documentId = sourceDocumentId;
  /** Выбранный прогон; привязан к документу, чтобы при смене карточки не остался чужой. */
  const [picked, setPicked] = useState<{ documentId: string; runId: string } | null>(null);
  const [banner, setBanner] = useState<Banner | null>(null);
  /**
   * Своя сборка превью или удаление черновика оборвалась по таймауту/сети: сервер мог
   * довести дело до конца (старый черновик удалён, новый собран). Тогда 404 по старому
   * прогону — не «удалили в другой вкладке», а следствие нашей же операции.
   */
  const ownTransientFailRef = useRef(false);

  // Выбор и сообщения не переносим между открытиями окна: ни с закрытия, ни ответ
  // долгой операции (сборка — до 120 с), пришедший, когда окно уже закрыли.
  useEffect(() => {
    setPicked(null);
    setBanner(null);
    ownTransientFailRef.current = false;
  }, [open]);

  const runsQ = useQuery({
    queryKey: rdRunsKey(documentId ?? ''),
    queryFn: () => fetchRdRuns(documentId!),
    enabled: open && !!documentId,
    staleTime: 0,
    retry: false,
  });

  const runs = runsQ.data?.runs ?? [];
  const pickedId = picked && picked.documentId === documentId ? picked.runId : null;
  const current = runs.find((r) => r.id === pickedId) ?? runs[0] ?? null;

  const invalidateRuns = () =>
    documentId ? qc.invalidateQueries({ queryKey: rdRunsKey(documentId) }) : Promise.resolve();

  /** Прогон убрали из списка: список и выбор обновляются сразу, не дожидаясь перезапроса. */
  const dropRun = (runId: string) => {
    qc.removeQueries({ queryKey: rdRunKey(runId) });
    qc.setQueryData<RdRunsResponse>(rdRunsKey(documentId!), (old) =>
      old ? { ...old, runs: old.runs.filter((r) => r.id !== runId) } : old,
    );
    setPicked(null);
  };

  const draftM = useMutation({
    mutationFn: () => createRdDraft(documentId!),
    onMutate: () => {
      ownTransientFailRef.current = false;
      setBanner(null);
    },
    onSuccess: (run) => {
      // Собрано: плашка о пропавшем прогоне (если успела появиться) больше не про то, что на экране.
      setBanner(null);
      qc.setQueryData(rdRunKey(run.id), run);
      qc.setQueryData<RdRunsResponse>(rdRunsKey(documentId!), (old) =>
        old
          ? { ...old, runs: [rdRunSummary(run), ...old.runs.filter((r) => r.id !== run.id)] }
          : old,
      );
      setPicked({ documentId: documentId!, runId: run.id });
      void invalidateRuns();
    },
    onError: (err) => {
      ownTransientFailRef.current = isRdTransientError(err);
      setBanner({ type: 'error', text: rdErrorText(err, 'draft') });
      void invalidateRuns();
    },
  });

  const sendM = useMutation({
    mutationFn: (runId: string) => sendRdRun(runId),
    onMutate: () => setBanner(null),
    onSuccess: (run) => {
      qc.setQueryData(rdRunKey(run.id), run);
      void invalidateRuns();
    },
    onError: (err, runId) => {
      setBanner({ type: 'error', text: rdErrorText(err, 'send') });
      // Отказ мог изменить прогон (причина записана в черновик, аренда снята) — перечитываем.
      void qc.invalidateQueries({ queryKey: rdRunKey(runId) });
      void invalidateRuns();
    },
  });

  const cancelM = useMutation({
    mutationFn: (runId: string) => cancelRdRun(runId),
    onMutate: () => {
      ownTransientFailRef.current = false;
      setBanner(null);
    },
    onSuccess: (res, runId) => {
      if (isRdDeleted(res)) {
        // Черновик удалён: убираем из списка сразу, иначе окно кратко откроет уже несуществующий.
        setBanner(null);
        dropRun(runId);
      } else {
        qc.setQueryData(rdRunKey(runId), res);
      }
      void invalidateRuns();
    },
    onError: (err, runId) => {
      ownTransientFailRef.current = isRdTransientError(err);
      setBanner({ type: 'error', text: rdErrorText(err, 'cancel') });
      void qc.invalidateQueries({ queryKey: rdRunKey(runId) });
      void invalidateRuns();
    },
  });

  const handleGone = (runId: string) => {
    dropRun(runId);
    if (ownTransientFailRef.current) {
      // Своя операция оборвалась, но сервер её довёл: превью могло собраться. Плашку про
      // «другую вкладку» не ставим (текст таймаута остаётся), список перечитываем —
      // в выбор встаёт новейший прогон.
      ownTransientFailRef.current = false;
    } else {
      setBanner({
        type: 'warning',
        text: 'Прогон не найден: его заменили или удалили (например, в другой вкладке). Список обновлён.',
      });
    }
    void invalidateRuns();
  };

  const configured = runsQ.data?.configured === true;

  const renderBody = () => {
    if (!documentId) return null;
    if (runsQ.isError) {
      return (
        <Alert
          type="error"
          showIcon
          message="Не удалось загрузить прогоны"
          description={rdErrorText(runsQ.error)}
          action={<Button onClick={() => void runsQ.refetch()}>Повторить</Button>}
        />
      );
    }
    if (!runsQ.data) {
      return (
        <div style={{ textAlign: 'center', padding: 24 }}>
          <Spin />
        </div>
      );
    }
    return (
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        {!configured && (
          // Причина — сверху; прошлые прогоны и их результаты остаются доступны (они лежат
          // у нас, RD для просмотра не нужен), нет только действий, которым нужен RD.
          <Alert
            type="warning"
            showIcon
            message="RD не настроен"
            description={runsQ.data.configError ?? 'Не заданы адрес или токен RD.'}
          />
        )}
        {!current ? (
          <>
            {banner && (
              <Alert
                type={banner.type}
                showIcon
                closable
                onClose={() => setBanner(null)}
                message={banner.text}
              />
            )}
            {configured && (
              <Space direction="vertical" size={12}>
                <Typography.Text>По этому документу прогонов в RD ещё не было.</Typography.Text>
                <Button type="primary" loading={draftM.isPending} onClick={() => draftM.mutate()}>
                  Собрать превью
                </Button>
                {draftM.isPending && (
                  <Typography.Text type="secondary">
                    Собираем превью: читаем вложения и спрашиваем возможности RD…
                  </Typography.Text>
                )}
              </Space>
            )}
          </>
        ) : (
          <RdRunView
            key={current.id}
            runId={current.id}
            documentId={documentId}
            open={open}
            rdAvailable={configured}
            sending={sendM.isPending}
            rebuilding={draftM.isPending}
            cancelling={cancelM.isPending}
            banner={banner}
            onDismissBanner={() => setBanner(null)}
            onSend={(runId) => sendM.mutate(runId)}
            onNewDraft={() => draftM.mutate()}
            onCancel={(runId) => cancelM.mutate(runId)}
            onGone={handleGone}
          />
        )}
      </Space>
    );
  };

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      width={1200}
      keyboard={false}
      maskClosable={false}
      destroyOnHidden
      rootClassName="mc-modal-fill"
      styles={{ body: { padding: '12px 16px', overflow: 'auto' } }}
      title={
        <Space wrap size={12}>
          <span>Распознать в RD</span>
          {runs.length > 0 && (
            <Select
              aria-label="Прогон"
              size="small"
              // Ширина не больше экрана: на телефоне (~360 px) выбор остаётся внутри окна.
              style={{ width: 'min(300px, calc(100vw - 120px))' }}
              value={current?.id}
              onChange={(runId: string) => {
                setBanner(null);
                if (documentId) setPicked({ documentId, runId });
              }}
              options={runs.map((r) => ({
                value: r.id,
                label: runOptionLabel(r),
              }))}
            />
          )}
        </Space>
      }
    >
      {renderBody()}
    </Modal>
  );
}
