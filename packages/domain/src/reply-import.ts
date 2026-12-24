import { type CsvRecord, parseCsv } from './csv';
import { canonicalEmail } from './email';
import { channelUrlsInText, headerNames, isEmailSyntaxOk } from './lead-import';
import type { AutomaticMail } from './replies';
import { ownWords } from './reply-text';
import { stopRequest } from './stop-request';

/**
 * Old replies to the form's automatic email (plan 11.1 step 4), which asked streamers for their
 * channel's link: what a message has to say, and what becomes of it. Pure: the messages, the leads
 * and the model's answers come in as arguments. No message ever makes a lead, and what people
 * wrote is read here and kept nowhere.
 */

/** One message of a mailbox export. */
export interface OldReply {
  /** Where it is in the file: the message's number in a mailbox, its line in a CSV. */
  at: number;
  /** The one address it says it is from, or null. */
  from: string | null;
  /** When it says it was sent. */
  sentAt: Date | null;
  subject: string;
  /** Their own words, without the history quoted with them (`ownWords`). */
  text: string;
  /** Nothing but history was left, so the text holds our own email too. */
  whole: boolean;
  /** A program sent it, by its headers; a CSV has none. */
  automatic: AutomaticMail | null;
}

export type ReplyImportOutcome =
  /** Names a channel, by a link or, for the model, by its name. */
  | 'link'
  /** Asks us not to write to them. */
  | 'stop'
  | 'no_link'
  /** The search found no link, and the model has not read it. */
  | 'unread'
  | 'has_link'
  | 'other_reply'
  | 'already_a_creator'
  | 'suppressed'
  | 'not_a_lead'
  | 'automatic'
  | 'unreadable';

export const REPLY_OUTCOME_TEXT: Record<ReplyImportOutcome, string> = {
  link: 'New channel link',
  stop: 'Asks us to stop writing',
  no_link: 'Names no channel',
  unread: 'No link found, and not read by Claude',
  has_link: 'We have a link for them already',
  other_reply: 'Another reply of theirs counts',
  already_a_creator: 'Already a creator',
  suppressed: 'Unsubscribed, bounced or complained before',
  not_a_lead: 'Not a lead',
  automatic: 'An automatic message',
  unreadable: 'No sender to be read',
};

// ---------------------------------------------------------------------------------------------
// A CSV export
// ---------------------------------------------------------------------------------------------

export const REPLY_COLUMNS = ['from', 'text', 'subject', 'date'] as const;
export type ReplyColumn = (typeof REPLY_COLUMNS)[number];

/** Header names, compared in lower case without spaces, `_` and `-`. Outlook's come first. */
const ALIASES: Record<ReplyColumn, readonly string[]> = {
  from: ['from:(address)', 'fromaddress', 'fromemail', 'senderemail', 'from', 'sender', 'email'],
  text: ['body', 'text', 'plaintext', 'message', 'reply', 'content'],
  subject: ['subject'],
  date: ['date', 'datesent', 'sent', 'senton', 'received', 'timestamp'],
};

const key = (header: string) => header.toLowerCase().replace(/[\s_-]+/g, '');

/** The file cannot be read as replies; the message says why. */
export class ReplyImportError extends Error {
  constructor(
    message: string,
    /** The file's header, when that is what does not fit. */
    readonly header: readonly string[] = [],
  ) {
    super(message);
    this.name = 'ReplyImportError';
  }
}

/** The address of `Maya <maya@example.com>`, or of the bare one. */
function addressIn(value: string): string | null {
  const address = (/<([^<>]*)>\s*$/.exec(value)?.[1] ?? value).trim();
  return isEmailSyntaxOk(address) ? canonicalEmail(address) : null;
}

export function sentAtOf(value: string | undefined): Date | null {
  const at = new Date(value ?? '');
  return Number.isNaN(at.getTime()) ? null : at;
}

/**
 * The replies of a CSV export: one message a row, its columns found by their usual headers or by
 * the header named in `columns`. Throws `CsvError` for a broken file and `ReplyImportError` when
 * it does not say who wrote what.
 */
export function csvReplies(
  text: string,
  columns: Partial<Record<ReplyColumn, string>> = {},
): OldReply[] {
  const [first, ...records] = parseCsv(text);
  if (!first) throw new ReplyImportError('The file is empty.');
  const header = headerNames(first.fields);
  const column = (field: ReplyColumn): number => {
    const named = columns[field];
    if (named === undefined) {
      for (const alias of ALIASES[field]) {
        const at = header.findIndex((name) => key(name) === alias);
        if (at !== -1) return at;
      }
      return -1;
    }
    const at = header.indexOf(named.trim());
    if (at === -1) throw new ReplyImportError(`No column is headed "${named}".`, header);
    return at;
  };
  const [from, body, subject, date] = REPLY_COLUMNS.map(column) as [number, number, number, number];
  if (from === -1) throw new ReplyImportError('No column holds the sender’s address.', header);
  if (body === -1) throw new ReplyImportError('No column holds what they wrote.', header);
  const cell = (record: CsvRecord, at: number) => (record.fields[at] ?? '').trim();
  return records.map((record) => ({
    at: record.line,
    from: addressIn(cell(record, from)),
    sentAt: sentAtOf(cell(record, date)),
    subject: cell(record, subject),
    ...ownWords(cell(record, body)),
    automatic: null,
  }));
}

// ---------------------------------------------------------------------------------------------
// What a reply says
// ---------------------------------------------------------------------------------------------

