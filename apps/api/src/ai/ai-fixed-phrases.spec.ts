import { matchFixedPhrase } from './ai-fixed-phrases';

/** 固定說法只比對整句（決策 559），避免把問句當成指令。 */
describe('matchFixedPhrase', () => {
  it.each([
    ['全部入帳', 'CONFIRM'],
    ['全部確認', 'CONFIRM'],
    ['全部確認入帳', 'CONFIRM'],
    ['確認入帳', 'CONFIRM'],
    ['全部都入帳', 'CONFIRM'],
    [' 全部 入帳！ ', 'CONFIRM'],
    ['全部入帳。。。', 'CONFIRM'],
    ['全部确认', null],
    ['撤銷', 'UNDO'],
    ['復原', 'UNDO'],
    ['撤銷匯入', 'UNDO'],
    ['撤銷上次匯入~', 'UNDO'],
    ['刪除', 'DELETE'],
    ['全部刪除', 'DELETE'],
    ['全部入帳要怎麼做', null],
    ['全部入帳嗎', null],
    ['不要全部入帳', null],
    ['怎麼撤銷上次匯入', null],
    ['刪除昨天的早餐', null],
    ['午餐 120', null],
    ['！！！', null],
  ])('%s → %s', (text, expected) => {
    expect(matchFixedPhrase(text)).toBe(expected);
  });
});
