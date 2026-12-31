import { expect, type Locator } from '@playwright/test';

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface MeasuredBox extends Rect {
  right: number;
  bottom: number;
}

export interface HomeActivityRowGeometry {
  row: MeasuredBox;
  rowOverflow: number;
  shadow: string;
  icon: MeasuredBox;
  category: MeasuredBox;
  name: { box: MeasuredBox; text: string; clientWidth: number; scrollWidth: number };
  amount: MeasuredBox;
  amountOverflow: number;
  badges: MeasuredBox[];
  actions: MeasuredBox;
  controls: MeasuredBox[];
  details: MeasuredBox | null;
}

/** 以真實 DOM 方框檢查窄版首頁列的可用空間、文字截斷與重疊。 */
export async function measureHomeActivityRow(row: Locator): Promise<HomeActivityRowGeometry> {
  return row.evaluate((element) => {
    function part(name: string): HTMLElement {
      const target = element.querySelector<HTMLElement>(`[data-home-activity-part="${name}"]`);
      if (!target) throw new Error(`首頁交易列缺少 ${name} 元素。`);
      return target;
    }

    function box(target: Element): MeasuredBox {
      const rect = target.getBoundingClientRect();
      return {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        right: rect.right,
        bottom: rect.bottom,
      };
    }

    const name = part('name');
    const amount = part('amount');
    const actions = part('actions');
    const details = element.querySelector<HTMLElement>('[data-home-activity-part="details"]');
    return {
      row: box(element),
      rowOverflow: element.scrollWidth - element.clientWidth,
      shadow: getComputedStyle(element).boxShadow,
      icon: box(part('icon')),
      category: box(part('category')),
      name: {
        box: box(name),
        text: name.textContent?.trim() ?? '',
        clientWidth: name.clientWidth,
        scrollWidth: name.scrollWidth,
      },
      amount: box(amount),
      amountOverflow: amount.scrollWidth - amount.clientWidth,
      badges: Array.from(
        element.querySelectorAll<HTMLElement>('[data-home-activity-part="badge"]'),
      ).map(box),
      actions: box(actions),
      controls: Array.from(actions.querySelectorAll('button')).map(box),
      details: details ? box(details) : null,
    };
  });
}

export function expectActivityRowGeometry(geometry: HomeActivityRowGeometry, card: Rect): void {
  const boxes = [
    { name: '整列', box: geometry.row },
    { name: '圖示', box: geometry.icon },
    { name: '分類', box: geometry.category },
    { name: '名稱', box: geometry.name.box },
    ...geometry.badges.map((box, index) => ({ name: `徽章 ${index + 1}`, box })),
    { name: '金額', box: geometry.amount },
    ...geometry.controls.map((box, index) => ({ name: `操作 ${index + 1}`, box })),
    ...(geometry.details ? [{ name: '展開細項', box: geometry.details }] : []),
  ];
  const cardRight = card.x + card.width;
  const cardBottom = card.y + card.height;
  expect(geometry.rowOverflow, '交易列不得水平溢出').toBeLessThanOrEqual(1);
  expect(geometry.amountOverflow, '金額不得截斷').toBeLessThanOrEqual(1);
  for (const item of boxes) {
    expect(item.box.width, `${item.name} 寬度`).toBeGreaterThan(0);
    expect(item.box.x, `${item.name} 超出卡片左側`).toBeGreaterThanOrEqual(card.x - 1);
    expect(item.box.right, `${item.name} 超出卡片右側`).toBeLessThanOrEqual(cardRight + 1);
    expect(item.box.y, `${item.name} 超出卡片上方`).toBeGreaterThanOrEqual(card.y - 1);
    expect(item.box.bottom, `${item.name} 超出卡片下方`).toBeLessThanOrEqual(cardBottom + 1);
  }
  expect(geometry.controls.length).toBeGreaterThan(0);
  expect(geometry.actions.width).toBeGreaterThan(0);
  const amountActionsOverlap =
    geometry.amount.x < geometry.actions.right - 0.5 &&
    geometry.amount.right > geometry.actions.x + 0.5 &&
    geometry.amount.y < geometry.actions.bottom - 0.5 &&
    geometry.amount.bottom > geometry.actions.y + 0.5;
  expect(amountActionsOverlap, '金額與操作不得重疊').toBe(false);
  const amountCenterY = geometry.amount.y + geometry.amount.height / 2;
  const actionsCenterY = geometry.actions.y + geometry.actions.height / 2;
  expect(Math.abs(amountCenterY - actionsCenterY), '金額與操作要排在同一行').toBeLessThanOrEqual(1);
  if (geometry.details) {
    expect(geometry.details.y).toBeGreaterThanOrEqual(geometry.actions.bottom - 1);
  }

  for (let firstIndex = 1; firstIndex < boxes.length; firstIndex += 1) {
    const first = boxes[firstIndex]!;
    for (let secondIndex = firstIndex + 1; secondIndex < boxes.length; secondIndex += 1) {
      const second = boxes[secondIndex]!;
      const overlaps =
        first.box.x < second.box.right - 0.5 &&
        first.box.right > second.box.x + 0.5 &&
        first.box.y < second.box.bottom - 0.5 &&
        first.box.bottom > second.box.y + 0.5;
      expect(overlaps, `${first.name} 與 ${second.name} 不得重疊`).toBe(false);
    }
  }
}

/** 手機將名稱移到分類上方，並保留 44px 的操作區。 */
export function expectTouchActivityRowGeometry(geometry: HomeActivityRowGeometry): void {
  expect(geometry.name.box.bottom).toBeLessThanOrEqual(geometry.category.y);
  for (const control of geometry.controls) {
    expect(control.width).toBeGreaterThanOrEqual(44);
    expect(control.height).toBeGreaterThanOrEqual(44);
  }
}
