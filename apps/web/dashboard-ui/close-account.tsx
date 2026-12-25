'use client';

import type { ClosingScope } from '@sp/db';
import { Button, ConfirmDialog, useToast } from '@sp/ui/components';

import { askToClose, sayGoodbye } from './ask-to-close';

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

/**
 * Deletes somebody's account, or closes the creator side of it alone, once they have read what that
 * does (plan 9.4, design 7.2): what stops, what stays, and what they are still owed.
 */
export function CloseAccount({
  scope,
  code,
  games,
  waits,
  payable,
}: {
  scope: ClosingScope;
  code: string;
  /** They have a game of their own, which goes or stays with the rest. */
  games: boolean;
  /** Money is on its way to them, and so we have to be able to write to them. */
  waits: boolean;
  /** We have an account to pay the rest to, or there is no rest. */
  payable: boolean;
}) {
  const toast = useToast();
  const { button, question, failed } = WORDS[scope];
  const close = async () => {
    const answer = await askToClose('/dashboard/settings/close', { close: scope });
    if (!answer.ok) {
      toast({ tone: 'danger', title: answer.title ?? failed, body: answer.message });
      return;
    }
    await sayGoodbye(answer.next);
  };
  const says = [
    `Code ${code} stops working for new orders.`,
    payable
      ? 'Sales so far still clear and get paid.'
      : 'Sales so far still clear, but we have no bank account that we can pay them to.',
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
