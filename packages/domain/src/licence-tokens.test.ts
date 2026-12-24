import { generateKeyPairSync, randomUUID, type KeyObject } from 'node:crypto';
import { Writable } from 'node:stream';

import { LicenceClaims, LicenceToken } from '@sp/api-contract';
import { Value } from 'typebox/value';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  LicenceTokenError,
  loadLicenceKeys,
  signLicenceToken,
  verifyLicenceToken,
  type NewLicenceToken,
} from './licence-tokens';
import { createLogger } from './logging';
import {
  formatSigningKey,
  publicSigningKey,
  SigningKey,
  signingKeyId,
  TrustedKeys,
  type KeySlot,
} from './signing-keys';

const pair = () => generateKeyPairSync('rsa', { modulusLength: 3072 }).privateKey;
const licenceKey = (privateKey: KeyObject) =>
  new SigningKey(signingKeyId('licence', privateKey), privateKey);

let [ours, theirs]: SigningKey[] = [];
let [oursPrivate, theirsPrivate]: KeyObject[] = [];
let trusted: TrustedKeys;
beforeAll(() => {
  [oursPrivate, theirsPrivate] = [pair(), pair()];
  [ours, theirs] = [licenceKey(oursPrivate), licenceKey(theirsPrivate)];
  trusted = new TrustedKeys([ours]);
}, 60_000);
const key = () => ours as SigningKey;

const issuedAt = new Date('2027-03-01T12:00:00Z');
const licence: NewLicenceToken = {
  issuer: 'streamerpay-test',
  tokenId: randomUUID(),
  issuedAt,
  expiresAt: new Date('2027-03-31T12:00:00Z'),
  entitlementId: randomUUID(),
  game: 'horror',
  kind: 'purchase',
  installId: randomUUID(),
};
const verify = (token: string, now = issuedAt, extra: { game?: string; installId?: string } = {}) =>
  verifyLicenceToken(token, { trusted, issuer: licence.issuer, now, ...extra });

const json = (part = '') => JSON.parse(Buffer.from(part, 'base64url').toString()) as object;
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** A token signed by hand, so it can say anything. */
const forge = (header: object, claims: object, signer = key()) => {
  const signed = `${part(header)}.${part(claims)}`;
  return `${signed}.${signer.sign(Buffer.from(signed)).toString('base64url')}`;
};

