import { terms } from '@sp/config';

import { sendPolicy, type NudgeKind, type RecipientState, type SendDecision } from './send-policy';

/**
 * The message gate (plan 11.4, T32, T33): whether a nudge, a message that we start ourselves, may
 * go to a creator now. Every row of the plan's table is a check here, and all of them must pass:
 *
 * | The plan's check                                   | The fact it goes by          |
 * | -------------------------------------------------- | ---------------------------- |
 * | None in the last 14 days                           | `lastNudgeAt`                |
 * | Not live, and not maybe live on YouTube            | `live`                       |
 * | Not paused, not suppressed                         | `recipient`                  |
 * | No action of theirs since it was queued            | `queuedAt`, `lastActionAt`   |
 * | It leads with their money, a fix or an opportunity | `leadFilled`                 |
 * | Every number is a slot, every link is ours         | `draftProblems`              |
 *
 * Before them come the `agent_nudges` kill switch (3.8) and an account that is suspended or closed.
 * The gate is pure: the caller reads the facts, in the transaction that sends the message
 * (`nudgeFacts` in @sp/db). Service messages do not come here (`STORED_MESSAGE_KIND`).
 */

const HOUR_MS = 60 * 60 * 1000;
const GAP_MS = terms.nudge_min_gap_days * 24 * HOUR_MS;

/**
 * Hours a nudge waits for a stream to end. It is looked at again and again meanwhile and goes as
 * soon as they are off, so one that has waited this long has found them live, or maybe live, at
 * every look: a channel that is on day and night, which would otherwise never hear from us.
 */
export const NUDGE_WAIT_HOURS = 24;

/**
 * Whether an email that we start ourselves waits for the creator's stream to end. An invitation to a
 * playtest does too, though it is no nudge and does not come to this gate (Creator Terms 26.3 (d)).
 */
export const waitsForStream = ({
  live,
  queuedAt,
  now,
}: Pick<NudgeRecipientFacts, 'live' | 'queuedAt' | 'now'>): boolean =>
  live && now.getTime() - queuedAt.getTime() < NUDGE_WAIT_HOURS * HOUR_MS;

/** What the gate knows about the creator. */
export interface NudgeRecipientFacts {
  kind: NudgeKind;
  now: Date;
  /** The `agent_nudges` kill switch (plan 3.8). */
  switchedOn: boolean;
  /** Their account is neither suspended nor closed. */
  accountOpen: boolean;
  /** Suppression, switches and pause of their address (`recipientState` in @sp/db). */
  recipient: RecipientState;
  /** Live on either platform, or maybe live on YouTube (10.1, 10.2). */
  live: boolean;
  /** When the last nudge to them went, or may have gone. */
  lastNudgeAt: Date | null;
  /** When this one was queued. */
  queuedAt: Date;
  /** When they last did something themselves: signed in, streamed, posted, wrote, fixed a link. */
  lastActionAt: Date | null;
}

/** What the gate knows about the message (`checkNudge` in @sp/emails). */
export interface NudgeWordingFacts {
  /** What it leads with, their money, a fix or an opportunity, stands in its first lines. */
  leadFilled: boolean;
  /** What the draft validator found: figures outside slots, links that are not ours (11.5). */
  draftProblems: number;
}

/** Why a creator gets no nudge, for good. */
export type NudgeRefusal =
  | Extract<SendDecision, { send: false }>['reason']
  | 'switched_off'
  | 'account_not_open'
  | 'streamer_action'
  | 'nudge_gap';

export type NudgeDecision<Reason extends string = NudgeRefusal> =
  | { send: true }
  /** It may go once their stream is over: ask again. */
  | { send: false; reason: 'live'; wait: true }
  /** It never goes. */
  | { send: false; reason: Reason; wait: false };

const never = <Reason extends string>(reason: Reason): NudgeDecision<Reason> => ({
  send: false,
  reason,
  wait: false,
});

/**
 * The checks about the creator alone, which can be asked before a nudge is written: when one of
 * them says never, its text can go into their next recap instead (10.4).
 */
export function mayNudge(facts: NudgeRecipientFacts): NudgeDecision {
  const { now, queuedAt, lastActionAt, lastNudgeAt } = facts;
  if (!facts.switchedOn) return never('switched_off');
  if (!facts.accountOpen) return never('account_not_open');
  const policy = sendPolicy(facts.kind, facts.recipient);
  if (!policy.send) return never(policy.reason);
  if (lastActionAt && lastActionAt > queuedAt) return never('streamer_action');
  if (lastNudgeAt && now.getTime() - lastNudgeAt.getTime() < GAP_MS) return never('nudge_gap');
  if (waitsForStream(facts)) return { send: false, reason: 'live', wait: true };
  return { send: true };
}

/** The whole gate: whether this nudge may go to this creator now. */
export function canSendNudge(
  facts: NudgeRecipientFacts & NudgeWordingFacts,
): NudgeDecision<NudgeRefusal | 'draft_problem' | 'no_lead'> {
  const decision = mayNudge(facts);
  if (!decision.send && !decision.wait) return decision;
  // Wrong wording gets no better by waiting for a stream to end.
  if (facts.draftProblems > 0) return never('draft_problem');
  if (!facts.leadFilled) return never('no_lead');
  return decision;
}
