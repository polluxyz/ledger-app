import { useEffect, useState } from 'react';

/** 新增成功後顯示短暫提示，開始輸入下一筆時立即清除。 */
export function useEntrySaved() {
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!saved) return;
    const timeout = window.setTimeout(() => setSaved(false), 2600);
    return () => window.clearTimeout(timeout);
  }, [saved]);
  return { saved, setSaved };
}
