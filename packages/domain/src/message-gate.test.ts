import { terms } from '@sp/config';
import { describe, expect, it } from 'vitest';

import {
  canSendNudge,
  mayNudge,
  NUDGE_WAIT_HOURS,
  type NudgeRecipientFacts,
  type NudgeWordingFacts,
} from './message-gate';
import {
  isNudge,
  MESSAGE_KINDS,
  sendPolicy,
  STORED_MESSAGE_KIND,
  type MessageKind,
} from './send-policy';

const NOW = new Date('2027-03-20T18:00:00Z');
const HOUR = 3_600_000;
const ago = (hours: number) => new Date(NOW.getTime() - hours * HOUR);
const days = (count: number) => count * 24;

/** A creator with nothing against a nudge that was queued an hour ago, and good wording. */
const fine: NudgeRecipientFacts & NudgeWordingFacts = {
  kind: 'nudge',
  now: NOW,
  switchedOn: true,
  accountOpen: true,
  recipient: { suppression: null, preferences: {} },
  live: false,
  lastNudgeAt: null,
  queuedAt: ago(1),
  lastActionAt: ago(2),
  leadFilled: true,
  draftProblems: 0,
};
const gate = (change: Partial<typeof fine> = {}) => canSendNudge({ ...fine, ...change });
const never = (reason: string) => ({ send: false, reason, wait: false });
const LIVE = { send: false, reason: 'live', wait: true };

describe('the message gate (plan 11.4, T32, T33)', () => {
  it('lets a nudge through when every check passes, for each kind of nudge', () => {
    expect(gate()).toEqual({ send: true });
    expect(gate({ kind: 'invite_ask' })).toEqual({ send: true });
  });

  it('refuses for each check of the table alone', () => {
    const { recipient } = fine;
    expect({
      gap: gate({ lastNudgeAt: ago(days(3)) }),
      live: gate({ live: true }),
      paused: gate({ recipient: { ...recipient, paused: true } }),
      unsubscribed: gate({ recipient: { ...recipient, suppression: 'unsubscribe' } }),
      bounced: gate({ recipient: { ...recipient, suppression: 'bounce' } }),
      complained: gate({ recipient: { ...recipient, suppression: 'complaint' } }),
      stopped: gate({ recipient: { ...recipient, suppression: 'manual' } }),
      tipsOff: gate({ recipient: { ...recipient, preferences: { nudges: false } } }),
      acted: gate({ lastActionAt: ago(0.5) }),
      noLead: gate({ leadFilled: false }),
      badDraft: gate({ draftProblems: 1 }),
      switchedOff: gate({ switchedOn: false }),
      suspended: gate({ accountOpen: false }),
    }).toEqual({
      gap: never('nudge_gap'),
      live: LIVE,
      paused: never('paused'),
      unsubscribed: never('unsubscribed'),
      bounced: never('bounce'),
      complained: never('complaint'),
      stopped: never('manual'),
      tipsOff: never('opted_out'),
      acted: never('streamer_action'),
      noLead: never('no_lead'),
      badDraft: never('draft_problem'),
      switchedOff: never('switched_off'),
      suspended: never('account_not_open'),
    });
  });

  it('AT-46 keeps two nudges 14 days apart, to the moment', () => {
    expect(terms.nudge_min_gap_days).toBe(14);
    const gap = days(terms.nudge_min_gap_days);
    expect(gate({ lastNudgeAt: ago(gap) })).toEqual({ send: true });
    expect(gate({ lastNudgeAt: new Date(ago(gap).getTime() + 1) })).toEqual(never('nudge_gap'));
  });

  it('AT-45 counts only what they did after it was queued', () => {
    expect(gate({ lastActionAt: fine.queuedAt })).toEqual({ send: true });
    expect(gate({ lastActionAt: new Date(fine.queuedAt.getTime() + 1) })).toEqual(
      never('streamer_action'),
    );
    expect(gate({ lastActionAt: null })).toEqual({ send: true });
  });

  it('waits for a stream to end, but not for one that never does', () => {
    const allDay = { live: true, queuedAt: ago(NUDGE_WAIT_HOURS), lastActionAt: null };
    expect(gate({ ...allDay, queuedAt: ago(NUDGE_WAIT_HOURS - 0.25) })).toEqual(LIVE);
    expect(gate(allDay)).toEqual({ send: true });
    // The other checks hold for such a channel as for any.
    expect(gate({ ...allDay, lastNudgeAt: ago(days(2)) })).toEqual(never('nudge_gap'));
    expect(gate({ ...allDay, lastActionAt: ago(1) })).toEqual(never('streamer_action'));
  });

  it('says never rather than wait when waiting would not help', () => {
    const live = { live: true };
    expect(gate({ ...live, lastNudgeAt: ago(1) })).toEqual(never('nudge_gap'));
    expect(gate({ ...live, leadFilled: false })).toEqual(never('no_lead'));
    expect(gate({ ...live, draftProblems: 2 })).toEqual(never('draft_problem'));
  });

  it('can be asked about the creator alone, before a nudge is written', () => {
    expect(mayNudge(fine)).toEqual({ send: true });
    expect(mayNudge({ ...fine, live: true })).toEqual(LIVE);
    expect(mayNudge({ ...fine, lastNudgeAt: ago(1) })).toEqual(never('nudge_gap'));
  });
});

describe('nudges and service messages (plan 11.4)', () => {
  const kinds = Object.keys(MESSAGE_KINDS) as MessageKind[];

  it('tells the messages that are nudges from the service messages', () => {
    expect(kinds.filter(isNudge)).toEqual(['nudge', 'invite_ask']);
    // Our answers from support, receipts, payouts, the first sale, bank details, security, what
    // someone asked for, and the notices of the Creator Terms; an invitation to a playtest does not
    // count (26.3 (d)).
    expect(kinds.filter((kind) => STORED_MESSAGE_KIND[kind] === 'service')).toEqual([
      'support',
      'playtest_invite',
      'receipt',
      'payout_notice',
      'sign_in_code',
      'confirm',
      'security_notice',
      'account_notice',
    ]);
    expect(STORED_MESSAGE_KIND.recap).toBe('recap');
  });

  it('holds every nudge to a switch and to the pause', () => {
    for (const kind of kinds.filter(isNudge)) {
      expect({ kind, ...MESSAGE_KINDS[kind] }).toMatchObject({
        category: 'nudges',
        pausable: true,
      });
    }
  });

  it('sends notices about the terms and the account whatever is switched off or paused', () => {
    const quiet = {
      suppression: 'unsubscribe' as const,
      preferences: { lead_mail: false, nudges: false, recaps: false },
      paused: true,
    };
    expect(sendPolicy('account_notice', quiet)).toEqual({ send: true });
    expect(sendPolicy('account_notice', { ...quiet, suppression: 'complaint' })).toEqual({
      send: false,
      reason: 'complaint',
    });
  });
});
