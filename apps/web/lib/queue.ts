import {
  DecisionRefused,
  decideQueueItem,
  getQueueItem,
  letterStart,
  liveEvidence,
  QUEUE_KINDS,
  QueueError,
  queueItemTitle,
  readUpTo,
  type DetailSources,
  type EvidenceFormat,
  type EvidenceSection,
  type LetterStart,
  type LetterToSend,
  type QueueItem,
  type QueueItemDetail,
  type QueueKinds,
  type QueueOutcome,
  type TransactionalQueue,
} from '@sp/db';
import {
  acceptRequestId,
  ANSWER_MAX,
  ANSWER_SUBJECT_MAX,
  REQUEST_ID_HEADER,
  type Keyring,
} from '@sp/domain';
import { formatMoney, type DateContext } from '@sp/ui/format';
import { z } from 'zod';

import { describeFinding } from '../chrome/letter-copy';
import { parse, plainText, webConsoleDeps, withConsole, type ConsoleDeps } from './console';
import { webSql } from './db';
import { webCrashLogs } from './crash-logs';
import { webOurHosts } from './env';
import { errorResponse } from './http';
import { checkLetter, type LetterProblem } from './letters';
import { webMessageQueue } from './message-queue';
import { askPasskey, passkeyAnswer } from './passkey-check';
import { webSealing } from './sealing';

/**
 * The console's queue (plan 14.2, P36, design 7.2 Queue split view): how an item reads to the
 * founder looking at it, from its kind's own definition (`QUEUE_KINDS` in @sp/db), and the routes
 * that check a founder's email and decide an item. Everything here is plain text for the page to
 * show as text: strangers write most of it.
 */

/** How this founder reads money and dates. */
export function queueFormat(dates: DateContext): EvidenceFormat {
  const when = new Intl.DateTimeFormat(dates.locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: dates.timeZone,
  });
  return {
    money: (cents) => formatMoney(BigInt(cents)),
    date: (iso) => when.format(new Date(iso)),
  };
}

const decisionOf = (item: QueueItem, name: string, kinds: QueueKinds) =>
  kinds[item.kind].decisions[name];

/** "Refund approved", with the answer the decision asked for when it asked one. */
function outcomeText(item: QueueItem, outcome: QueueOutcome, kinds: QueueKinds): string {
  if (outcome.by === 'itself') return 'Right again';
  const decision = decisionOf(item, outcome.decision, kinds);
  const done = decision?.done ?? outcome.decision;
  const answer = decision?.choice?.options.find((option) => option.value === outcome.choice);
  return answer ? `${done}: ${answer.label}` : done;
}

const decidedBy = (outcome: QueueOutcome): string =>
  outcome.by === 'founder'
    ? (outcome.founderEmail ?? 'a former founder')
    : { rule: 'its rule', itself: 'itself' }[outcome.by];

/** An item's line in the list. */
export interface QueueRow {
  id: string;
  kind: string;
  title: string;
  urgent: boolean;
  /** What happens if nobody decides ("Approve refund"), or what was decided and by whom. */
  note: string;
  /** When it happens, or happened; null for an item that waits for a founder. */
  at: string | null;
}

export function queueRow(
  item: QueueItem,
  format: EvidenceFormat,
  kinds: QueueKinds = QUEUE_KINDS,
): QueueRow {
  const base = {
    id: item.id,
    kind: kinds[item.kind].label,
    title: queueItemTitle(item, kinds),
    urgent: item.urgent && !item.outcome,
  };
  if (item.outcome) {
    return {
      ...base,
      note: `${outcomeText(item, item.outcome, kinds)} by ${decidedBy(item.outcome)}`,
      at: format.date(item.outcome.at.toISOString()),
    };
  }
  if (!item.rule) return { ...base, note: 'Waits for a founder', at: null };
  const decision = decisionOf(item, item.rule.decision, kinds);
  return {
    ...base,
    note: decision?.label ?? item.rule.decision,
    at: format.date(item.rule.at.toISOString()),
  };
}

/** A decision as its button and its confirm dialog show it. */
export interface DecisionView {
  name: string;
  label: string;
  /** What was decided, for the notice after it: "Refund approved". */
  done: string;
  says: string;
  destructive: boolean;
  reason: 'required' | 'optional';
  /** What to write there, and what not. */
  reasonHelp: string | null;
  choice: {
    label: string;
    options: readonly { value: string; label: string; says: string }[];
    initial: string | null;
  } | null;
}

