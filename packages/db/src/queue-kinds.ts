import { NOTICE_DAYS, REFUND_REVIEW_DAYS } from '@sp/config';
import {
  BREACH_CLAUSES,
  LICENCE_BREACHES,
  REPLY_CATEGORIES,
  stepDay,
  SUPPORT_TOPIC_NAMES,
  THREAD_TOPICS,
  URGENT_FOR_PERSON,
  VARIANT_HARMS,
  type Keyring,
  type ReplyCategory,
  type UrgentForPerson,
  type VariantHarm,
  type VariantResults,
} from '@sp/domain';
import type postgres from 'postgres';
import { z } from 'zod';

import { addressesWeWriteTo } from './accounts';
import { answerEvidence, answerStart, draftState, sendAnswer } from './answers';
import { caseForQueue, markCaseLooked } from './case-record';
import type { CrashLogReader } from './copy-details';
import { DecisionRefused } from './decision-refused';
import { confirmFlag, flagDetail, releaseFlag } from './flag-decisions';
import { licenceCaseForQueue, markLicenceLooked, type PersonLicence } from './licence-record';
import type { TransactionalQueue } from './messages';
import { faultNow } from './money-checks';
import { followOrder } from './order-state';
import {
  acceptMatches,
  caseEvidence,
  caseReadUpTo,
  mayBeAsked,
  voidInvitation,
} from './referral-cases';
import { approveRequest, declineRequest } from './refund-decisions';
import { refundEvidenceOfCopy } from './refund-evidence';
import { BY_THE_RULES, notCounted } from './refund-order';
import { partEvidence, refundByHand, refundEvidence } from './refunds';
import {
  clearPayee,
  endPayeeHold,
  holdPayee,
  PAYEE_HOLDS,
  payeeToCheck,
  type PayeeHoldItem,
  type PayeeHoldReason,
  type PayeeToCheck,
} from './payee-record';
import type { WatchedChange } from './payout-details';
import {
  closeReply,
  getReply,
  labelReply,
  REPLY_CATEGORY_NAMES,
  replyEvidence,
} from './reply-record';
import type { FOUNDER_QUEUE_KINDS } from './schema/monitoring';
import { REFERRAL_MATCHES } from './schema/people';
import type { CreatorLedgerFigures } from './shown-money';
import { matchedByNow } from './stripe-balance';
import { supportAddress } from './support';
import {
  closeSupport,
  sendSupportAnswer,
  supportEvidence,
  supportReadUpTo,
  supportStart,
} from './support-answers';
import { getVariant, retireVariantWithin, variantEvidence } from './variants';

/**
 * What can be in the founder queue (plan 14.2, P36), one definition per kind: the evidence it must
 * come with, whether a founder is told at once, what happens if nobody decides, and the decisions
 * it offers with what each one says and does. `founder-queue.ts` opens, decides and defaults items
 * by these definitions, the console draws them, and a new kind of item is one more entry here (and
 * in the CHECK of `founder_queue_items.kind`).
 *
 * Evidence is written by strangers as often as by us. Schemas clip long text rather than refuse it,
 * so an item is never lost to its own evidence, and everything here is plain text for the console
 * to show as text.
 */

export type FounderQueueKind = (typeof FOUNDER_QUEUE_KINDS)[number];

/** One value in the evidence, by what it is, so the console shows it the way the reader reads it. */
export type EvidenceValue =
  | { text: string }
  /** An ID or a code, set in mono. */
  | { code: string }
  /** US cents. */
  | { cents: number }
  /** A moment (ISO 8601), shown in the reader's time zone. */
  | { at: string }
  /** A streamer by their ID, shown as `text` with a link to their profile: in a `detail` only. */
  | { creator: string; text: string }
  /** Anybody with an account, by its ID, shown as `text` with a link to their page: in a `detail` only. */
  | { person: string; text: string };

export interface EvidenceRow {
  label: string;
  value: EvidenceValue;
}

/** A collapsible part of an item's evidence: rows, a block of text, or both. */
export interface EvidenceSection {
  heading: string;
  rows?: readonly EvidenceRow[];
  text?: string;
}

/** What a kind reads its `detail` with. */
export interface DetailSources {
  sql: postgres.Sql;
  /** Opens what is sealed, such as the words of a reply. */
  sealing: Keyring;
  /** Reads the logs that games send after a crash; null where there is no key for them. */
  crashLogs?: CrashLogReader | null;
  /** When the founder looks; now unless said. */
  now?: Date;
}

/** An email that a founder writes to the person an item is about, as it goes out. */
export interface Letter {
  subject: string;
  /** Its paragraphs, with every slot filled. */
  text: string;
  /** The first name under it. */
  signature: string;
}

/** What a founder starts a letter from. */
export interface LetterStart {
  /** The address it goes to. */
  to: string;
  subject: string;
  /** A draft, with slots; empty when there is none. */
  text: string;
  signature: string;
  /** What to know about the draft, or why there is none, a sentence each. */
  notes: readonly string[];
  /** A draft that broke the rules for our emails: shown, never put into the letter. */
  rejected: {
    text: string;
    problems: readonly { kind: string; found: string }[];
  } | null;
  /** A draft is still on its way. */
  waiting: boolean;
  /** Why nothing can be sent, in a sentence; null when a letter can go. */
  blocked: string | null;
  /** What the slots about the person are filled with (11.5). */
  facts: {
    /** YYYY-MM-DD. */
    formDate: string | null;
    figures: CreatorLedgerFigures | null;
  };
}

/** A letter and what sending it takes. */
export interface LetterToSend extends Letter {
  /** What the draft check still finds in it, by kind, which the founder has seen and accepted. */
  accepted: readonly string[];
  queue: TransactionalQueue;
  sealing: Keyring;
  requestId: string;
}

/** How the reader writes money and dates; the console passes its own. */
export interface EvidenceFormat {
  money: (cents: number) => string;
  date: (iso: string) => string;
}

/** What `apply` gets: the transaction that records the decision, and what was decided about. */
export interface DecisionContext<E> {
  tx: postgres.TransactionSql;
  itemId: string;
  subject: string;
  /** What follows the subject's colon. */
  subjectId: string;
  evidence: E;
  /** The answer to the decision's own question, when it asks one. */
  choice: string | null;
  /** The founder who decided; null when the rule did. */
  founderId: string | null;
  /** What the founder wrote, for a decision that sends it. */
  letter: LetterToSend | null;
  /** Why, in the founder's words; null when they gave none, or the rule decided. */
  reason: string | null;
  now: Date;
  /** Opens the item by which a founder ends the hold that this decision places. */
  openHold: (item: PayeeHoldItem) => Promise<void>;
}

/** One question a decision asks: a list to pick one answer from. */
export interface DecisionChoice<E> {
  label: string;
  options: readonly { value: string; label: string; says: string }[];
  /** The answer picked to begin with, or null for none. */
  initial: (evidence: E) => string | null;
}

export interface QueueDecision<E> {
  /** The button, and the button that confirms it: a verb first (design 7.2). */
  label: string;
  /** What was decided, for the outcome and the digest: 'Refund approved'. */
  done: string;
  /** What happens, exactly, for the confirm dialog (design 7.2). */
  says: (evidence: E, format: EvidenceFormat) => string;
  /** It refuses, stops or takes something back: a danger button. */
  destructive?: boolean;
  /**
   * It is made elsewhere in the console, by something that settles the item (`settleQueueItems`): no
   * button offers it here, and nobody can make it here.
   */
  elsewhere?: boolean;
  /** Whether the founder must say why; whatever they say is kept in the audit log. */
  reason: 'required' | 'optional';
  /** What to write there and what not, or who else reads it: the console says so under the field. */
  reasonHelp?: string;
  /** It lets money go, so the founder confirms it with their passkey (design 8.2). */
  passkey?: boolean;
  choice?: DecisionChoice<E>;
  /**
   * It sends an email that the founder writes: what they start from, read as they open the item.
   * Null when there is nobody left to write to.
   */
  letter?: (
    sources: DetailSources,
    subjectId: string,
    founder: { id: string; now: Date },
  ) => Promise<LetterStart | null>;
  /**
   * What it changes, in the transaction that records the decision: if it throws, nothing was
   * decided. It only writes rows; a slow or outside step (a refund at Stripe, an email) belongs to
   * the job that watches those rows. What it returns is added to the audit row.
   */
  apply?: (context: DecisionContext<E>) => Promise<Record<string, unknown> | undefined>;
}

