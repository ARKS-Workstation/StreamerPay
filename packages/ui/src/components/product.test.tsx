// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  Button,
  CodeChip,
  CopyBlock,
  CopyButton,
  CopyField,
  DataTable,
  Dialog,
  maskSecret,
  Money,
  MONEY_MASK,
  MoneyStateChip,
  PositionPicker,
  PRIVATE_MASK,
  PrivateText,
  SecretField,
  splitForTruncation,
  StreamerSafeProvider,
  TextField,
  useStreamerSafe,
  type Column,
  type PositionTarget,
} from './index';

/** user-event installs its own clipboard on setup(); read what was copied back from it. */
const clipboardText = () => navigator.clipboard.readText();

beforeEach(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('Money (design 4.3, 7.2, 8.1)', () => {
  it('shows dollars and cents in its mono size, zero in text-3', () => {
    render(
      <>
        <Money cents={120_450n} size="mono-xl" />
        <Money cents={0n} />
      </>,
    );
    expect(screen.getByText('$1,204.50').className).toContain('t-mono-xl');
    expect(screen.getByText('$0.00').getAttribute('data-money')).toBe('zero');
  });

  it('never puts a masked amount in the DOM, not even for screen readers', () => {
    const { container } = render(
      <StreamerSafeProvider initial>
        <Money cents={987_654n} size="mono-display" seen={912_345n} />
        <Money cents={-420n} negativeNote="Your balance is below zero after a refund." />
      </StreamerSafeProvider>,
    );
    const html = container.innerHTML;
    // Nor what they last saw of it, which it would count up from.
    for (const leak of [
      ...['9,876.54', '9876', '987654', '9,123.45', '9123', '912345'],
      ...['4.20', '420', 'below zero'],
    ]) {
      expect(html).not.toContain(leak);
    }
    expect(screen.getAllByRole('img', { name: 'Amount hidden' })).toHaveLength(2);
    expect(screen.getAllByText(MONEY_MASK)).toHaveLength(2);
  });

  it('shows the mask for an amount the server kept back, whatever the mode here', () => {
    render(<Money cents={null} seen={null} />);
    expect(screen.getByRole('img', { name: 'Amount hidden' }).textContent).toBe(MONEY_MASK);
  });

  it('masks any other private detail the same way, and says what is hidden', () => {
    const email = <PrivateText label="Account email" value="maya@example.test" />;
    const { container, rerender } = render(<StreamerSafeProvider>{email}</StreamerSafeProvider>);
    expect(container.textContent).toBe('maya@example.test');
    // The server turns the mode on in an open page: they went live.
    rerender(<StreamerSafeProvider initial>{email}</StreamerSafeProvider>);
    expect(container.innerHTML).not.toContain('maya@');
    expect(screen.getByRole('img', { name: 'Account email hidden' }).textContent).toBe(
      PRIVATE_MASK,
    );
    // It never turns it off for them.
    rerender(<StreamerSafeProvider>{email}</StreamerSafeProvider>);
    expect(container.innerHTML).not.toContain('maya@');
    cleanup();
    render(<PrivateText label="Account email" value={null} />);
    expect(screen.getByRole('img', { name: 'Account email hidden' })).toBeTruthy();
  });

  it('masks and unmasks when the mode changes', async () => {
    const user = userEvent.setup();
    function Toggle() {
      const safe = useStreamerSafe();
      return (
        <button type="button" onClick={() => safe.setOn(!safe.on)}>
          Streamer-safe
        </button>
      );
    }
    const { container } = render(
      <StreamerSafeProvider>
        <Toggle />
        <Money cents={762n} />
      </StreamerSafeProvider>,
    );
    expect(container.textContent).toContain('$7.62');
    await user.click(screen.getByRole('button', { name: 'Streamer-safe' }));
    expect(container.innerHTML).not.toContain('7.62');
    await user.click(screen.getByRole('button', { name: 'Streamer-safe' }));
    expect(container.textContent).toContain('$7.62');
  });

  it('shows a negative amount in danger with its icon and sentence', () => {
    render(<Money cents={-420n} negativeNote="We'll take it out of your next earnings." />);
    const figure = screen.getByText('−$4.20');
    expect(figure.querySelector('svg')).not.toBeNull();
    expect(screen.getByText("We'll take it out of your next earnings.")).toBeTruthy();
  });

  it('counts up through the count-up hook when it is told what was last seen', () => {
    document.documentElement.dataset.motion = 'reduce';
    const { container } = render(
      <>
        <Money cents={1262n} seen={500n} />
        <Money cents={1262n} />
      </>,
    );
    expect(screen.getByText('+$7.62')).toBeTruthy();
    expect(container.querySelectorAll('.sp-delta')).toHaveLength(1);
    delete document.documentElement.dataset.motion;
  });

  it('shows a zero that can count up like any other, and counts the first sale from it', () => {
    document.documentElement.dataset.motion = 'reduce';
    const { container, rerender } = render(<Money cents={0n} seen={null} />);
    expect(container.querySelector('[data-money="zero"]')?.textContent).toContain('$0.00');
    expect(container.querySelector('.sp-delta')).toBeNull();
    rerender(<Money cents={762n} seen={null} />);
    expect(container.querySelector('[data-money="amount"]')?.textContent).toContain('$7.62');
    expect(screen.getByText('+$7.62')).toBeTruthy();
    // What fell is only shown.
    rerender(<Money cents={0n} seen={null} />);
    expect(container.querySelector('.sp-delta')).toBeNull();
    delete document.documentElement.dataset.motion;
  });
});

describe('MoneyStateChip (design 2.3, 7.2)', () => {
  it('gives every state its word and icon, never colour alone', () => {
    const states = [
      'pending',
      'reserved',
      'held',
      'cleared',
      'in_payout',
      'paid',
      'reversed',
    ] as const;
    render(
      <>
        {states.map((state) => (
          <MoneyStateChip key={state} state={state} />
        ))}
      </>,
    );
    const labels = Array.from(document.querySelectorAll('[data-state-chip]')).map((chip) => [
      chip.getAttribute('data-state-chip'),
      chip.textContent,
      Boolean(chip.querySelector('svg')),
    ]);
    expect(labels).toEqual([
      ['pending', 'Pending', true],
      ['reserved', 'Reserved', true],
      ['held', 'Held', true],
      ['cleared', 'Cleared', true],
      ['in_payout', 'In payout', true],
      ['paid', 'Paid', true],
      ['reversed', 'Reversed', true],
    ]);
  });

  it('explains its state in a tooltip, reachable by keyboard', async () => {
    const user = userEvent.setup();
    render(
      <MoneyStateChip state="cleared" explanation="Yours. It goes out with your next payout." />,
    );
    await user.tab();
    expect((await screen.findByRole('tooltip')).textContent).toBe(
      'Yours. It goes out with your next payout.',
    );
  });
});

describe('CodeChip (design 6.2, 7.2)', () => {
  it('is one button that copies the code, says so, and reverts', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<CodeChip code="maya" shortcut="c" />);
    const chip = screen.getByRole('button', { name: 'Copy code MAYA' });
    await user.click(chip);
    expect(await clipboardText()).toBe('MAYA');
    expect(screen.getByRole('button', { name: 'Copied code MAYA' })).toBe(chip);
    expect(chip.classList.contains('sp-copied')).toBe(true);
    expect(screen.getByRole('status').textContent).toBe('Copied');
    act(() => {
      vi.advanceTimersByTime(1600);
    });
    expect(screen.getByRole('button', { name: 'Copy code MAYA' })).toBe(chip);
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('shows only the code inside the button, so its name holds its label (WCAG 2.5.3)', () => {
    render(<CodeChip code="maya" shortcut="c" />);
    const chip = screen.getByRole('button', { name: 'Copy code MAYA' });
    expect(chip.textContent).toBe('MAYA');
    expect(chip.getAttribute('aria-keyshortcuts')).toBe('c');
    // The shortcut is a keycap next to the chip, not part of its label (design 8.2).
    const key = screen.getByText('c');
    expect(key.tagName.toLowerCase()).toBe('kbd');
    expect(chip.contains(key)).toBe(false);
  });

  it('reveals a new code one character at a time, then lights its border for 600ms', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // jsdom runs no CSS animations: the last character's has just ended.
    const fades = [{ finished: Promise.resolve() }] as unknown as Animation[];
    Element.prototype.getAnimations = () => fades;
    try {
      const { unmount } = render(<CodeChip code="maya_x" reveal />);
      const chip = screen.getByRole('button', { name: 'Copy code MAYA_X' });
      const characters = chip.querySelectorAll('.sp-code-reveal > *');
      expect(Array.from(characters).map((c) => c.textContent)).toEqual([...'MAYA_X']);
      expect(chip.textContent).toBe('MAYA_X');
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(chip.classList.contains('sp-copied')).toBe(true);
      expect(screen.getByRole('status').textContent).toBe('');
      await act(() => vi.advanceTimersByTimeAsync(700));
      expect(chip.classList.contains('sp-copied')).toBe(false);
      unmount();

      // Under reduced motion nothing runs, so the code is simply there.
      fades.length = 0;
      render(<CodeChip code="maya_x" reveal />);
      await act(() => vi.advanceTimersByTimeAsync(10));
      const still = screen.getByRole('button', { name: 'Copy code MAYA_X' });
      expect(still.classList.contains('sp-copied')).toBe(false);
    } finally {
      Reflect.deleteProperty(Element.prototype, 'getAnimations');
    }
  });
});

