/** 待送附件的縮圖、檔名和本機預覽。移除檔案時會卸載對應的預覽。 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { FileText, X } from 'lucide-react';
import { Dialog } from '../../components/Dialog';
import { attachmentKind, isPdf, readImage, readTextPreview } from './assistant-file-preview';
import styles from './AssistantPanel.module.css';

const labels = { image: '圖片', pdf: 'PDF', csv: 'CSV', json: 'JSON', excel: 'Excel' };

export function AssistantPendingFiles({
  files,
  busy,
  onRemove,
}: {
  files: File[];
  busy: boolean;
  onRemove: (index: number) => void;
}) {
  const [preview, setPreview] = useState<File>();
  const trigger = useRef<HTMLButtonElement>(null);
  const openFile = preview && files.includes(preview) ? preview : undefined;
  useLayoutEffect(() => {
    if (!openFile && trigger.current) {
      trigger.current.focus();
      trigger.current = null;
    }
  }, [openFile]);
  return (
    <>
      <ul className={styles.pendingFiles}>
        {files.map((file, index) => {
          const kind = attachmentKind(file);
          const label = (
            <>
              {kind === 'image' ? (
                <LocalImage file={file} thumbnail />
              ) : (
                <FileText size={18} aria-hidden="true" />
              )}
              <span className={styles.pendingName}>
                <strong title={file.name}>{file.name}</strong>
                <small>
                  {labels[kind]}
                  {kind === 'excel' && ` · ${file.size.toLocaleString('zh-TW')} 位元組`}
                </small>
              </span>
            </>
          );
          return (
            <li key={`${file.name}:${file.lastModified}:${index}`}>
              {kind === 'excel' ? (
                <span className={styles.pendingFile}>{label}</span>
              ) : (
                <button
                  type="button"
                  className={styles.pendingFile}
                  aria-label={`預覽 ${file.name}`}
                  disabled={busy}
                  onClick={(event) => {
                    trigger.current = event.currentTarget;
                    setPreview(file);
                  }}
                >
                  {label}
                </button>
              )}
              <button
                type="button"
                className={styles.square}
                aria-label={`移除 ${file.name}`}
                disabled={busy}
                onClick={() => onRemove(index)}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </li>
          );
        })}
      </ul>
      {openFile && <FilePreview file={openFile} onClose={() => setPreview(undefined)} />}
    </>
  );
}

function LocalImage({ file, thumbnail }: { file: File; thumbnail?: boolean }) {
  const [src, setSrc] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    void readImage(file, request.signal)
      .then((value) => {
        if (!request.signal.aborted) setSrc(value);
      })
      .catch(() => {
        if (!request.signal.aborted) setFailed(true);
      });
    return () => request.abort();
  }, [file]);
  if (failed)
    return thumbnail ? <FileText size={18} aria-hidden="true" /> : <p role="status">無法預覽</p>;
  if (!src)
    return thumbnail ? <FileText size={18} aria-hidden="true" /> : <p role="status">讀取中</p>;
  return (
    <img
      className={thumbnail ? styles.thumbnail : styles.previewImage}
      src={src}
      alt={thumbnail ? '' : file.name}
      onError={() => setFailed(true)}
    />
  );
}

function FilePreview({ file, onClose }: { file: File; onClose: () => void }) {
  const kind = attachmentKind(file);
  return (
    <div
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      <Dialog open title={file.name} className={styles.filePreview} onClose={onClose}>
        {kind === 'image' ? (
          <LocalImage file={file} />
        ) : kind === 'pdf' ? (
          <PdfPreview file={file} />
        ) : (
          (kind === 'csv' || kind === 'json') && <TextPreview file={file} kind={kind} />
        )}
      </Dialog>
    </div>
  );
}

function PdfPreview({ file }: { file: File }) {
  const [src, setSrc] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    let url: string | undefined;
    void isPdf(file, request.signal)
      .then((valid) => {
        if (request.signal.aborted) return;
        if (!valid) {
          setFailed(true);
          return;
        }
        url = URL.createObjectURL(file.slice(0, file.size, 'application/pdf'));
        setSrc(url);
      })
      .catch(() => {
        if (!request.signal.aborted) setFailed(true);
      });
    return () => {
      request.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [file]);
  if (failed) return <p role="status">無法預覽</p>;
  if (!src) return <p role="status">讀取中</p>;
  return <iframe className={styles.pdfPreview} title={`PDF 預覽 · ${file.name}`} src={src} />;
}

function TextPreview({ file, kind }: { file: File; kind: 'csv' | 'json' }) {
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof readTextPreview>> | null>();
  useEffect(() => {
    const request = new AbortController();
    void readTextPreview(file, kind, request.signal)
      .then((value) => {
        if (!request.signal.aborted) setPreview(value);
      })
      .catch(() => {
        if (!request.signal.aborted) setPreview(null);
      });
    return () => request.abort();
  }, [file, kind]);
  if (preview === null) return <p role="status">無法預覽</p>;
  if (!preview) return <p role="status">讀取中</p>;
  if (preview.kind === 'json') return <pre className={styles.textPreview}>{preview.text}</pre>;
  const [header, ...rows] = preview.rows;
  return (
    <div className={styles.csvPreview}>
      <table aria-label="CSV 預覽">
        <thead>
          <tr>
            {header?.map((cell, index) => (
              <th key={index} scope="col">
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index}>
              {row.map((cell, column) => (
                <td key={column}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
