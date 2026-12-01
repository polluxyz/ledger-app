// 一般建置不讀取本機商標。
import type { InstitutionBrandCode } from '@ledger/shared';
export const institutionLogoAssets: Partial<
  Record<InstitutionBrandCode, { url: string; tile: boolean }>
> = {};
