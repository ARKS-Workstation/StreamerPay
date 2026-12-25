import { createHash } from 'node:crypto';

import { RefreshToken } from '@sp/api-contract';
import { Value } from 'typebox/value';
import { describe, expect, it } from 'vitest';

import { isUuidv7 } from './ids';
import { createLogger, secretScrubber } from './logging';
import { newOpaqueToken, readOpaqueToken, sameHash } from './opaque-tokens';

describe('device codes, refresh tokens and release tokens (plan 8.2 to 8.4)', () => {
  it('name their row and keep only a hash of themselves', () => {
    for (const kind of ['device_code', 'refresh_token', 'release_token'] as const) {
      const { id, token, hash } = newOpaqueToken(kind);
      expect(isUuidv7(id)).toBe(true);
      expect(Value.Check(RefreshToken, token)).toBe(true);
      expect(hash).toBe(createHash('sha256').update(token).digest('hex'));
      expect(readOpaqueToken(kind, token)).toEqual({ id, hash });
    }
    const [one, two] = [newOpaqueToken('refresh_token'), newOpaqueToken('refresh_token')];
    // 32 random bytes behind the ID.
    expect(one.token.slice(-43)).not.toBe(two.token.slice(-43));
    expect(one.token).toHaveLength(4 + 64);
  });

  it('are read only as the kind they are, whole', () => {
    const { token } = newOpaqueToken('device_code');
    expect(readOpaqueToken('refresh_token', token)).toBeNull();
    const release = newOpaqueToken('release_token').token;
    expect(readOpaqueToken('refresh_token', release)).toBeNull();
    expect(readOpaqueToken('refresh_token', release.replace('sprt_', 'spr_'))?.hash).not.toBe(
      readOpaqueToken('release_token', release)?.hash,
    );
    for (const other of [
      '',
      'spd_',
      token.slice(0, -1),
      `${token}A`,
      ` ${token}`,
      `${token}\n`,
      token.replace('spd_', 'SPD_'),
      token.replace(/.$/, '.'),
    ]) {
      expect(readOpaqueToken('device_code', other)).toBeNull();
    }
    // Any letter changed gives another ID or another hash.
    const read = readOpaqueToken('device_code', token);
    for (let at = 4; at < token.length; at += 1) {
      const letter = token[at] === 'A' ? 'B' : 'A';
      const changed = readOpaqueToken(
        'device_code',
        token.slice(0, at) + letter + token.slice(at + 1),
      );
      expect(changed?.hash).not.toBe(read?.hash);
    }
  });

  it('are compared as whole hashes', () => {
    const { hash } = newOpaqueToken('device_code');
    expect(sameHash(hash, `${hash}`)).toBe(true);
    expect(
      sameHash(
        hash,
        hash.replace(/.$/, (c) => (c === '0' ? '1' : '0')),
      ),
    ).toBe(false);
    expect(sameHash(hash, hash.slice(1))).toBe(false);
    expect(sameHash(hash, '')).toBe(false);
  });

  it('never reach a log, whatever carries them', () => {
    const lines: string[] = [];
    const log = createLogger({}, { write: (line: string) => void lines.push(line) });
    const device = newOpaqueToken('device_code').token;
    const refresh = newOpaqueToken('refresh_token').token;
    log.warn({ body: { grant: device }, list: [refresh] }, `refused ${device}`);
    log.error({ err: new Error(`no row for ${refresh}`) }, 'failed');
    // Right behind the letters of `%3D`, as a game that writes its address wrong sends it.
    log.info({ url: `/v1/devices?code%3D${device}` }, 'asked');
    expect(lines).toHaveLength(3);
    expect(lines.join('')).toContain('refused [redacted]');
    for (const token of [device, refresh]) expect(lines.join('')).not.toContain(token.slice(4));
    expect(secretScrubber({})(`{"msg":"x ${refresh}"}`)).toBe('{"msg":"x [redacted]"}');
  });
});
