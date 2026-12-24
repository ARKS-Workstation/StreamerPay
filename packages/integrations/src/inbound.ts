import {
  canonicalEmail,
  isEmailSyntaxOk,
  ownWords,
  readableText,
  type AutomaticMail,
  type OwnWords,
  type SenderCheck,
} from '@sp/domain';
import { convert } from 'html-to-text';
import PostalMime, { type Email, type PostalMimeError } from 'postal-mime';

/**
 * Mail people send us (plan 3.7, 11.3 step 1): where it comes from, and what one message says.
 * How it arrives is the owners' choice (O10: Resend receiving, or a mailbox), so the intake reads
 * an `InboundSource` and never knows which. Everything in a message was chosen by whoever sent it:
 * its size, its nesting, its names and its `From` are bounded and checked here, once.
 */

export interface InboundMail {
  /** The source's own ID for it, never the `Message-ID` header: that is the sender's to choose. */
  id: string;
  /** When the source received it, not when it says it was sent. */
  receivedAt: Date;
  /** The `From` address, as stored addresses are written; null when it names none. */
  from: string | null;
  senderCheck: SenderCheck;
  subject: string;
  /** In the order they came, names in lower case. */
  headers: readonly { name: string; value: string }[];
  text: string | null;
  html: string | null;
  /** Files that came with it, which are never opened. */
  attachments: number;
}

/** Where messages arrive. A message waits, and is read again, until it is `done`. */
export interface InboundSource {
  /** What the source is called in logs. */
  readonly name: string;
  /** The IDs of up to `limit` messages that wait, the oldest first. */
  waiting(limit: number): Promise<readonly string[]>;
  /** One of them. Throws `UnreadableMailError` when trying again cannot help. */
  read(id: string): Promise<InboundMail>;
  /** It is stored, or can never be: it waits no more. */
  done(id: string): Promise<void>;
}

/** A message no reader can make sense of within its limits, now or later. */
export class UnreadableMailError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'UnreadableMailError';
  }
}

/**
 * The most of a message that is read. A longer one is read up to here: words come before the files
 * attached to them, and those are never opened.
 */
export const MAIL_READ_BYTES = 10 * 1024 * 1024;
const HTML_READ_LIMIT = 300_000;
const SUBJECT_LIMIT = 300;

const PARSER_LIMITS = {
  maxNestingDepth: 50,
  maxPartCount: 500,
  maxHeadersSize: 256 * 1024,
  // A message inside the message (a bounce's copy of ours, a forward) is an attachment, so its
  // words are never taken for the sender's.
  forceRfc822Attachments: true,
} as const;

/** The one address a `From` names, or null: a group, a broken one, none. */
function fromAddress(from: Email['from']): string | null {
  const address = from && 'address' in from ? (from.address ?? '') : '';
  if (!isEmailSyntaxOk(address)) return null;
  return canonicalEmail(address);
}

/**
 * What the receiving server found about the `From` address (RFC 8601). Only the first
 * `Authentication-Results` that carries its own name counts: anyone can write such a header, and a
 * server puts its own on top.
 */
export function senderCheckOf(headers: InboundMail['headers'], server: string): SenderCheck {
  const name = server.toLowerCase();
  for (const header of headers) {
    if (header.name !== 'authentication-results') continue;
    const [by = '', ...results] = header.value.toLowerCase().split(';');
    if (by.trim().split(/\s/)[0] !== name) continue;
    for (const result of results) {
      const found = /^\s*dmarc\s*=\s*([a-z]+)/.exec(result)?.[1];
      if (found === 'pass') return 'pass';
      if (found === 'fail') return 'fail';
    }
    return 'none';
  }
  return 'none';
}

/**
 * Reads a raw message (RFC 5322), as a mailbox or Resend's raw download gives it. `server` is the
 * name our receiving server signs its checks with. Broken encodings are read as far as they go; a
 * message over the limits is unreadable.
 */
export async function parseMail(
  raw: Uint8Array,
  envelope: { id: string; receivedAt: Date; server: string },
): Promise<InboundMail> {
  let email: Email;
  try {
    email = await PostalMime.parse(raw.subarray(0, MAIL_READ_BYTES), PARSER_LIMITS);
  } catch (error) {
    // Its message may quote the mail; the code names the limit it broke.
    throw new UnreadableMailError(
      `the message cannot be read: ${(error as Partial<PostalMimeError>).code ?? 'unknown'}`,
    );
  }
  const headers = email.headers.map(({ key, value }) => ({ name: key, value }));
  // With two, one reader checks the first and another shows the second.
  const oneFrom = headers.filter((header) => header.name === 'from').length === 1;
  return {
    id: envelope.id,
    receivedAt: envelope.receivedAt,
    from: fromAddress(email.from),
    senderCheck: oneFrom ? senderCheckOf(headers, envelope.server) : 'fail',
    subject: readableText(email.subject ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, SUBJECT_LIMIT),
    headers,
    text: email.text ?? null,
    html: email.html ?? null,
    attachments: email.attachments.filter((file) => file.disposition !== 'inline').length,
  };
}

