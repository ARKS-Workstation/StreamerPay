import {
  decideQueueItem,
  liveEvidence,
  QUEUE_KINDS,
  QueueError,
  queueItemTitle,
  type DetailSources,
  type EvidenceFormat,
  type EvidenceSection,
  type QueueItem,
  type QueueItemDetail,
  type QueueKinds,
  type QueueOutcome,
} from '@sp/db';
import { loadKeyrings, type Keyring } from '@sp/domain';
import { formatMoney, type DateContext } from '@sp/ui/format';
import { z } from 'zod';

import { parse, plainText, webConsoleDeps, withConsole, type ConsoleDeps } from './console';
import { webSql } from './db';
import { errorResponse } from './http';

/**
 * The console's queue (plan 14.2, P36, design 7.2 Queue split view): how an item reads to the
 * founder looking at it, from its kind's own definition (`QUEUE_KINDS` in @sp/db), and the route
 * that decides one. Everything here is plain text for the page to show as text: strangers write
 * most of it.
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
  const decision = decisionOf(item, outcome.decision, kinds);
  const done = decision?.done ?? outcome.decision;
  const answer = decision?.choice?.options.find((option) => option.value === outcome.choice);
  return answer ? `${done}: ${answer.label}` : done;
}

const decidedBy = (outcome: QueueOutcome): string =>
  outcome.by === 'rule' ? 'its rule' : (outcome.founderEmail ?? 'a former founder');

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
          .filter(([, decision]) => readable || !decision.apply)
          .map(([name, decision]) => ({
            name,
            label: decision.label,
            done: decision.done,
            says: readable
              ? decision.says(item.evidence, format)
              : 'This records your decision and closes the item.',
            destructive: decision.destructive ?? false,
            reason: decision.reason,
            choice: decision.choice
              ? {
                  label: decision.choice.label,
                  options: decision.choice.options,
                  initial: readable ? decision.choice.initial(item.evidence) : null,
                }
              : null,
          })),
  };
}

let sealing: Keyring | undefined;

const webSources = (): DetailSources => {
  sealing ??= loadKeyrings().sealing;
  return { sql: webSql(), sealing };
};

/**
 * `queueItemView`, after what the item's kind reads as a founder opens it: the words of a reply,
 * say, which the queue itself never holds.
 */
export async function openedItemView(
  item: QueueItemDetail,
  format: EvidenceFormat,
  sources: DetailSources = webSources(),
  kinds: QueueKinds = QUEUE_KINDS,
): Promise<QueueItemView> {
  const live = await liveEvidence(sources, item, kinds);
  const view = queueItemView(item, format, kinds);
  return { ...view, sections: [...live, ...view.sections] };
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
} as const;

const decisionName = z.string().min(1).max(40);

/** The queue's route, for `app/console/api/queue`. */
export function queueRoutes(
  getDeps: () => ConsoleDeps = webConsoleDeps,
  kinds: QueueKinds = QUEUE_KINDS,
) {
  const message = (error: QueueError): string => {
    if (error.outcome) {
      return error.outcome.by === 'rule'
        ? 'The deadline passed, so its rule decided this first. Close this to see it.'
        : `${error.outcome.founderEmail ?? 'Another founder'} decided this first. Close this to see it.`;
    }
    switch (error.code) {
      case 'not_found':
        return 'There is no such item in the queue.';
      case 'reason_needed':
        return 'Say why, for the audit log.';
      case 'choice_needed':
        return 'Pick an answer first.';
      default:
        return 'This item does not offer that decision.';
    }
  };
  return {
    /** POST `{ decision, choice?, reason? }`: decides an item once, audited. */
    decide: (request: Request, id: string) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const body = await parse(
          request,
          z.strictObject({
            decision: decisionName,
            choice: decisionName.optional(),
            reason: plainText(500).optional(),
          }),
        );
        if (!body.ok) return body.response;
        try {
          const outcome = await decideQueueItem(
            deps.sql,
            id,
            {
              founderId: founder.userId,
              decision: body.value.decision,
              choice: body.value.choice ?? null,
              reason: body.value.reason ?? null,
              now: (deps.clock ?? (() => new Date()))(),
            },
            kinds,
          );
          return Response.json(
            { id, decision: outcome.decision, at: outcome.at.toISOString() },
            { headers: { 'Cache-Control': 'no-store' } },
          );
        } catch (error) {
          if (!(error instanceof QueueError)) throw error;
          return errorResponse(request, STATUS[error.code], error.code, message(error));
        }
      }, getDeps)(request, {}),
  };
}
