import { generateKeyPairSync } from 'node:crypto';

import type { ConsoleRelease } from '@sp/db';
import { publicSigningKey, SigningKey, signingKeyId } from '@sp/domain';
import {
  buildManifest,
  buildObjectKey,
  loadReleaseKeys,
  signManifest,
  type NewManifest,
  type ReleaseKeys,
} from '@sp/domain/game';
import { beforeAll, describe, expect, it } from 'vitest';

import { releaseCommand } from './console-ui/release-commands';
import { liveRow, releaseRow, type ReleaseReader } from './lib/release-view';

const newKey = () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
  return new SigningKey(signingKeyId('release', privateKey), privateKey);
};

const TITLE = 'The horror game';

/** The page's words for a release, by hand: nothing here asks a database. */
describe('a release in the console (plan 8.4, 14.2)', { timeout: 60_000 }, () => {
  let current: SigningKey;
  let former: SigningKey;
  let keys: ReleaseKeys;
  beforeAll(() => {
    current = newKey();
    former = newKey();
    keys = loadReleaseKeys({
      release: [
        publicSigningKey(former.kid, 'former', former.publicKey),
        publicSigningKey(current.kid, 'current', current.publicKey),
      ],
      licence: [],
    });
  }, 60_000);

  const reader = (now = '2027-06-01T00:00:00Z'): ReleaseReader => ({
    keys,
    now: new Date(now),
    dates: { locale: 'en-US', timeZone: 'UTC' },
  });

  /** A release that waits, checked, before players have anything. */
  const release = (
    change: Partial<NewManifest> = {},
    where: Partial<ConsoleRelease> = {},
    key = current,
  ): ConsoleRelease => {
    const input: NewManifest = {
      game: 'horror',
      platform: 'windows',
      channel: 'stable',
      version: '1.3.0',
      required: false,
      minSupported: '1.0.0',
      size: 1_234_567_890,
      notes: 'A new ending.',
      sha256: 'ab'.repeat(32),
      issuedAt: new Date('2027-05-03T09:00:00Z'),
      expiresAt: new Date('2028-05-02T09:00:00Z'),
      manifestSeq: 7,
      ...change,
    };
    const signed = signManifest(buildManifest(input), key);
    return {
      id: '019f0000-0000-7000-8000-000000000007',
      game: input.game,
      title: TITLE,
      platform: input.platform,
      channel: input.channel,
      version: input.version,
      manifestSeq: input.manifestSeq,
      required: input.required,
      sha256: input.sha256,
      objectKey: buildObjectKey(input, input.platform === 'windows' ? 'zip' : 'dmg'),
      manifest: Buffer.from(signed.payload_b64, 'base64'),
      signature: Buffer.from(signed.sig_b64, 'base64'),
      keyId: signed.key_id,
      registeredAt: new Date('2027-05-03T09:01:00Z'),
      verifiedAt: new Date('2027-05-03T09:05:00Z'),
      failure: null,
      publishedAt: null,
      live: null,
      versionTaken: false,
      ...where,
    };
  };
  const live = (version: string, manifestSeq = 6, required = false) => ({
    live: { id: '019f0000-0000-7000-8000-000000000006', version, manifestSeq, required },
  });
  const day = (text: string) => new Date(`${text}T00:00:00Z`);

  it('is ready once its file is checked, and offers what its manifest says', () => {
    expect(releaseRow(release(), reader())).toEqual({
      id: '019f0000-0000-7000-8000-000000000007',
      slug: 'horror',
      title: TITLE,
      version: '1.3.0',
      required: false,
      target: 'Windows, stable',
      ends: { day: 'May 2, 2028', state: 'fine' },
      number: 7,
      registered: 'May 3',
      file: 'checked',
      state: 'waiting',
      published: null,
      refused: null,
      offer: {
        replaces: null,
        title: 'Publish The horror game 1.3.0?',
        says: ['Everyone who has The horror game on Windows gets this build, the first one there.'],
        confirm: 'Publish 1.3.0',
        notes: 'A new ending.',
        size: '1.2 GB',
        oldest: '1.0.0',
        number: 7,
        sha256: 'ab'.repeat(32),
      },
    });
    const mac = release({ platform: 'macos', channel: 'playtest', size: 45_600_000 });
    expect(releaseRow(mac, reader())).toMatchObject({
      target: 'macOS, playtest',
      offer: { size: '45.6 MB' },
    });
  });

  it('says what stands in the way, the thing that no wait puts right first', () => {
    const refusal = (row: ConsoleRelease, now?: string) => {
      const { refused, offer, state, file } = releaseRow(row, reader(now));
      expect({ state, offer }).toEqual({ state: 'waiting', offer: null });
      return [refused, file];
    };
    const unread = { verifiedAt: null };
    expect(refusal(release({}, unread))).toEqual(['unchecked', 'unchecked']);
    for (const failure of ['missing', 'different'] as const) {
      expect(refusal(release({}, { ...unread, failure }))).toEqual([failure, failure]);
    }
    expect(refusal(release({}, { versionTaken: true }))).toEqual(['version_taken', 'checked']);
    // Signing again is the way out, whatever its file is like.
    const failed = { verifiedAt: null, failure: 'missing' as const, versionTaken: true };
    expect(refusal(release({}, failed), '2028-05-02T09:00:00Z')).toEqual(['expired', 'missing']);
    expect(refusal(release({}, failed, former))).toEqual(['former_key', 'missing']);
    // Its row says something else than what was signed.
    expect(refusal(release({}, { ...failed, required: true }))).toEqual(['not_ours', 'missing']);
    expect(releaseRow(release({}, { required: true }), reader()).ends).toBeNull();
  });

  it('stands where its channel has got to, whatever is wrong with it', () => {
    const state = (row: ConsoleRelease) => {
      const seen = releaseRow(row, reader('2029-01-01T00:00:00Z'));
      expect(seen).toMatchObject({ refused: null, offer: null, ends: { state: 'over' } });
      return [seen.state, seen.published];
    };
    const own = release();
    const published = { publishedAt: day('2027-05-04') };
    expect(
      state({
        ...own,
        ...published,
        live: { id: own.id, version: '1.3.0', manifestSeq: 7, required: false },
      }),
    ).toEqual(['live', 'May 4, 2027']);
    expect(state({ ...own, ...published, ...live('1.4.0', 9) })).toEqual([
      'replaced',
      'May 4, 2027',
    ]);
    expect(state({ ...own, ...live('1.4.0', 9) })).toEqual(['passed', null]);
  });

  it('is restated by what it does to the players of its channel', () => {
    const offer = (change: Partial<NewManifest>, where: Partial<ConsoleRelease> = {}) => {
      const made = releaseRow(release(change, where), reader()).offer;
      return [made?.title, made?.says.join(' '), made?.confirm];
    };
    const required =
      'It is required: whoever has another version must download it before they play on.';
    const all = 'Everyone who has The horror game on Windows is';

    // A new build, and one that everyone has to have.
    expect(offer({}, live('1.2.0'))).toEqual([
      'Publish The horror game 1.3.0?',
      `${all} offered this build in place of 1.2.0.`,
      'Publish 1.3.0',
    ]);
    expect(offer({ required: true }, live('1.2.0', 6, true))).toEqual([
      'Publish The horror game 1.3.0?',
      `${all} offered this build in place of 1.2.0. ${required}`,
      'Publish and require 1.3.0',
    ]);
    // The way back: by the version's numbers, not its letters.
    expect(offer({}, live('1.10.0'))).toEqual([
      'Go back to The horror game 1.3.0?',
      `${all} asked to go back to this build from 1.10.0.`,
      'Go back to 1.3.0',
    ]);
    expect(offer({ required: true }, live('1.10.0'))?.[1]).toBe(
      `${all} asked to go back to this build from 1.10.0. ${required}`,
    );
    // The same build once more.
    const again = `${all} offered this build already. It can then be offered until May 2, 2028.`;
    expect(offer({ required: true }, live('1.3.0'))).toEqual([
      'Make The horror game 1.3.0 required?',
      `${again} ${required}`,
      'Make it required',
    ]);
    expect(offer({}, live('1.3.0', 6, true))).toEqual([
      'Stop requiring The horror game 1.3.0?',
      `${again} It is no longer required: whoever has another version can play on with it.`,
      'Stop requiring it',
    ]);
    expect(offer({}, live('1.3.0'))).toEqual(['Renew The horror game 1.3.0?', again, 'Renew it']);
    expect(offer({ required: true }, live('1.3.0', 6, true))?.slice(1)).toEqual([
      `${again} ${required}`,
      'Renew it',
    ]);

    // Who follows a channel.
    expect(offer({ channel: 'playtest' })?.[1]).toBe(
      'Everyone in the playtest of The horror game on Windows gets this build, the first one there.',
    );
    expect(offer({ channel: 'early' })?.[1]).toBe(
      'Everyone who gets early builds of The horror game on Windows gets this build, the first one there. Nobody can get this channel yet, so it reaches no player.',
    );
  });

  it('replaces the release that the founder was shown', () => {
    expect(releaseRow(release({}, live('1.2.0')), reader()).offer?.replaces).toBe(
      live('1.2.0').live.id,
    );
  });

  it('that players have shows its last day, and says so when that day is near or past', () => {
    const row = (now: string, key = current, change: Partial<ConsoleRelease> = {}) =>
      liveRow(
        {
          ...release({}, { publishedAt: day('2027-05-04'), ...change }, key),
          earlier: ['1.2.0', '1.1.0'],
        },
        reader(now),
      );
    expect(row('2027-06-01T00:00:00Z')).toEqual({
      id: '019f0000-0000-7000-8000-000000000007',
      slug: 'horror',
      title: TITLE,
      version: '1.3.0',
      required: false,
      target: 'Windows, stable',
      platform: 'windows',
      channel: 'stable',
      ends: { day: 'May 2, 2028', state: 'fine' },
      since: 'May 4',
      warning: null,
      earlier: ['1.2.0', '1.1.0'],
    });
    // Thirty days before the end, and not a moment sooner.
    expect(row('2028-04-02T08:59:59Z').ends?.state).toBe('fine');
    expect(row('2028-04-02T09:00:00Z')).toMatchObject({
      ends: { state: 'soon' },
      warning: 'After that day nobody is offered this build.',
    });
    expect(row('2028-05-02T08:59:59Z').ends?.state).toBe('soon');
    expect(row('2028-05-02T09:00:00Z')).toMatchObject({
      ends: { state: 'over' },
      warning: 'Games refuse it now, so nobody is offered this build.',
    });
    expect(row('2027-06-01T00:00:00Z', former).warning).toMatch(/^A former key signed it/);
    expect(row('2027-06-01T00:00:00Z', current, { version: '1.3.1' })).toMatchObject({
      ends: null,
      warning: expect.stringMatching(/^None of our release keys signed this/) as string,
    });
  });

  it('is changed by a command for the key of the day', () => {
    const row = { slug: 'horror', platform: 'windows', channel: 'stable' } as const;
    const target = '--game horror --platform windows --channel stable';
    const key = '--key release-1a2b3c4d5e6f.private.pem';
    const command = (change: Parameters<typeof releaseCommand>[1]) =>
      releaseCommand(row, change, 'release-1a2b3c4d5e6f');
    expect(command({ kind: 'renew' })).toBe(`pnpm release-cli renew ${target} ${key}`);
    expect(command({ kind: 'require' })).toBe(`pnpm release-cli renew ${target} --required ${key}`);
    expect(command({ kind: 'back', to: '1.0.2', required: false })).toBe(
      `pnpm release-cli rollback ${target} --to 1.0.2 ${key}`,
    );
    expect(command({ kind: 'back', to: '1.0.2', required: true })).toBe(
      `pnpm release-cli rollback ${target} --to 1.0.2 --required ${key}`,
    );
  });
});