export interface QueueRule<E> {
  /** The decision the rule makes when no founder has. */
  decision: string;
  /** Days from opening to the deadline, or null when the rule does not apply to this evidence. */
  days: (evidence: E) => number | null;
  /**
   * Asked again at the deadline: why the rule must not decide after all, or null. The item then
   * loses its default and waits for a founder.
   */
  blocked?: (
    sql: postgres.Sql | postgres.TransactionSql,
    subjectId: string,
  ) => Promise<string | null>;
}

interface KindDefinition<E extends object> {
  /** What founders call it: 'Refund review'. */
  label: string;
  /** What its subjects start with: 'refund' for 'refund:<id>'. */
  subjects: readonly string[];
  /**
   * True when a subject is one event, so a second item about it is never opened, even after the
   * first was decided (a job that finds it again changes nothing).
   */
  once: boolean;
  evidence: z.ZodType<E>;
  /** One line for the list. */
  title: (evidence: E) => string;
  show: (evidence: E) => EvidenceSection[];
  /**
   * What is too private to copy into the queue, or may have changed since: read as a founder opens
   * the item, and shown before what `show` makes of the evidence. A subject that is gone, or that
   * cannot be opened, is said in words.
   */
  detail?: (sources: DetailSources, subjectId: string) => Promise<EvidenceSection[]>;
  /**
   * How far `detail` had got when it was read, as a word that is another once there is more: for a
   * conversation that can go on while its item is open. A decision made on less is refused, so
   * nobody closes or answers what they have not read. Whatever adds to it locks the open item
   * first, as a decision does.
   */
  readUpTo?: (sql: postgres.Sql | postgres.TransactionSql, subjectId: string) => Promise<string>;
  /** Founders are told at once, not at the weekly review. */
  urgent?: (evidence: E) => boolean;
  /** What happens without a decision, where that is not nothing. */
  undecided?: (evidence: E) => string;
  rule?: QueueRule<E>;
  decisions: Readonly<Record<string, QueueDecision<E>>>;
  /**
   * The task in docs/PROGRESS.md that opens these items and adds what their decisions do (`apply`);
   * until then a decision is only recorded. A test fails once that task is done and this is still
   * here.
   */
  effectIn?: string;
}

/**
 * A kind as the queue uses it: the same definition, whose functions take stored evidence and check
 * it first. Generic only in what its evidence must be, so callers that open items are typed.
 */
export interface QueueKind<E = unknown> {
  readonly label: string;
  readonly subjects: readonly string[];
  readonly once: boolean;
  readonly evidence: z.ZodType<E>;
  readonly title: (evidence: unknown) => string;
  readonly show: (evidence: unknown) => EvidenceSection[];
  readonly detail:
    ((sources: DetailSources, subjectId: string) => Promise<EvidenceSection[]>) | null;
  readonly readUpTo: NonNullable<KindDefinition<object>['readUpTo']> | null;
  readonly urgent: (evidence: unknown) => boolean;
  readonly undecided: ((evidence: unknown) => string) | null;
  readonly rule: {
    decision: string;
    days: (evidence: unknown) => number | null;
    blocked: (
      sql: postgres.Sql | postgres.TransactionSql,
      subjectId: string,
    ) => Promise<string | null>;
  } | null;
  readonly decisions: Readonly<Record<string, QueueDecision<unknown>>>;
  readonly effectIn: string | null;
}

export type QueueKinds = Readonly<Record<FounderQueueKind, QueueKind>>;

/** Decision and choice names, as `founder_queue_items.resolution` holds them. */
const NAME = /^[a-z][a-z_]*$/;

/** Checks a definition and makes the kind the queue uses. */
export function queueKind<E extends object>(definition: KindDefinition<E>): QueueKind<E> {
  const { rule, undecided } = definition;
  const names = Object.keys(definition.decisions);
  const choices = Object.values(definition.decisions).flatMap(
    (decision) => decision.choice?.options.map((option) => option.value) ?? [],
  );
  for (const name of [...names, ...choices]) {
    if (!NAME.test(name)) throw new Error(`${definition.label}: "${name}" is not a decision name`);
  }
  const ruled = rule ? definition.decisions[rule.decision] : undefined;
  if (rule && (!ruled || ruled.choice || ruled.letter)) {
    throw new Error(`${definition.label}: the rule makes a decision it does not offer`);
  }
  const read = (evidence: unknown): E => definition.evidence.parse(evidence);
  return {
    label: definition.label,
    subjects: definition.subjects,
    once: definition.once,
    evidence: definition.evidence,
    title: (evidence) => definition.title(read(evidence)),
    show: (evidence) => definition.show(read(evidence)),
    detail: definition.detail ?? null,
    readUpTo: definition.readUpTo ?? null,
    urgent: (evidence) => definition.urgent?.(read(evidence)) ?? false,
    undecided: undecided ? (evidence) => undecided(read(evidence)) : null,
    rule: rule
      ? {
          decision: rule.decision,
          days: (evidence) => rule.days(read(evidence)),
          blocked: async (sql, subjectId) => (await rule.blocked?.(sql, subjectId)) ?? null,
        }
      : null,
    decisions: Object.fromEntries(
      Object.entries(definition.decisions).map(
        ([name, decision]): [string, QueueDecision<unknown>] => {
          const { choice, letter, apply } = decision;
          return [
            name,
            {
              label: decision.label,
              done: decision.done,
              says: (evidence, format) => decision.says(read(evidence), format),
              destructive: decision.destructive ?? false,
              elsewhere: decision.elsewhere ?? false,
              reason: decision.reason,
              ...(decision.reasonHelp ? { reasonHelp: decision.reasonHelp } : {}),
              passkey: decision.passkey ?? false,
              ...(choice
                ? {
                    choice: {
                      label: choice.label,
                      options: choice.options,
                      initial: (evidence: unknown) => choice.initial(read(evidence)),
                    },
                  }
                : {}),
              ...(letter ? { letter } : {}),
              ...(apply
                ? {
                    apply: (context: DecisionContext<unknown>) =>
                      apply({ ...context, evidence: read(context.evidence) }),
                  }
                : {}),
            },
          ];
        },
      ),
    ),
    effectIn: definition.effectIn ?? null,
  };
}

/** Text cut to `max` characters, ending in an ellipsis when something was cut. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  // Never half of a character outside the Basic Multilingual Plane.
  return `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;
}

/** One line of at most `max` characters: line breaks and runs of spaces become one space. */
export const evidenceLine = (max = 200) =>
  z
    .string()
    .overwrite((text) => clip(text.replace(/\s+/g, ' ').trim(), max))
    .min(1);

/** A block of text of at most `max` characters, its line breaks kept. */
export const evidenceText = (max = 20_000) => z.string().overwrite((text) => clip(text, max));

const evidenceValue: z.ZodType<EvidenceValue> = z.union([
  z.strictObject({ text: evidenceText(2_000) }),
  z.strictObject({ code: evidenceLine() }),
  z.strictObject({ cents: z.int() }),
  z.strictObject({ at: z.iso.datetime({ offset: true }) }),
]);

/** Rows whose labels only the opener knows: what a fraud rule or a ledger check found. */
const facts = z
  .array(z.strictObject({ label: evidenceLine(60), value: evidenceValue }))
  .max(40)
  .readonly();

const uuid = z.uuid();

const SUPPORT_FLAG: Readonly<Record<UrgentForPerson, string>> = {
  law: 'It speaks of the law, a lawyer or an authority.',
  safety: 'It speaks of somebody who is unwell, hurt or in danger.',
  child: 'It speaks of a child, or may come from one.',
  security: 'It speaks of a payment they did not make, or of somebody else in their account.',
};

const REVIEW_PATH = {
  not_working: "The game doesn't work",
  legal_rights: 'Legal rights',
  no_playtime: 'No playtime data after 48 hours',
  unclear_playtime: 'Playtime that we could not count',
} as const;

const REFUND_CAUSE = {
  asked: 'The buyer asked for it',
  paid_twice: 'They had paid for the game before',
  fraud_warning: 'A card network called the card stolen',
  account_deleted: 'They had deleted their account before the payment came',
  other: 'Made by hand at Stripe',
} as const;

const IDENTITY_MATCH = {
  bank_account: 'Same bank account',
  card: 'Same card',
  bank_account_alike: 'Same end of the bank account number',
  payout_name: 'Same payout name',
  device: 'Same device',
  ip: 'Same IP address within 30 days',
} as const;

/** What the owner of a copy has written since we told them that its licence will end. */
function wroteSince({ thread, case: about }: PersonLicence): string {
  const [here, elsewhere] = [thread?.theirs ?? 0, about?.elsewhere.messages ?? 0];
  if (here + elsewhere === 0) return 'Nothing';
  const messages = `${here + elsewhere} ${here + elsewhere === 1 ? 'message' : 'messages'}`;
  if (elsewhere === 0) return messages;
  return `${messages}, ${here === 0 ? '' : `${elsewhere} of them `}in another conversation`;
}

