/** 既有記帳助手內的桌機入口，僅在匯入介面可用時顯示。 */
import { useLayoutEffect, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { LedgerSummary } from '@ledger/shared';
import { Link, useNavigate } from 'react-router-dom';
import { Paperclip, FilePlus } from 'lucide-react';
import { UploadDialog } from './DocumentDialogs';
import { importIntakeEvents, stageImportIntake } from './import-intake';
import { useImportCapability } from './use-import-capability';
import styles from './ImportReview.module.css';

interface ImportEntryProps {
  ledger: LedgerSummary;
  className: string;
  dockRef: RefObject<HTMLDivElement | null>;
}

export function ImportEntry(props: ImportEntryProps) {
  const { available, token } = useImportCapability(props.ledger);
  if (!available || !token) return null;
  return (
    <AvailableImportEntry {...props} key={JSON.stringify([token, props.ledger.id])} token={token} />
  );
}

function AvailableImportEntry({
  ledger,
  className,
  dockRef,
  token,
}: ImportEntryProps & { token: string }) {
  const navigate = useNavigate();
  const [files, setFiles] = useState<File[] | null>(null);

  useLayoutEffect(() => {
    const dock = dockRef.current;
    if (!dock) return;
    // 入口與文字欄共用工具列。只攔下檔案事件，文字照常貼進輸入欄。
    const { onDragOver, onDrop, onPaste } = importIntakeEvents(setFiles);
    dock.addEventListener('dragover', onDragOver);
    dock.addEventListener('drop', onDrop);
    dock.addEventListener('paste', onPaste);
    return () => {
      dock.removeEventListener('dragover', onDragOver);
      dock.removeEventListener('drop', onDrop);
      dock.removeEventListener('paste', onPaste);
    };
  }, [dockRef]);

  return (
    <>
      <button
        className={className}
        type="button"
        aria-label="加入附件"
        title="拍照、選檔，或在助手貼上圖片"
        onClick={() => setFiles([])}
      >
        <FilePlus aria-hidden="true" size={17} />
      </button>
      <Link className={className} to="/imports">
        <Paperclip aria-hidden="true" size={17} /> 交易匯入
      </Link>
      {files &&
        createPortal(
          <div className={`${styles.app} ${styles.dialogPortal}`}>
            <UploadDialog
              busy={false}
              error={null}
              ledgerName={ledger.name}
              canPhotograph
              initialFiles={files}
              submitLabel="前往交易匯入"
              onClose={() => setFiles(null)}
              onSubmitFiles={(selected) => {
                const state = stageImportIntake(ledger.id, token, selected);
                setFiles(null);
                void navigate('/imports', { state });
              }}
            />
          </div>,
          document.body,
        )}
    </>
  );
}
