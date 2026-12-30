/** 面板開啟與請求遭拒時重查，匯入工作區自行處理身分切換。 */
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type { LedgerSummary } from '@ledger/shared';
import { useImportReviewSession } from '../import-review/import-review-context';
import { isSupportedImportFile } from '../import-review/production-review-service';
import type { ImportReviewService } from '../import-review/review-service';
import { useImportCapability } from '../import-review/use-import-capability';

export function useAssistantImport(ledger: LedgerSummary, active: boolean, enabled = true) {
  const review = useImportReviewSession();
  const session = enabled ? review : undefined;
  const workspace = session?.panel;
  const capability = useImportCapability(
    enabled && active ? ledger : undefined,
    workspace?.rejections,
    workspace?.getAccessGeneration,
  );
  const { status, observed, generation, retry } = capability;
  const desktop = enabled && capability.desktop;
  const canOperate =
    desktop &&
    Boolean(workspace) &&
    status === 'open' &&
    !session?.accessLost &&
    !session?.importClosed;
  const [problem, setProblem] = useState<{
    session: ImportReviewService | undefined;
    message: string;
  }>();
  const [attempted, setAttempted] = useState(false);
  const [resumeLedger, setResumeLedger] = useState<string | null>(null);
  const loaded = useRef<{ service: ImportReviewService | undefined; key: string } | null>(null);
  const applyCapability = workspace?.applyCapability;
  useLayoutEffect(() => {
    if (active && observed && generation !== undefined) applyCapability?.(observed, generation);
  }, [active, observed, generation, applyCapability]);
  const loadResumable = useEffectEvent(() => workspace?.loadResumable());
  const ownerService = session?.service;
  const resumeKey = workspace?.inventoryKey ?? '';
  useEffect(() => {
    if (!active || session?.accessLost || (status && status !== 'open')) {
      loaded.current = null;
    } else if (
      canOperate &&
      (loaded.current?.key !== resumeKey || loaded.current.service !== ownerService)
    ) {
      // 遭拒時會重探開關。探測期間保留已讀清單，避免再次讀取剛更新的批次。
      loaded.current = { service: ownerService, key: resumeKey };
      loadResumable();
    }
  }, [active, canOperate, ownerService, resumeKey, session?.accessLost, status]);

  const message =
    status === 'not-open' || (!status && session?.importClosed)
      ? '匯入尚未開放'
      : status === 'login-required'
        ? '請登入後再匯入。'
        : status === 'ledger-unavailable'
          ? '目前無法在這本帳本匯入。'
          : status === 'unreachable'
            ? '無法確認能否匯入，請重試。'
            : !status && attempted
              ? '正在確認能否匯入，請稍後再拖入'
              : problem && problem.session === session?.service
                ? problem.message
                : '';

  function add(added: File[], disabled: boolean, beforeAdd: () => void) {
    if (!added.length) return;
    if (!canOperate || !workspace || disabled || session?.active.current) {
      if (!status && !disabled) setAttempted(true);
      return;
    }
    const accepted: File[] = [];
    const rejected: File[] = [];
    for (const file of added) (isSupportedImportFile(file) ? accepted : rejected).push(file);
    if (accepted.length) {
      beforeAdd();
      workspace.setFiles((previous) => [...new Set([...previous, ...accepted])]);
    }
    setAttempted(false);
    setProblem(
      rejected.length === 0
        ? undefined
        : {
            session: session?.service,
            message: `不支援此檔案格式。已略過 ${rejected.map(({ name }) => name).join('、')}。請選擇 PDF、圖片、CSV、Excel 或 JSON。`,
          },
    );
  }

  const resumeOpen = resumeLedger === ledger.id && canOperate;
  return {
    session,
    workspace,
    files: workspace?.files ?? [],
    desktop,
    canOperate,
    message: active && desktop ? message : '',
    label:
      status === 'not-open' || (!status && session?.importClosed) ? '匯入尚未開放' : '加入附件',
    retry: status === 'unreachable' || session?.accessLost ? retry : undefined,
    resumeOpen,
    toggleResume: () => setResumeLedger(resumeOpen ? null : ledger.id),
    closeResume: () => {
      setResumeLedger(null);
      setAttempted(false);
    },
    resetConversation: () => {
      workspace?.resetConversation();
      setResumeLedger(null);
      setAttempted(false);
      setProblem(undefined);
    },
    add,
  };
}
