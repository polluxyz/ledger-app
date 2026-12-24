/** 勾號的筆畫正規化成 1，讓兩種完成狀態共用動畫。 */
import { useAssistantEntrance } from './assistant-motion';
import styles from './AssistantMotion.module.css';

export function AssistantCheck({
  id,
  full = false,
  animate = true,
}: {
  id: string;
  full?: boolean;
  animate?: boolean;
}) {
  const reveal = useAssistantEntrance<SVGPathElement>(full ? 'result-check' : 'check', id, animate);
  return (
    <svg
      className={styles.check}
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path ref={reveal} d="m5 12 4 4L19 6" pathLength="1" />
    </svg>
  );
}
