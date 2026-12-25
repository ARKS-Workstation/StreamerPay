import type {
  AddressMail,
  DeletionCause,
  DeletionProblem,
  FoundPerson,
  LiftedBlock,
  PersonFacts,
  WaitingAnswer,
} from '@sp/db';

/**
 * Somebody in words for the console (plan 14.2 Messages): what they are to us, and what a founder
 * does who lets emails to one of their addresses through again (Privacy Policy 17.5).
 */

/** What a person is to us first. */
const PERSON_KIND: Readonly<Record<FoundPerson['kind'], string>> = {
  creator: 'Creator',
  lead: 'Lead',
  signup: 'Waits for a launch',
  account: 'Has an account',
};

/** What a person is to us, or was, when their account is closed. */
export const personKind = ({ kind, closed }: Pick<FoundPerson, 'kind' | 'closed'>): string =>
  !closed ? PERSON_KIND[kind] : kind === 'account' ? 'Had an account' : 'Creator, closed';

const CREATOR_STATUS: Readonly<Record<string, string>> = {
  active: 'open',
  paused: 'paused',
  suspended: 'suspended',
  closed: 'closed',
};

/** How a creator's account stands; one that this list does not know is shown by its own name. */
export const creatorStatus = ({ status }: NonNullable<PersonFacts['creator']>): string =>
  Object.hasOwn(CREATOR_STATUS, status) ? (CREATOR_STATUS[status] ?? status) : status;

export const DRAFT_STATE: Readonly<Record<WaitingAnswer['draft'], string>> = {
  writing: 'Claude is writing a draft',
  ready: 'Draft ready',
  none: 'No draft',
};

const RESEND_LIST =
  'Resend keeps a list of its own: on their site, look for the address under suppressions and remove it.';
const STILL_OUT =
  'They stay unsubscribed from invitations, news, tips and recaps, which only they can turn back on.';

/** What letting emails to an address through again does; null where nothing is blocked. */
export function unblockWords({ email, stopped }: Pick<AddressMail, 'email' | 'stopped'>) {
  switch (stopped) {
    case null:
    case 'unsubscribe':
      return null;
    case 'bounce':
      return `Everything they had turned on goes to ${email} again, receipts and codes they ask for too. An email to it bounced, so first make sure that it works and that it is theirs. ${RESEND_LIST}`;
    case 'complaint':
      return `Receipts, payout notices and codes they ask for go to ${email} again. ${STILL_OUT} They reported an email as spam, so first make sure that they want this and that the address is theirs. ${RESEND_LIST}`;
    case 'manual':
      return `One of us blocked ${email}. Everything they had turned on goes there again, receipts and codes they ask for too.`;
  }
}

/** What came of it, for the founder who asked. */
export function unblockedWords(email: string, lifted: LiftedBlock | null): string {
  if (!lifted) return `No block of ours was on ${email}. Nothing changed.`;
  return [
    `Emails go to ${email} again.`,
    ...(lifted.unsubscribed ? [STILL_OUT] : []),
    ...(lifted.because === 'manual' ? [] : [RESEND_LIST]),
  ].join(' ');
}

/** Why a founder deletes somebody's account, and what each takes. */
export const DELETION_CAUSES: Readonly<Record<DeletionCause, { label: string; says: string }>> = {
  asked: {
    label: 'They asked us to',
    says: 'In writing, from their own address. Their games go too, and they can’t get them back.',
  },
  misuse: {
    label: 'Misuse that nothing else could stop',
    says: 'Only after we wrote to them with the reason and gave them 14 days to answer (Buyer Terms 18.5). End the licences that the misuse was about first, and refund the others.',
  },
};

const list = new Intl.ListFormat('en', { type: 'conjunction' });

/** Why an account cannot be deleted, for the founder who tried; with the games in the way. */
export const DELETION_PROBLEMS: Readonly<
  Record<DeletionProblem, { status: number; message: (titles: readonly string[]) => string }>
> = {
  not_found: { status: 404, message: () => 'There is no such account, or it is deleted already.' },
  founder: { status: 409, message: () => 'The console opens with this account, so it stays.' },
  creator: {
    status: 409,
    message: () => 'This account has a creator side. Close it on the creator’s own page.',
  },
  has_games: {
    status: 409,
    message: (titles) =>
      `They would lose ${list.format(titles)}, which they paid for. End each licence that the misuse was about, or refund it, and then delete the account (Buyer Terms 18.9).`,
  },
};