/** The first channel link they wrote, or null. One in our own email under theirs does not count. */
export function linkInReply({ subject, text, whole }: OldReply): string | null {
  const own = whole ? text.replace(/^\s*>.*$/gm, '') : text;
  return channelUrlsInText(own)[0] ?? channelUrlsInText(subject)[0] ?? null;
}

/** Whether they asked us to stop, in the words that count in every reply (11.3 step 2). */
export const asksToStop = ({ subject, text, whole }: OldReply): boolean =>
  stopRequest({ subject, text, whole, automatic: false }) !== null;

/** A channel as the model reads it out of a reply. */
export interface NamedChannel {
  platform: 'twitch' | 'youtube' | 'none';
  /** The name as the person wrote it: a Twitch username, or a YouTube handle. */
  name: string;
}

/**
 * The link to a channel that a reply names, when the name could be one and stands in the reply:
 * the model may read a name, never make one up. Whose channel it is gets checked at sign-up.
 */
export function namedChannelUrl({ platform, name }: NamedChannel, text: string): string | null {
  const bare = name.trim().replace(/^@/, '');
  const could = platform === 'twitch' ? /^[a-z0-9_]{3,25}$/i : /^[a-z0-9._-]{3,30}$/i;
  if (platform === 'none' || !could.test(bare)) return null;
  const words = text.toLowerCase().split(/[^a-z0-9_.-]+/);
  const written = words.some(
    (word) => word === bare.toLowerCase() || word.replace(/[.-]+$/, '') === bare.toLowerCase(),
  );
  if (!written) return null;
  return platform === 'twitch'
    ? `https://www.twitch.tv/${bare}`
    : `https://www.youtube.com/@${bare}`;
}

// ---------------------------------------------------------------------------------------------
// What becomes of each message
// ---------------------------------------------------------------------------------------------

/** What we know of the person behind an address. */
export interface ReplyingLead {
  leadId: string;
  hasLink: boolean;
  /** They signed up, so their channel is known for sure. */
  joined: boolean;
  /** We do not write to them, whatever they sent us. */
  suppressed: boolean;
}

/** One message's outcome. */
export interface ReplyImportRow {
  at: number;
  /** The address as the message has it, or null. */
  email: string | null;
  outcome: ReplyImportOutcome;
  leadId?: string;
  /** For `link`. */
  url?: string;
  /** Who found it: the search, or the model, which read a name. */
  by?: 'search' | 'model';
  /** The model was not sure, so a person has to say yes. */
  unsure?: boolean;
}

/** A reply in which the search finds no link, for the model to read. */
export interface ReplyToRead {
  row: ReplyImportRow;
  text: string;
}

/** The most replies of one person that the model reads, the newest first. */
const READ_PER_LEAD = 3;

/**
 * Takes the messages one by one and sorts them once the last is in, because a person's replies are
 * read together: asking us to stop counts over any link, and a newer link over an older one. What
 * a stranger wrote is dropped at once.
 */
export function replySorter(leadOf: (email: string) => ReplyingLead | undefined) {
  const rows: ReplyImportRow[] = [];
  const byLead = new Map<string, { row: ReplyImportRow; reply: OldReply }[]>();

  /** Sorts what one lead wrote; returns what the model has to read for it, the newest first. */
  const sortLead = (theirs: { row: ReplyImportRow; reply: OldReply }[]): ReplyToRead[] => {
    // By the time they say when all of them do, else by their place in the file.
    const dated = theirs.every(({ reply }) => reply.sentAt !== null);
    theirs.sort(
      ({ reply: a }, { reply: b }) =>
        (dated ? Number(b.sentAt) - Number(a.sentAt) : 0) || b.at - a.at,
    );
    const counts = (at: number, outcome: Partial<ReplyImportRow>) => {
      for (const { row } of theirs) row.outcome = 'other_reply';
      Object.assign(theirs[at]?.row ?? {}, outcome);
      return [];
    };
    const stop = theirs.findIndex(({ reply }) => asksToStop(reply));
    if (stop !== -1) return counts(stop, { outcome: 'stop' });
    if (theirs[0]?.row.outcome === 'has_link') return [];
    const links = theirs.map(({ reply }) => linkInReply(reply));
    const linked = links.findIndex((link) => link !== null);
    if (linked !== -1) {
      return counts(linked, { outcome: 'link', url: links[linked] ?? '', by: 'search' });
    }
    return theirs
      .filter(({ reply }) => reply.text !== '')
      .slice(0, READ_PER_LEAD)
      .map(({ row, reply }) => ({ row, text: reply.text }));
  };

  return {
    add(reply: OldReply): void {
      const { at, from: email, automatic } = reply;
      const lead = email === null ? undefined : leadOf(email);
      const row: ReplyImportRow = { at, email, outcome: 'not_a_lead' };
      rows.push(row);
      // Some tools people write with add a mailing list's headers, so a lead's is read.
      if (automatic !== null && (automatic !== 'list' || !lead)) row.outcome = 'automatic';
      else if (email === null) row.outcome = 'unreadable';
      else if (lead?.joined) row.outcome = 'already_a_creator';
      else if (lead?.suppressed) row.outcome = 'suppressed';
      else if (lead) {
        row.leadId = lead.leadId;
        row.outcome = lead.hasLink ? 'has_link' : 'no_link';
        const theirs = byLead.get(lead.leadId);
        if (theirs) theirs.push({ row, reply });
        else byLead.set(lead.leadId, [{ row, reply }]);
      }
    },

    /** Every message's row, in the file's order, and what each lead wrote for the model to read. */
    done(): { rows: ReplyImportRow[]; toRead: ReplyToRead[][] } {
      const toRead = [...byLead.values()].map(sortLead).filter((replies) => replies.length > 0);
      return { rows, toRead };
    },
  };
}
