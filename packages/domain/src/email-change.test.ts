import { describe, expect, it } from 'vitest';

import { emailChangeToken, emailChangeUrl, readEmailChangeToken } from './email-change';
import { uuidv7 } from './ids';
import { generateKeyEntry, parseKeyring } from './keys';
import { unsubscribeToken } from './unsubscribe';

const ring = (...entries: string[]) =>
  parseKeyring(entries.join(','), { min: 32, max: 32 }, 'SEALING_KEYS');

describe('the link that proves a new address (Creator Terms 26.6)', () => {
  const first = generateKeyEntry(1);
  const keys = ring(first);
  const messageId = uuidv7();

  it('names the email it came with, to us alone, also after the key is changed', () => {
    const token = emailChangeToken(keys, messageId);
    expect(token).not.toContain(messageId);
    expect(readEmailChangeToken(keys, token)).toBe(messageId);
    expect(readEmailChangeToken(ring(first, generateKeyEntry(2)), token)).toBe(messageId);
    expect(emailChangeUrl('https://streamerpay.example/', token)).toBe(
      `https://streamerpay.example/dashboard/settings/email?t=${encodeURIComponent(token)}`,
    );
  });

  it('is nothing for a token that is changed, made up, or made for something else', () => {
    const token = emailChangeToken(keys, messageId);
    const flipped = `${token.slice(0, -2)}${token.at(-2) === 'A' ? 'B' : 'A'}${token.slice(-1)}`;
    const others = [flipped, unsubscribeToken(keys, 'kai@example.com'), messageId, '', null];
    for (const other of others) expect(readEmailChangeToken(keys, other)).toBeNull();
    expect(readEmailChangeToken(ring(generateKeyEntry(1)), token)).toBeNull();
    expect(() => emailChangeToken(keys, 'kai@example.com')).toThrow('by its ID');
  });
});
