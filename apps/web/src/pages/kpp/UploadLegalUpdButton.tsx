import { useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Alert, Button, Modal, Typography, Upload, message } from 'antd';
import { UploadOutlined } from '@ant-design/icons';
import { apiUploadFile } from '../../services/api';

/** Форматы УПД, которые принимает POST /deliveries/:id/legal-upd. */
export const LEGAL_UPD_ACCEPT = '.pdf,.jpg,.jpeg,.png,.webp,.xlsx,.xls,.xml';
/** Лимит multipart на сервере (server.ts). */
const MAX_BYTES = 10 * 1024 * 1024;

type UploadResult = { matchId: string; documentId: string; status: string };

/**
 * «Загрузить УПД» в окне «+ ЭДО»: УПД вручную, когда её нет в ЭДО.
 *
 * Файл становится УПД приёмки так же, как УПД из ЭДО: строки встают сверху
 * блока (или отдельным блоком, если загружают ко всей приёмке), факт со скана
 * сворачивается, позиции приёмки не меняются. PDF, скан, фото и Excel
 * распознаются в фоне — блок сам сменит «Распознаём УПД…» на строки; XML
 * разбирается сразу.
 */
export function UploadLegalUpdButton({
  deliveryId,
  section,
  onUploaded,
}: {
  deliveryId: string;
  /** Блок материалов; null — УПД ко всей приёмке. */
  section: { id: string; label: string } | null;
  /** После успешной загрузки — окно «+ ЭДО» закрывается, карточка перечитывается. */
  onUploaded: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const triggerRef = useRef<HTMLSpanElement>(null);

  const upload = useMutation({
    mutationFn: (picked: File) =>
      apiUploadFile<UploadResult>(`/deliveries/${deliveryId}/legal-upd`, picked, {
        fields: section ? { sectionDocumentId: section.id } : {},
      }),
    onSuccess: (result) => {
      message.success(
        result.status === 'queued'
          ? 'УПД загружена — распознаём материалы'
          : 'УПД загружена, материалы прочитаны',
      );
      setOpen(false);
      onUploaded();
    },
    onError: (err: Error) => setError(err.message),
  });

  const close = () => {
    if (!upload.isPending) setOpen(false);
  };

  return (
    <span ref={triggerRef}>
      <Button icon={<UploadOutlined />} onClick={() => setOpen(true)}>
        Загрузить УПД
      </Button>
      <Modal
        open={open}
        title={section ? `Загрузить УПД к блоку «${section.label}»` : 'Загрузить УПД к приёмке'}
        okText="Загрузить"
        cancelText="Отмена"
        okButtonProps={{ disabled: !file, loading: upload.isPending }}
        cancelButtonProps={{ disabled: upload.isPending }}
        onOk={() => file && upload.mutate(file)}
        onCancel={close}
        afterClose={() => {
          setFile(null);
          setError(null);
          // Вложенное окно поверх «+ ЭДО»: фокус — обратно во внешнее окно,
          // иначе следующий ESC его не закроет (rc-dialog вернул бы фокус на body).
          triggerRef.current
            ?.closest<HTMLElement>('.ant-modal-wrap')
            ?.focus({ preventScroll: true });
        }}
        destroyOnClose
      >
        <Typography.Paragraph type="secondary">
          Если УПД нет в ЭДО. Материалы распознаются и встанут сверху{' '}
          {section ? 'блока' : 'отдельным блоком'}, как у УПД из ЭДО; факт приёмки не меняется.
        </Typography.Paragraph>
        <Upload.Dragger
          accept={LEGAL_UPD_ACCEPT}
          maxCount={1}
          multiple={false}
          disabled={upload.isPending}
          beforeUpload={(picked) => {
            setError(
              picked.size > MAX_BYTES ? 'Файл больше 10 МБ — сожмите скан или загрузите PDF' : null,
            );
            setFile(picked.size > MAX_BYTES ? null : picked);
            return Upload.LIST_IGNORE;
          }}
          showUploadList={false}
        >
          <p className="ant-upload-drag-icon">
            <UploadOutlined />
          </p>
          <p className="ant-upload-text">
            {file ? file.name : 'Перетащите файл УПД или нажмите, чтобы выбрать'}
          </p>
          <p className="ant-upload-hint">PDF, скан, фото, Excel или XML · до 10 МБ</p>
        </Upload.Dragger>
        {error && (
          <Alert type="error" showIcon message={error} style={{ marginTop: 12 }} />
        )}
      </Modal>
    </span>
  );
}
