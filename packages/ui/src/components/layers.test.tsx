// @vitest-environment jsdom
import { cleanup, act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Animated } from '../motion/animated';
import {
  Button,
  ConfirmDialog,
  Dialog,
  MAX_TOASTS,
  TextArea,
  TextField,
  ToastProvider,
  useToast,
  type ToastInput,
} from './index';

beforeEach(() => {
  // jsdom lacks pointer capture, which Radix Toast's swipe handling calls.
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.setPointerCapture ??= () => undefined;
  Element.prototype.releasePointerCapture ??= () => undefined;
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
  // A modal sets pointer-events: none on the body while open.
  document.body.removeAttribute('style');
});

describe('Dialog (design 7.2)', () => {
  it('opens from its trigger, keeps focus inside, closes on Esc and returns focus', async () => {
    const user = userEvent.setup();
    render(
      <Dialog
        trigger={<Button>Add bank details</Button>}
        title="Bank details"
        description="Paid by bank transfer; we cover the transfer fee."
        footer={<Button variant="primary">Save</Button>}
      >
        <TextField label="IBAN" />
      </Dialog>,
    );
    const trigger = screen.getByRole('button', { name: 'Add bank details' });
    await user.click(trigger);
    const dialog = screen.getByRole('dialog', { name: 'Bank details' });
    // Opening lands on the content (the IBAN field), not on the close button.
    expect(document.activeElement).toBe(within(dialog).getByLabelText('IBAN'));
    expect(dialog.getAttribute('aria-describedby')).toBeTruthy();
    expect(dialog.contains(document.activeElement)).toBe(true);
    // Tab cycles inside: past the last control it comes back in.
    for (let i = 0; i < 5; i += 1) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
    expect(within(dialog).getByRole('button', { name: 'Close' })).toBeTruthy();
    // Esc closes the top layer first: the close button's tooltip if it has focus, then the dialog.
    await user.keyboard('{Escape}');
    if (screen.queryByRole('dialog')) await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('gives the keyboard back to where it was when no trigger opened it', async () => {
    const user = userEvent.setup();
    function Page() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <Button>Another button</Button>
          <button type="button" onClick={() => setOpen(true)}>
            Pause the wave
          </button>
          <Dialog open={open} onOpenChange={setOpen} title="Pause this wave?">
            <TextField label="Name" />
            <TextArea label="Reason" autoFocus />
          </Dialog>
        </>
      );
    }
    render(<Page />);
    const button = screen.getByRole('button', { name: 'Pause the wave' });
    for (let time = 0; time < 2; time += 1) {
      await user.click(button);
      expect(document.activeElement).toBe(screen.getByLabelText('Reason'));
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.activeElement).toBe(button);
    }
  });

  it('gives it back too when the page takes the dialog away', async () => {
    const user = userEvent.setup();
    function Page() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Give a copy
          </button>
          {open ? (
            <Dialog open title="Give a copy">
              <Button onClick={() => setOpen(false)}>Done</Button>
            </Dialog>
          ) : null}
        </>
      );
    }
    render(<Page />);
    const button = screen.getByRole('button', { name: 'Give a copy' });
    await user.click(button);
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  it('is marked for no motion inside the console, even in its portal', async () => {
    const user = userEvent.setup();
    render(
      <Animated animated={false}>
        <Dialog trigger={<Button>Open</Button>} title="Details" />
      </Animated>,
    );
    await user.click(screen.getByRole('button', { name: 'Open' }));
    const dialog = screen.getByRole('dialog', { name: 'Details' });
    expect(dialog.getAttribute('data-animated')).toBe('false');
    expect(dialog.classList.contains('sp-dialog')).toBe(true);
    expect(document.querySelector('.sp-scrim')?.getAttribute('data-animated')).toBe('false');
  });
});