/** Names from code as a line to read: `money_dispute` and `payouts` are 'Money dispute, payouts'. */
function namesLine(names: readonly string[]): string {
  const line = names.join(', ').replaceAll('_', ' ');
  return `${line.charAt(0).toUpperCase()}${line.slice(1)}`;
}

/** What goes with each category that a founder files a reply under (plan 11.3 step 5). */
const SORTED_AS: Readonly<Record<ReplyCategory, string>> = {
  interested:
    'A lead gets the email with the sign-in button, unless they had it before or our emails to them have stopped.',
  question:
    "It comes back to the queue within a minute with a draft of an answer, for you to edit and send. From an address we don't know, nothing more happens. A lead's sequence ends.",
  sent_channel_link:
    'We keep the channel, and a lead gets the email with the sign-in button, unless they had it before or our emails to them have stopped.',
  not_a_streamer: 'A lead is closed and gets nothing more. Nothing is sent.',
  unsubscribe:
    'We stop writing to them, at every address we have for them. Only they can turn it back on.',
  hostile: "Nothing is sent. A lead's sequence ends.",
  auto_reply: "Nobody wrote this: nothing is sent, and a lead's sequence goes on.",
  other: "Nothing is sent. A lead's sequence ends.",
};

/** What a founder can file a reply under. */
const CATEGORY_CHOICE = {
  label: 'What they want',
  options: REPLY_CATEGORIES.map((category) => ({
    value: category,
    label: REPLY_CATEGORY_NAMES[category],
    says: SORTED_AS[category],
  })),
};

/** Why a case about a streamer's account waits for a founder, and what to do about it. */
const CASE_WAITS = {
  fix_over: {
    title: 'Did they fix it?',
    what: 'The days that our warning gave them are over. If they fixed it, settle the warning. If not, you can suspend the account.',
  },
  review: {
    title: 'A review is open',
    what: 'We look at a suspended account once a week. Finish the review as soon as you can: their payouts are on hold until then.',
  },
  deadline: {
    title: 'A review has to be over soon',
    what: 'We promised to finish a review in time. Finish it, or tell them what we are waiting for.',
  },
  confirmed: {
    title: 'Did they fix it?',
    what: 'The account is suspended, and the review is over. If the reason is gone, end the suspension.',
  },
  closing: {
    title: 'An account is about to close',
    what: 'They still have time to fix it. If they did, end the suspension, and the account stays open.',
  },
  closing_due: {
    title: 'An account can be closed',
    what: 'The day that we gave them has come. Close the account, or call it off.',
  },
} as const;

type CaseWaits = keyof typeof CASE_WAITS;
const caseWaits = Object.keys(CASE_WAITS) as [CaseWaits, ...CaseWaits[]];

/** What the day of a case's step is called. */
const CASE_DAYS = {
  fix: 'They have until',
  fix_over: 'Their time was over on',
  review: 'The review has to be over by',
  confirmed: 'The review was over on',
  closing: 'It closes on',
  closing_due: 'It could be closed from',
  ended: 'The case ended on',
} as const;

/** What people did after emails from one wording, or from several. */
const variantResults = z.strictObject({
  sends: z.int().positive(),
  harmed: z.int().nonnegative(),
  paused: z.int().nonnegative(),
});

const HARM_WORDS: Readonly<Record<VariantHarm, { title: string; what: string; row: string }>> = {
  harmed: {
    title: 'More people leave after',
    what: 'unsubscribe or report spam',
    row: 'Unsubscribed or reported spam',
  },
  paused: {
    title: 'More people pause our emails after',
    what: 'pause our emails',
    row: 'Paused our emails',
  },
};

/** '5 of 42 (11.9%)' */
const shareOf = (harm: VariantHarm, results: VariantResults) =>
  `${results[harm]} of ${results.sends} (${Math.round((results[harm] * 1000) / results.sends) / 10}%)`;

/** What each change that a thief may have made reads like to a founder (`new_details`). */
const WATCHED: Readonly<Record<WatchedChange, { title: string; label: string; text: string }>> = {
  under_way: {
    title: 'New bank details while a payout is on its way',
    label: 'Changed',
    text: 'A payout that is approved goes to the account that they had before. If somebody else had got in and gave that one, the streamer has just put it right, and the money is on its way to the thief. It goes out unless you take it out of its batch.',
  },
  new_address: {
    title: 'New bank details after a new address',
    label: 'New address',
    text: 'The account got another email address before these details. Our emails about them went to the new address.',
  },
  new_sign_in: {
    title: 'New bank details after a new sign-in',
    label: 'New sign-in',
    text: 'Another Twitch or Google account signed in before these details, because it has the same email address. Somebody who got into the streamer’s mailbox could do both.',
  },
  we_changed: {
    title: 'New bank details after we changed how they sign in',
    label: 'We changed it',
    text: 'One of us changed how they sign in before these details, because somebody asked for that in the streamer’s name. Look at how they proved that it was them.',
  },
  came_back: {
    title: 'New bank details after the account came back',
    label: 'Came back',
    text: 'The account was closed. Then somebody came back to it with the same Twitch or Google account, and gave new bank details. Our emails go to the address that the Twitch or Google account had by then. Somebody who got into that account could do all of this.',
  },
  shared_account: {
    title: 'One bank account for several streamers',
    label: 'Found',
    text: 'Other streamers gave the very same account. Families and agencies do that, and so does one person with several accounts, or somebody who got into the accounts of others. This alone holds nothing.',
  },
};

/** Two streamers with one account hold nothing by themselves (`isShared` in `payout-details.ts`). */
const holdsNothing = ({ reasons }: { reasons: readonly { why: WatchedChange }[] }): boolean =>
  reasons.every(({ why }) => why === 'shared_account');

const PLATFORM_NAMES = { twitch: 'Twitch', google: 'Google' } as const;

/** What a founder writes about a person's name or papers is kept for good, so little of it belongs there. */
const HOW_NOT_WHAT =
  'Say how you decided, without birth dates, names or document numbers. It’s kept for good.';

/** What each hold that only a founder ends reads like to them (`payee_hold`). */
const HELD_PAYEE: Readonly<
  Record<PayeeHoldReason, { title: string; why: string; text: string; ends: string }>
> = {
  sanctions_match: {
    title: 'Payouts held for a sanctions match',
    why: 'A name that may be on a sanctions list',
    text: `Ask them for what rules the match out, such as their date and place of birth, and compare it with the list. We promised to be done within ${NOTICE_DAYS.review} days, or to tell them what we still wait for. End the hold once you are sure that they are somebody else.`,
    ends: 'They are not the person on the list. Every name that they gave counts as checked, unless it has an open item of its own. Their payouts go on with the next batch, unless something else holds them. If this month’s batch is still a draft, refresh it to take them in.',
  },
  details_check: {
    title: 'Payouts held until we know whose bank details they go to',
    why: 'Bank details that may not be theirs',
    text: 'Ask the streamer on their channel, not by email, whether they gave these details. If they did not, have them secure their mailbox and their Twitch or Google account first. Then, on their page under Creators, use “Change how they sign in”: give the account the address of a mailbox that only they have, and take their Twitch and Google accounts off in the same step, since the thief’s may be one of them. That signs everybody out. The streamer signs in again with the account that has that address, and gives their own details. Then end the hold.',
    ends: 'The bank details that count now are the streamer’s own. They need no link in an email any more. Their payouts go on with the next batch, unless something else holds them. If this month’s batch is still a draft, refresh it to take them in.',
  },
};

/** Said first where nobody could be told of the details: our email with the link came back. */
const UNREACHED =
  'Our email with the link to these first bank details did not arrive, so nothing has told the streamer of them. Their payouts are on hold by themselves.';

/**
 * What a founder reads of a payee, by some details of theirs or as the streamer: the name, the ones
 * around it, when the details were given and whether anybody confirmed them, who else gave the same
 * account, and what holds their payouts.
 */
