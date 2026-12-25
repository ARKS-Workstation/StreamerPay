'use client';

import { DataTable, type Column } from '@sp/ui/components';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import { personPath } from '../lib/paths';
import styles from './console.module.css';
import { Finder } from './finder';
import { UnblockButton } from './unblock-emails';

/** A person that a search found. */
export interface PersonRow {
  id: string;
  /** Empty when no address is left of somebody whose account is closed. */
  email: string;
  name: string;
  /** What they are to us: "Creator", "Lead". */
  what: string;
  since: string;
}

/** An address that nobody has, and that something stops our emails to. */
export interface AddressFound {
  email: string;
  /** What still goes there. */
  words: string;
  /** What letting emails through again does; null when no block is on it. */
  unblock: string | null;
}

interface Found {
  people: PersonRow[];
  /** There are more than these. */
  more: boolean;
  address: AddressFound | null;
}

function inWords(typed: string, { people, more, address }: Found): string {
  if (people.length === 0) {
    return address ? `Nobody here has ${address.email}.` : `Nobody matches “${typed}”.`;
  }
  if (more) return `More than ${people.length} people match “${typed}”. Type more of it.`;
  return `${people.length === 1 ? '1 person matches' : `${people.length} people match`} “${typed}”.`;
}

const COLUMNS: readonly Column<PersonRow>[] = [
  {
    key: 'email',
    header: 'Email',
    render: (row) => (
      <Link href={personPath(row.id)} className="sp-tap">
        {row.email || 'No address left'}
      </Link>
    ),
  },
  { key: 'name', header: 'Name', render: (row) => row.name || '—' },
  { key: 'what', header: 'What they are', render: (row) => row.what },
  {
    key: 'since',
    header: 'Since',
    when: true,
    render: (row) => <span data-when="">{row.since}</span>,
  },
];

/** What our emails to an address that nobody has are up to, and the way to let them through. */
function LeftAddress({ address }: { address: AddressFound }) {
  const [done, setDone] = useState(false);
  return (
    <div className={styles.section}>
      {done ? null : (
        <p className={`t-body ${styles.address}`}>
          <bdi>{address.email}</bdi> is still on our list. {address.words}
        </p>
      )}
      <UnblockButton address={address.email} says={address.unblock} onDone={() => setDone(true)} />
    </div>
  );
}

function PeopleFound({ people, address }: Found) {
  const router = useRouter();
  return (
    <>
      {people.length > 0 ? (
        <DataTable
          label="People found"
          columns={COLUMNS}
          rows={people}
          rowId={(row) => row.id}
          compact
          onOpen={(row) => router.push(personPath(row.id))}
          empty={{ title: 'Nobody.', body: 'Try another word.' }}
        />
      ) : null}
      {address ? <LeftAddress address={address} /> : null}
    </>
  );
}

/** Finds anybody we write to or who writes to us, to open their page (plan 14.2 Messages). */
export const PersonFinder = () => (
  <Finder<Found>
    label="Find a person"
    help="By an address, a name, a handle, a code or a channel."
    path="/console/api/people/find"
    says={inWords}
    results={(found) => <PeopleFound {...found} />}
    back="Clear the search"
  />
);
