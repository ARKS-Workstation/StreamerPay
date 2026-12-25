'use client';

import { Button, SelectField } from '@sp/ui/components';
import { KeyRound, LogOut } from 'lucide-react';
import { useState, type ReactNode } from 'react';

import styles from './cut-off.module.css';
import { FormDialog } from './form-dialog';

/** A passkey by what tells it apart: never a key. */
export interface NamedPasskey {
  id: string;
  name: string;
}

/** An owner, as the one who signs in on this page or as another. */
export interface CutOffOwner {
  userId: string;
  email: string;
  you: boolean;
}

/**
 * Takes a passkey away for good (runbook, "A founder lost a device"): it stops working at once, and
 * every session of its owner ends, since one of them may be the thief's. Whoever ends their own has
 * ended this one, and the page, read again, leads to the sign-in.
 */
export function RevokePasskey({
  owner,
  passkeys,
  label = 'Revoke',
}: {
  owner: CutOffOwner;
  /** The one that is meant, or all that they have, to choose from. */
  passkeys: readonly NamedPasskey[];
  label?: string;
}) {
  const [asking, setAsking] = useState(false);
  const [first, ...others] = passkeys;
  if (!first) return null;
  const whose = owner.you ? 'you’re' : 'they’re';
  return (
    <>
      <Button
        variant="secondary"
        size="sm"
        icon={KeyRound}
        aria-label={`${label}: ${owner.you ? first.name : owner.email}`}
        onClick={() => setAsking(true)}
      >
        {label}
      </Button>
      {asking ? (
        <FormDialog
          title={others.length ? `Revoke a passkey of ${owner.email}?` : `Revoke “${first.name}”?`}
          description={`It stops working at once and for good, and ${whose} signed out everywhere${owner.you ? ', here too' : ''}.`}
          submitLabel="Revoke the passkey"
          destructive
          fields={['passkey']}
          read={(data) => {
            const id = others.length ? String(data.get('passkey')) : first.id;
            return {
              path: `/console/api/founders/${owner.userId}/passkeys/${encodeURIComponent(id)}/revoke`,
              body: {},
            };
          }}
          about={{}}
          onClose={() => setAsking(false)}
        >
          {others.length
            ? () => (
                <SelectField
                  label="Passkey"
                  name="passkey"
                  defaultValue={first.id}
                  options={passkeys.map(({ id, name }) => ({ value: id, label: name }))}
                />
              )
            : undefined}
        </FormDialog>
      ) : null}
    </>
  );
}

/** Ends every session of an owner: one of them may be in the wrong hands. */
export function SignOutEverywhere({ owner }: { owner: CutOffOwner }) {
  const [asking, setAsking] = useState(false);
  return (
    <>
      <Button
        variant="secondary"
        size="sm"
        icon={LogOut}
        aria-label={`Sign out everywhere: ${owner.email}`}
        onClick={() => setAsking(true)}
      >
        Sign out everywhere
      </Button>
      {asking ? (
        <FormDialog
          title={owner.you ? 'Sign out everywhere?' : `Sign ${owner.email} out everywhere?`}
          description={
            owner.you
              ? 'Every session of yours ends, here too. Your passkeys keep working.'
              : 'Every session of theirs ends at once. Their passkeys keep working.'
          }
          submitLabel="Sign out everywhere"
          destructive
          fields={[]}
          read={() => ({
            path: `/console/api/founders/${owner.userId}/sign-out-everywhere`,
            body: {},
          })}
          about={{}}
          onClose={() => setAsking(false)}
        />
      ) : null}
    </>
  );
}

/** What can be done about an owner, side by side while there is room. */
export const CutOff = ({ children }: { children: ReactNode }) => (
  <span className={styles.actions}>{children}</span>
);
