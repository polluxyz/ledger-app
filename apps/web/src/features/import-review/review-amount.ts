/** 顯示服務提供的最小貨幣單位。金額加總與換算由服務處理。 */
import { formatMoney } from '../../lib/format';
import type { ReviewAmount } from './review-service';

export function showAmount(amount: ReviewAmount | null): string {
  if (amount === null) return '待補金額';
  const { currency, minor, decimalPlaces } = amount;
  const sign = String(minor).startsWith('-') ? '−' : '';
  if (typeof minor === 'number' && currency === 'TWD' && decimalPlaces === 2) {
    return `${currency} ${formatMoney(minor).replace(/^-/, '−').replace('$', '')}`;
  }

  const digits = String(minor)
    .replace(/^-/, '')
    .padStart(decimalPlaces + 1, '0');
  const whole = decimalPlaces === 0 ? digits : digits.slice(0, -decimalPlaces);
  const fraction = decimalPlaces === 0 ? '' : `.${digits.slice(-decimalPlaces)}`;
  return `${currency} ${sign}${BigInt(whole).toLocaleString('zh-TW')}${fraction}`;
}
