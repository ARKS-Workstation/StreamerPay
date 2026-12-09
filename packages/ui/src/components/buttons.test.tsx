// @vitest-environment jsdom
import { cleanup, act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Copy, Download } from 'lucide-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Button, ButtonLink, Icon, IconButton, SignInButton, TooltipProvider } from './index';
import { SIGN_IN_BUSY_MS } from './sign-in-button';

beforeEach(() => {
  // Radix measures with ResizeObserver, which jsdom lacks.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

afterEach(() => {
  // No Vitest globals, so Testing Library does not unmount by itself.
  cleanup();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('Button (design 7.1, 7.2)', () => {
  it('is used with the keyboard: Tab reaches it, Enter and Space press it', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(
      <>
        <Button variant="primary" onClick={onClick}>
          Buy for $26.99
        </Button>
        <Button>Cancel</Button>
      </>,
    );
    await user.tab();
    expect(screen.getByRole('button', { name: 'Buy for $26.99' })).toHaveProperty(
      'ownerDocument.activeElement',
      screen.getByRole('button', { name: 'Buy for $26.99' }),
    );
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(onClick).toHaveBeenCalledTimes(2);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }));
  });

  it('defaults to type="button", so it never submits a form by accident', () => {
    render(<Button>Copy code</Button>);
    expect(screen.getByRole('button').getAttribute('type')).toBe('button');
  });

  it('shows the loader while loading, keeps its label for its width and name, and does nothing', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(
      <Button variant="primary" loading onClick={onClick}>
        Continue to payment
      </Button>,
    );
    const button = screen.getByRole('button', { name: /Continue to payment/ });
    expect(button.getAttribute('aria-busy')).toBe('true');
    // The label stays in place (hidden by opacity, so the width holds) and in the name.
    expect(button.textContent).toContain('Continue to payment');
    expect(button.querySelector('[data-loader]')).not.toBeNull();
    expect(screen.getByText('Loading').className).toBe('sp-visually-hidden');
    await user.click(button);
    button.focus();
    await user.keyboard('{Enter}');
    expect(onClick).not.toHaveBeenCalled();
  });

  it('says why it is disabled, stays focusable and does nothing when pressed', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    const onSubmit = vi.fn((event: SubmitEvent) => event.preventDefault());
    render(
      <form onSubmit={(e) => onSubmit(e.nativeEvent as SubmitEvent)}>
        <Button
          type="submit"
          variant="primary"
          disabledReason="Add bank details first"
          onClick={onClick}
        >
          Request payout
        </Button>
      </form>,
    );
    const button = screen.getByRole('button', { name: 'Request payout' });
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.hasAttribute('disabled')).toBe(false);
    const reason = document.getElementById(button.getAttribute('aria-describedby') ?? '');
    expect(reason?.textContent).toBe('Add bank details first');
    await user.tab();
    expect(document.activeElement).toBe(button);
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    await user.click(button);
    expect(onClick).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('keeps the same button, and its focus, when a reason to be disabled comes or goes', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Button variant="primary">Import 4 leads</Button>);
    const button = screen.getByRole('button', { name: 'Import 4 leads' });
    await user.tab();
    expect(document.activeElement).toBe(button);
    rerender(
      <Button variant="primary" disabledReason="No new leads in this file.">
        Import 4 leads
      </Button>,
    );
    expect(screen.getByRole('button', { name: 'Import 4 leads' })).toBe(button);
    expect(document.activeElement).toBe(button);
    rerender(<Button variant="primary">Import 4 leads</Button>);
    expect(screen.getByRole('button', { name: 'Import 4 leads' })).toBe(button);
    expect(document.activeElement).toBe(button);
  });

  it('places its icon before or after the label, decorative', () => {
    render(
      <>
        <Button icon={Download}>Download</Button>
        <Button icon={Copy} iconPosition="end" size="sm">
          Copy
        </Button>
      </>,
    );
    const [first, second] = screen.getAllByRole('button');
    const svg = (el: Element | undefined) => el?.querySelector('svg');
    expect(svg(first)?.getAttribute('aria-hidden')).toBe('true');
    expect(svg(first)?.getAttribute('width')).toBe('20');
    expect(svg(second)?.getAttribute('width')).toBe('16');
    expect(first?.querySelector('span')?.firstElementChild?.tagName.toLowerCase()).toBe('svg');
    expect(second?.querySelector('span')?.lastElementChild?.tagName.toLowerCase()).toBe('svg');
  });

  it('renders a link that looks like a button for navigation', () => {
    render(
      <ButtonLink href="/games" variant="primary" size="lg">
        Browse games
      </ButtonLink>,
    );
    expect(screen.getByRole('link', { name: 'Browse games' }).getAttribute('href')).toBe('/games');
  });
});

