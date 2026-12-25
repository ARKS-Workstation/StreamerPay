import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { canonicalEmail, normalizeEmail, sameMailbox } from './email';

describe('email normalization (plan section 4)', () => {
  it('stores addresses trimmed and lowercased', () => {
    expect(canonicalEmail('  Maya.Streams+Ad@Example.COM ')).toBe('maya.streams+ad@example.com');
  });

  it('removes plus-tags for every domain', () => {
    expect(normalizeEmail('maya+launch@example.com')).toBe('maya@example.com');
    expect(normalizeEmail('Maya+a+b@Example.com')).toBe('maya@example.com');
  });

  it('keeps a local part that starts with a plus, since it has no name before the tag', () => {
    expect(normalizeEmail('+a.a@example.com')).toBe('+a.a@example.com');
  });

  it('keeps dots outside Gmail', () => {
    expect(normalizeEmail('maya.streams@example.com')).toBe('maya.streams@example.com');
  });

  it('removes dots for gmail.com and googlemail.com, which are the same mailbox', () => {
    expect(normalizeEmail('Maya.Streams+horror@gmail.com')).toBe('mayastreams@gmail.com');
    expect(normalizeEmail('maya.streams@googlemail.com')).toBe('mayastreams@gmail.com');
  });

  it('knows one mailbox written two ways, and takes no other spelling for one', () => {
    for (const [one, other] of [
      ['maya@host.example', ' Maya@Host.example '],
      ['maya+x@host.example', 'maya+x@host.example'],
      ['maya.streams+x@gmail.com', 'mayastreams@googlemail.com'],
      ['maya+x@outlook.com', 'maya@outlook.com'],
      ['maya+x@icloud.com', 'maya+y@icloud.com'],
    ] as const) {
      expect(sameMailbox(one, other), `${one} and ${other}`).toBe(true);
      expect(sameMailbox(other, one)).toBe(true);
    }
    for (const [one, other] of [
      // At this host it may be somebody else's.
      ['maya+x@host.example', 'maya@host.example'],
      ['maya+x@host.example', 'maya+y@host.example'],
      ['maya.x@outlook.com', 'mayax@outlook.com'],
      ['maya@outlook.com', 'maya@hotmail.com'],
      ['maya@gmail.com', 'kim@gmail.com'],
    ] as const) {
      expect(sameMailbox(one, other), `${one} and ${other}`).toBe(false);
      expect(sameMailbox(other, one)).toBe(false);
    }
  });

  it('rejects things that are not email addresses', () => {
    for (const bad of ['', 'maya', '@example.com', 'maya@', '.@gmail.com']) {
      expect(() => normalizeEmail(bad)).toThrow();
    }
  });

  it('is idempotent', () => {
    fc.assert(
      fc.property(fc.emailAddress(), (address) => {
        const once = normalizeEmail(address);
        return normalizeEmail(once) === once;
      }),
      { numRuns: 2000 },
    );
  });

  it('maps addresses that differ only by case, plus-tag or Gmail dots to one form', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z][a-z0-9]{1,12}$/),
        fc.stringMatching(/^[a-z0-9]{1,8}$/),
        (name, tag) => {
          const base = normalizeEmail(`${name}@gmail.com`);
          const dotted = `${name.slice(0, 1)}.${name.slice(1)}`;
          return (
            normalizeEmail(`${dotted.toUpperCase()}+${tag}@GoogleMail.com`) === base &&
            normalizeEmail(`${name}+${tag}@gmail.com`) === base
          );
        },
      ),
    );
  });
});
