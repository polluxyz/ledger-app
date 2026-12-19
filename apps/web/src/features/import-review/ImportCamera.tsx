/** 只在使用者點擊後取用相機。照片在採用前留在本機預覽。 */
import { useLayoutEffect, useRef, useState } from 'react';
import { Camera } from 'lucide-react';
import styles from './ImportReview.module.css';

type CameraState =
  | { kind: 'idle' | 'opening' | 'failed' }
  | { kind: 'live'; stream: MediaStream }
  | { kind: 'photo'; preview: string };

function stopStream(stream: MediaStream | undefined): void {
  stream?.getTracks().forEach((track) => track.stop());
}

export function ImportCamera({ onPhoto }: { onPhoto: (file: File) => void }) {
  const [state, setState] = useState<CameraState>({ kind: 'idle' });
  const [frameReady, setFrameReady] = useState(false);
  const request = useRef<{ stream?: MediaStream } | null>(null);
  const video = useRef<HTMLVideoElement>(null);

  useLayoutEffect(() => {
    return () => {
      stopStream(request.current?.stream);
      request.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    const element = video.current;
    if (state.kind !== 'live' || !element) return;
    element.srcObject = state.stream;
    return () => {
      element.srcObject = null;
    };
  }, [state]);

  function releaseCamera(): void {
    stopStream(request.current?.stream);
    request.current = null;
    setFrameReady(false);
  }

  function cancel(): void {
    releaseCamera();
    setState({ kind: 'idle' });
  }

  async function open(): Promise<void> {
    if (request.current) return;
    const attempt: { stream?: MediaStream } = {};
    request.current = attempt;
    setState({ kind: 'opening' });
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
      if (request.current !== attempt) {
        stopStream(stream);
        return;
      }
      attempt.stream = stream;
      setState({ kind: 'live', stream });
    } catch {
      if (request.current === attempt) {
        releaseCamera();
        setState({ kind: 'failed' });
      }
    }
  }

  function capture(): void {
    const element = video.current;
    if (!element?.videoWidth || !element.videoHeight) return;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = element.videoWidth;
      canvas.height = element.videoHeight;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('無法取得相機畫面。');
      context.drawImage(element, 0, 0, canvas.width, canvas.height);
      // 正式頁面的內容安全政策允許 data: 圖片。JPEG 可直接交給匯入服務。
      const preview = canvas.toDataURL('image/jpeg', 0.9);
      if (!preview.startsWith('data:image/jpeg;base64,')) throw new Error('無法產生照片。');
      setState({ kind: 'photo', preview });
    } catch {
      setState({ kind: 'failed' });
    } finally {
      releaseCamera();
    }
  }

  function addPhoto(preview: string): void {
    const bytes = Uint8Array.from(atob(preview.slice(preview.indexOf(',') + 1)), (char) =>
      char.charCodeAt(0),
    );
    const timestamp = new Date().toISOString().replaceAll(':', '-');
    onPhoto(new File([bytes], `拍攝照片-${timestamp}.jpg`, { type: 'image/jpeg' }));
    setState({ kind: 'idle' });
  }

  return (
    <div className={styles.camera}>
      {state.kind === 'opening' && <p role="status">等待相機授權。</p>}
      {state.kind === 'failed' && <p role="alert">無法使用相機。可改用選擇附件或貼上圖片。</p>}
      {state.kind === 'live' && (
        <video
          ref={video}
          aria-label="相機即時畫面"
          autoPlay
          muted
          playsInline
          onLoadedData={() => setFrameReady(true)}
          onError={() => {
            releaseCamera();
            setState({ kind: 'failed' });
          }}
        />
      )}
      {state.kind === 'photo' && <img src={state.preview} alt="拍攝照片預覽" />}
      <div className={styles.actions}>
        {(state.kind === 'idle' || state.kind === 'failed') && (
          <button type="button" onClick={() => void open()}>
            <Camera size={16} aria-hidden="true" /> 開啟相機
          </button>
        )}
        {state.kind === 'live' && (
          <button type="button" disabled={!frameReady} onClick={capture}>
            拍照
          </button>
        )}
        {state.kind === 'photo' && (
          <button type="button" onClick={() => addPhoto(state.preview)}>
            使用照片
          </button>
        )}
        {(state.kind === 'opening' || state.kind === 'live' || state.kind === 'photo') && (
          <button type="button" onClick={cancel}>
            取消拍照
          </button>
        )}
      </div>
    </div>
  );
}