describe('Icon (design 5.5)', () => {
  it('draws 16px at stroke 2 and 20 or 24px at 1.5, decorative unless labelled', () => {
    render(
      <>
        <Icon icon={Copy} size={16} />
        <Icon icon={Copy} size={24} label="Copied" />
      </>,
    );
    const [small, large] = Array.from(document.querySelectorAll('svg'));
    expect(small?.getAttribute('stroke-width')).toBe('2');
    expect(small?.getAttribute('aria-hidden')).toBe('true');
    expect(large?.getAttribute('stroke-width')).toBe('1.5');
    expect(large?.getAttribute('width')).toBe('24');
    expect(screen.getByRole('img', { name: 'Copied' })).toBe(large);
  });
});

describe('IconButton (design 7.2)', () => {
  it('is named by its label, which a tooltip shows at once on focus and Esc closes', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(
      <TooltipProvider>
        <IconButton icon={Copy} label="Copy link" onClick={onClick} />
      </TooltipProvider>,
    );
    await user.tab();
    const button = screen.getByRole('button', { name: 'Copy link' });
    expect(document.activeElement).toBe(button);
    expect((await screen.findByRole('tooltip')).textContent).toBe('Copy link');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).toBeNull();
    await user.keyboard('{Enter}');
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('shows the tooltip on hover only after 400ms', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(
      <TooltipProvider>
        <IconButton icon={Copy} label="Copy link" />
      </TooltipProvider>,
    );
    const button = screen.getByRole('button', { name: 'Copy link' });
    fireEvent.pointerMove(button, { pointerType: 'mouse' });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(screen.queryByRole('tooltip')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(screen.getByRole('tooltip').textContent).toBe('Copy link');
  });
});

describe('SignInButton (design 7.2)', () => {
  it('links to our sign-in route with the brand label and mark', () => {
    render(<SignInButton provider="twitch" href="/auth/twitch" />);
    const link = screen.getByRole('link', { name: 'Sign in with Twitch' });
    expect(link.getAttribute('href')).toBe('/auth/twitch');
    expect(link.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('puts the YouTube caption above the Google button, not inside it', () => {
    render(<SignInButton provider="google" href="/auth/google" caption="For YouTube creators" />);
    const link = screen.getByRole('link', { name: 'Sign in with Google' });
    const caption = screen.getByText('For YouTube creators');
    expect(link.contains(caption)).toBe(false);
    expect(caption.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows the loader after a click, and a second click starts nothing', () => {
    render(<SignInButton provider="twitch" href="#auth-twitch" />);
    const link = screen.getByRole('link', { name: /Sign in with Twitch/ });
    expect(link.getAttribute('aria-busy')).toBeNull();
    const first = fireEvent.click(link);
    expect(link.getAttribute('aria-busy')).toBe('true');
    expect(link.querySelector('[data-loader]')).not.toBeNull();
    expect(first).toBe(true);
    const second = fireEvent.click(link);
    expect(second).toBe(false); // default prevented
  });

  it('can be its form’s submit button, posted once, and ready again when the page comes back', () => {
    const onSubmit = vi.fn((event: SubmitEvent) => event.preventDefault());
    render(
      <form onSubmit={(e) => onSubmit(e.nativeEvent as SubmitEvent)}>
        <SignInButton provider="google" submit={{ name: 'provider', value: 'google' }} />
      </form>,
    );
    const button = screen.getByRole('button', { name: 'Sign in with Google' });
    expect(button.getAttribute('type')).toBe('submit');
    expect(button.getAttribute('name')).toBe('provider');
    expect(button.getAttribute('value')).toBe('google');
    fireEvent.click(button);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(button.getAttribute('aria-busy')).toBe('true');
    fireEvent.click(button);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    // Restored from the back/forward cache: no longer busy.
    act(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    expect(button.getAttribute('aria-busy')).toBeNull();
  });

  it('is ready again when a press never leaves the page, and stays busy while it leaves', () => {
    vi.useFakeTimers();
    try {
      render(<SignInButton provider="twitch" submit={{ name: 'provider', value: 'twitch' }} />);
      const button = screen.getByRole('button', { name: /Sign in with Twitch/ });
      button.closest('form')?.addEventListener('submit', (e) => e.preventDefault());
      fireEvent.click(button);
      expect(button.getAttribute('aria-busy')).toBe('true');
      act(() => {
        vi.advanceTimersByTime(SIGN_IN_BUSY_MS);
      });
      expect(button.getAttribute('aria-busy')).toBeNull();
      // Leaving for the provider: busy to the end.
      fireEvent.click(button);
      act(() => {
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
        vi.advanceTimersByTime(SIGN_IN_BUSY_MS * 2);
      });
      expect(button.getAttribute('aria-busy')).toBe('true');
    } finally {
      vi.useRealTimers();
    }
  });
});
