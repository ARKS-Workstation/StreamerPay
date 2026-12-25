import { describe, expect, it } from 'vitest';

import { generateKeyEntry, parseKeyring } from './keys';
import {
  isAwaited,
  mailPriority,
  isCommercial,
  MESSAGE_KINDS,
  pauseEnd,
  sendPolicy,
  switchIsOn,
  type MessageKind,
} from './send-policy';
import { maskEmail, readUnsubscribeToken, unsubscribeToken } from './unsubscribe';

const KINDS = Object.keys(MESSAGE_KINDS) as MessageKind[];
const sent = (state: Parameters<typeof sendPolicy>[1]) =>
  KINDS.filter((kind) => sendPolicy(kind, state).send);

describe('who gets which email (plan 3.7, 11.2)', () => {
  it('sends everything to an address with no suppression and default preferences', () => {
    expect(sent({ suppression: null, preferences: {}, onLaunchList: true })).toEqual(KINDS);
  });

  it('sends the launch email to its list and nobody else, whatever the switches say', () => {
    for (const suppression of [null, 'unsubscribe'] as const) {
      for (const lead_mail of [null, true, false]) {
        const state = { suppression, preferences: { lead_mail } };
        expect(sendPolicy('launch', { ...state, onLaunchList: true })).toEqual({ send: true });
        for (const off of [state, { ...state, onLaunchList: false }]) {
          expect(sendPolicy('launch', off)).toEqual({ send: false, reason: 'unsubscribed' });
        }
      }
    }
    // Being on it brings back no other mail, and it keeps its unsubscribe link and headers.
    const unsubscribed = { suppression: 'unsubscribe' as const, preferences: { lead_mail: false } };
    expect(sent({ ...unsubscribed, onLaunchList: true }).filter(isCommercial)).toEqual(['launch']);
  });

  it('after an unsubscribe, sends no kind with a switch: receipts and payout notices still go', () => {
    const after = sent({ suppression: 'unsubscribe', preferences: {} });
    expect(after).toEqual([
      'support',
      'receipt',
      'payout_notice',
      'sign_in_code',
      'confirm',
      'security_notice',
      'account_notice',
      'founder_alert',
    ]);
    expect(after.filter(isCommercial)).toEqual([]);
    expect(sendPolicy('lead', { suppression: 'unsubscribe', preferences: {} })).toEqual({
      send: false,
      reason: 'unsubscribed',
    });
    // An unsubscribe turns every switch off too; it still reads as the unsubscribe it was.
    const unsubscribed = {
      suppression: 'unsubscribe' as const,
      preferences: { lead_mail: false, nudges: false, recaps: false },
    };
    expect(sendPolicy('nudge', unsubscribed)).toEqual({ send: false, reason: 'unsubscribed' });
  });

  it('lets one kind back in only when its switch is turned back on', () => {
    const state = { suppression: 'unsubscribe' as const, preferences: { recaps: true } };
    expect(sendPolicy('recap', state)).toEqual({ send: true });
    expect(sendPolicy('nudge', state).send).toBe(false);
  });

  it('stops a switched-off kind without an unsubscribe', () => {
    const state = { suppression: null, preferences: { nudges: false } };
    expect(sendPolicy('nudge', state)).toEqual({ send: false, reason: 'opted_out' });
    expect(sendPolicy('invite_ask', state).send).toBe(false);
    expect(sendPolicy('lead', state).send).toBe(true);
  });

  it('holds back what we start ourselves while a creator has paused their emails (T32)', () => {
    const paused = { suppression: null, preferences: {}, paused: true, onLaunchList: true };
    const held = KINDS.filter((kind) => !sendPolicy(kind, paused).send);
    expect(held).toEqual(['playtest_invite', 'nudge', 'invite_ask', 'recap']);
    expect(sendPolicy('nudge', paused)).toEqual({ send: false, reason: 'paused' });
    // A switch turned on by hand does not lift the pause; one that is off still reads as off.
    expect(sendPolicy('recap', { ...paused, preferences: { recaps: true } }).send).toBe(false);
    expect(sendPolicy('recap', { ...paused, preferences: { recaps: false } })).toEqual({
      send: false,
      reason: 'opted_out',
    });
    expect(sent({ ...paused, paused: false })).toEqual(KINDS);
    expect(pauseEnd(new Date('2027-01-10T12:00:00Z'))).toEqual(new Date('2027-02-09T12:00:00Z'));
  });

  it('shows a switch as it was left, on before any choice and off after an unsubscribe', () => {
    expect(switchIsOn('nudges', { suppression: null, preferences: {} })).toBe(true);
    expect(switchIsOn('nudges', { suppression: null, preferences: { nudges: false } })).toBe(false);
    expect(switchIsOn('nudges', { suppression: 'unsubscribe', preferences: {} })).toBe(false);
    const back = { suppression: 'unsubscribe' as const, preferences: { nudges: true } };
    expect(switchIsOn('nudges', back)).toBe(true);
  });

  it('sends a founder’s answer after an unsubscribe only to someone who wrote to us since', () => {
    const at = (time: string) => new Date(`2027-01-10T${time}:00Z`);
    const answer = (unsubscribedAt: Date | null, askedAt: Date | null) =>
      sendPolicy(
        'answer',
        { suppression: 'unsubscribe', preferences: { lead_mail: false }, unsubscribedAt },
        askedAt,
      );
    expect(answer(at('09:00'), at('10:00'))).toEqual({ send: true });
    const stopped = { send: false, reason: 'unsubscribed' };
    expect(answer(at('11:00'), at('10:00'))).toEqual(stopped);
    // In the same moment, or with a time that nobody knows, the stop counts.
    expect(answer(at('10:00'), at('10:00'))).toEqual(stopped);
    expect(answer(null, at('10:00'))).toEqual(stopped);
    expect(answer(at('09:00'), null)).toEqual(stopped);
    // It is no way around a switch: nothing else goes for having been asked for.
    for (const kind of KINDS.filter((other) => isCommercial(other))) {
      const state = {
        suppression: 'unsubscribe' as const,
        preferences: {},
        unsubscribedAt: at('09:00'),
      };
      expect({ kind, ...sendPolicy(kind, state, at('10:00')) }).toEqual({ kind, ...stopped });
    }
    // A pause and a switch are about what we start ourselves, not about an answer.
    const quiet = { suppression: null, paused: true, preferences: { lead_mail: false } };
    expect(sendPolicy('answer', quiet, at('10:00'))).toEqual({ send: true });
  });

  it('stops everything after a bounce, a complaint or a manual suppression', () => {
    for (const suppression of ['bounce', 'complaint', 'manual'] as const) {
      expect({
        suppression,
        sent: sent({ suppression, preferences: { lead_mail: true }, onLaunchList: true }),
      }).toEqual({
        suppression,
        sent: [],
      });
    }
  });

  it('puts mail somebody waits for before the rest of the queue', () => {
    expect(KINDS.filter(isAwaited)).toEqual([
      'lead_reply',
      'answer',
      'support',
      'receipt',
      'sign_in_code',
      'confirm',
      'security_notice',
    ]);
    // A new kind of mail belongs in one of the two lists.
    expect(KINDS.filter((kind) => !isAwaited(kind))).toEqual([
      'lead',
      'launch',
      'playtest_invite',
      'nudge',
      'invite_ask',
      'recap',
      'payout_notice',
      'account_notice',
      'founder_alert',
    ]);
    // Nobody can buy a game before their code has come.
    expect(Math.max(...KINDS.map(mailPriority))).toBe(mailPriority('sign_in_code'));
    expect(KINDS.filter((kind) => mailPriority(kind) === 2)).toEqual(['sign_in_code']);
    expect(KINDS.filter((kind) => mailPriority(kind) > 0)).toEqual(KINDS.filter(isAwaited));
  });

  it('sends lead and launch mail from the lead stream, the rest from the transactional one', () => {
    for (const kind of KINDS) {
      const lead = MESSAGE_KINDS[kind].category === 'lead_mail';
      expect({ kind, stream: MESSAGE_KINDS[kind].stream }).toEqual({
        kind,
        stream: lead ? 'lead' : 'transactional',
      });
    }
  });
});