export interface QueueItemView {
  id: string;
  kind: string;
  title: string;
  urgent: boolean;
  opened: string;
  /** What happens if nobody decides, in a sentence; null once the item is decided. */
  rule: string | null;
  /** What was decided, by whom, when and why; null while the item waits. */
  outcome: { text: string; reason: string | null } | null;
  sections: readonly EvidenceSection[];
  /** Empty once the item is decided. */
  decisions: readonly DecisionView[];
  /** The email that one of the decisions sends; null when none does. */
  letter: LetterView | null;
  /**
   * How far there was to read as this was made (`QueueKind.readUpTo`): it comes back with the
   * decision, which is refused once there is more. Null for most kinds.
   */
  read: string | null;
}

/** An email that a founder writes, as they start it. */
export interface LetterView extends Pick<
  LetterStart,
  'to' | 'subject' | 'text' | 'signature' | 'notes' | 'waiting'
> {
  /** The decision that sends it. */
  decision: string;
  /** Why it cannot be sent: there is then nothing to write, and no decision that sends it. */
  blocked: string | null;
}

/** Everything the detail shows about an item. */
export function queueItemView(
  item: QueueItemDetail,
  format: EvidenceFormat,
  kinds: QueueKinds = QUEUE_KINDS,
): QueueItemView {
  const kind = kinds[item.kind];
  // Evidence an older version stored may not read as its kind any more: it is shown as stored,
  // and only decisions that change nothing else can still be made.
  const readable = kind.evidence.safeParse(item.evidence).success;
  const { rule, outcome } = item;
  return {
    id: item.id,
    kind: kind.label,
    title: queueItemTitle(item, kinds),
    urgent: item.urgent && !outcome,
    opened: format.date(item.openedAt.toISOString()),
    rule: outcome
      ? null
      : rule
        ? `If nobody decides by ${format.date(rule.at.toISOString())}, the rule does: ${
            decisionOf(item, rule.decision, kinds)?.label ?? rule.decision
          }.`
        : item.withdrawn
          ? `It no longer decides itself: ${item.withdrawn}. It waits for a founder.`
          : readable && kind.undecided
            ? kind.undecided(item.evidence)
            : 'Nothing happens until a founder decides.',
    outcome: outcome
      ? {
          text: `${outcomeText(item, outcome, kinds)} by ${decidedBy(outcome)} on ${format.date(
            outcome.at.toISOString(),
          )}.`,
          reason: outcome.by === 'founder' ? item.reason : null,
        }
      : null,
    sections: readable
      ? kind.show(item.evidence)
      : [{ heading: 'As it was stored', text: JSON.stringify(item.evidence, null, 2) }],
    decisions: outcome
      ? []
      : Object.entries(kind.decisions)
          .filter(([, decision]) => !decision.elsewhere && (readable || !decision.apply))
          .map(([name, decision]) => ({
            name,
            label: decision.label,
            done: decision.done,
            says: readable
              ? decision.says(item.evidence, format)
              : 'This records your decision and closes the item.',
            destructive: decision.destructive ?? false,
            reason: decision.reason,
            reasonHelp: decision.reasonHelp ?? null,
            choice: decision.choice
              ? {
                  label: decision.choice.label,
                  options: decision.choice.options,
                  initial: readable ? decision.choice.initial(item.evidence) : null,
                }
              : null,
          })),
    letter: null,
    read: null,
  };
}

const webSources = (): DetailSources => ({
  ...{ sql: webSql(), sealing: webSealing(), crashLogs: webCrashLogs() },
});

/**
 * `queueItemView`, with what the item's kind reads as a founder opens it: the words of a reply,
 * say, which the queue itself never holds, and the draft of an answer to it.
 */
export async function openedItemView(
  item: QueueItemDetail,
  format: EvidenceFormat,
  founder: { id: string; now?: Date },
  sources: DetailSources = webSources(),
  kinds: QueueKinds = QUEUE_KINDS,
): Promise<QueueItemView> {
  // Before the rest: what comes in meanwhile is then more than they have read, never less.
  const read = item.outcome ? null : await readUpTo(sources.sql, item, kinds);
  const view = { ...queueItemView(item, format, kinds), read };
  const [live, letter] = await Promise.all([
    liveEvidence(sources, item, kinds),
    item.outcome
      ? null
      : letterStart(sources, item, { id: founder.id, now: founder.now ?? new Date() }, kinds),
  ]);
  const sections = [...live, ...view.sections];
  const sends = letter && view.decisions.some(({ name }) => name === letter.decision);
  if (!sends) return { ...view, sections };
  const { decision, start } = letter;
  const { to, subject, text, signature, notes, waiting, blocked, rejected } = start;
  return {
    ...view,
    sections: [
      ...sections,
      ...(rejected
        ? [
            {
              heading: 'Claude’s draft, not used',
              text: rejected.text,
              rows: rejected.problems.map((problem) => ({
                label: 'Problem',
                value: { text: describeFinding(problem) },
              })),
            },
          ]
        : []),
    ],
    decisions: view.decisions.filter(({ name }) => !blocked || name !== decision),
    letter: { decision, to, subject, text, signature, notes, waiting, blocked },
  };
}

