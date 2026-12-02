// 以假圖檔驗證徽章呈現與失敗備援。
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { InstitutionBadge } from './InstitutionBadge';
import styles from './InstitutionBadge.module.css';

vi.mock('./institution-logo-assets', () => ({
  institutionLogoAssets: {
    taishin: { url: '/fake.svg', tile: false },
    ctbc: { url: '/fake.tile.png', tile: true },
  },
}));

// 驗證已知代號、未知代號與圖片載入失敗。
describe('InstitutionBadge', () => {
  it('shows decorative logo and falls back on error', () => {
    render(<InstitutionBadge institutionId="taishin" institutionName="台新銀行" />);
    const img = screen.getByAltText('');
    expect(img).toHaveAttribute('src', '/fake.svg');
    expect(img.parentElement).toHaveClass(styles.transparent!);
    fireEvent.error(img);
    expect(screen.getByText('台')).toBeInTheDocument();
    expect(img).not.toBeInTheDocument();
  });
  it('shows square icon full-bleed', () => {
    render(<InstitutionBadge institutionId="ctbc" institutionName="中國信託" />);
    const img = screen.getByAltText('');
    expect(img.parentElement).toHaveClass(styles.tile!);
    expect(img.parentElement).not.toHaveClass(styles.transparent!);
  });
  it.each([
    ['cathay', '國泰世華'],
    ['scsb', '上海商銀'],
    ['linepaymoney', 'LINE Pay Money'],
  ] as const)('shows text for %s', (institutionId, institutionName) => {
    render(<InstitutionBadge institutionId={institutionId} institutionName={institutionName} />);
    expect(screen.getByText(institutionName[0]!.toUpperCase())).toBeInTheDocument();
  });
});