describe('unsubscribe links (plan 3.7, RFC 8058)', () => {
  const keyring = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');

  it('seals the address, and reads it back canonical', () => {
    const token = unsubscribeToken(keyring, ' Maya.Plays@Gmail.com ');
    expect(token).toMatch(/^1\.[A-Za-z0-9_-]+$/);
    expect(token).not.toContain('maya');
    expect(readUnsubscribeToken(keyring, token)).toBe('maya.plays@gmail.com');
  });

  it('refuses anything that is not one of ours, untouched', () => {
    const token = unsubscribeToken(keyring, 'maya@example.com');
    // A character in the middle: every bit of it is data (the last may carry spare bits).
    const flipped = `${token.slice(0, 12)}${token[12] === 'A' ? 'B' : 'A'}${token.slice(13)}`;
    const other = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
    for (const bad of [null, '', 'nope', flipped, `2${token.slice(1)}`, `1.${'a'.repeat(60)}`]) {
      expect({ bad, read: readUnsubscribeToken(keyring, bad) }).toEqual({ bad, read: null });
    }
    expect(readUnsubscribeToken(other, token)).toBeNull();
  });

  it('shows the address masked', () => {
    expect(maskEmail('maya.plays@gmail.com')).toBe('m•••@gmail.com');
  });
});
