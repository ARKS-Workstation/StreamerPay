import { createHash } from 'node:crypto';

import { OVERLAY_TICKET_MINUTES, OVERLAY_TICKET_RENEW_DAYS } from '@sp/config';
import { describe, expect, it } from 'vitest';

import { uuidv7 } from './ids';
import { generateKeyEntry, parseKeyring, seal } from './keys';
import { leadToken } from './lead-token';
import { secretScrubber } from './logging';
import {
  overlayTicket,
  overlayToken,
  overlayUrl,
  readOverlayTicket,
  readOverlayToken,
} from './overlay-tokens';

const entry = generateKeyEntry(1);
const ring = (...entries: string[]) =>
  parseKeyring(entries.join(','), { min: 32, max: 32 }, 'SEALING_KEYS');
const keyring = ring(entry);
const NOW = new Date('2027-03-01T10:00:00Z');
const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

describe("the token in an overlay's address (plan 9.7, T39)", () => {
  it('is 128 bits that need our key, and the same whenever its streamer asks for it', () => {
    const id = uuidv7();
    const made = overlayToken(keyring, id);
    expect(made).toEqual({
      id,
      token: expect.stringMatching(/^spo_[A-Za-z0-9_-]{43}$/) as string,
      hash: createHash('sha256').update(made.token).digest('hex'),
      keyVersion: 1,
    });
    expect(overlayToken(ring(entry), id)).toEqual(made);
    // Behind the ID stand 16 bytes, which another key or another ID does not give.
    const secret = (token: string) => Buffer.from(token.slice(4), 'base64url').subarray(16);
    expect(secret(made.token)).toHaveLength(16);
    for (const other of [
      overlayToken(ring(generateKeyEntry(1)), id),
      overlayToken(keyring, uuidv7()),
    ]) {
      expect(secret(other.token)).not.toEqual(secret(made.token));
    }
    expect(() => overlayToken(keyring, 'maya')).toThrow(/by its ID/);
  });

  it('is made by the key it was made with, also after a newer one came', () => {
    const id = uuidv7();
    const { token } = overlayToken(keyring, id);
    const both = ring(entry, generateKeyEntry(2));
    expect(overlayToken(both, id)).toMatchObject({ keyVersion: 2 });
    expect(overlayToken(both, id).token).not.toBe(token);
    expect(overlayToken(both, id, 1).token).toBe(token);
  });

  it('is read back as its row and its hash, and nothing else is', () => {
    const { id, token, hash } = overlayToken(keyring, uuidv7());
    expect(readOverlayToken(token)).toEqual({ id, hash });
    const v4 = `spo_${Buffer.concat([Buffer.from('0b0b0b0b0b0b4b0b8b0b0b0b0b0b0b0b', 'hex'), Buffer.alloc(16)]).toString('base64url')}`;
    for (const odd of [
      '',
      'spo_',
      token.slice(4),
      `${token}A`,
      token.slice(0, -1),
      `${token} `,
      v4,
    ]) {
      expect(readOverlayToken(odd), odd).toBeNull();
    }
    expect(readOverlayToken(`${token.slice(0, 40)}!${token.slice(41)}`)).toBeNull();
  });

  it('stands behind the # of its address, which no browser sends', () => {
    const { token } = overlayToken(keyring, uuidv7());
    const url = new URL(overlayUrl('https://streamerpay.example/', token));
    expect(url.href).toBe(`https://streamerpay.example/o#${token}`);
    expect(url.pathname + url.search).toBe('/o');
  });
});

describe("the ticket of an overlay's page", () => {
  const of = { tokenId: uuidv7(), creatorId: uuidv7() };

  it('says whose it is to us alone, and lasts as long as it should', () => {
    const ticket = overlayTicket(keyring, of, NOW);
    expect(readOverlayTicket(keyring, ticket, NOW)).toEqual({ ...of, asks: true, renews: true });
    for (const id of Object.values(of)) {
      expect(ticket).not.toContain(id);
      expect(Buffer.from(ticket, 'base64url').toString()).not.toContain(id);
    }
    const at = (seconds: number) => {
      const { asks, renews } = readOverlayTicket(keyring, ticket, later(seconds)) ?? {};
      return [asks, renews];
    };
    const [asks, renews] = [OVERLAY_TICKET_MINUTES * 60, OVERLAY_TICKET_RENEW_DAYS * 86_400];
    expect(at(asks - 1)).toEqual([true, true]);
    expect(at(asks)).toEqual([false, true]);
    expect(at(renews - 1)).toEqual([false, true]);
    expect(at(renews)).toEqual([false, false]);
    // A server whose clock is behind the one that gave it.
    expect(at(-30)).toEqual([true, true]);
  });

  it('cannot be made up, changed, or made of something else that we sealed', () => {
    const ticket = overlayTicket(keyring, of, NOW);
    const flipped = `${ticket.slice(0, 20)}${ticket[20] === 'A' ? 'B' : 'A'}${ticket.slice(21)}`;
    const elsewhere = seal(keyring, JSON.stringify({ t: of.tokenId, c: of.creatorId, i: 0 }), 'x');
    for (const odd of [
      '',
      ticket.slice(5),
      flipped,
      `${ticket}A`,
      ticket.replace('spot_1.', 'spot_2.'),
      `spot_1.${elsewhere.ciphertext.toString('base64url')}`,
      `spot_${leadToken(keyring, { leadId: uuidv7(), messageId: uuidv7() })}`,
      overlayToken(keyring, of.tokenId).token,
    ]) {
      expect(readOverlayTicket(keyring, odd, NOW), odd).toBeNull();
    }
    expect(readOverlayTicket(ring(generateKeyEntry(1)), ticket, NOW)).toBeNull();
  });
});

describe("an overlay's secrets in the logs", () => {
  it('are struck out wherever they stand', () => {
    const { token } = overlayToken(keyring, uuidv7());
    const ticket = overlayTicket(keyring, { tokenId: uuidv7(), creatorId: uuidv7() }, NOW);
    const scrub = secretScrubber({});
    for (const secret of [token, ticket]) {
      for (const line of [
        `GET /o#${secret}`,
        JSON.stringify({ body: { shown: secret } }),
        JSON.stringify({ err: { message: `bad value ${secret}.` } }),
        `referer: https://streamerpay.example/o#${secret}`,
      ]) {
        expect(scrub(line)).not.toContain(secret.slice(0, 24));
        expect(scrub(line)).toContain('[redacted]');
      }
    }
  });
});