/** An HTML reply as text: block quotes as `>` lines, links with their address, no pictures. */
export function htmlToReplyText(html: string): string {
  return convert(html.slice(0, HTML_READ_LIMIT), {
    wordwrap: false,
    limits: { maxDepth: 200, maxChildNodes: 5_000, ellipsis: '' },
    selectors: [
      { selector: 'img', format: 'skip' },
      {
        selector: 'a',
        options: { hideLinkHrefIfSameAsText: true, linkBrackets: [' (', ')'], noAnchorUrl: true },
      },
      ...['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map((selector) => ({
        selector,
        options: { uppercase: false },
      })),
      // Tables lay mail out: each cell stands on its own, so no two words run together.
      ...['table', 'td', 'th'].map((selector) => ({ selector, format: 'block' })),
    ],
  });
}

/**
 * What the sender wrote, without the history quoted with it: the plain part's words, or the HTML
 * part's when the plain one is missing or holds none of its own.
 */
export function wordsOf(mail: Pick<InboundMail, 'text' | 'html'>): OwnWords {
  const plain = mail.text === null ? null : ownWords(mail.text);
  if (plain?.text && !plain.whole) return plain;
  const rich = mail.html === null ? null : ownWords(htmlToReplyText(mail.html));
  if (rich?.text && (!rich.whole || !plain?.text)) return rich;
  return plain ?? rich ?? { text: '', whole: false };
}

const headerOf = (mail: Pick<InboundMail, 'headers'>, name: string): string | undefined =>
  mail.headers
    .find((header) => header.name === name)
    ?.value.trim()
    .toLowerCase();

/**
 * Whether a program sent it, by its headers (RFC 3834, RFC 3464, RFC 2919): a bounce, an
 * out-of-office answer or a mailing list. Some tools people write with add a list's headers, so
 * the caller decides what those are worth.
 */
export function automaticMail(mail: Pick<InboundMail, 'headers' | 'from'>): AutomaticMail | null {
  const type = headerOf(mail, 'content-type') ?? '';
  const mailbox = mail.from?.split('@')[0] ?? '';
  if (type.startsWith('multipart/report') || /^(?:mailer-daemon|postmaster)$/.test(mailbox)) {
    return 'bounce';
  }
  const submitted = headerOf(mail, 'auto-submitted');
  if (submitted !== undefined && !/^no\b/.test(submitted)) return 'auto_reply';
  for (const name of ['x-autoreply', 'x-autorespond', 'x-autoresponder', 'x-auto-reply']) {
    const value = headerOf(mail, name);
    if (value !== undefined && !/^(?:no|false|0)$/.test(value)) return 'auto_reply';
  }
  const precedence = headerOf(mail, 'precedence');
  if (precedence === 'auto_reply') return 'auto_reply';
  // Every automatic answer and bounce has an empty return path; no person's mail does.
  if (headerOf(mail, 'return-path') === '<>') return 'auto_reply';
  if (
    headerOf(mail, 'list-id') !== undefined ||
    headerOf(mail, 'list-unsubscribe') !== undefined ||
    ['bulk', 'junk', 'list'].includes(precedence ?? '')
  ) {
    return 'list';
  }
  return null;
}

/**
 * An inbox of raw messages held in memory, by ID, the oldest first: what tests read, and a machine
 * without a mailbox.
 */
export function fixtureInbox(
  messages: Readonly<Record<string, { raw: Uint8Array | string; receivedAt: Date }>>,
  options: { server: string },
): InboundSource & { readonly left: readonly string[] } {
  const left = new Set(Object.keys(messages));
  return {
    name: 'fixture',
    get left() {
      return [...left];
    },
    waiting: async (limit) => [...left].slice(0, limit),
    read: async (id) => {
      const message = messages[id];
      if (!message || !left.has(id)) throw new Error(`no message ${id} waits`);
      const raw =
        typeof message.raw === 'string' ? new TextEncoder().encode(message.raw) : message.raw;
      return parseMail(raw, { id, receivedAt: message.receivedAt, server: options.server });
    },
    done: async (id) => {
      left.delete(id);
    },
  };
}
