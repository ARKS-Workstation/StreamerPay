import { describe, expect, it } from 'vitest';

import { isActionable, parseResendEvent, suppressionFromEvent } from './resend-events';

const event = (type: string, data: object = {}) => ({
  type,
  created_at: '2027-10-01T09:00:05.000Z',
  data: { email_id: 'e1', to: ['a@example.test'], ...data },
});

describe('Resend events (plan 3.7)', () => {
  it('suppresses on a complaint and on a permanent bounce only', () => {
    const read = (value: object) => {
      const parsed = parseResendEvent(value);
      if (!parsed) throw new Error('not parsed');
      return suppressionFromEvent(parsed);
    };
    expect(read(event('email.complained'))).toEqual({
      reason: 'complaint',
      recipients: ['a@example.test'],
      emailId: 'e1',
    });
    expect(read(event('email.bounced', { bounce: { type: 'Permanent' } }))).toEqual({
      reason: 'bounce',
      recipients: ['a@example.test'],
      emailId: 'e1',
    });
    expect(read(event('email.bounced', { bounce: { type: 'Transient' } }))).toBeNull();
    expect(read(event('email.bounced', { bounce: { type: 'Undetermined' } }))).toBeNull();
    expect(read(event('email.bounced'))).toBeNull();
    expect(read(event('email.delivered'))).toBeNull();
  });

  it('acts only on bounces and complaints, and reads defensively', () => {
    const actionable = (value: object) => {
      const parsed = parseResendEvent(value);
      return parsed !== null && isActionable(parsed);
    };
    expect(actionable(event('email.bounced'))).toBe(true);
    expect(actionable(event('email.complained'))).toBe(true);
    expect(actionable(event('email.opened'))).toBe(false);
    expect(parseResendEvent(null)).toBeNull();
    expect(parseResendEvent({ type: 'Email Bounced' })).toBeNull();
    expect(
      parseResendEvent({ type: 'email.bounced', data: { to: ['x@y.test', 3, null] } })?.to,
    ).toEqual(['x@y.test']);
    expect(parseResendEvent({ type: 'email.bounced' })).toMatchObject({ to: [], bounceType: null });
  });
});
