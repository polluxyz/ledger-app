import { Icon } from '../../components/Icon';
import styles from './AssistantMotion.module.css';

/**
 * 助手按鈕開啟或助手思考時，十字與小圓的其他形狀。放在助手圖示的 `<Icon>` 裡使用。
 *
 * 兩邊在同一瞬間換形狀，由小點逐格長成星芒再縮回，看起來像星星在閃。形狀預設隱藏，
 * 由 `AssistantMotion.module.css` 依格切換。設定關閉動畫時只剩原本的十字與小圓。
 */
export function AssistantTwinkle() {
  return (
    <>
      <g className={styles.twinkle} transform="translate(20 4)">
        <circle data-twinkle="dot" r="1.1" fill="currentColor" stroke="none" />
        <path
          data-twinkle="mid"
          d="M0-3.3C.5-.9.9-.5 3.3 0 .9.5.5.9 0 3.3-.5.9-.9.5-3.3 0-.9-.5-.5-.9 0-3.3z"
          fill="currentColor"
          stroke="none"
        />
        <path
          data-twinkle="full"
          d="M0-3.3v6.6M-3.3 0h6.6M-1.9-1.9l3.8 3.8M1.9-1.9l-3.8 3.8"
          strokeWidth={1.2}
        />
      </g>
      <g className={styles.twinkle} transform="translate(4 20)">
        <circle data-twinkle="dot" r="1.1" fill="currentColor" stroke="none" />
        <path
          data-twinkle="mid"
          d="M0-2.4v4.8M-2.1-1.2l4.2 2.4M2.1-1.2l-4.2 2.4"
          strokeWidth={1.3}
        />
        <path
          data-twinkle="full"
          d="M0-3.9C.6-1.1 1.1-.6 3.9 0 1.1.6.6 1.1 0 3.9-.6 1.1-1.1.6-3.9 0-1.1-.6-.6-1.1 0-3.9z"
          fill="currentColor"
          stroke="none"
        />
      </g>
    </>
  );
}

interface AssistantThinkingIconProps {
  /** 像素。 */
  size: number;
  className?: string;
}

/** 助手處理中或辨識中使用的閃爍頭像。與上方列按鈕共用同一組閃爍影格。 */
export function AssistantThinkingIcon({ size, className }: AssistantThinkingIconProps) {
  return (
    <Icon
      name="assistant"
      size={size}
      className={className ? `${className} ${styles.thinking}` : styles.thinking}
    >
      <AssistantTwinkle />
    </Icon>
  );
}
