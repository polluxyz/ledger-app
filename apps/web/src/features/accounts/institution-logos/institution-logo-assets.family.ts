// 家庭模式只將已知機構代號加入圖檔對照。
import { INSTITUTION_BRANDS, type InstitutionBrandCode } from '@ledger/shared';
const files = import.meta.glob<string>('./local/*.{svg,png}', {
  eager: true,
  query: '?url',
  import: 'default',
});
export const institutionLogoAssets: Partial<
  Record<InstitutionBrandCode, { url: string; tile: boolean }>
> = {};
for (const { code } of INSTITUTION_BRANDS) {
  const url = files[`./local/${code}.svg`] ?? files[`./local/${code}.png`];
  const tileUrl = files[`./local/${code}.tile.svg`] ?? files[`./local/${code}.tile.png`];
  if (url) institutionLogoAssets[code] = { url, tile: false };
  else if (tileUrl) institutionLogoAssets[code] = { url: tileUrl, tile: true };
}