describe('CopyField (design 7.2, 8.1)', () => {
  it('cuts long values in the middle, keeping the domain and the code', () => {
    expect(splitForTruncation('streamerpay.example/games/horror?code=MAYA')).toEqual([
      'streamerpay.example/games/horror',
      '?code=MAYA',
    ]);
    expect(splitForTruncation('streamerpay.example/games/szr?code=LONGEST_CHANNEL_1234')[1]).toBe(
      '?code=LONGEST_CHANNEL_1234',
    );
    expect(splitForTruncation('streamerpay.example/o#••••••••')[1]).toBe('#••••••••');
    expect(splitForTruncation('streamerpay.example/c/maya')).toEqual([
      'streamerpay.exampl',
      'e/c/maya',
    ]);
    expect(maskSecret('streamerpay.example/o#k3y5ecr3tt0k3n')).toBe(
      'streamerpay.example/o#••••••••',
    );
    // A secret that is no link shows nothing but its kind.
    expect(maskSecret(`sprt_${'aB3_'.repeat(16)}`)).toBe('sprt_••••••••');
    expect(maskSecret('aB3dE5gH7jK9mN1p')).toBe('••••••••');
  });

  it('copies the whole value, and shows it without its scheme', async () => {
    const user = userEvent.setup();
    const link = 'https://streamerpay.example/games/horror?code=MAYA';
    render(<CopyField label="Link for Horror" value={link} />);
    const seen = screen.getByRole('group', { name: 'Link for Horror' }).children;
    expect(Array.from(seen).map((part) => part.textContent)).toEqual([
      'streamerpay.example/games/horror?code=MAYA',
      link,
    ]);
    const button = screen.getByRole('button', { name: 'Copy Link for Horror' });
    // Room for both words from the start, so that nothing moves when they swap (design 6.3).
    expect(button.textContent).toBe('CopyCopied');
    expect(button.querySelector('.sp-check-in')).toBeNull();
    await user.click(button);
    expect(await clipboardText()).toBe(link);
    expect(screen.getByRole('status').textContent).toBe('Copied Link for Horror');
    expect(button.querySelector('.sp-check-in')).not.toBeNull();
  });

  it('keeps a secret out of the DOM until Reveal, and copies it all the same', async () => {
    const user = userEvent.setup();
    const secret = 'streamerpay.example/o#k3y5ecr3tt0k3n';
    const { container } = render(<CopyField label="Overlay URL" value={secret} secret />);
    expect(container.innerHTML).not.toContain('k3y5ecr3tt0k3n');
    await user.click(screen.getByRole('button', { name: 'Copy Overlay URL' }));
    expect(await clipboardText()).toBe(secret);
    await user.click(screen.getByRole('button', { name: 'Reveal' }));
    expect(container.textContent).toContain('k3y5ecr3tt0k3n');
  });

  it('cannot reveal a secret in streamer-safe mode, but still copies', async () => {
    const user = userEvent.setup();
    const secret = 'streamerpay.example/o#k3y5ecr3tt0k3n';
    const { container } = render(
      <StreamerSafeProvider initial>
        <CopyField label="Overlay URL" value={secret} secret />
      </StreamerSafeProvider>,
    );
    const reveal = screen.getByRole('button', {
      name: 'Reveal',
      description: 'Hidden while streamer-safe is on.',
    });
    expect(reveal.getAttribute('aria-disabled')).toBe('true');
    await user.click(reveal);
    expect(container.innerHTML).not.toContain('k3y5ecr3tt0k3n');
    await user.click(screen.getByRole('button', { name: 'Copy Overlay URL' }));
    expect(await clipboardText()).toBe(secret);
  });
});