/** The item to open after this one: the next in the list, or the one before the last. */
export function nextInQueue(items: readonly QueueItem[], id: string): string | null {
  const index = items.findIndex((item) => item.id === id);
  if (index === -1) return items[0]?.id ?? null;
  return (items[index + 1] ?? items[index - 1])?.id ?? null;
}

const STATUS = {
  not_found: 404,
  already_decided: 409,
  unknown_decision: 422,
  reason_needed: 422,
  choice_needed: 422,
  letter_needed: 422,
  more_to_read: 409,
} as const;

const decisionName = z.string().min(1).max(40);
/** `QueueItemView.read`, as the page got it. */
const readSoFar = z.string().max(100).nullish();

/** What a founder typed; `checkLetter` cleans it and says what is wrong with it. */
const letterFields = {
  subject: z.string().max(ANSWER_SUBJECT_MAX),
  text: z.string().max(ANSWER_MAX),
  signature: z.string().max(100),
};

/** What the queue's routes use beside the console's own. */
export interface QueueDeps extends ConsoleDeps {
  /** Opens what people wrote to us, and seals what founders answer. */
  sealing: Keyring;
  /** Takes the email that goes out with a decision. */
  queue: () => Promise<TransactionalQueue>;
}

const webQueueDeps = (): QueueDeps => ({
  ...webConsoleDeps(),
  sealing: webSealing(),
  queue: webMessageQueue,
});

/** An email that cannot go as the founder wrote it, or that they have not looked at as it is now. */
class LetterRefused extends Error {
  constructor(
    readonly code: 'letter_refused' | 'letter_changed' | 'letter_unsure',
    message: string,
    readonly problems: readonly LetterProblem[] = [],
  ) {
    super(message);
    this.name = 'LetterRefused';
  }
}

