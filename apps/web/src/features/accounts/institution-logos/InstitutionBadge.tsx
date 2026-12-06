// 機構徽章只負責呈現，載入失敗時顯示首字。
import type { InstitutionId } from '@ledger/shared';
import { useState } from 'react';
import { institutionLogoAssets } from './institution-logo-assets';
import styles from './InstitutionBadge.module.css';
export function InstitutionBadge({
  institutionId,
  institutionName,
}: {
  institutionId: InstitutionId;
  institutionName: string;
}) {
  const asset = institutionLogoAssets[institutionId];
  const [failedUrl, setFailedUrl] = useState<string>();
  const visible = asset && failedUrl !== asset.url;
  return (
    <span
      className={
        visible ? `${styles.badge} ${asset.tile ? styles.tile : styles.transparent}` : styles.badge
      }
      aria-hidden="true"
    >
      {visible ? (
        <img src={asset.url} alt="" onError={() => setFailedUrl(asset.url)} />
      ) : (
        Array.from(institutionName.trim())[0]?.toUpperCase()
      )}
    </span>
  );
}
