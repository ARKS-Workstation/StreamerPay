'use client';

import type { ClosingScope } from '@sp/db';
import { Button, ConfirmDialog, useToast } from '@sp/ui/components';

import type { Closed } from '../lib/own-data';

const WORDS: Record<ClosingScope, { button: string; question: string; failed: string }> = {
  account: {
    button: 'Delete account',
    question: 'Delete your account?',
    failed: 'We didn’t delete your account.',
  },
  creator: {
    button: 'Close creator account',
    question: 'Close your creator account?',
    failed: 'We didn’t close your creator account.',
  },
};

type Answer = { ok: true; next: string } | { ok: false; title?: string; message: string };

async function ask(close: ClosingScope): Promise<Answer> {
  try {
    const response = await fetch('/dashboard/settings/close', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ close }),
      credentials: 'same-origin',
    });
    if (response.ok) return { ok: true, ...((await response.json()) as Closed) };
    const refused = (await response.json().catch(() => null)) as {
      error?: { message?: string };
    } | null;
    return { ok: false, message: refused?.error?.message ?? 'That didn’t work. Try again.' };
  } catch {
    // It may have gone through, with only the answer lost on the way.
    return {
      ok: false,
      title: 'We couldn’t reach StreamerPay.',
      message: 'Reload the page to see whether it went through.',
    };
  }
}

/**
 * Deletes somebody's account, or closes the creator side of it alone, once they have read what that
 * does (plan 9.4, design 7.2): what stops, what stays, and what they are still owed.
 */
export function CloseAccount({
  scope,
  code,
  games,
  waits,
}: {
  scope: ClosingScope;
  code: string;
  /** They have a game of their own, which goes or stays with the rest. */
  games: boolean;
  /** Money is on its way to them, and so we have to be able to write to them. */
  waits: boolean;
}) {
  const toast = useToast();
  const { button, question, failed } = WORDS[scope];
  const close = async () => {
    const answer = await ask(scope);
    if (!answer.ok) {
      toast({ tone: 'danger', title: answer.title ?? failed, body: answer.message });
      return;
    }
    // In place of this page, which there is no way back to. The button waits until it is gone.
    window.location.replace(answer.next);
    await new Promise(() => undefined);
  };
  const says = [
    `Code ${code} stops working for new orders.`,
    'Sales so far still clear and get paid.',
    games && scope === 'account' ? 'Your games go too, and we can’t give them back.' : null,
    games && scope === 'creator' ? 'You keep your games.' : null,
    'We keep your sales and payout records, as the law requires, and your code and page name in case you come back.',
    waits
      ? 'There’s still money to settle, so we keep your email address until that’s done.'
      : null,
  ];
  return (
    <ConfirmDialog
      trigger={<Button>{button}</Button>}
      title={question}
      description="You’re signed out everywhere. Your page, overlay, chat commands and free copies stop, and we delete your channels, settings, streams, videos and messages."
      restatement={says.filter(Boolean).join(' ')}
      confirmLabel={button}
      destructive
      onConfirm={close}
    />
  );
}
