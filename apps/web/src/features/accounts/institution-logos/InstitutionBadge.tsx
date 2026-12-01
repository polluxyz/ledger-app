// 機構徽章只負責呈現，載入失敗時顯示首字。
import { matchInstitutionBrand, type AccountType } from '@ledger/shared';
import { useState } from 'react';
import { institutionLogoAssets } from './institution-logo-assets';
import styles from './InstitutionBadge.module.css';
export function InstitutionBadge({
  institution,
  type,
}: {
  institution: string;
  type: AccountType;
}) {
  const code = matchInstitutionBrand(institution, type);
  const url = code ? institutionLogoAssets[code] : undefined;
  const [failedUrl, setFailedUrl] = useState<string>();
  return (
    <span className={styles.badge} aria-hidden="true">
      {url && failedUrl !== url ? (
        <img src={url} alt="" onError={() => setFailedUrl(url)} />
      ) : (
        Array.from(institution.trim())[0]?.toUpperCase()
      )}
    </span>
  );
}