async function payeeSections(sql: postgres.Sql, id: string): Promise<EvidenceSection[]> {
  const payee = await payeeToCheck(sql, id);
  if (!payee) return [{ heading: 'The payee', text: 'They have given no bank details yet.' }];
  const { former, newest, underWay, held, givenAt, countsSince, sharedWith } = payee;
  const other = (label: string, who: PayeeToCheck['former']) =>
    who ? [{ label, value: { text: `${who.name}, ${who.country}` } }] : [];
  return [
    {
      heading: 'The payee',
      rows: [
        { label: 'Name', value: { text: payee.name } },
        { label: 'Country', value: { code: payee.country } },
        { label: 'Streamer', value: { code: payee.handle } },
        { label: 'Given', value: { at: givenAt.toISOString() } },
        {
          label: 'Counts since',
          value: countsSince
            ? { at: countsSince.toISOString() }
            : { text: 'Nobody has opened the link in our email yet' },
        },
        ...other('Before', former),
        ...other('Now', newest),
      ],
      ...(newest ? { text: 'They have given other details since. Those count now.' } : {}),
    },
    ...(sharedWith.length > 0
      ? [
          {
            heading: 'The same account',
            rows: sharedWith.map((handle) => ({ label: 'Also given by', value: { code: handle } })),
          },
        ]
      : []),
    ...(underWay
      ? [
          {
            heading: 'A payout goes to the account before this one',
            rows: [
              { label: 'Amount', value: { cents: underWay.cents } },
              { label: 'Batch', value: { code: underWay.batch } },
            ],
            text: 'It was approved with that one. If it was not the streamer’s own, hold their payouts here, and take this one out of the batch under Payouts before our bank has it.',
          },
        ]
      : []),
    ...held.map(({ reason, since, unreached, placed }) => ({
      heading: 'Their payouts are on hold',
      rows: [
        { label: 'Since', value: { at: since.toISOString() } },
        { label: 'For', value: { text: HELD_PAYEE[reason].why } },
        ...placed.flatMap(({ name, why }) => [
          ...(name ? [{ label: 'The name then', value: { text: name } }] : []),
          ...(why ? [{ label: 'A founder wrote', value: { text: why } }] : []),
        ]),
      ],
      ...(unreached ? { text: UNREACHED } : {}),
    })),
  ];
}

/** Holds the payouts of whoever the item is about, and opens the item by which that ends. */
async function holdFor(
  reason: PayeeHoldReason,
  { tx, subjectId, founderId, now, openHold }: DecisionContext<unknown>,
): Promise<undefined> {
  const actor = `founder:${founderId ?? ''}`;
  const item = await holdPayee(tx, { profileId: subjectId, reason, actor, now });
  if (item) await openHold(item);
}

