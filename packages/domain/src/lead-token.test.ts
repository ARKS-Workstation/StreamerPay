import { describe, expect, it } from 'vitest';

import { uuidv7 } from './ids';
import { generateKeyEntry, parseKeyring } from './keys';
import { joinUrl, leadToken, readLeadToken } from './lead-token';
import { secretScrubber } from './logging';
import { unsubscribeToken, readUnsubscribeToken } from './unsubscribe';

const keyring = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');

describe('the signed lead token on the sequence button', () => {
  it('names the lead and the email, and shows neither in the link', () => {
    const claims = { leadId: uuidv7(), messageId: uuidv7() };
    const token = leadToken(keyring, claims);
    expect(readLeadToken(keyring, token)).toEqual(claims);
    expect(token).not.toContain(claims.leadId);
    const url = joinUrl('https://streamerpay.example/', token);
    expect(url).toBe(`https://streamerpay.example/join?t=${token}`);
    expect(secretScrubber({})(`GET ${url}`)).toBe(
      'GET https://streamerpay.example/join?t=[redacted]',
    );
  });

  it('reads nothing that is not one of ours', () => {
    const token = leadToken(keyring, { leadId: uuidv7(), messageId: uuidv7() });
    const other = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
    const [version, body] = token.split('.') as [string, string];
    // A character in the middle: every bit of it is data (the last may carry spare bits).
    const flipped = `${version}.${body.slice(0, 10)}${body[10] === 'A' ? 'B' : 'A'}${body.slice(11)}`;
    for (const bad of [null, undefined, '', 'preview', flipped, `2.${body}`, `${token}x`]) {
      expect(readLeadToken(keyring, bad)).toBeNull();
    }
    expect(readLeadToken(other, token)).toBeNull();
    // An unsubscribe token is not a lead token, and the other way round.
    expect(readLeadToken(keyring, unsubscribeToken(keyring, 'maya@example.com'))).toBeNull();
    expect(readUnsubscribeToken(keyring, token)).toBeNull();
  });

  it('is only made for real IDs', () => {
    expect(() => leadToken(keyring, { leadId: 'lead-1', messageId: uuidv7() })).toThrow();
  });
});
