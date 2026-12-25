'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';

import { AddressButton } from './address-button';
import { consoleRequest, LOST_QUESTION } from './console-request';
import { ReasonDialog } from './reason-dialog';

/**
 * Lets emails to an address through again after a bounce, a complaint or a founder's block, for
 * somebody who wrote to us from another one (Privacy Policy 17.5). The dialog says what goes there
 * again, and what to make sure of first.
 */
export function UnblockButton({
  address,
  says,
  onDone,
}: {
  address: string;
  /** What it does, from the server; null when no block is on the address. */
  says: string | null;
  onDone?: () => void;
}) {
  const router = useRouter();
  const [done, setDone] = useState(false);
  return (
    <AddressButton
      label="Let emails through"
      address={address}
      shown={says !== null && !done}
      dialog={({ open, onClose, onDone: say }) => (
        <ReasonDialog
          open={open}
          onOpenChange={(next) => {
            if (!next) onClose();
          }}
          title="Let emails through again?"
          restatement={says ?? ''}
          confirmLabel="Let emails through"
          onConfirm={async (reason) => {
            // Asked twice, it is done once: the second finds no block.
            const answer = await consoleRequest<{ message: string }>(
              '/console/api/people/unblock',
              { email: address, reason },
              LOST_QUESTION,
            );
            if (!answer.ok) return answer.message;
            say(answer.value.message);
            setDone(true);
            onDone?.();
            router.refresh();
            return undefined;
          }}
        />
      )}
    />
  );
}
