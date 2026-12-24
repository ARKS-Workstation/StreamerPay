import { describe, expect, it } from 'vitest';

import { generateKeyEntry, parseKeyring } from './keys';
import { quotedRecipients, withoutLinkTokens } from './replies';
import { unsubscribeLinks, unsubscribeToken } from './unsubscribe';

describe('the links of ours in a reply (plan 11.3, 3.7)', () => {
  const ring = () => parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  const keyring = ring();
  const link = (email: string, key = keyring) =>
    unsubscribeLinks('https://streamerpay.example', unsubscribeToken(key, email)).page;

  it('name whom our email went to, however a mail program carries them', () => {
    const page = link('Maya@Streams.example');
    for (const text of [
      `Unsubscribe ${page} from these emails.`,
      `> Unsubscribe <${page}> from these emails.`,
      `<a href="${page}">Unsubscribe</a>`,
      `https://eu.safelinks.example/?url=${encodeURIComponent(page)}&data=05`,
      `${page.replace('?t=', '?utm_source=mail&t=')}`,
    ]) {
      expect(quotedRecipients(keyring, text), text).toEqual(['maya@streams.example']);
      expect(withoutLinkTokens(text)).not.toMatch(/[A-Za-z0-9_-]{40}/);
    }
  });

  it('name each address once, and nobody for a link that is not ours', () => {
    const text = [link('a@x.example'), link('b@x.example'), link('a@x.example')].join(' ');
    expect(quotedRecipients(keyring, text)).toEqual(['a@x.example', 'b@x.example']);
    const altered = link('a@x.example').replace(/.$/, (last) => (last === 'A' ? 'B' : 'A'));
    for (const none of [
      '',
      link('a@x.example', ring()),
      altered.slice(0, -8),
      `https://streamerpay.example/unsubscribe?t=1.${'A'.repeat(80)}`,
      'https://youtu.be/dQw4w9WgXcQ?t=42',
    ]) {
      expect(quotedRecipients(keyring, none), none).toEqual([]);
    }
  });

  it('are read up to a point: a message full of them is no reason to open each', () => {
    const forged = `?t=1.${'A'.repeat(80)} `.repeat(20);
    expect(quotedRecipients(keyring, `${forged}${link('late@x.example')}`)).toEqual([]);
    expect(quotedRecipients(keyring, `${forged.slice(90)}${link('late@x.example')}`)).toEqual([
      'late@x.example',
    ]);
  });
});
