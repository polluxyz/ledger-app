import type { AccountType } from '@ledger/shared';
import type { IconName } from '../../components/icon-paths';

/** 帳戶頁與表單共用的種類名稱與圖示。 */
export const accountTypeLabels = {
  CASH: { label: '現金', icon: 'cash' },
  BANK: { label: '銀行', icon: 'bank' },
  CREDIT_CARD: { label: '信用卡', icon: 'creditCard' },
  STORED_VALUE: { label: '電子錢包／票證', icon: 'wallet' },
} satisfies Record<AccountType, { label: string; icon: IconName }>;

/** 信用卡日號只供顯示，不計算實際日期。 */
export function formatCardDay(day: number): string {
  return day === 31 ? '月底' : `${day} 日`;
}