/** Every kind of item, by the names `founder_queue_items.kind` accepts. */
export const QUEUE_KINDS = {
  /** A fraud rule fired (plan 13). What it holds stays held until a founder decides (P36). */
  fraud_flag: queueKind({
    label: 'Fraud flag',
    subjects: ['order', 'creator', 'code'],
    once: false,
    evidence: z.strictObject({
      /** What the rule saw, in one line. */
      summary: evidenceLine(),
      facts,
      /** The founders have to hear of it at once. */
      urgent: z.boolean().optional(),
    }),
    title: ({ summary }) => summary,
    urgent: ({ urgent = false }) => urgent,
    show: ({ summary, facts: rows }) => [{ heading: 'What the rule saw', text: summary, rows }],
    detail: ({ sql }, id) => flagDetail(sql, id, new Date()),
    decisions: {
      release: {
        label: 'Release',
        done: 'Released',
        says: () =>
          'Nothing was wrong: payouts and sales that were held for it are released, and the streamer can get the full tier.',
        reason: 'optional',
        apply: ({ tx, subject, subjectId, founderId, now }) =>
          releaseFlag(tx, { subject, subjectId, founderId, now }),
      },
      confirm: {
        label: 'Confirm fraud',
        done: 'Fraud confirmed',
        says: () =>
          'It was fraud: whatever is on hold for it stays there. After a flag about a streamer or a code of theirs, they move to the limited tier and read so. To take back sales, or to warn or suspend somebody, go to the streamer’s page.',
        destructive: true,
        reason: 'required',
        apply: ({ tx, subject, subjectId, founderId, now }) =>
          confirmFlag(tx, { subject, subjectId, founderId, now }),
      },
    },
  }),

  /**
   * A refund request on the review path (6.6). P36 part 1: approved after three days without a
   * decision, since a refund costs less than a lost dispute, unless the buyer already had a refund or
   * the order carries a fraud flag. Nor is one that a founder has declined before: only a person takes
   * their no back (Refund Policy 8.3).
   */
  review_refund: queueKind({
    label: 'Refund review',
    subjects: ['refund'],
    once: true,
    evidence: z.strictObject({
      order_id: uuid,
      game: evidenceLine(80),
      amount_cents: z.int().positive(),
      paid_at: z.iso.datetime({ offset: true }),
      path: z.enum(['not_working', 'legal_rights', 'no_playtime', 'unclear_playtime']),
      minutes_played: z.int().nonnegative().nullable(),
      /** What a device told us of on top of that, and we could not count (Refund Policy 6.5). */
      refused_minutes: z.int().nonnegative().optional(),
      /** What our rules say, and for which day of asking. */
      rules: z
        .strictObject({
          asked_at: z.iso.datetime({ offset: true }),
          say: z.enum(Object.keys(BY_THE_RULES) as [keyof typeof BY_THE_RULES]),
        })
        .optional(),
      /** A founder said no to a request for this order before, and why. */
      declined: z
        .strictObject({ at: z.iso.datetime({ offset: true }), why: evidenceText() })
        .optional(),
      /** Refunds this buyer has had before. */
      earlier_refunds: z.int().nonnegative(),
      /** The order carries a fraud flag. */
      flagged: z.boolean(),
      /** The buyer's own words, if they wrote any. */
      message: evidenceText().nullable(),
      /** They let us look at the crash logs and system details that the game sent (Refund Policy 7.4). */
      with_details: z.boolean().optional(),
      /** Crash logs and system details (6.6). */
      attached: z
        .array(z.strictObject({ heading: evidenceLine(80), text: evidenceText() }))
        .max(5)
        .readonly(),
    }),
    title: ({ game, path }) => `${game}: ${REVIEW_PATH[path].toLowerCase()}`,
    detail: ({ sql, crashLogs = null }, refundId) => refundEvidenceOfCopy(sql, refundId, crashLogs),
    show: (e) => [
      {
        heading: 'The request',
        rows: [
          { label: 'Why', value: { text: REVIEW_PATH[e.path] } },
          { label: 'Game', value: { text: e.game } },
          { label: 'Amount', value: { cents: e.amount_cents } },
          { label: 'Bought', value: { at: e.paid_at } },
          {
            label: 'Playtime',
            value: { text: e.minutes_played === null ? 'No data' : `${e.minutes_played} minutes` },
          },
          ...(e.refused_minutes
            ? [{ label: 'Not counted', value: { text: notCounted(e.refused_minutes) } }]
            : []),
          ...(e.rules
            ? [
                { label: 'First asked', value: { at: e.rules.asked_at } },
                { label: 'Refund by the rules', value: { text: BY_THE_RULES[e.rules.say] } },
              ]
            : []),
          { label: 'Refunds before', value: { text: String(e.earlier_refunds) } },
          { label: 'Fraud flag', value: { text: e.flagged ? 'Yes' : 'No' } },
          { label: 'Order', value: { code: e.order_id } },
        ],
      },
      ...(e.message ? [{ heading: 'What the buyer wrote', text: e.message }] : []),
      ...(e.declined
        ? [
            {
              heading: 'What we answered before',
              rows: [{ label: 'Declined', value: { at: e.declined.at } }],
              text: e.declined.why,
            },
          ]
        : []),
      ...e.attached,
    ],
    rule: {
      decision: 'approve',
      days: (e) => (e.earlier_refunds > 0 || e.flagged || e.declined ? null : REFUND_REVIEW_DAYS),
      // Three days is time for any of it to have changed. A payment that went back because it was one
      // too many is no refund that somebody asked for.
      blocked: async (sql, refundId) => {
        const [now] = await sql<
          { waits: boolean; disputed: boolean; refunded: boolean; flagged: boolean }[]
        >`
          SELECT
            request.status = 'requested' AS waits,
            bought.status = 'disputed' AS disputed,
            EXISTS (
              SELECT 1 FROM refunds r JOIN orders o ON o.id = r.order_id
              WHERE o.buyer_user_id = bought.buyer_user_id AND r.id <> request.id
                AND r.second_payment_id IS NULL AND r.reason IS DISTINCT FROM 'paid_twice'
                AND r.status IN ('pending', 'succeeded')
            ) AS refunded,
            bought.fraud_warned_at IS NOT NULL OR EXISTS (
              SELECT 1 FROM founder_queue_items q
              WHERE q.kind = 'fraud_flag' AND q.subject = 'order:' || request.order_id::text
                AND (q.status = 'open' OR q.resolution = 'confirm')
            ) OR bought.attribution IS NOT DISTINCT FROM 'fraud' AS flagged
          FROM refunds request JOIN orders bought ON bought.id = request.order_id
          WHERE request.id::text = ${refundId}
        `;
        if (!now) return 'the request is gone';
        // Settled some other way: approving it sends nothing, and closes it.
        if (!now.waits) return null;
        if (now.disputed) return 'the buyer’s bank has the money of a disputed payment';
        if (now.refunded) return 'the buyer has had another refund';
        return now.flagged ? 'the order carries a fraud flag' : null;
      },
    },
    decisions: {
      approve: {
        label: 'Approve refund',
        done: 'Refund approved',
        says: (e, format) =>
          `The buyer gets ${format.money(e.amount_cents)} back on their card, and ${e.game} leaves their library.`,
        reason: 'optional',
        apply: async ({ tx, subjectId, founderId, now }) => {
          const path = founderId ? 'review' : 'auto_approved';
          const { cents } = await approveRequest(tx, subjectId, { path, reason: null, now });
          return { refunded_cents: Number(cents) };
        },
      },
      decline: {
        label: 'Decline refund',
        done: 'Refund declined',
        says: (e, format) =>
          `The buyer keeps ${e.game} and gets an email with the reason you write here. They can still dispute the ${format.money(e.amount_cents)} with their bank.`,
        destructive: true,
        reason: 'required',
        reasonHelp:
          'The buyer reads this, word for word. It also goes in the audit log, with your name.',
        apply: async ({ tx, subjectId, reason, now }) => {
          if (!reason) throw new Error('a refund is declined with a reason');
          await declineRequest(tx, subjectId, reason, now);
          return undefined;
        },
      },
    },
  }),

  /**
   * A reply a founder must read (11.3). Its text is sealed in `inbound_replies` and never copied
   * here: `detail` opens it. Legal and press replies cannot wait for the weekly review (P36 part
   * 3). An answer goes out with the founder's decision (P22). Any other decision only writes down
   * what the founder says; the worker's `reply-actions` job then does what goes with it, within a
   * minute. For a reply that a founder files as a question, that is a second item
   * (`inbound_question`), to answer it from.
   */
  reply: queueKind({
    label: 'Reply',
    subjects: ['inbound_reply', 'inbound_question'],
    once: true,
    evidence: z.strictObject({
      /** Why it needs a founder, in one line. */
      why: evidenceLine(),
      category: z.enum(REPLY_CATEGORIES).nullable(),
      topics: z
        .array(z.string().regex(/^[a-z][a-z_]{0,39}$/))
        .max(20)
        .readonly(),
    }),
    title: ({ topics, why }) =>
      topics.includes('legal')
        ? 'Legal reply'
        : topics.includes('press')
          ? 'Reply from the press'
          : why,
    detail: async ({ sql, sealing, now }, replyId) => [
      ...(await replyEvidence(sql, sealing, replyId, now)),
      ...(await answerEvidence(sql, sealing, replyId)),
    ],
    show: ({ why, category, topics }) => [
      {
        heading: 'Why it is here',
        rows: [
          { label: 'Reason', value: { text: why } },
          {
            label: 'Category',
            value: { text: category ? REPLY_CATEGORY_NAMES[category] : 'Not sorted' },
          },
          ...(topics.length > 0 ? [{ label: 'About', value: { text: namesLine(topics) } }] : []),
        ],
      },
    ],
    urgent: ({ topics }) => topics.includes('legal') || topics.includes('press'),
    decisions: {
      answer: {
        label: 'Send answer',
        done: 'Answer sent',
        says: () => "They get this email from us, signed by you. A lead's sequence ends.",
        reason: 'optional',
        letter: answerStart,
        apply: async ({ tx, subjectId, itemId, founderId, letter, now }) => {
          if (!letter || !founderId) throw new Error('an answer is written by a founder');
          const { message } = await sendAnswer(tx, subjectId, letter, { itemId, founderId, now });
          return { message, ...(letter.accepted.length > 0 ? { accepted: letter.accepted } : {}) };
        },
      },
      sort: {
        label: 'Save category',
        done: 'Sorted',
        says: () =>
          'The reply is filed under the category you pick, and we act on it within a minute.',
        reason: 'optional',
        choice: { ...CATEGORY_CHOICE, initial: ({ category }) => category },
        apply: async ({ tx, subjectId, choice }) => {
          // Filing it again would close the item with the question still open.
          if (choice === 'question' && (await draftState(tx, subjectId))) {
            throw new DecisionRefused(
              'It is a question already. Send an answer, or mark it as handled.',
            );
          }
          if (choice) await labelReply(tx, subjectId, choice);
          return undefined;
        },
      },
      done: {
        label: 'Mark as handled',
        done: 'Handled',
        says: () =>
          "You have dealt with it yourself. We send them nothing, and a lead's sequence ends.",
        reason: 'optional',
        apply: async ({ tx, subjectId, now }) => {
          await closeReply(tx, subjectId, now);
          return undefined;
        },
      },
    },
  }),

  /**
   * A reply that Claude sorted and code dealt with, for a founder to say whether that was right
   * (P23): a few a week, picked at random (`openReplyChecks`).
   */
  reply_check: queueKind({
    label: 'Sorting check',
    subjects: ['inbound_reply'],
    once: true,
    evidence: z.strictObject({
      /** What Claude filed it under. */
      category: z.enum(REPLY_CATEGORIES),
    }),
    title: ({ category }) => `Claude filed a reply under “${REPLY_CATEGORY_NAMES[category]}”`,
    detail: ({ sql, sealing, now }, replyId) => replyEvidence(sql, sealing, replyId, now),
    show: ({ category }) => [
      {
        heading: 'Why it is here',
        text: 'Claude was sure of this one, so we acted on it without you. A few of those come here every week, picked at random, so that a mistake shows.',
        rows: [{ label: 'Category', value: { text: REPLY_CATEGORY_NAMES[category] } }],
      },
    ],
    decisions: {
      confirm: {
        label: 'Confirm category',
        done: 'Category confirmed',
        says: ({ category }) =>
          `It stays under “${REPLY_CATEGORY_NAMES[category]}”, and nothing else happens. It counts when we test how well Claude sorts.`,
        reason: 'optional',
        apply: async ({ tx, subjectId, evidence }) => {
          await labelReply(tx, subjectId, evidence.category);
          return undefined;
        },
      },
      sort: {
        label: 'Change category',
        done: 'Category changed',
        says: () =>
          'The reply is filed under the category you pick, and we act on it within a minute. An email that went out, or a stop on our emails to them, stays.',
        reason: 'optional',
        choice: { ...CATEGORY_CHOICE, initial: () => null },
        apply: async ({ tx, subjectId, choice }) => {
          if (choice) await labelReply(tx, subjectId, choice);
          return undefined;
        },
      },
      skip: {
        label: 'Leave as it is',
        done: 'Left as it was',
        says: () => 'Nothing changes, and it does not count when we test how well Claude sorts.',
        reason: 'optional',
      },
    },
  }),

  /**
   * Somebody wrote to us from an address that our mail was stopped to, so it goes there again
   * (Privacy Policy 17.5). Resend keeps a list of its own and drops what we send to an address on
   * it, so a founder takes it off there. We say that it takes 3 days at most: founders are told at
   * once.
   */
  email_unblock: queueKind({
    label: 'Stopped address',
    subjects: ['inbound_reply', 'support_message'],
    once: true,
    evidence: z.strictObject({
      /** Why our mail to it was stopped. */
      because: z.enum(['bounce', 'complaint']),
    }),
    title: () => 'Take an address off Resend’s list',
    detail: async ({ sql }, id) => {
      const sender = (await getReply(sql, id))?.sender ?? (await supportAddress(sql, id));
      if (!sender) return [{ heading: 'The address', text: 'Their email is no longer here.' }];
      const row = (label: string, address: string) => ({ label, value: { code: address } });
      const ours = await addressesWeWriteTo(sql, sender);
      const other = ours.length > 0 && !ours.includes(sender);
      return [
        {
          heading: 'The address',
          rows: [
            ...(ours.length > 0 ? ours : [sender]).map((address) => row('Address', address)),
            ...(other ? [row('They wrote from', sender)] : []),
          ],
        },
      ];
    },
    show: ({ because }) => [
      {
        heading: 'Why it is here',
        text: `${
          because === 'bounce'
            ? 'An email of ours to it bounced'
            : 'An email of ours was marked as spam there'
        }, so we stopped them all. They have written to us from it since, and we send to it again. Resend keeps a list of its own: on their site, look for the address under suppressions and remove it. We tell people that it takes 3 days at most.`,
      },
    ],
    urgent: () => true,
    decisions: {
      done: {
        label: 'Mark as handled',
        done: 'Handled',
        says: () =>
          'The address is not on Resend’s list any more, so our emails arrive there again.',
        reason: 'optional',
      },
    },
  }),

  /**
   * A payee whose name is, or may be, on a sanctions list, or that there is no list to check against (7.4,
   * Creator Terms 16.5). They are not paid until a founder has looked. Their name is read as the item is
   * opened, so none stays in the queue.
   */
  payee_check: queueKind({
    label: 'Payee check',
    subjects: ['payout_profile'],
    once: true,
    evidence: z.strictObject({
      /** The entry of the list; null when there is no list to check against. */
      listed: evidenceLine().nullable(),
    }),
    title: ({ listed }) =>
      listed ? 'Is this payee the one on the sanctions list?' : 'Check a new payee by hand',
    detail: ({ sql }, profileId) => payeeSections(sql, profileId),
    show: ({ listed }) => [
      listed
        ? {
            heading: 'What was found',
            rows: [{ label: 'On the list', value: { text: listed } }],
            text: 'Many people share a name. Compare the country, and whatever else the list says of them. If you cannot rule it out, hold their payouts and write to them.',
          }
        : {
            heading: 'What to do',
            text: 'We have no list of names yet, so look this one up in the sanctions lists that our bank goes by, such as the EU’s, the UK’s and the one of the US Treasury. They are not paid before.',
          },
    ],
    decisions: {
      clear: {
        label: 'Clear the payee',
        done: 'Payee cleared',
        says: () =>
          'This name is not on a list, so we can pay to these details under the usual rules. A hold on their payouts stays: it has an item of its own. If this month’s batch is still a draft, refresh it to take them in.',
        reason: 'optional',
        reasonHelp: HOW_NOT_WHAT,
        passkey: true,
        apply: async ({ tx, subjectId, now }) => {
          await clearPayee(tx, { profileId: subjectId, now });
          return undefined;
        },
      },
      hold: {
        label: 'Hold their payouts',
        done: 'Held for a sanctions match',
        says: () =>
          'Their payouts wait until you end the hold, which has one item here for all their names. They get a notice that says why. Write to them about what you need to clear it up.',
        destructive: true,
        reason: 'required',
        reasonHelp: HOW_NOT_WHAT,
        apply: (context) => holdFor('sanctions_match', context),
      },
    },
  }),

  /**
   * New bank details after something that a thief has to do before they can be paid (Creator Terms 16.9),
   * or that another streamer gave as well: `aboutToWatch` and `isShared` in `payout-details.ts` say what.
   * The payout waits for 7 days, and a founder has a look meanwhile.
   */
  new_details: queueKind({
    label: 'New bank details',
    subjects: ['payout_profile'],
    once: true,
    evidence: z.strictObject({
      reasons: z
        .array(
          z.strictObject({
            why: z.enum(Object.keys(WATCHED) as [WatchedChange, ...WatchedChange[]]),
            at: z.iso.datetime({ offset: true }),
            provider: z.enum(['twitch', 'google']).nullable(),
          }),
        )
        .min(1),
    }),
    title: ({ reasons: [first] }) => (first ? WATCHED[first.why].title : 'New bank details'),
    urgent: () => true,
    undecided: (evidence) =>
      holdsNothing(evidence)
        ? 'If nobody decides, their payouts go on as usual.'
        : `If nobody decides, their payouts go on by themselves: ${NOTICE_DAYS.bankChange} days after these details began to count.`,
    detail: ({ sql }, profileId) => payeeSections(sql, profileId),
    show: ({ reasons }) => [
      ...reasons.map(({ why, at, provider }) => ({
        heading: WATCHED[why].title,
        rows: [
          { label: WATCHED[why].label, value: { at } },
          ...(provider
            ? [{ label: 'Signed in with', value: { text: PLATFORM_NAMES[provider] } }]
            : []),
        ],
        text: WATCHED[why].text,
      })),
      {
        heading: 'What to do',
        text: 'Most of the time it was the streamer. If the name is another one than before, or anything else looks odd, ask them on their channel, not by email: a thief may read that.',
      },
    ],
    decisions: {
      own: {
        label: 'It was them',
        done: 'New bank details looked at',
        says: (evidence) =>
          holdsNothing(evidence)
            ? 'Nothing else changes. Their payouts go on as usual.'
            : `Nothing else changes. Their payouts go on once the ${NOTICE_DAYS.bankChange} days are over.`,
        reason: 'optional',
        reasonHelp: HOW_NOT_WHAT,
      },
      hold: {
        label: 'Hold their payouts',
        done: 'Held until we know whose details these are',
        says: () =>
          `Their payouts wait until you end the hold, also after the ${NOTICE_DAYS.bankChange} days. The hold gets an item of its own here, and they get a notice about it.`,
        destructive: true,
        reason: 'required',
        reasonHelp: HOW_NOT_WHAT,
        apply: (context) => holdFor('details_check', context),
      },
    },
  }),

  /**
   * Payouts that a founder holds for one of the two above, until a founder ends that. The item stands for
   * as long as the hold does, so there is always a way out of it (27.4, 27.12).
   */
  payee_hold: queueKind({
    label: 'Payouts on hold',
    // The reason, and whose payouts: one at a time for both, and ending it ends all of that.
    subjects: PAYEE_HOLDS,
    once: false,
    evidence: z.strictObject({
      reason: z.enum(PAYEE_HOLDS),
      /** Our email with the link to their first bank details did not arrive. */
      unreached: z.boolean(),
    }),
    title: ({ reason }) => HELD_PAYEE[reason].title,
    urgent: ({ unreached }) => unreached,
    show: ({ reason }) => [{ heading: 'What to do', text: HELD_PAYEE[reason].text }],
    detail: ({ sql }, subjectId) => payeeSections(sql, subjectId),
    decisions: {
      end: {
        label: 'End the hold',
        done: 'Hold ended',
        says: ({ reason }) => HELD_PAYEE[reason].ends,
        reason: 'required',
        reasonHelp: HOW_NOT_WHAT,
        passkey: true,
        apply: async ({ tx, subjectId, evidence: { reason }, founderId, now }) => {
          const actor = `founder:${founderId ?? ''}`;
          await endPayeeHold(tx, { creatorId: subjectId, reason, actor, now });
          return undefined;
        },
      },
    },
  }),

  /** A Stripe or bank item with nothing on our side, or the reverse (5.7). */
  reconciliation: queueKind({
    label: 'Unmatched item',
    subjects: ['stripe', 'order', 'refund', 'dispute', 'payout'],
    once: true,
    evidence: z.strictObject({
      /** Which side has it: the other side has nothing that matches. */
      side: z.enum(['stripe', 'platform']),
      summary: evidenceLine(),
      facts,
    }),
    title: ({ summary }) => summary,
    detail: async ({ sql }, id) =>
      (await matchedByNow(sql, id))
        ? [
            {
              heading: 'By now',
              text: 'Both sides have it: it only came late. This closes by itself within the hour.',
            },
          ]
        : [],
    show: ({ side, summary, facts: rows }) => [
      {
        heading: side === 'stripe' ? 'At Stripe, not here' : 'Here, not at Stripe',
        text: summary,
        rows,
      },
    ],
    decisions: {
      explain: {
        label: 'Mark as explained',
        done: 'Explained',
        says: () => 'Your explanation goes on record and the item closes. No money moves.',
        reason: 'required',
      },
    },
  }),

  /** A partial refund or dispute, which v1 does not post (P4): the order's lines stay held. */
  partial_refund: queueKind({
    label: 'Partial refund',
    subjects: ['stripe'],
    once: true,
    evidence: z.strictObject({
      order_id: uuid,
      cause: z.enum(['refund', 'dispute']),
      amount_cents: z.int().positive(),
      total_cents: z.int().positive(),
    }),
    title: ({ cause }) => (cause === 'refund' ? 'Partial refund' : 'Partial dispute'),
    detail: ({ sql }, stripeId) => partEvidence(sql, stripeId),
    show: (e) => [
      {
        heading: 'What arrived',
        rows: [
          {
            label: e.cause === 'refund' ? 'Refunded' : 'Disputed',
            value: { cents: e.amount_cents },
          },
          { label: 'Of', value: { cents: e.total_cents } },
          { label: 'Order', value: { code: e.order_id } },
        ],
      },
    ],
    decisions: {
      keep_held: {
        label: 'Keep it held',
        done: 'Kept held',
        says: (e, format) =>
          `Every line of the order stays held and nothing is posted for the ${format.money(e.amount_cents)} until partial refunds are built. This records that you have seen it.`,
        reason: 'optional',
      },
    },
  }),

  /**
   * A buyer's bank sent their refund back (5.5, Refund Policy 9.6). The sale stands and the buyer has
   * the game again. An email has asked them how else to pay them back, and nothing happens by itself.
   */
  failed_refund: queueKind({
    label: 'Failed refund',
    subjects: ['refund'],
    once: true,
    evidence: z.strictObject({
      order_id: uuid,
      game: evidenceLine(80),
      cause: z.enum(['asked', 'paid_twice', 'fraud_warning', 'account_deleted', 'other']),
      amount_cents: z.int().positive(),
      total_cents: z.int().positive(),
      /** Why the bank could not accept it, in Stripe's word. */
      why: evidenceLine(80).nullable(),
      failed_at: z.iso.datetime({ offset: true }),
    }),
    title: ({ game }) => `${game}: the bank sent a refund back`,
    detail: ({ sql }, refundId) => refundEvidence(sql, refundId),
    show: (e) => [
      {
        heading: 'What happened',
        text:
          e.cause === 'fraud_warning'
            ? 'The money is with us again. Whoever paid may not be the owner of the card, so nobody was written to. Pay it back only to somebody who shows that the card is theirs. If a streamer earns on the sale, that is on hold, and a fraud flag in this queue is about it.'
            : 'The money is with us again, and it is the buyer’s. Agree with them on another way to pay it back: they answer the email in which we asked them.',
        rows: [
          { label: 'Refund', value: { cents: e.amount_cents } },
          { label: 'Of', value: { cents: e.total_cents } },
          { label: 'Why it was made', value: { text: REFUND_CAUSE[e.cause] } },
          ...(e.why ? [{ label: 'Why it came back', value: { text: namesLine([e.why]) } }] : []),
          { label: 'Came back', value: { at: e.failed_at } },
          { label: 'Order', value: { code: e.order_id } },
        ],
      },
    ],
    decisions: {
      paid_back: {
        label: 'Record as paid back',
        done: 'Paid back another way',
        says: (e, format) =>
          `You have sent the buyer ${format.money(e.amount_cents)} some other way. We confirm it by email if we still have their address. ${
            e.cause === 'paid_twice'
              ? 'Their other payment and the game stay as they are.'
              : e.cause === 'account_deleted'
                ? 'The sale is taken back. They never had the game.'
                : `Once they have all of the ${format.money(e.total_cents)} back, the sale is taken back and ${e.game} leaves their library.`
          }`,
        reason: 'required',
        apply: async ({ tx, subjectId, now }) => {
          const { orderId } = await refundByHand(tx, subjectId, now);
          await followOrder(tx, orderId, now);
          return { order: orderId };
        },
      },
      leave: {
        label: 'Leave it',
        done: 'Left as it is',
        says: () =>
          'We pay nothing back for this refund. The sale and the game stay as they are now.',
        reason: 'required',
      },
    },
  }),

  /**
   * Somebody wrote to support and waits for a person (14.1). What they wrote is sealed in
   * `support_messages` and never copied here: `detail` opens it. The item stays open while they
   * write on, and one that follows an answer is another.
   */
  support: queueKind({
    label: 'Support',
    subjects: ['support_thread'],
    once: false,
    evidence: z.strictObject({
      topic: z.enum(THREAD_TOPICS),
      /** The game it is about, by its name. */
      game: evidenceLine(80).nullable(),
      /** They had written before: they answer an answer, or add to what waited. */
      again: z.boolean(),
      /** What in the message that opened it cannot wait for the weekly review. */
      flag: z.enum(URGENT_FOR_PERSON).nullable().default(null),
    }),
    urgent: ({ flag }) => flag !== null,
    title: ({ topic, game, again }) =>
      `${again ? 'Wrote again: ' : ''}${
        topic === 'licence' ? 'About their licence' : SUPPORT_TOPIC_NAMES[topic]
      }${game ? `, ${game}` : ''}`,
    detail: (sources, threadId) => supportEvidence(sources, threadId),
    readUpTo: supportReadUpTo,
    // The title has the rest.
    show: ({ flag }) => (flag ? [{ heading: 'Why it can’t wait', text: SUPPORT_FLAG[flag] }] : []),
    decisions: {
      answer: {
        label: 'Send answer',
        done: 'Answer sent',
        says: () =>
          'They get this email from us, signed by you. What they write back comes here again.',
        reason: 'optional',
        letter: supportStart,
        apply: async ({ tx, subjectId, itemId, founderId, letter, now }) => {
          if (!letter || !founderId) throw new Error('an answer is written by a founder');
          const { message } = await sendSupportAnswer(tx, subjectId, letter, {
            ...{ itemId, founderId, now },
          });
          return { message, ...(letter.accepted.length > 0 ? { accepted: letter.accepted } : {}) };
        },
      },
      close: {
        label: 'Close conversation',
        done: 'Closed',
        says: () => 'They get nothing from us. If they write again, it comes back here.',
        reason: 'optional',
        apply: async ({ tx, subjectId }) => {
          await closeSupport(tx, subjectId);
          return undefined;
        },
      },
      settled: {
        label: 'Answer with a decision about the licence',
        done: 'Answered with a decision about the licence',
        says: () => 'They read what was decided about their licence.',
        reason: 'optional',
        elsewhere: true,
      },
    },
  }),

  /**
   * The days are over that we gave somebody before their licence ends (Game Licence 14.2). It never
   * ends by itself: a founder looks whether they have put it right, and decides on their page.
   */
  licence_case: queueKind({
    label: 'Licence',
    subjects: ['licence_case'],
    once: false,
    evidence: z.strictObject({ game: evidenceLine(80), breach: z.enum(LICENCE_BREACHES) }),
    title: ({ game }) => `Time to decide about a licence, ${game}`,
    show: ({ breach }) => [
      {
        heading: 'What to do',
        text: `Look whether they have put it right. Then keep the licence or end it, on their page. Nothing happens until one of us does. It is about clause ${BREACH_CLAUSES[breach]} of the Game Licence.`,
      },
    ],
    detail: async ({ sql }, id) => {
      const found = await licenceCaseForQueue(sql, id);
      const about = found?.licence.case;
      if (!found || !about) {
        return [{ heading: 'The case', text: 'It is over, and its conversation is deleted.' }];
      }
      const { userId, email, licence } = found;
      return [
        {
          heading: 'The case',
          rows: [
            { label: 'Player', value: { person: userId, text: email ?? 'Their account is gone' } },
            { label: 'Game', value: { text: licence.game } },
            { label: 'We wrote to them', value: { at: about.openedAt.toISOString() } },
            { label: 'Our email named', value: { at: about.endsOn.toISOString() } },
            ...(about.pausedAt
              ? [{ label: 'Paused', value: { at: about.pausedAt.toISOString() } }]
              : []),
            { label: 'They wrote since', value: { text: wroteSince(licence) } },
          ],
          ...(about.ended
            ? { text: 'It is over: decided on their page, or the copy went another way.' }
            : about.elsewhere.waitingSince
              ? {
                  text: 'They have written to us in another conversation, and nobody has answered. Read that first: their page leads to it, and the licence cannot end before.',
                }
              : about.undelivered
                ? { text: 'Our email to them never arrived, so they have not read it.' }
                : {}),
        },
      ];
    },
    decisions: {
      looked: {
        label: 'Mark as looked at',
        done: 'Looked at',
        says: () => 'Nothing changes for them. It comes back in a week.',
        reason: 'optional',
        apply: async ({ tx, subjectId, now }) => {
          await markLicenceLooked(tx, subjectId, now);
          return undefined;
        },
      },
    },
  }),

  /**
   * A streamer and the streamer who invited them look like one person (12.3, P33). The inviter's
   * shares stay held whatever the match, and nothing releases them by itself. Those with a bank account
   * or a card in common are brought to the founders at once, the others with the weekly review, since
   * people who live or work together share the rest (Creator Terms 36.20). After "Ask the inviter" the
   * case comes back here, and waits for their answer.
   */
  identity_check: queueKind({
    label: 'Identity check',
    subjects: ['referral'],
    once: false,
    evidence: z.strictObject({
      /** The strongest sign that they are one person. */
      match: z.enum(REFERRAL_MATCHES),
      held_cents: z.int().nonnegative(),
      facts,
      /** When we asked the inviter, for a case that waits for their answer. */
      asked_at: z.iso.datetime({ offset: true }).optional(),
    }),
    title: ({ match, asked_at: asked }) =>
      `${IDENTITY_MATCH[match]}${asked ? ', inviter asked' : ''}`,
    urgent: ({ match, asked_at: asked }) =>
      !asked && (match === 'bank_account' || match === 'card'),
    detail: ({ sql }, recruitId) => caseEvidence(sql, recruitId),
    // A match can be found while a founder has the case open, and they decide about all of them.
    readUpTo: caseReadUpTo,
    show: (e) => [
      {
        heading: 'What matches',
        rows: [
          { label: 'Match', value: { text: IDENTITY_MATCH[e.match] } },
          { label: 'Held then', value: { cents: e.held_cents } },
          ...e.facts,
        ],
      },
    ],
    decisions: {
      release: {
        label: 'Release the share',
        done: 'Share released',
        says: () =>
          'They are two people: what is held so far clears, and no share is held for this match again. We tell the inviter if we had asked them.',
        reason: 'optional',
        apply: async ({ tx, subjectId, founderId, now }) => {
          if (!founderId) throw new Error('a founder releases a share');
          return acceptMatches(tx, subjectId, { founderId, now });
        },
      },
      ask: {
        label: 'Ask the inviter',
        done: 'Inviter asked',
        says: () =>
          `We email the inviter what matches, but not with whom, and they have ${NOTICE_DAYS.explain} days to explain it. The case comes back here within the hour and waits for their answer.`,
        reason: 'optional',
        apply: async ({ tx, subjectId, now }) => {
          await mayBeAsked(tx, subjectId, now);
          return undefined;
        },
      },
      void: {
        label: 'Confirm self-referral',
        done: 'Self-referral confirmed',
        says: () =>
          `They are one person: what is held so far goes to the platform within the hour, and so does the referral share of every later sale. We tell the inviter why. This cannot be undone.`,
        destructive: true,
        reason: 'required',
        apply: async ({ tx, subjectId, itemId, founderId, now }) => {
          if (!founderId) throw new Error('a founder voids an invitation');
          await voidInvitation(tx, subjectId, { founderId, itemId, now });
          return undefined;
        },
      },
    },
  }),

  /**
   * A ledger check failed (5.7); it alerts the founders too (3.8). An item that a check of
   * `money-checks.ts` opened closes by itself once the check finds nothing wrong any more.
   */
  invariant: queueKind({
    label: 'Ledger check',
    subjects: ['invariant'],
    once: false,
    evidence: z.strictObject({ summary: evidenceLine(), facts }),
    title: ({ summary }) => summary,
    detail: ({ sql }, subjectId) => faultNow(sql, subjectId),
    show: ({ summary, facts: rows }) => [{ heading: 'What the check found', text: summary, rows }],
    decisions: {
      resolve: {
        label: 'Mark as fixed',
        done: 'Fixed',
        says: () => 'This closes the item. If the check fails again, a new one opens.',
        reason: 'required',
      },
      accept: {
        label: 'Leave it as it is',
        done: 'Left as it is',
        says: () =>
          'Nothing changes in the ledger, and nobody is told of this again unless the amounts change.',
        reason: 'required',
      },
    },
  }),

  /**
   * A wording after which people leave, or pause our emails, more than twice as often as after the
   * step's others (P25, `reportHarmfulVariants`). Nothing happens to it by itself, since with 30
   * emails one person is enough to bring it here: it keeps its turn until a founder decides.
   */
  variant_harm: queueKind({
    label: 'Harmful wording',
    subjects: ['message_variant'],
    once: false,
    evidence: z.strictObject({
      /** Its subject line. */
      subject: evidenceLine(),
      what: z.array(z.enum(VARIANT_HARMS)).min(1).max(VARIANT_HARMS.length).readonly(),
      own: variantResults,
      /** The step's other wordings together, those retired since too. */
      others: variantResults,
      /** Counted were the emails sent after `since`, when a founder has kept it before. */
      since: z.iso.datetime({ offset: true }).nullable(),
      /** What came later has not had its 72 hours yet. The next count starts from here. */
      until: z.iso.datetime({ offset: true }),
    }),
    title: ({ subject, what }) =>
      what.length > 1
        ? `More people leave or pause our emails after “${subject}”`
        : `${HARM_WORDS[what[0] ?? 'harmed'].title} “${subject}”`,
    detail: ({ sql }, variantId) => variantEvidence(sql, variantId),
    show: ({ what, own, others, since, until }) => [
      {
        heading: 'Why it is here',
        text: `After this email people ${what.map((harm) => HARM_WORDS[harm].what).join(', and ')} more than twice as often as after the others of its step. When the numbers are small, it can be chance.`,
        rows: [
          ...VARIANT_HARMS.map((harm) => ({
            label: HARM_WORDS[harm].row,
            value: { text: `${shareOf(harm, own)}, after the others ${shareOf(harm, others)}` },
          })),
          ...(since ? [{ label: 'Sent after', value: { at: since } }] : []),
          { label: 'Sent by', value: { at: until } },
        ],
      },
    ],
    decisions: {
      retire: {
        label: 'Retire this wording',
        done: 'Retired',
        says: () =>
          'It is never sent again, and the other approved ones of its step take its turns. If there are none, the emails of that step wait until you approve one.',
        destructive: true,
        reason: 'optional',
        apply: async ({ tx, subjectId, itemId, founderId, now }) => {
          if (!founderId) throw new Error('a founder retires a variant');
          const reason = `It did harm, as founder_queue_item:${itemId} says`;
          await retireVariantWithin(tx, subjectId, { founderId, reason, now });
          return undefined;
        },
      },
      keep: {
        label: 'Keep it',
        done: 'Kept',
        says: () =>
          'It keeps its turn, and the count starts again: only emails that are not in this one can bring it back here.',
        reason: 'required',
        apply: async ({ tx, subjectId }) => {
          if ((await getVariant(tx, subjectId))?.status !== 'approved') {
            throw new DecisionRefused(
              'It has been retired since. Choose “Retire this wording” to close this.',
            );
          }
          return undefined;
        },
      },
    },
  }),

  /**
   * A case about a streamer's account (Creator Terms 27.3, 27.5, 27.12, 30.10): once a week, when a
   * day comes that we promised, and in time before a review has to be over. What is done about it is
   * done on their profile, which settles this.
   */
  account_case: queueKind({
    label: 'Account case',
    subjects: ['account_case', 'account_deadline'],
    once: false,
    evidence: z.strictObject({ page: evidenceLine(40), waits: z.enum(caseWaits) }),
    title: ({ page, waits }) => `${CASE_WAITS[waits].title} ${page}`,
    show: ({ waits }) => [{ heading: 'What to do', text: CASE_WAITS[waits].what }],
    detail: async ({ sql }, id) => {
      const found = await caseForQueue(sql, id, new Date());
      if (!found) return [{ heading: 'The case', text: 'It ended two years ago, and is deleted.' }];
      const { creatorId, handle, about, step } = found;
      const day = stepDay(step);
      const rows = [
        { label: 'Streamer', value: { creator: creatorId, text: `@${handle}` } },
        ...(day && step.step !== 'too_young'
          ? [{ label: CASE_DAYS[step.step], value: { at: day.toISOString() } }]
          : []),
      ];
      return [{ heading: 'The case', rows, ...(about === null ? {} : { text: about }) }];
    },
    urgent: ({ waits }) => waits === 'deadline',
    decisions: {
      looked: {
        label: 'Mark as looked at',
        done: 'Looked at',
        says: () =>
          'Nothing changes for the streamer. It comes back next week, or earlier when a day comes that we promised them.',
        reason: 'optional',
        apply: async ({ tx, subjectId, now }) => {
          await markCaseLooked(tx, subjectId, now);
          return undefined;
        },
      },
    },
  }),

  /** Something else the system wants a founder to look at. */
  alert: queueKind({
    label: 'Notice',
    subjects: ['alert'],
    once: false,
    evidence: z.strictObject({ summary: evidenceLine(), facts }),
    title: ({ summary }) => summary,
    show: ({ summary, facts: rows }) => [{ heading: 'What happened', text: summary, rows }],
    decisions: {
      resolve: {
        label: 'Mark as handled',
        done: 'Handled',
        says: () => 'This closes the item. If it happens again, a new one opens.',
        reason: 'optional',
      },
    },
  }),
} satisfies QueueKinds;

/** What an item of each kind must come with, for whoever opens it. */
export type QueueEvidence = {
  [K in FounderQueueKind]: z.infer<(typeof QUEUE_KINDS)[K]['evidence']>;
};
