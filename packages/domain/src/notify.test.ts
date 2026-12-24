import { describe, expect, it } from 'vitest';

import { uuidv7 } from './ids';
import { generateKeyEntry, parseKeyring } from './keys';
import { newNotifyTokenHash, notifyConfirmUrl, notifyToken, notifyTokenHash } from './notify';

const ring = (...entries: string[]) =>
  parseKeyring(entries.join(','), { min: 32, max: 32 }, 'SEALING_KEYS');

describe('the notify-me confirmation link (plan 9.5)', () => {
  const old = generateKeyEntry(1);
  const id = uuidv7();
  const hash = newNotifyTokenHash(ring(old), id);

  it('makes the same token again for the same sign-up, and stores only its hash', () => {
    const token = notifyToken(ring(old), id, hash);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(notifyToken(ring(old), id, hash)).toBe(token);
    expect(notifyTokenHash(token)).toBe(hash);
    expect(hash).not.toContain(token);
  });

  it('still makes it after the key is rotated, and not once that key is gone', () => {
    const next = generateKeyEntry(2);
    expect(notifyToken(ring(next, old), id, hash)).toBe(notifyToken(ring(old), id, hash));
    expect(notifyToken(ring(next), id, hash)).toBeNull();
  });

  it('gives every sign-up a token of its own, which another key cannot make', () => {
    expect(newNotifyTokenHash(ring(old), uuidv7())).not.toBe(hash);
    expect(newNotifyTokenHash(ring(generateKeyEntry(1)), id)).not.toBe(hash);
  });

  it('looks up nothing for what cannot be a token', () => {
    for (const bad of [null, undefined, '', 'a'.repeat(42), 'a'.repeat(44), `${'a'.repeat(42)}!`]) {
      expect(notifyTokenHash(bad)).toBeNull();
    }
  });

  it('is a link to a page of ours, whatever the origin ends with', () => {
    expect(notifyConfirmUrl('https://streamerpay.example/', 'abc')).toBe(
      'https://streamerpay.example/notify/confirm?t=abc',
    );
  });
});
