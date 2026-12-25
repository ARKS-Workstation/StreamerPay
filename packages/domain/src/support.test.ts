import { describe, expect, it } from 'vitest';

import {
  isSupportTopic,
  newSupportReference,
  SUPPORT_TOPIC_NAMES,
  SUPPORT_TOPICS,
  supportReferenceIn,
  supportSubject,
} from './support';

describe('support conversations (M2.28)', () => {
  it('asks what design 7.3 asks', () => {
    expect(SUPPORT_TOPICS.map((topic) => SUPPORT_TOPIC_NAMES[topic])).toEqual([
      'The game doesn’t work',
      'Refunds',
      'Activation and devices',
      'Something else',
    ]);
    expect(isSupportTopic('refunds')).toBe(true);
    for (const other of ['refund', '', null, undefined, 'constructor', 1]) {
      expect(isSupportTopic(other)).toBe(false);
    }
  });

  it('names a conversation in the subject, and finds it in what comes back', () => {
    const references = new Set(Array.from({ length: 500 }, newSupportReference));
    expect(references.size).toBeGreaterThan(495);
    for (const reference of references) {
      expect(reference).toMatch(/^[2-9A-HJKMNP-TV-Z]{6}$/);
      const subject = supportSubject('refunds', reference);
      expect(subject).toBe(`Refunds (#${reference})`);
      for (const back of [subject, `Re: ${subject}`, `AW: Re: ${subject}`, subject.toLowerCase()]) {
        expect(supportReferenceIn(back)).toBe(reference);
      }
    }
  });

  it('takes no other number for one', () => {
    for (const subject of [
      '',
      'K7Q2MD',
      'Order #1234567',
      'Order #K7Q2MDX',
      'Order #K7Q2M',
      'Issue #K7Q0MD',
      'PS#K7Q2MD',
      '# K7Q2MD',
    ]) {
      expect(supportReferenceIn(subject), subject).toBeNull();
    }
    expect(supportReferenceIn('#K7Q2MD')).toBe('K7Q2MD');
    expect(supportReferenceIn('Refunds [#K7Q2MD], again')).toBe('K7Q2MD');
  });
});
