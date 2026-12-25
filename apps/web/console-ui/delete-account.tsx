'use client';

import { Button, SelectField, useToast } from '@sp/ui/components';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import { DELETION_CAUSES } from '../chrome/person-copy';
import { FormDialog } from './form-dialog';

const CAUSES = Object.entries(DELETION_CAUSES);

/**
 * Deletes the account of somebody who is no creator (Buyer Terms 18.4 and 18.9; Privacy Policy 22.2),
 * as if they had pressed the button on their own page. Without their address there is no page about
 * them any more, so it leads back to the messages.
 */
export function DeleteAccount({ userId }: { userId: string }) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [cause, setCause] = useState('');
  const picked = CAUSES.find(([value]) => value === cause)?.[1];
  return (
    <div>
      <Button
        onClick={() => {
          setCause('');
          setOpen(true);
        }}
      >
        Delete account
      </Button>
      {open ? (
        <FormDialog
          title="Delete this account?"
          description="They’re signed out everywhere. We delete their email address, devices, playtime and support messages, and keep their orders, refunds and disputes. While one of those isn’t settled, their address stays."
          submitLabel="Delete account"
          destructive
          fields={['cause']}
          read={() =>
            picked
              ? { path: `/console/api/people/${userId}/delete`, body: { cause } }
              : { errors: { cause: 'Pick one.' } }
          }
          about={{ has_games: 'cause' }}
          onClose={() => setOpen(false)}
          onDone={() => {
            toast({ tone: 'success', title: 'The account is deleted.' });
            router.replace('/console/messages');
          }}
        >
          {(errors) => (
            <SelectField
              label="Why"
              name="cause"
              value={cause}
              options={[
                { value: '', label: 'Pick one' },
                ...CAUSES.map(([value, { label }]) => ({ value, label })),
              ]}
              onChange={(event) => setCause(event.target.value)}
              {...(picked ? { help: picked.says } : {})}
              {...errors.cause}
            />
          )}
        </FormDialog>
      ) : null}
    </div>
  );
}
