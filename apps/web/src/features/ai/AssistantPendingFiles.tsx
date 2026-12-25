/** 待送附件的縮圖、檔名和本機預覽。移除檔案時會卸載對應的預覽。 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { FileText, X } from 'lucide-react';
import { Dialog } from '../../components/Dialog';
import { attachmentKind, isPdf, readImage, readTextPreview } from './assistant-file-preview';
import styles from './AssistantPanel.module.css';
import { useAssistantEntrance } from './assistant-motion';

function PendingFileCard({ file, children }: { file: File; children: ReactNode }) {
  const reveal = useAssistantEntrance<HTMLLIElement>('file', file);
  return <li ref={reveal}>{children}</li>;
}

const labels = { image: '圖片', pdf: 'PDF', csv: 'CSV', json: 'JSON', excel: 'Excel' };
type Images = ReadonlyMap<File, string | null>;

/** 縮圖和預覽共用結果，每次只讀取和解碼 1 張。 */
function imageQueue(notify: (images: Images) => void) {
  const images = new Map<File, string | null>();
  let wanted = new Set<File>();
  let job: { file: File; request: AbortController } | undefined;
  async function next() {
    if (job) return;
    const file = [...wanted].find((item) => !images.has(item));
    if (!file) return;
    const request = new AbortController();
    job = { file, request };
    try {
      const src = await readImage(file, request.signal);
      if (!request.signal.aborted) images.set(file, src);
    } catch {
      if (!request.signal.aborted) images.set(file, null);
    } finally {
      job = undefined;
      if (!request.signal.aborted) notify(new Map(images));
      void next();
    }
  }
  return {
    update(files: File[]) {
      wanted = new Set(files.filter((file) => attachmentKind(file) === 'image'));
      if (job && !wanted.has(job.file)) job.request.abort();
      let removed = false;
      for (const file of images.keys()) {
        if (!wanted.has(file)) removed = images.delete(file);
      }
      if (removed) queueMicrotask(() => notify(new Map(images)));
      queueMicrotask(() => void next());
    },
    clear() {
      wanted.clear();
      images.clear();
      job?.request.abort();
    },
  };
}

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
  const [images, setImages] = useState<Images>(() => new Map());
  const [queue] = useState(() => imageQueue(setImages));
  useEffect(() => () => queue.clear(), [queue]);
  useEffect(() => queue.update(files), [files, queue]);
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
                <LocalImage file={file} src={images.get(file)} thumbnail />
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
            <PendingFileCard file={file} key={`${file.name}:${file.lastModified}:${index}`}>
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
            </PendingFileCard>
          );
        })}
      </ul>
      {openFile && (
        <FilePreview
          file={openFile}
          image={images.get(openFile)}
          onClose={() => setPreview(undefined)}
        />
      )}
    </>
  );
}

function LocalImage({
  file,
  src,
  thumbnail,
}: {
  file: File;
  src: string | null | undefined;
  thumbnail?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  if (failed || src === null)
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

function FilePreview({
  file,
  image,
  onClose,
}: {
  file: File;
  image: string | null | undefined;
  onClose: () => void;
}) {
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
          <LocalImage file={file} src={image} />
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
