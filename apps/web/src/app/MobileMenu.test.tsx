import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { MobileMenu } from './MobileMenu';

vi.mock('../features/auth/use-auth', () => ({ useAuth: () => ({ logout: vi.fn() }) }));
vi.mock('../features/auth/use-current-user', () => ({ useCurrentUser: () => ({ data: null }) }));

/** 從底部入口開關原生對話框，檢查開合、點外與焦點返回。 */
describe('MobileMenu', () => {
  function setup() {
    render(
      <MemoryRouter>
        <MobileMenu blocked={false} />
      </MemoryRouter>,
    );
    return { trigger: screen.getByRole('button', { name: '其他' }), user: userEvent.setup() };
  }

  it('opens on the first click and closes from the matching close button', async () => {
    const { trigger, user } = setup();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await user.click(screen.getByRole('button', { name: '關閉其他選單' }));
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('closes after a click outside the menu options', async () => {
    const { trigger, user } = setup();
    await user.click(trigger);
    await user.click(screen.getByRole('dialog', { name: '其他' }));
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
  });

  it('keeps the menu open while the user clicks inside without choosing a link', async () => {
    const { trigger, user } = setup();
    await user.click(trigger);
    const menu = screen.getByRole('dialog', { name: '其他' });
    await user.click(within(menu).getByRole('link', { name: '帳戶' }).parentElement!);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
  });

  it('restores focus from a menu option when the browser handles Escape', async () => {
    const { trigger, user } = setup();
    await user.click(trigger);
    const menu = screen.getByRole('dialog', { name: '其他' });
    const option = within(menu).getByRole('link', { name: '帳戶' });
    option.focus();
    expect(option).toHaveFocus();
    fireEvent(menu, new Event('cancel', { cancelable: true }));
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
  });
});
