// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Gamepad2, Info } from 'lucide-react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  Avatar,
  Banner,
  Button,
  ChannelMark,
  EmptyState,
  Keycap,
  LiveIndicator,
  Skeleton,
  StatusChip,
  Wordmark,
} from './index';

beforeEach(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

describe('Banner (design 7.2, plan 3.8)', () => {
  it('shows one sentence with its link, and can be dismissed unless it is critical', async () => {
    const user = userEvent.setup();
    render(
      <Banner
        level="warning"
        message="Payouts are a day late this month."
        link={{ href: '/help/payouts', label: 'Why' }}
      />,
    );
    const banner = screen.getByRole('status');
    expect(banner.textContent).toContain('Payouts are a day late this month.');
    expect(screen.getByRole('link', { name: 'Why' }).getAttribute('href')).toBe('/help/payouts');
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('announces a critical banner at once and offers no way to hide it', () => {
    render(<Banner level="danger" message="Checkout is paused while we fix a problem." />);
    expect(screen.getByRole('alert').textContent).toContain('Checkout is paused');
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
  });

  it('has the corners of a card among a page’s own text, and none under the header (5.4)', () => {
    render(
      <>
        <Banner level="warning" message="Payouts are a day late this month." />
        <Banner inColumn level="danger" message="Your payment didn’t go through." />
      </>,
    );
    expect(screen.getByRole('status').className).not.toMatch(/inColumn/);
    expect(screen.getByRole('alert').className).toMatch(/inColumn/);
  });
});

describe('Skeleton, empty state, keycap and LIVE (design 7.2)', () => {
  it('hides skeletons from assistive tech, as lines or media', () => {
    render(
      <>
        <Skeleton />
        <Skeleton shape="media" />
      </>,
    );
    const blocks = Array.from(document.querySelectorAll('[data-skeleton]'));
    expect(blocks.map((b) => b.getAttribute('data-skeleton'))).toEqual(['line', 'media']);
    for (const block of blocks) {
      expect(block.getAttribute('aria-hidden')).toBe('true');
      expect(block.classList.contains('sp-skeleton')).toBe(true);
    }
  });

  it('gives an empty state an icon, a title, one sentence and one action', () => {
    render(
      <EmptyState icon={Gamepad2} title="No games yet." action={<Button>Browse games</Button>}>
        That&apos;s fixable.
      </EmptyState>,
    );
    expect(screen.getByText('No games yet.').className).toContain('t-h4');
    expect(screen.getByText("That's fixable.")).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Browse games' })).toBeTruthy();
    expect(document.querySelector('svg')?.getAttribute('width')).toBe('24');
  });

  it('heads a whole-page empty state (the 404 and 500 pages) with the h1', () => {
    render(
      <EmptyState icon={Gamepad2} title="This page respawned somewhere else." titleAs="h1">
        Or it never existed.
      </EmptyState>,
    );
    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading.textContent).toBe('This page respawned somewhere else.');
    expect(heading.className).toContain('t-h4');
  });

  it('writes the wordmark as live text with a decorative pixel (design 2.2)', () => {
    const { container } = render(<Wordmark />);
    const mark = container.querySelector('[data-wordmark]');
    expect(mark?.textContent).toBe('StreamerPay');
    expect(mark?.querySelector('[aria-hidden="true"]')).not.toBeNull();
  });

  it('marks keys as keyboard input', () => {
    render(
      <p>
        Press <Keycap>c</Keycap> to copy.
      </p>,
    );
    expect(screen.getByText('c').tagName.toLowerCase()).toBe('kbd');
  });

  it('shows LIVE with a static dot', () => {
    render(<LiveIndicator />);
    expect(screen.getByText('LIVE')).toBeTruthy();
    expect(document.querySelector('[aria-hidden="true"]')).not.toBeNull();
  });
});

describe('What a content row says beside its title (design 7.2)', () => {
  it('names the platform of its mark, and draws it in the colour of the text around it', () => {
    render(
      <>
        <ChannelMark platform="twitch" />
        <ChannelMark platform="youtube" size={20} />
      </>,
    );
    const youtube = screen.getByRole('img', { name: 'YouTube' });
    expect(youtube.getAttribute('width')).toBe('20');
    for (const mark of [screen.getByRole('img', { name: 'Twitch' }), youtube]) {
      expect(mark.querySelector('path')?.getAttribute('fill')).toBe('currentColor');
    }
  });

  it('has a chip in quiet colours for what is neither good nor bad, with its word', () => {
    render(<StatusChip tone="neutral" label="Code only" icon={Info} />);
    const chip = screen.getByText('Code only').closest('[data-status-chip]');
    expect(chip?.getAttribute('data-tone')).toBe('neutral');
    expect(chip?.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  });
});

describe('Avatar (design 5.6, 7.2)', () => {
  it('shows the picture, and the first letter when there is none or it fails to load', () => {
    render(
      <>
        <Avatar name="maya" src="/avatars/maya.png" size={48} />
        <Avatar name="Åsa" />
        <Avatar name="Leo" label="Leo's avatar" />
      </>,
    );
    const [picture, letter, labelled] = Array.from(document.querySelectorAll('[data-avatar]'));
    expect(picture?.getAttribute('data-avatar')).toBe('image');
    expect(picture?.getAttribute('aria-hidden')).toBe('true');
    expect(letter?.textContent).toBe('Å');
    expect(screen.getByRole('img', { name: "Leo's avatar" })).toBe(labelled);
    fireEvent.error(picture?.querySelector('img') as HTMLImageElement);
    expect(picture?.getAttribute('data-avatar')).toBe('letter');
    expect(picture?.textContent).toBe('M');
  });
});