describe('licence tokens (plan 8.3)', () => {
  it('say what the contract says, and nothing about the player', () => {
    const token = signLicenceToken(licence, key());
    const [header, claims] = token.split('.');
    expect(Value.Check(LicenceToken, token)).toBe(true);
    expect(json(header)).toEqual({ alg: 'RS256', typ: 'licence+jwt', kid: key().kid });
    expect(Value.Check(LicenceClaims, json(claims))).toBe(true);
    expect(json(claims)).toEqual({
      iss: 'streamerpay-test',
      aud: 'streamerpay-game',
      jti: licence.tokenId,
      iat: 1_803_902_400,
      exp: 1_806_494_400,
      entitlement_id: licence.entitlementId,
      game: 'horror',
      kind: 'purchase',
      install_id: licence.installId,
    });
    expect(verify(token)).toEqual({ ok: true, claims: json(claims) });
  });

  it('hold until the second they expire', () => {
    const token = signLicenceToken(licence, key());
    expect(verify(token, new Date('2027-03-31T11:59:59.999Z'))).toMatchObject({ ok: true });
    expect(verify(token, licence.expiresAt)).toEqual({ ok: false, reason: 'expired' });
  });

  it('hold only for the game and the install they name', () => {
    const token = signLicenceToken(licence, key());
    const asked = { game: licence.game, installId: licence.installId.toUpperCase() };
    expect(verify(token, issuedAt, asked)).toMatchObject({ ok: true });
    expect(verify(token, issuedAt, { ...asked, game: 'cozy' })).toEqual({
      ok: false,
      reason: 'wrong_game',
    });
    expect(verify(token, issuedAt, { ...asked, installId: randomUUID() })).toEqual({
      ok: false,
      reason: 'wrong_install',
    });
  });

  it('do not survive a change to any character', () => {
    const token = signLicenceToken(licence, key());
    const other = (letter: string) => (letter === 'A' ? 'B' : 'A');
    for (let i = 0; i < token.length; i += 1) {
      const letter = token.charAt(i);
      const changed = token.slice(0, i) + other(letter) + token.slice(i + 1);
      expect({ i, ok: verify(changed).ok }).toEqual({ i, ok: false });
    }
    for (const changed of [
      token.slice(0, -1),
      `${token}A`,
      `${token}=`,
      ` ${token}`,
      `${token}\n`,
    ]) {
      expect(verify(changed).ok).toBe(false);
    }
  });

  it('are refused under any algorithm but RS256, whatever signed them', () => {
    const claims = json(signLicenceToken(licence, key()).split('.')[1]);
    for (const alg of ['none', 'None', 'HS256', 'RS384', 'RS512', 'PS256', 'ES256', 'rs256', '']) {
      const token = forge({ alg, typ: 'licence+jwt', kid: key().kid }, claims);
      expect({ alg, ...verify(token) }).toEqual({ alg, ok: false, reason: 'wrong_algorithm' });
    }
    // The signature left out, as a library that trusts `none` would take it.
    const unsigned = `${part({ alg: 'none', typ: 'licence+jwt', kid: key().kid })}.${part(claims)}.`;
    expect(verify(unsigned)).toEqual({ ok: false, reason: 'wrong_algorithm' });
  });

  it('are refused from a key that is not trusted, or in the name of another', () => {
    const claims = json(signLicenceToken(licence, key()).split('.')[1]);
    const stranger = theirs as SigningKey;
    const header = { alg: 'RS256', typ: 'licence+jwt' };
    expect(verify(forge({ ...header, kid: stranger.kid }, claims, stranger))).toEqual({
      ok: false,
      reason: 'unknown_key',
    });
    expect(verify(forge({ ...header, kid: key().kid }, claims, stranger))).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
    // A header that asks for more than the library knows.
    expect(verify(forge({ ...header, kid: key().kid, crit: ['exp'] }, claims))).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('are never signed when a game would refuse them', () => {
    const cases: [Partial<NewLicenceToken>, RegExp][] = [
      [{ expiresAt: licence.issuedAt }, /expired/],
      [{ issuedAt: new Date('2027-03-01T12:00:00.500Z') }, /malformed/],
      [{ installId: 'my-computer' }, /malformed/],
      [{ game: 'Not A Slug' }, /malformed/],
    ];
    for (const [change, reason] of cases) {
      expect(() => signLicenceToken({ ...licence, ...change }, key())).toThrow(LicenceTokenError);
      expect(() => signLicenceToken({ ...licence, ...change }, key())).toThrow(reason);
    }
  });

  it('never reach a log', async () => {
    const token = signLicenceToken(licence, key());
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    });
    const log = createLogger({}, sink);
    log.info({ answer: { licence: token }, note: `Bearer ${token}` }, `got ${token}`);
    log.error({ err: new Error(`refused ${token}`) }, 'failed');
    await new Promise((resolve) => setImmediate(resolve));
    expect(lines).toHaveLength(2);
    for (const piece of token.split('.')) expect(lines.join('')).not.toContain(piece);
  });
});