/** The queue's routes, for `app/console/api/queue`. */
export function queueRoutes(
  getDeps: () => QueueDeps = webQueueDeps,
  kinds: QueueKinds = QUEUE_KINDS,
) {
  const message = (error: QueueError): string => {
    if (error.outcome) {
      const { by, founderEmail } = error.outcome;
      return by === 'rule'
        ? 'The deadline passed, so its rule decided this first. Close this to see it.'
        : by === 'itself'
          ? 'This is right again, so there is nothing left to decide. Close this to see it.'
          : `${founderEmail ?? 'Another founder'} decided this first. Close this to see it.`;
    }
    switch (error.code) {
      case 'not_found':
        return 'There is no such item in the queue.';
      case 'reason_needed':
        return 'Say why, for the audit log.';
      case 'choice_needed':
        return 'Pick an answer first.';
      case 'letter_needed':
        return 'Write the email first.';
      case 'more_to_read':
        return 'There is something new since you opened this. Close this and read it first.';
      default:
        return 'This item does not offer that decision.';
    }
  };
  const now = (deps: QueueDeps) => (deps.clock ?? (() => new Date()))();
  const json = (body: object, status = 200) =>
    Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

  /** What a decision that cannot be made is answered with. */
  const refusal = (request: Request, error: unknown): Response => {
    if (error instanceof QueueError) {
      return errorResponse(request, STATUS[error.code], error.code, message(error));
    }
    if (error instanceof DecisionRefused) {
      return errorResponse(request, 409, 'refused', error.message);
    }
    if (error instanceof LetterRefused) {
      const problems = error.problems.map(({ field, ...finding }) => ({
        field,
        says: describeFinding(finding),
      }));
      return json(
        { error: { code: error.code, message: error.message, problems } },
        error.code === 'letter_changed' ? 409 : 422,
      );
    }
    throw error;
  };

  /** The email as it would go out now to whoever the item is about. */
  const readLetter = async (
    deps: QueueDeps,
    id: string,
    decision: string,
    typed: { subject: string; text: string; signature: string },
    founderId: string,
    read: string | null,
  ) => {
    const item = await getQueueItem(deps.sql, id);
    if (!item) throw new QueueError('not_found', 'no such queue item');
    if (item.outcome) throw new QueueError('already_decided', 'decided already', item.outcome);
    const there = await readUpTo(deps.sql, item, kinds);
    if (there !== null && there !== read) throw new QueueError('more_to_read', 'more to read');
    const at = now(deps);
    const letter = await letterStart(deps, item, { id: founderId, now: at }, kinds);
    if (letter?.decision !== decision) {
      throw new QueueError('unknown_decision', 'this decision sends no email');
    }
    const { start } = letter;
    if (start.blocked) throw new DecisionRefused(start.blocked);
    const checked = checkLetter(typed, start, { ourHosts: webOurHosts(), now: at });
    if (!checked.ok) {
      throw new LetterRefused('letter_refused', 'It can’t go out like this.', checked.problems);
    }
    return { to: start.to, ...checked };
  };

  return {
    /**
     * POST `{ decision, subject, text, signature, read? }`: the email a decision would send, as it
     * would go out, or what is wrong with it. It sends nothing and changes nothing. `seen` stands
     * for exactly this email: sending it takes that back.
     */
    letter: (request: Request, id: string) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const body = await parse(
          request,
          z.strictObject({ decision: decisionName, ...letterFields, read: readSoFar }),
        );
        if (!body.ok) return body.response;
        const { decision, read = null, ...typed } = body.value;
        try {
          const { to, letter, doubts, seen } = await readLetter(
            deps,
            id,
            decision,
            typed,
            founder.userId,
            read,
          );
          return json({ to, ...letter, doubts: doubts.map(describeFinding), seen });
        } catch (error) {
          return refusal(request, error);
        }
      }, getDeps)(request, {}),

    /**
     * POST `{ decision, choice?, reason?, letter?, read?, passkey? }`: decides an item once, audited.
     * A decision that sends an email takes the one the founder looked at last (`seen`), and `sure`
     * when the check still doubts something in it. `read` is how far the page had got. One that lets
     * money go takes the founder's passkey.
     */
    decide: (request: Request, id: string) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const body = await parse(
          request,
          z.strictObject({
            decision: decisionName,
            choice: decisionName.optional(),
            reason: plainText(500).optional(),
            read: readSoFar,
            letter: z
              .strictObject({ ...letterFields, seen: z.string().max(100), sure: z.boolean() })
              .optional(),
            passkey: passkeyAnswer.optional(),
          }),
        );
        if (!body.ok) return body.response;
        const { decision, choice, reason, letter: typed, read = null, passkey } = body.value;
        try {
          const item = await getQueueItem(deps.sql, id);
          const decisions = item ? kinds[item.kind].decisions : {};
          const does = Object.hasOwn(decisions, decision) ? decisions[decision] : undefined;
          if (does?.passkey && !item?.outcome) {
            const change = { action: 'founder_queue.decide', input: { item: id, decision } };
            const asked = await askPasskey(request, deps, founder, change, passkey, now(deps));
            if (asked) return asked;
          }
          let letter: LetterToSend | null = null;
          if (typed) {
            const checked = await readLetter(deps, id, decision, typed, founder.userId, read);
            if (checked.seen !== typed.seen) {
              throw new LetterRefused(
                'letter_changed',
                'This email isn’t the one you looked at. Close this and look again.',
              );
            }
            if (checked.doubts.length > 0 && !typed.sure) {
              throw new LetterRefused('letter_unsure', 'Say that it’s right first.');
            }
            letter = {
              ...checked.letter,
              accepted: [...new Set(checked.doubts.map(({ kind }) => kind))],
              queue: await deps.queue(),
              sealing: deps.sealing,
              requestId: acceptRequestId(request.headers.get(REQUEST_ID_HEADER)),
            };
          }
          const outcome = await decideQueueItem(
            deps.sql,
            id,
            {
              founderId: founder.userId,
              decision,
              choice: choice ?? null,
              reason: reason ?? null,
              letter,
              readUpTo: read ?? '',
              now: now(deps),
            },
            kinds,
          );
          return json({ id, decision: outcome.decision, at: outcome.at.toISOString() });
        } catch (error) {
          return refusal(request, error);
        }
      }, getDeps)(request, {}),
  };
}
