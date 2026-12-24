/** 助手的一次性動畫。狀態由畫面先提交，動畫只調整外觀。 */
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { isMotionEnabled } from '../../app/use-motion';
import styles from './AssistantMotion.module.css';

type Motion =
  | 'open'
  | 'chat'
  | 'input'
  | 'close'
  | 'close-content'
  | 'message'
  | 'draft'
  | 'file'
  | 'check'
  | 'result-check'
  | 'result-link'
  | 'reset-out'
  | 'reset-in'
  | 'hover'
  | 'shade'
  | 'press'
  | 'opened'
  | 'dot';

const reveal = (transform: string): Keyframe[] => [
  { opacity: 0, transform },
  { opacity: 1, transform: 'none' },
];
const check: Keyframe[] = [{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }];
const frames: Record<Motion, Keyframe[]> = {
  open: reveal('translateX(22px)'),
  chat: reveal('translateX(5px)'),
  input: reveal('translateX(5px)'),
  close: reveal('translateX(22px)').reverse(),
  'close-content': [{ opacity: 1 }, { opacity: 0 }],
  message: reveal('translateX(4px)'),
  draft: reveal('translateY(6px)'),
  file: reveal('translateY(4px)'),
  check,
  'result-check': check,
  'result-link': reveal('translateY(3px)'),
  'reset-out': [{ opacity: 1 }, { opacity: 0 }],
  'reset-in': reveal('translateY(4px)'),
  hover: [{ transform: 'none' }, { transform: 'translateY(-1px)' }],
  shade: [{ opacity: 1 }, { opacity: 0 }],
  press: [{ transform: 'none' }, { transform: 'scale(.91)' }],
  opened: [{ transform: 'scale(.91)' }, { transform: 'none' }],
  dot: [{ opacity: 0 }, { opacity: 1 }],
};

/** 只留項目識別值。桌機入口卸載時，對話仍在同一個工作階段。 */
export function createAssistantMotionHistory() {
  return { seen: new Set<string>(), seenFiles: new WeakSet<File>() };
}

function animationRegistry({ seen, seenFiles }: ReturnType<typeof createAssistantMotionHistory>) {
  const running = new Set<() => void>();
  function play(node: Element, motion: Motion, cleanup?: () => void) {
    if (!isMotionEnabled() || typeof node.animate !== 'function') {
      cleanup?.();
      return;
    }
    const tokens = getComputedStyle(document.documentElement);
    const token = `--motion-assistant-${motion === 'shade' ? 'hover' : motion}`;
    const effect = node.animate(frames[motion], {
      duration: Number.parseFloat(tokens.getPropertyValue(token)) || 0,
      delay: Number.parseFloat(tokens.getPropertyValue(`${token}-delay`)) || 0,
      easing: tokens.getPropertyValue('--motion-ease').trim() || 'ease',
      fill: motion === 'close-content' ? 'forwards' : 'backwards',
    });
    function finish() {
      if (!running.has(stop)) return;
      running.delete(stop);
      cleanup?.();
    }
    function stop() {
      effect.cancel();
      finish();
    }
    running.add(stop);
    void effect.finished.then(finish, finish);
    return stop;
  }

  return {
    play,
    once(node: Element, motion: Motion, id: string | File, animate = true, cleanup?: () => void) {
      if (typeof id === 'string') {
        if (seen.has(id)) {
          cleanup?.();
          return;
        }
        seen.add(id);
      } else {
        if (seenFiles.has(id)) return;
        seenFiles.add(id);
      }
      if (animate) return play(node, motion, cleanup);
    },
    stopAll() {
      for (const stop of running) stop();
    },
  };
}

