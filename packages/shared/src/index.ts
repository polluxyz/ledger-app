/**
 * @ledger/shared —— 跨端共用的型別、常數與工具。
 *
 * API 的 request／response 型別都放這裡，讓 apps/api、apps/web、apps/mobile
 * 對「契約」永遠有一致的認知（單一事實來源）。
 */

export * from './constants/error-codes';
export * from './constants/default-categories';
export * from './constants/default-accounts';
export * from './constants/category-icons';
export * from './constants/idempotency';
export * from './types/transaction';
export * from './types/auth';
export * from './types/ledger';
export * from './types/category';
export * from './types/account';
export * from './types/pagination';
export * from './types/friend';
export * from './types/debt';
export * from './money';
export * from './types/split';
export * from './split-shares';
export * from './types/ledger-split';
export * from './ledger-settlement';
export * from './types/ledger-pointer';
export * from './types/ledger-leave';
export * from './ledger-debts';
export * from './entry-labels';
export * from './types/ai';
export * from './types/ai-assistant';
export * from './types/statistics';
export * from './types/home-layout';
export * from './home-layout';
export * from './constants/institutions';
