// 一般建置不讀取本機商標。
import type { InstitutionId } from '@ledger/shared';
export const institutionLogoAssets: Partial<Record<InstitutionId, { url: string; tile: boolean }>> =
  {};