/** 助手入口共用同一組滑過、按住與開啟效果。 */
export function useAssistantLauncher(
  registry: Registry,
  expanded: boolean,
  button: RefObject<HTMLButtonElement | null>,
) {
  const pointer = useRef<(() => void)[]>([]);

  function stopPointer() {
    for (const stop of pointer.current.splice(0)) stop();
  }
  function start(node: Element | null, motion: 'hover' | 'shade' | 'press') {
    if (!node || expanded || node.closest('[aria-disabled="true"]')) return;
    const stop = registry.once(node, motion, motion);
    if (stop) pointer.current.push(stop);
  }
  useLayoutEffect(() => {
    const glyph = button.current?.querySelector('[data-assistant-glyph]');
    const dot = button.current?.querySelector('[data-assistant-dot]');
    if (!expanded || !glyph || !dot) return;
    for (const stop of pointer.current.splice(0)) stop();
    const stopGlyph = registry.once(glyph, 'opened', 'launcher-opened');
    const stopDot = registry.once(dot, 'dot', 'launcher-dot');
    return () => {
      stopGlyph?.();
      stopDot?.();
    };
  }, [expanded, registry, button]);
  return {
    onPointerEnter: () => {
      start(button.current?.querySelector('[data-assistant-glyph]') ?? null, 'hover');
      start(button.current?.querySelector('[data-assistant-shade]') ?? null, 'shade');
    },
    onPointerLeave: stopPointer,
    onPointerDown: () => {
      stopPointer();
      start(button.current?.querySelector('[data-assistant-glyph]') ?? null, 'press');
    },
    onPointerUp: stopPointer,
    onPointerCancel: stopPointer,
    onKeyDown: ({ key, repeat }: { key: string; repeat: boolean }) => {
      if (!repeat && (key === ' ' || key === 'Enter')) {
        stopPointer();
        start(button.current?.querySelector('[data-assistant-glyph]') ?? null, 'press');
      }
    },
    onKeyUp: stopPointer,
    onBlur: stopPointer,
  };
}

type Registry = ReturnType<typeof animationRegistry>;
export const AssistantMotionContext = createContext<{
  registry: Registry;
  visible: boolean;
} | null>(null);

export function useAssistantMotion(history: ReturnType<typeof createAssistantMotionHistory>) {
  const [registry] = useState(() => animationRegistry(history));
  useLayoutEffect(() => {
    const observer = new MutationObserver(() => {
      if (!isMotionEnabled()) registry.stopAll();
    });
    observer.observe(document.documentElement, { attributeFilter: ['data-motion'] });
    return () => {
      observer.disconnect();
      registry.stopAll();
    };
  }, [registry]);
  return registry;
}

/** 用項目的識別值記錄首次出現，返回對話時即使重掛元件也不會重播。 */
export function useAssistantEntrance<T extends Element>(
  motion: Motion,
  id: string | File,
  animate = true,
) {
  const context = useContext(AssistantMotionContext);
  const registry = context?.registry;
  const visible = context?.visible;
  return useCallback(
    (node: T | null) => {
      if (node && visible) return registry?.once(node, motion, id, animate);
    },
    [registry, visible, motion, id, animate],
  );
}

/** 複製當前畫面供退場使用，移除原先的操作、焦點與朗讀入口。 */
export function assistantSnapshot(source: HTMLElement | null) {
  if (!source || source.hidden || !isMotionEnabled() || typeof source.animate !== 'function')
    return;
  const copy = source.cloneNode(true) as HTMLElement;
  const { left, top, width, height } = source.getBoundingClientRect();
  if (styles.snapshot) copy.classList.add(styles.snapshot);
  Object.assign(copy.style, {
    left: `${left}px`,
    top: `${top}px`,
    width: `${width}px`,
    height: `${height}px`,
  });
  copy.setAttribute('inert', '');
  copy.setAttribute('aria-hidden', 'true');
  for (const node of [copy, ...copy.querySelectorAll('*')]) {
    for (const attr of [
      'id',
      'role',
      'aria-live',
      'tabindex',
      'href',
      'contenteditable',
      'autofocus',
    ])
      node.removeAttribute(attr);
  }
  for (const node of copy.querySelectorAll('dialog, iframe, input[type="file"]')) node.remove();
  for (const node of copy.querySelectorAll('button, input, textarea, select')) {
    node.setAttribute('disabled', '');
    node.removeAttribute('name');
  }
  const scrollTop = source.scrollTop;
  const childScrolls = [...source.querySelectorAll('[data-assistant-part]')].map(
    (part) => part.scrollTop,
  );
  return {
    node: copy,
    mount() {
      document.body.append(copy);
      copy.scrollTop = scrollTop;
      copy.querySelectorAll('[data-assistant-part]').forEach((part, index) => {
        part.scrollTop = childScrolls[index] ?? 0;
      });
    },
  };
}
