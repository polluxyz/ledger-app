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
    render(<InstitutionBadge institution="台新" type="BANK" />);
    const img = screen.getByAltText('');
    expect(img).toHaveAttribute('src', '/fake.svg');
    expect(img.parentElement).toHaveClass(styles.transparent!);
    fireEvent.error(img);
    expect(screen.getByText('台')).toBeInTheDocument();
    expect(img).not.toBeInTheDocument();
  });
  it('shows square icon full-bleed', () => {
    render(<InstitutionBadge institution="中信" type="BANK" />);
    const img = screen.getByAltText('');
    expect(img.parentElement).toHaveClass(styles.tile!);
    expect(img.parentElement).not.toHaveClass(styles.transparent!);
  });
  it.each(['國泰', '未知銀行', 'richart'])('shows text for %s', (institution) => {
    render(
      <InstitutionBadge
        institution={institution}
        type={institution === 'richart' ? 'CREDIT_CARD' : 'BANK'}
      />,
    );
    expect(screen.getByText(institution[0]!.toUpperCase())).toBeInTheDocument();
  });
});
