'use client';

import { Button, TextField } from '@sp/ui/components';
import { useRef, useState, type FormEvent, type ReactNode } from 'react';

import { consoleRequest, LOST_QUESTION } from './console-request';
import styles from './console.module.css';
import { LeadList, type LeadListRow } from './lead-import';

interface Found {
  typed: string;
  leads: LeadListRow[];
  /** There are more than these. */
  more: boolean;
}

function inWords({ typed, leads, more }: Found): string {
  if (leads.length === 0) return `No lead matches “${typed}”.`;
  if (more) return `More than ${leads.length} leads match “${typed}”. Type more of it.`;
  return `${leads.length === 1 ? '1 lead matches' : `${leads.length} leads match`} “${typed}”.`;
}

/**
 * Finds a lead by an address, a name or a channel (plan 14.2 Leads). What it finds takes the place
 * of the whole list, `children`, until the founder asks for that again.
 */
export function LeadFinder({ children }: { children: ReactNode }) {
  const form = useRef<HTMLFormElement>(null);
  const [found, setFound] = useState<Found | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const showAll = () => {
    form.current?.reset();
    form.current?.querySelector('input')?.focus();
    setFound(null);
    setError(null);
  };
  const find = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const typed = String(new FormData(event.currentTarget).get('find') ?? '').trim();
    if (!typed) {
      showAll();
      return;
    }
    setBusy(true);
    const answer = await consoleRequest<Omit<Found, 'typed'>>(
      '/console/api/leads/find',
      { find: typed },
      LOST_QUESTION,
    );
    setBusy(false);
    setError(answer.ok ? null : answer.message);
    if (answer.ok) setFound({ typed, ...answer.value });
  };

  return (
    <>
      <form ref={form} onSubmit={(event) => void find(event)} role="search" noValidate>
        <TextField
          label="Find a lead"
          name="find"
          help="By an address, a name or a channel."
          autoComplete="off"
          maxLength={200}
          action={
            <Button type="submit" loading={busy}>
              Find
            </Button>
          }
          {...(error ? { error } : {})}
        />
      </form>
      <p role="status" className={found ? `t-body-sm ${styles.found}` : 'sp-visually-hidden'}>
        {found ? inWords(found) : ''}
      </p>
      {found ? (
        <>
          {found.leads.length > 0 ? <LeadList label="Leads found" rows={found.leads} /> : null}
          <div>
            <Button size="sm" onClick={showAll}>
              Show all leads
            </Button>
          </div>
        </>
      ) : (
        children
      )}
    </>
  );
}
