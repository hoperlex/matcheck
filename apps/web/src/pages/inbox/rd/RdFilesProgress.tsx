import { useMemo } from 'react';
import { Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import type { RdRunDetail } from '@matcheck/contracts';
import { fileProgress, type RdFileProgress, type RdTone } from './rdProgress';

const TONE_COLOR: Record<RdTone, string | undefined> = {
  wait: undefined,
  run: 'processing',
  ok: 'success',
  warn: 'warning',
  error: 'error',
};

interface Row {
  fileIndex: number;
  name: string;
  progress: RdFileProgress;
}

/**
 * Ход по файлам: строка на заявку RD. Состояние по-русски (все 12 у RD), причина
 * ожидания, листов готово из всего, «ждёт места в очереди RD до HH:MM» /
 * «отправка отложена, повтор в HH:MM». Незнакомое состояние и код — кодом, как пришли.
 */
export function RdFilesProgress({ run, now }: { run: RdRunDetail; now: number }) {
  const rows = useMemo<Row[]>(() => {
    const names = new Map(run.files.map((f) => [f.fileIndex, f.name]));
    return run.ocrRequests.map((r) => ({
      fileIndex: r.fileIndex,
      name: names.get(r.fileIndex) ?? `файл №${r.fileIndex + 1}`,
      progress: fileProgress(r, now),
    }));
  }, [run.files, run.ocrRequests, now]);

  const columns: ColumnsType<Row> = [
    { title: '№', key: 'n', width: 48, render: (_, r) => r.fileIndex + 1 },
    { title: 'Файл', key: 'name', render: (_, r) => r.name },
    {
      title: 'Состояние',
      key: 'state',
      render: (_, r) => (
        <div>
          <Tag color={TONE_COLOR[r.progress.tone]} style={{ whiteSpace: 'normal' }}>
            {r.progress.state}
          </Tag>
          {r.progress.notes.map((n, i) => (
            <div key={`${i}:${n}`}>
              <Typography.Text type="secondary">{n}</Typography.Text>
            </div>
          ))}
        </div>
      ),
    },
    { title: 'Листов готово', key: 'pages', render: (_, r) => r.progress.pages },
  ];

  return (
    <div role="region" aria-label="Ход по файлам">
      <Table
        size="small"
        pagination={false}
        scroll={{ x: true }}
        rowKey="fileIndex"
        dataSource={rows}
        columns={columns}
        locale={{ emptyText: 'Заявок по файлам нет' }}
      />
    </div>
  );
}
