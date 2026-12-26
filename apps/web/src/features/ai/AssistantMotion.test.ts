import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

function attachStyles(relative: string) {
  const style = document.createElement('style');
  style.textContent = readFileSync(resolve(import.meta.dirname, relative), 'utf8').replace(
    /:global\(([^)]+)\)/g,
    '$1',
  );
  style.dataset.testMotion = '';
  document.head.append(style);
  return style;
}

/** 用 CSSOM 驗證規則套用後的過渡設定。實際動畫影格由瀏覽器驗證。 */
describe('AP-21 助手 CSS 過渡', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('data-motion');
    document.querySelectorAll('[data-test-motion]').forEach((node) => node.remove());
  });

  it('右側欄維持寬度過渡，並按助手開合或一般表單取時間', () => {
    attachStyles('../../app/RightPanel.module.css');
    const column = document.createElement('div');
    column.className = 'column';
    column.dataset.testMotion = '';
    document.body.append(column);
    const widthDuration = () => {
      const style = getComputedStyle(column);
      const token = /^width var\((--[\w-]+)\)/.exec(style.transition)?.[1];
      const alias = token && style.getPropertyValue(token).trim();
      return alias || (token && `var(${token})`);
    };
    expect(widthDuration()).toBe('var(--motion-panel)');
    column.dataset.assistantMotion = '';
    column.dataset.open = '';
    expect(getComputedStyle(column).transition).toBe('none');
    column.dataset.assistantWidth = 'opening';
    expect(widthDuration()).toBe('var(--motion-assistant-open)');
    delete column.dataset.open;
    delete column.dataset.assistantWidth;
    expect(getComputedStyle(column).transition).toBe('none');
    column.dataset.assistantWidth = 'closing';
    expect(widthDuration()).toBe('var(--motion-assistant-close)');
  });

  it('進度條正在過渡時可停用過渡規則', () => {
    attachStyles('./AssistantMotion.module.css');
    const meter = document.createElement('div');
    const progress = document.createElement('span');
    meter.className = 'meter';
    meter.dataset.testMotion = '';
    meter.append(progress);
    document.body.append(meter);
    expect(getComputedStyle(progress).transition).toContain('--motion-assistant-progress');
    document.documentElement.dataset.motion = 'off';
    expect(getComputedStyle(progress).transition).toBe('none');
  });

  it('只有面板開著時才逐格閃爍，設定關閉時停用', () => {
    attachStyles('./AssistantMotion.module.css');
    const launcher = document.createElement('button');
    const glyph = document.createElement('span');
    launcher.className = 'launcher';
    launcher.dataset.testMotion = '';
    glyph.className = 'glyph';
    const sparks = ['base', 'mid', 'full', 'dot'].map((part) => {
      const node = document.createElement('span');
      node.dataset[part === 'base' ? 'spark' : 'twinkle'] = part;
      glyph.append(node);
      return node;
    });
    launcher.append(glyph);
    document.body.append(launcher);
    const animations = () => sparks.map((node) => getComputedStyle(node).animation);
    launcher.setAttribute('aria-expanded', 'false');
    for (const value of animations()) expect(value).not.toContain('twinkle');
    launcher.setAttribute('aria-expanded', 'true');
    for (const [index, part] of ['base', 'mid', 'full', 'dot'].entries())
      expect(animations()[index]).toMatch(new RegExp(`twinkle-${part}.*step-end.*infinite`));
    document.documentElement.dataset.motion = 'off';
    for (const value of animations()) expect(value).not.toContain('twinkle');
  });

  it('思考中的頭像逐格閃爍，設定關閉與 snapshot 複本內停用', () => {
    attachStyles('./AssistantMotion.module.css');
    const panel = document.createElement('div');
    const avatar = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    avatar.classList.add('thinking');
    panel.dataset.testMotion = '';
    const sparks = ['base', 'mid', 'full', 'dot'].map((part) => {
      const node = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      node.dataset[part === 'base' ? 'spark' : 'twinkle'] = part;
      avatar.append(node);
      return node;
    });
    panel.append(avatar);
    document.body.append(panel);
    const animations = () => sparks.map((node) => getComputedStyle(node).animation);
    for (const [index, part] of ['base', 'mid', 'full', 'dot'].entries())
      expect(animations()[index]).toMatch(new RegExp(`twinkle-${part}.*step-end.*infinite`));
    expect(getComputedStyle(avatar).animation).toBe('');
    panel.classList.add('snapshot');
    for (const value of animations()) expect(value).not.toContain('twinkle');
    panel.classList.remove('snapshot');
    for (const [index, part] of ['base', 'mid', 'full', 'dot'].entries())
      expect(animations()[index]).toMatch(new RegExp(`twinkle-${part}.*step-end.*infinite`));
    document.documentElement.dataset.motion = 'off';
    for (const value of animations()) expect(value).not.toContain('twinkle');
  });

  it('設定關閉時停用外欄的寬度過渡與表單裡層的位移過渡', () => {
    attachStyles('../../app/RightPanel.module.css');
    const column = document.createElement('div');
    const inner = document.createElement('div');
    column.className = 'column';
    column.dataset.testMotion = '';
    inner.className = 'inner';
    column.append(inner);
    document.body.append(column);
    expect(getComputedStyle(column).transition).toContain('width');
    expect(getComputedStyle(inner).transition).toContain('transform');
    document.documentElement.dataset.motion = 'off';
    expect(getComputedStyle(column).transition).toBe('none');
    expect(getComputedStyle(inner).transition).toBe('none');
  });

  it('滑過已開啟的助手按鈕時，圖示留在動畫的終點', () => {
    const style = attachStyles('./AssistantMotion.module.css');
    // 用屬性模擬 jsdom 沒有實際指標時的滑過選擇器。
    style.textContent = style.textContent.replaceAll(':hover', '[data-test-hover]');
    const launcher = document.createElement('button');
    const glyph = document.createElement('span');
    launcher.className = 'launcher';
    launcher.dataset.testMotion = '';
    launcher.dataset.testHover = '';
    glyph.className = 'glyph';
    launcher.append(glyph);
    document.body.append(launcher);
    for (const expanded of ['false', 'true']) {
      launcher.setAttribute('aria-expanded', expanded);
      expect(getComputedStyle(glyph).transform).toBe('translateY(-1px)');
    }
  });
});