describe('ConfirmDialog (design 7.2)', () => {
  it('restates a destructive action, starts on Cancel, and repeats the verb on the button', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        trigger={<Button variant="danger">Mark batch paid</Button>}
        title="Mark this batch paid?"
        restatement="Mark batch 2027-02 paid: 214 transfers, $18,240.11"
        confirmLabel="Mark paid"
        destructive
        onConfirm={onConfirm}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Mark batch paid' }));
    const dialog = screen.getByRole('dialog', { name: 'Mark this batch paid?' });
    expect(
      within(dialog).getByText('Mark batch 2027-02 paid: 214 transfers, $18,240.11'),
    ).toBeTruthy();
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }));
    // Enter on the focused Cancel closes it without confirming.
    await user.keyboard('{Enter}');
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Mark batch paid' }));
    await user.click(screen.getByRole('button', { name: 'Mark paid' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows the loader while an async confirm runs, and stays open until it settles', async () => {
    const user = userEvent.setup();
    let finish: () => void = () => undefined;
    const onConfirm = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    render(
      <ConfirmDialog
        trigger={<Button>Regenerate URL</Button>}
        title="Regenerate the overlay URL?"
        description="The old URL stops working right away. Paste the new one into OBS."
        confirmLabel="Regenerate URL"
        onConfirm={onConfirm}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Regenerate URL' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.contains(document.activeElement)).toBe(true);
    const confirm = within(dialog).getByRole('button', { name: /Regenerate URL/ });
    await user.click(confirm);
    expect(confirm.getAttribute('aria-busy')).toBe('true');
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBeTruthy();
    await act(async () => finish());
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('ConfirmDialog without a trigger', () => {
  it('opens and closes as it is told, and gives the keyboard back to where it was', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    function Page() {
      const [asking, setAsking] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setAsking(true)}>
            Show amounts
          </button>
          <ConfirmDialog
            open={asking}
            onOpenChange={setAsking}
            title="You’re live. Show your amounts?"
            confirmLabel="Show them"
            cancelLabel="Keep them hidden"
            destructive
            onConfirm={onConfirm}
          />
        </>
      );
    }
    render(<Page />);
    const button = screen.getByRole('button', { name: 'Show amounts' });
    await user.click(button);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Keep them hidden' }));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button);

    await user.click(button);
    await user.click(screen.getByRole('button', { name: 'Show them' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button);
  });
});

describe('Toast (design 6.2, 7.2)', () => {
  function Trigger({ toasts }: { toasts: ToastInput[] }) {
    const toast = useToast();
    return (
      <button type="button" onClick={() => toasts.forEach((t) => toast(t))}>
        Show
      </button>
    );
  }
  const shown = () => Array.from(document.querySelectorAll('.sp-toast[data-state="open"]'));

  it('shows a toast with its tone icon and closes it after the hold time', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(
      <ToastProvider>
        <Trigger toasts={[{ title: 'Link made.', tone: 'success' }]} />
      </ToastProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'Show' }));
    expect(screen.getByText('Link made.')).toBeTruthy();
    expect(shown()[0]?.getAttribute('data-tone')).toBe('success');
    act(() => {
      vi.advanceTimersByTime(5100);
    });
    expect(shown()).toHaveLength(0);
  });

  it('keeps an error until it is dismissed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(
      <ToastProvider>
        <Trigger toasts={[{ title: "Can't reach StreamerPay.", tone: 'danger' }]} />
      </ToastProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'Show' }));
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(shown()).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(shown()).toHaveLength(0);
  });

  it('shows at most three at once, closing the oldest', async () => {
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <Trigger toasts={['one', 'two', 'three', 'four'].map((title) => ({ title }))} />
      </ToastProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'Show' }));
    expect(MAX_TOASTS).toBe(3);
    expect(shown().map((t) => t.textContent)).toEqual([
      expect.stringContaining('two'),
      expect.stringContaining('three'),
      expect.stringContaining('four'),
    ]);
  });

  it('announces a toast politely, and an error at once', async () => {
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <Trigger
          toasts={[
            { title: 'Settings saved.', tone: 'success' },
            { title: 'Payment failed.', tone: 'danger' },
          ]}
        />
      </ToastProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'Show' }));
    const regions = await screen.findAllByRole('status');
    const live = regions.map((r) => r.getAttribute('aria-live'));
    expect(live).toEqual(expect.arrayContaining(['polite', 'assertive']));
  });
});
