// 家庭模式只將已知機構代號加入圖檔對照。
import { INSTITUTION_IDS, type InstitutionId } from '@ledger/shared';
const files = import.meta.glob<string>('./local/*.{svg,png}', {
  eager: true,
  query: '?url',
  import: 'default',
});
export const institutionLogoAssets: Partial<Record<InstitutionId, { url: string; tile: boolean }>> =
  {};
for (const id of INSTITUTION_IDS) {
  const url = files[`./local/${id}.svg`] ?? files[`./local/${id}.png`];
  const tileUrl = files[`./local/${id}.tile.svg`] ?? files[`./local/${id}.tile.png`];
  if (url) institutionLogoAssets[id] = { url, tile: false };
  else if (tileUrl) institutionLogoAssets[id] = { url: tileUrl, tile: true };
}
