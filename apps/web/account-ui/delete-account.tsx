'use client';

import { Button, ConfirmDialog, useToast } from '@sp/ui/components';

import { askToClose, sayGoodbye } from '../dashboard-ui/ask-to-close';

const list = new Intl.ListFormat('en', { type: 'conjunction' });

/**
 * Deletes a buyer's account once they have read what that does (Buyer Terms 21.1; design 7.2, 7.3):
 * which games they lose, and what we keep because the law requires it.
 */
export function DeleteAccount({
  titles,
  waits,
}: {
  /** The games they lose, by name. */
  titles: readonly string[];
  /** A payment, refund or dispute is not settled, so we have to be able to write to them. */
  waits: boolean;
}) {
  const toast = useToast();
  const remove = async () => {
    const answer = await askToClose('/account/delete', {});
    if (!answer.ok) {
      const title = answer.title ?? 'We didn’t delete your account.';
      toast({ tone: 'danger', title, body: answer.message });
      return;
    }
    await sayGoodbye(answer.next);
  };
  const says = [
    titles.length > 0
      ? `You lose ${list.format(titles)}, and we can’t give ${titles.length === 1 ? 'it' : 'them'} back.`
      : null,
    'We keep your orders and receipts, as the law requires.',
    waits
      ? 'A payment, refund or dispute isn’t settled yet, so we keep your email address until it is.'
      : null,
  ];
  return (
    <ConfirmDialog
      trigger={<Button>Delete account</Button>}
      title="Delete your account?"
      description="You’re signed out everywhere, and we delete your email address, devices, playtime and support messages. This can’t be undone."
      restatement={says.filter(Boolean).join(' ')}
      confirmLabel="Delete account"
      destructive
      onConfirm={remove}
    />
  );
}
