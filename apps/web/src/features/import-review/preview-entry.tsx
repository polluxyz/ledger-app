/** 只由獨立的桌機測試伺服器載入。這裡不使用正式登入狀態。 */
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../../styles/global.css';
import { ImportReviewApp } from './ImportReviewApp';
import { createIsolatedReviewService } from './isolated-review-service';
import styles from './ImportReview.module.css';

export function PreviewEntry() {
  const [identity, setIdentity] = useState('甲');
  return (
    <>
      <div className={styles.topbar}>
        <label className={styles.actions}>
          測試身分
          <select value={identity} onChange={(event) => setIdentity(event.target.value)}>
            <option value="">未登入</option>
            <option value="甲">虛構使用者甲</option>
            <option value="乙">虛構使用者乙</option>
          </select>
        </label>
        <button type="button" disabled={!identity} onClick={() => setIdentity('')}>
          登出測試身分
        </button>
      </div>
      <ImportReviewApp identity={identity || null} createService={createIsolatedReviewService} />
    </>
  );
}

const root = document.getElementById('import-review-test');
if (import.meta.env.DEV && root) {
  const app = createRoot(root);
  app.render(<PreviewEntry />);
  import.meta.hot?.dispose(() => app.unmount());
}
