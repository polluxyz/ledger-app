// 家庭模式只將已知機構代號加入圖檔對照。
import { INSTITUTION_BRANDS, type InstitutionBrandCode } from '@ledger/shared';
const files = import.meta.glob<string>('./local/*.{svg,png}', {
  eager: true,
  query: '?url',
  import: 'default',
});
export const institutionLogoAssets: Partial<Record<InstitutionBrandCode, string>> = {};
for (const { code } of INSTITUTION_BRANDS) {
  const url = files[`./local/${code}.svg`] ?? files[`./local/${code}.png`];
  if (url) institutionLogoAssets[code] = url;
}
