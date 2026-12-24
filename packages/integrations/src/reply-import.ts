import {
  csvReplies,
  replySorter,
  sentAtOf,
  type OldReply,
  type ReplyColumn,
  type ReplyImportRow,
  type ReplyingLead,
  type ReplyToRead,
} from '@sp/domain';

import { readChannel } from './channel-reader';
import { ClaudeApiError, type Claude } from './claude';
import { automaticMail, MAIL_READ_BYTES, parseMail, UnreadableMailError, wordsOf } from './inbound';

/**
 * Old replies to the form's automatic email, from a mailbox export (plan 11.1 step 4): an mbox
 * file, as Gmail, Apple Mail and Thunderbird write it, or a CSV. Reads who wrote what, finds the
 * channel links by a search first and with the model second, and writes nothing. A whole mailbox
 * can be gigabytes, so an mbox is read message by message, and what a stranger wrote is dropped
 * as it is read.
 */

type Bytes = AsyncIterable<Uint8Array> | Iterable<Uint8Array>;

// ---------------------------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------------------------

/**
 * The line that starts a message: "From ", whoever or whatever the program puts there, and the
 * day and time. In a message's own text it has a ">" in front.
 */
const MESSAGE_START = /^From \S+\s+(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b.*\d\d:\d\d/;
/** Longer than any line of a real message; a file without line breaks is cut here. */
const LINE_MAX = 1024 * 1024;

/** The file's lines, some at a time, one character a byte so that no encoding is touched. */
async function* linesOf(file: Bytes): AsyncGenerator<string[]> {
  let rest = '';
  for await (const chunk of file) {
    const lines = (rest + Buffer.from(chunk).toString('latin1')).split('\n');
    rest = lines.pop() ?? '';
    if (rest.length > LINE_MAX) {
      lines.push(rest);
      rest = '';
    }
    yield lines;
  }
  yield [rest];
}

/** Each message of an mbox file as it was sent, in the file's order; the end of a huge one is cut. */
export async function* mboxMessages(file: Bytes): AsyncGenerator<Buffer> {
  let message: string[] | null = null;
  let size = 0;
  for await (const lines of linesOf(file)) {
    for (const line of lines) {
      if (MESSAGE_START.test(line)) {
        if (message) yield Buffer.from(message.join('\n'), 'latin1');
        message = [];
        size = 0;
      } else if (message && size < MAIL_READ_BYTES) {
        size += line.length + 1;
        message.push(line.replace(/^>(>*From )/, '$1'));
      }
    }
  }
  if (message) yield Buffer.from(message.join('\n'), 'latin1');
}

/** Whether a file that starts like this is an mbox; anything else is read as a CSV. */
export const startsLikeMbox = (start: Uint8Array): boolean =>
  Buffer.from(start.subarray(0, 5)).toString('latin1') === 'From ';

/** The replies in an mbox file: who wrote each, when, and their own words. */
export async function* mboxReplies(file: Bytes): AsyncGenerator<OldReply> {
  let at = 0;
  for await (const raw of mboxMessages(file)) {
    at += 1;
    const reply = { at, from: null, sentAt: null, subject: '', text: '', whole: false };
    try {
      // No server stands behind the file whose check of the sender could be trusted.
      const mail = await parseMail(raw, { id: `${at}`, receivedAt: new Date(0), server: '' });
      yield {
        at,
        from: mail.from,
        sentAt: sentAtOf(mail.headers.find(({ name }) => name === 'date')?.value),
        subject: mail.subject,
        ...wordsOf(mail),
        automatic: automaticMail(mail),
      };
    } catch (error) {
      if (!(error instanceof UnreadableMailError)) throw error;
      yield { ...reply, automatic: null };
    }
  }
}

/** The replies in a CSV, in UTF-8 or in the Windows encoding that Outlook exports. */
export function csvFileReplies(
  file: Uint8Array,
  columns?: Partial<Record<ReplyColumn, string>>,
): OldReply[] {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(file);
  } catch {
    text = new TextDecoder('windows-1252').decode(file);
  }
  return csvReplies(text, columns);
}

// ---------------------------------------------------------------------------------------------
// The channels
// ---------------------------------------------------------------------------------------------

/** How much one import may ask of the model; without a budget, it reads every reply. */
export interface ReadingBudget {
  /** At most this many leads' replies. */
  leads: number;
  ms: number;
}

/** Asked at once: each takes a few seconds. */
const AT_ONCE = 6;

/** Has the model read what each lead wrote; returns why it stopped answering, if it did. */
async function readNames(
  claude: Claude,
  toRead: readonly ReplyToRead[][],
  budget: ReadingBudget,
): Promise<string | null> {
  const waiting = toRead.slice(0, budget.leads);
  const late = new AbortController();
  const timer = budget.ms === Infinity ? undefined : setTimeout(() => late.abort(), budget.ms);
  let failed: unknown = null;

  const readLead = async (theirs: readonly ReplyToRead[]) => {
    for (const { row, text } of theirs) {
      const said = await readChannel(claude, text, late.signal);
      if (said.status === 'unanswered') continue;
      row.outcome = 'no_link';
      if (said.output.url === null) continue;
      for (const { row: other } of theirs) other.outcome = 'other_reply';
      Object.assign(row, { outcome: 'link', url: said.output.url, by: 'model' });
      if (said.founder) row.unsure = true;
      return;
    }
  };
  const work = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      try {
        await readLead(next);
      } catch (error) {
        // Nothing more is asked; what is under way elsewhere still comes in.
        waiting.length = 0;
        if (!late.signal.aborted) failed = error;
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
  clearTimeout(timer);
  if (failed === null) return null;
  if (failed instanceof ClaudeApiError) return failed.message;
  throw failed;
}

export interface ReplyImportPreview {
  /** Every message of the file, in its order. */
  rows: ReplyImportRow[];
  /** Why the model stopped answering, when it did. */
  problem: string | null;
}

/**
 * Reads old replies and decides what each is worth. `claude` is null without a key: then only the
 * search looks for channels. A reply in which it finds none, and that the model did not get to, is
 * `unread`, so nobody takes it for one that names no channel.
 */
export async function previewReplyImport(
  replies: AsyncIterable<OldReply> | Iterable<OldReply>,
  options: {
    leadOf: (email: string) => ReplyingLead | undefined;
    claude: Claude | null;
    budget?: ReadingBudget;
  },
): Promise<ReplyImportPreview> {
  const sorter = replySorter(options.leadOf);
  for await (const reply of replies) sorter.add(reply);
  const { rows, toRead } = sorter.done();
  for (const { row } of toRead.flat()) row.outcome = 'unread';
  const problem = options.claude
    ? await readNames(options.claude, toRead, options.budget ?? { leads: Infinity, ms: Infinity })
    : null;
  return { rows, problem };
}