describe('SecretField (design 7.2, 8.1)', () => {
  const start = 'https://streamerpay.example/o#';
  const secret = `${start}k3y5ecr3tt0k3n`;
  const name = { name: 'Copy Overlay URL' };

  it('has no secret until it is asked for, copies it without showing it, and forgets it', async () => {
    const user = userEvent.setup();
    const read = vi.fn(() => Promise.resolve(secret));
    const { container } = render(<SecretField label="Overlay URL" start={start} read={read} />);
    expect(container.textContent).toContain('streamerpay.example/o#••••••••');
    expect(read).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', name));
    expect(await clipboardText()).toBe(secret);
    expect(screen.getByRole('status').textContent).toBe('Copied Overlay URL');
    expect(document.documentElement.outerHTML).not.toContain('k3y5ecr3tt0k3n');

    await user.click(screen.getByRole('button', { name: 'Reveal' }));
    expect(container.textContent).toContain('k3y5ecr3tt0k3n');
    await user.click(screen.getByRole('button', { name: 'Hide' }));
    expect(document.documentElement.outerHTML).not.toContain('k3y5ecr3tt0k3n');
    // Shown again, it is asked for again: it may be another one by now.
    await user.click(screen.getByRole('button', { name: 'Reveal' }));
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('shows nothing in streamer-safe mode, not even what was on show, and still copies', async () => {
    const user = userEvent.setup();
    const field = (
      <SecretField label="Overlay URL" start={start} read={() => Promise.resolve(secret)} />
    );
    const { container, rerender } = render(
      <StreamerSafeProvider initial={false}>{field}</StreamerSafeProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'Reveal' }));
    expect(container.textContent).toContain('k3y5ecr3tt0k3n');
    rerender(<StreamerSafeProvider initial>{field}</StreamerSafeProvider>);
    expect(container.innerHTML).not.toContain('k3y5ecr3tt0k3n');
    const reveal = screen.getByRole('button', {
      name: 'Reveal',
      description: 'Hidden while streamer-safe is on.',
    });
    expect(reveal.getAttribute('aria-disabled')).toBe('true');
    await user.click(reveal);
    expect(container.innerHTML).not.toContain('k3y5ecr3tt0k3n');
    await user.click(screen.getByRole('button', name));
    expect(await clipboardText()).toBe(secret);
  });

  it('says nothing was copied when there is nothing to copy', async () => {
    const user = userEvent.setup();
    render(<SecretField label="Overlay URL" start={start} read={() => Promise.resolve(null)} />);
    await user.click(screen.getByRole('button', name));
    expect(screen.getByRole('status').textContent).toBe('');
    expect(screen.getByRole('button', name)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Reveal' }));
    expect(screen.getByRole('button', { name: 'Reveal' })).toBeTruthy();
  });
});

describe('PositionPicker (design 7.2)', () => {
  type Place = 'top_left' | 'top_center' | 'top_right' | 'bottom_left' | 'bottom_right';
  const target = (
    value: Place,
    label: string,
    row: 'top' | 'bottom',
    column: 'left' | 'center' | 'right',
  ): PositionTarget<Place> => ({ value, label, row, column });
  const targets = [
    target('top_left', 'Top left', 'top', 'left'),
    target('top_center', 'Top center', 'top', 'center'),
    target('top_right', 'Top right', 'top', 'right'),
    target('bottom_left', 'Bottom left', 'bottom', 'left'),
    target('bottom_right', 'Bottom right', 'bottom', 'right'),
  ];
  const picked: Place[] = [];

  function Picker({ first, taken }: { first: Place | null; taken?: Place }) {
    const [at, setAt] = useState(first);
    return (
      <PositionPicker
        label="Where alerts show"
        targets={targets}
        value={at}
        onChange={(next) => {
          picked.push(next);
          setAt(next);
        }}
        part={<b>an alert</b>}
        {...(taken ? { other: { at: taken, says: 'The counter is here', part: <i>12</i> } } : {})}
      />
    );
  }
  const checked = () =>
    screen
      .getAllByRole('radio')
      .filter((radio) => (radio as HTMLInputElement).checked)
      .map((radio) => (radio as HTMLInputElement).value);

  beforeEach(() => {
    picked.length = 0;
  });

  it('takes a place with a click, and draws what stands there', async () => {
    const user = userEvent.setup();
    render(<Picker first="top_center" taken="top_right" />);
    expect(screen.getByRole('group', { name: 'Where alerts show' })).toBeTruthy();
    const place = (name: string) => screen.getByRole('radio', { name }).closest('label');
    expect(place('Top center')?.textContent).toContain('an alert');
    await user.click(screen.getByRole('radio', { name: 'Bottom left' }));
    expect(checked()).toEqual(['bottom_left']);
    expect(place('Bottom left')?.textContent).toContain('an alert');
    expect(place('Top center')?.textContent).not.toContain('an alert');
  });

  it('does not give a place that something else has, and says what that is', async () => {
    const user = userEvent.setup();
    render(<Picker first="top_center" taken="top_right" />);
    const taken = screen.getByRole('radio', { name: 'Top right. The counter is here.' });
    expect((taken as HTMLInputElement).disabled).toBe(true);
    expect(taken.closest('label')?.textContent).toContain('12');
    await user.click(taken);
    expect(picked).toEqual([]);
  });

  it('moves the way an arrow key points, past what is taken, and stays at the edge', async () => {
    const user = userEvent.setup();
    render(<Picker first="top_left" taken="top_center" />);
    await user.tab();
    await user.keyboard('{ArrowUp}{ArrowLeft}');
    expect(picked).toEqual([]);
    await user.keyboard('{ArrowRight}');
    expect(picked).toEqual(['top_right']);
    expect((document.activeElement as HTMLInputElement).value).toBe('top_right');
    await user.keyboard('{ArrowDown}{ArrowLeft}{ArrowUp}');
    expect(picked).toEqual(['top_right', 'bottom_right', 'bottom_left', 'top_left']);
    expect(checked()).toEqual(['top_left']);
  });

  it('starts where the keyboard is when nothing is picked yet', async () => {
    const user = userEvent.setup();
    render(<Picker first={null} />);
    expect(checked()).toEqual([]);
    await user.tab();
    await user.keyboard('{ArrowDown}');
    expect(checked()).toEqual(['bottom_left']);
  });
});

describe('CopyButton (design 7.2)', () => {
  it('copies its value, and can say which of several rows it belongs to', async () => {
    const user = userEvent.setup();
    render(
      <>
        <p id="one">Night one</p>
        <CopyButton
          value="https://streamerpay.example/games/horror?code=MAYA&s=1"
          describedBy="one"
        >
          Copy link for this video
        </CopyButton>
        <CopyButton value="MAYA">Copy your code</CopyButton>
      </>,
    );
    const copy = screen.getByRole('button', {
      name: /^Copy link for this video/,
      description: 'Night one',
    });
    await user.click(copy);
    expect(await clipboardText()).toBe('https://streamerpay.example/games/horror?code=MAYA&s=1');
    const code = screen.getByRole('button', { name: /^Copy your code/ });
    expect(code.hasAttribute('aria-describedby')).toBe(false);
  });
});

describe('CopyBlock (plan 9.9)', () => {
  it('shows every line, and copies the text as it is', async () => {
    const user = userEvent.setup();
    const text = 'Get it with code MAYA.\nhttps://streamerpay.example/games/horror?code=MAYA';
    render(<CopyBlock label="Description for Horror" value={text} />);
    expect(screen.getByRole('group', { name: 'Description for Horror' }).textContent).toBe(text);
    await user.click(screen.getByRole('button', { name: 'Copy Description for Horror' }));
    expect(await clipboardText()).toBe(text);
    expect(screen.getByRole('button', { name: 'Copied Description for Horror' })).toBeDefined();
    expect(screen.getByRole('status').textContent).toBe('Copied Description for Horror');
  });
});

describe('DataTable (design 7.2, 8.2)', () => {
  interface Sale {
    id: string;
    game: string;
    cents: bigint;
  }
  const rows: Sale[] = [
    { id: 'a', game: 'Horror', cents: 762n },
    { id: 'b', game: 'Cozy', cents: 508n },
    { id: 'c', game: 'SZR racing', cents: 1204n },
  ];
  const columns: Column<Sale>[] = [
    { key: 'game', header: 'Game', render: (r) => r.game, sortable: true },
    {
      key: 'amount',
      header: 'Amount',
      render: (r) => <Money cents={r.cents} />,
      numeric: true,
      sortable: true,
    },
  ];

  it('never breaks a date over lines', () => {
    const sold = 'Dec 24, 2026, 8:44 PM';
    render(
      <DataTable
        label="Sales"
        columns={[...columns, { key: 'sold', header: 'Sold', render: () => sold, when: true }]}
        rows={rows.slice(0, 1)}
        rowId={(r) => r.id}
      />,
    );
    expect(screen.getByText(sold).closest('td')?.className).toMatch(/when/);
    expect(screen.getByText('Horror').closest('td')?.className).not.toMatch(/when/);
  });

  it('can be scrolled by keyboard whether or not it has a row to focus', () => {
    const table = (props: Partial<Parameters<typeof DataTable<Sale>>[0]>) => (
      <DataTable label="Sales" columns={columns} rows={rows} rowId={(r) => r.id} {...props} />
    );
    const { rerender } = render(table({}));
    // A row takes the focus, so the area around it is no stop of its own.
    expect(screen.queryByRole('region', { name: 'Sales' })).toBeNull();
    for (const props of [
      { rows: [] },
      { status: 'loading' as const },
      { status: 'error' as const },
    ]) {
      rerender(table(props));
      expect(screen.getByRole('region', { name: 'Sales' }).tabIndex).toBe(0);
    }
  });

  it('sorts from its headers and says how it is sorted', async () => {
    const user = userEvent.setup();
    const onSortChange = vi.fn();
    render(
      <DataTable
        label="Sales"
        columns={columns}
        rows={rows}
        rowId={(r) => r.id}
        sort={{ key: 'game', direction: 'ascending' }}
        onSortChange={onSortChange}
      />,
    );
    const [game, amount] = screen.getAllByRole('columnheader');
    expect(game?.getAttribute('aria-sort')).toBe('ascending');
    expect(amount?.getAttribute('aria-sort')).toBe('none');
    await user.click(screen.getByRole('button', { name: 'Game' }));
    expect(onSortChange).toHaveBeenLastCalledWith({ key: 'game', direction: 'descending' });
    await user.click(screen.getByRole('button', { name: 'Amount' }));
    expect(onSortChange).toHaveBeenLastCalledWith({ key: 'amount', direction: 'ascending' });
  });

  it('leaves every key to what is in a row: a button, and the dialog it opens', async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const refund = (r: Sale) => (
      <Dialog title="Refund this?" trigger={<Button>Refund {r.game}</Button>}>
        <TextField label="Reason" />
      </Dialog>
    );
    render(
      <DataTable
        label="Sales"
        columns={[...columns, { key: 'refund', header: 'Refund', render: refund }]}
        rows={rows}
        rowId={(r) => r.id}
        onOpen={onOpen}
      />,
    );
    screen.getByRole('button', { name: 'Refund Cozy' }).focus();
    await user.keyboard('{Enter}');
    const reason = screen.getByLabelText<HTMLInputElement>('Reason');
    await user.click(reason);
    await user.keyboard('Asked in jest, x2k{Enter}');
    expect(reason.value).toBe('Asked in jest, x2k');
    expect(document.activeElement).toBe(reason);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('moves with j and k, opens with Enter and selects with x', async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    let selected = new Set<string>();
    const { rerender } = render(
      <DataTable
        label="Sales"
        columns={columns}
        rows={rows}
        rowId={(r) => r.id}
        selected={selected}
        onSelectedChange={(next) => (selected = next)}
        onOpen={onOpen}
      />,
    );
    const table = screen.getByRole('table', { name: 'Sales' });
    const bodyRows = () => Array.from(table.querySelectorAll('tbody tr'));
    await user.tab();
    await user.tab();
    await user.tab();
    expect(document.activeElement).toBe(bodyRows()[0]);
    await user.keyboard('j');
    expect(document.activeElement).toBe(bodyRows()[1]);
    await user.keyboard('j');
    await user.keyboard('k');
    expect(document.activeElement).toBe(bodyRows()[1]);
    await user.keyboard('{Enter}');
    expect(onOpen).toHaveBeenCalledWith(rows[1]);
    await user.keyboard('x');
    expect([...selected]).toEqual(['b']);
    rerender(
      <DataTable
        label="Sales"
        columns={columns}
        rows={rows}
        rowId={(r) => r.id}
        selected={selected}
        onSelectedChange={(next) => (selected = next)}
      />,
    );
    expect(bodyRows()[1]?.getAttribute('aria-selected')).toBe('true');
    // Amounts are right-aligned mono cells.
    expect(screen.getByText('$7.62').closest('td')?.className).toMatch(/numeric/);
  });

  it('shows skeleton rows, an error with Retry, an empty state and removable filters', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    const onRemove = vi.fn();
    const { rerender } = render(
      <DataTable label="Sales" columns={columns} rows={[]} rowId={(r) => r.id} status="loading" />,
    );
    expect(screen.getByRole('table').getAttribute('aria-busy')).toBe('true');
    expect(document.querySelectorAll('[data-skeleton]')).toHaveLength(6);
    rerender(
      <DataTable
        label="Sales"
        columns={columns}
        rows={[]}
        rowId={(r) => r.id}
        status="error"
        onRetry={onRetry}
      />,
    );
    expect(screen.getByRole('alert').textContent).toContain('The table could not load.');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalled();
    rerender(
      <DataTable
        label="Sales"
        columns={columns}
        rows={[]}
        rowId={(r) => r.id}
        filters={[{ label: 'Game: Horror', onRemove }]}
        empty={{
          title: 'No sales yet.',
          body: 'Your first one shows up here the moment it happens.',
        }}
      />,
    );
    expect(screen.getByText('No sales yet.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Remove filter Game: Horror' }));
    expect(onRemove).toHaveBeenCalled();
  });
});