describe('the licence keys of the api (plan 8.3, 3.6)', () => {
  const setting = (privateKey?: KeyObject, id?: string) => {
    if (!privateKey) throw new Error('no key yet');
    return formatSigningKey(id ?? signingKeyId('licence', privateKey), privateKey);
  };
  const list = (slots: Partial<Record<KeySlot, KeyObject | undefined>>) => ({
    release: [],
    licence: (Object.entries(slots) as [KeySlot, KeyObject][]).map(([slot, privateKey]) =>
      publicSigningKey(signingKeyId('licence', privateKey), slot, privateKey),
    ),
  });

  it('are none until the key ceremony', () => {
    expect(loadLicenceKeys({ APP_ENV: 'production' })).toBeNull();
    expect(loadLicenceKeys({ APP_ENV: 'staging', LICENCE_SIGNING_KEY: undefined })).toBeNull();
  });

  it('sign for one environment each', () => {
    const issuers = (['development', 'test', 'staging', 'production'] as const).map(
      (APP_ENV) =>
        loadLicenceKeys(
          { APP_ENV, LICENCE_SIGNING_KEY: setting(oursPrivate) },
          list({ current: oursPrivate }),
        )?.issuer,
    );
    expect(issuers).toEqual([
      'streamerpay-development',
      'streamerpay-test',
      'streamerpay-staging',
      'streamerpay',
    ]);
  });

  it('are ones the games ship with, on staging and production', () => {
    const env = (APP_ENV: string) => ({ APP_ENV, LICENCE_SIGNING_KEY: setting(oursPrivate) });
    for (const APP_ENV of ['staging', 'production']) {
      for (const slot of ['current', 'next'] as const) {
        const keys = loadLicenceKeys(env(APP_ENV), list({ [slot]: oursPrivate }));
        expect(keys?.key.kid).toBe(key().kid);
      }
      for (const wrong of [
        list({}),
        list({ current: theirsPrivate }),
        // Games released since the rotation do not know it any more.
        list({ former: oursPrivate, current: theirsPrivate }),
      ]) {
        expect(() => loadLicenceKeys(env(APP_ENV), wrong)).toThrow(
          /LICENCE_SIGNING_KEY holds licence-[0-9a-f]{12}, which is not the current or next/,
        );
      }
      // The list as it is in the repository.
      expect(() => loadLicenceKeys(env(APP_ENV))).toThrow(/not the current or next licence key/);
    }
    // On a developer's machine any key will do, and checks its own tokens.
    const local = loadLicenceKeys(env('development'), list({ current: theirsPrivate }));
    expect(local?.trusted.kids).toEqual([theirs?.kid, ours?.kid]);
  });

  it('still check the tokens of a former key', () => {
    const keys = loadLicenceKeys(
      { APP_ENV: 'production', LICENCE_SIGNING_KEY: setting(theirsPrivate) },
      list({ former: oursPrivate, current: theirsPrivate }),
    );
    const token = signLicenceToken({ ...licence, issuer: 'streamerpay' }, key());
    expect(
      verifyLicenceToken(token, {
        trusted: keys?.trusted ?? trusted,
        issuer: keys?.issuer ?? '',
        now: issuedAt,
      }),
    ).toMatchObject({ ok: true });
  });

  it('are never the published test keys on staging and production, and never shown', () => {
    const value = setting(oursPrivate, 'TEST-licence-current');
    expect(loadLicenceKeys({ APP_ENV: 'development', LICENCE_SIGNING_KEY: value })?.key.kid).toBe(
      'TEST-licence-current',
    );
    for (const APP_ENV of ['staging', 'production']) {
      expect(() => loadLicenceKeys({ APP_ENV, LICENCE_SIGNING_KEY: value })).toThrow(
        'LICENCE_SIGNING_KEY holds a published test key',
      );
    }
    const broken = setting(oursPrivate).slice(0, -40);
    try {
      loadLicenceKeys({ APP_ENV: 'production', LICENCE_SIGNING_KEY: broken });
      expect.unreachable();
    } catch (error) {
      const text = `${String(error)} ${(error as Error).stack ?? ''}`;
      expect(text).toContain('LICENCE_SIGNING_KEY');
      expect(text).not.toContain(broken.slice(40, 80));
    }
  });
});
