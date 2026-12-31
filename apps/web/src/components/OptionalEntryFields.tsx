import { useState, type ReactNode } from 'react';
import { useMobileViewport } from '../app/use-mobile-viewport';

/** 手機收合選填欄位，保留欄位內容與使用者選擇的展開狀態。 */
export function OptionalEntryFields({
  className,
  initiallyExpanded,
  children,
}: {
  className?: string;
  initiallyExpanded: boolean;
  children: ReactNode;
}) {
  const mobile = useMobileViewport();
  const [expanded, setExpanded] = useState(initiallyExpanded);
  return (
    <details className={className} open={!mobile || expanded}>
      {mobile && (
        <summary
          onClick={(event) => {
            event.preventDefault();
            setExpanded((current) => !current);
          }}
        >
          名稱與備註（選填）
        </summary>
      )}
      <div>{children}</div>
    </details>
  );
}
