import { uuidv7 } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { countCommand } from './chat';
import { issueCreatorCode } from './codes';
import { watchTwitchChannel } from './eventsub';
import { inviteWorks, unlockInvites } from './invites';
import { addNotifySignup, confirmNotifySignup, type NewNotifySignup } from './notify';
import { streamListed, streamStarted } from './streams';
import { atOnce, seedCreator, useMigratedDatabase } from './test-helpers';
import { recordVisit } from './visits';

/** When invites unlock (plan 12.2, T49, P27; Creator Terms 36.3), as the app role. */

const EVENING = new Date('2026-12-24T18:00:00.000Z');
/** So many minutes into the evening. */
const at = (minutes: number) => new Date(EVENING.getTime() + minutes * 60_000);

describe('a streamer’s invites unlock', () => {
  const db = useMigratedDatabase();
  let sql: postgres.Sql;
  let made = 0;

  beforeAll(() => {
    sql = postgres(db.url, {
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  const streamer = async ({ youTube = false } = {}) => {
    made += 1;
    const { userId, creatorId } = await seedCreator(db.sql, `invites_${made}`);
    const [code] = await db.sql<{ id: string }[]>`
      INSERT INTO creator_codes (code, creator_id, is_primary)
      VALUES (${`INVITES${made}`}, ${creatorId}, true) RETURNING id
    `;
    const twitchUserId = String(700_000 + made);
    const channel = youTube
      ? { platform: 'youtube', id: `UC${String(made).padStart(22, 'x')}` }
      : { platform: 'twitch', id: twitchUserId };
    await db.sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via, verified_at)
      VALUES (${creatorId}, ${channel.platform}, ${channel.id}, 'oauth', ${EVENING})
    `;
    if (!youTube) {
      await sql.begin((tx) => watchTwitchChannel(tx, { creatorId, twitchUserId, now: EVENING }));
    }
    return { userId, creatorId, codeId: code?.id ?? '', twitchUserId };
  };
  type Streamer = Awaited<ReturnType<typeof streamer>>;

  /** Word that their stream began at `from`, which came at `heard`. */
  const live = ({ twitchUserId }: Streamer, from: number, heard = from) =>
    streamStarted(sql, { twitchUserId, startedAt: at(from), sentAt: at(heard) });
  /** Somebody opens their link: each time another browser, unless it is said to be the same. */
  const opened = (
    { codeId }: Streamer,
    minute: number,
    { byStreamer = false, browser = `${codeId}${minute}`, reload = false } = {},
  ) => {
    const hash = Buffer.from(browser).toString('hex').padEnd(64, '0').slice(-64);
    return recordVisit(
      sql,
      {
        codeId,
        tag: null,
        gameSlug: 'horror',
        at: at(minute),
        ip: { hash, keyVersion: 1 },
        deviceHash: null,
        browserFamily: 'chrome',
      },
      { isStreamer: byStreamer, ipHashes: [hash] },
      { knownBy: 'address', reload, windowSeconds: 1800 },
    );
  };
  /** Somebody types one of their chat commands, and their own bot asks for it, or another one. */
  const used = (
    { creatorId, codeId }: Streamer,
    minute: number,
    { verified = true }: { verified?: boolean } = {},
  ) => countCommand(sql, { creatorId, codeId, command: 'earn', verified, now: at(minute) });
  const unlockedAt = async ({ creatorId }: Streamer) => {
    const [row] = await db.sql<{ at: Date | null }[]>`
      SELECT invite_unlocked_at AS at FROM creators WHERE id = ${creatorId}
    `;
    return row?.at ?? null;
  };

  it('once a viewer opens their link while they are live, and stay so', async () => {
    const one = await streamer();
    await opened(one, 1);
    await live(one, 5);
    expect(await unlockedAt(one)).toBeNull();
    await opened(one, 6, { byStreamer: true });
    expect(await unlockedAt(one)).toBeNull();
    expect(await inviteWorks(sql, one.creatorId)).toBe(false);
    await opened(one, 7.25);
    expect(await unlockedAt(one)).toEqual(at(7.25));
    expect(await inviteWorks(sql, one.creatorId)).toBe(true);
    await opened(one, 8);
    await live(one, 200);
    expect(await unlockedAt(one)).toEqual(at(7.25));
  });

  it.each([
    ['the minute before it began', 4, false],
    // A visit is on record as of the start of its minute.
    ['the minute it began in', 5.6, true],
    ['the minutes until word of it came', 9, true],
  ])('also when the viewer came in %s', async (_when, minute, counts) => {
    const one = await streamer();
    await opened(one, minute);
    expect(await unlockedAt(one)).toBeNull();
    await live(one, 5.7, 7.5);
    expect(await unlockedAt(one)).toEqual(counts ? at(7.5) : null);

    // Nobody told us of the stream, and it is found on Twitch's list.
    const other = await streamer();
    await opened(other, minute);
    const stream = { id: `found-${made}`, startedAt: at(5.7) };
    const { twitchUserId } = other;
    await streamListed(sql, { twitchUserId, stream, seen: null, now: at(15) });
    expect(await unlockedAt(other)).toEqual(counts ? at(15) : null);
  });

  it('not by their own visit, whichever way word of the stream comes', async () => {
    const one = await streamer();
    await opened(one, 6, { byStreamer: true });
    await live(one, 5, 7);
    await opened(one, 8, { byStreamer: true });
    expect(await unlockedAt(one)).toBeNull();
  });

  it('by a viewer who had opened it before the stream as well', async () => {
    const one = await streamer();
    const viewer = { browser: `${one.codeId}-viewer` };
    expect(await opened(one, 1, viewer)).toBe(true);
    await live(one, 10);
    // The same visit to the statistics.
    expect(await opened(one, 11, viewer)).toBe(false);
    expect(await unlockedAt(one)).toEqual(at(11));
  });

  it('by their own link only, and for no longer than they are live', async () => {
    const [one, other] = [await streamer(), await streamer()];
    await live(one, 0);
    await opened(other, 1);
    expect(await unlockedAt(one)).toBeNull();
    expect(await unlockedAt(other)).toBeNull();
    await db.sql`
      UPDATE live_status SET is_live = false, since = ${at(60)}, updated_at = ${at(60)}
      WHERE creator_id = ${one.creatorId}
    `;
    await opened(one, 61);
    expect(await unlockedAt(one)).toBeNull();
  });

  it('by a command in their chat while they are live, when it is verified (9.8)', async () => {
    const one = await streamer();
    await used(one, 1);
    await live(one, 5);
    expect(await unlockedAt(one)).toBeNull();
    await used(one, 6, { verified: false });
    expect(await unlockedAt(one)).toBeNull();
    await used(one, 6.5);
    expect(await unlockedAt(one)).toEqual(at(6.5));

    // Word of the stream came after it.
    const early = await streamer();
    await used(early, 5);
    await live(early, 5.5, 6);
    expect(await unlockedAt(early)).toEqual(at(6));

    // A YouTube streamer who is not live, and nobody came through the link.
    const other = await streamer({ youTube: true });
    await used(other, 1);
    expect(await unlockedAt(other)).toBeNull();
  });

  it('for a YouTube streamer with their first viewer, live or not', async () => {
    const one = await streamer({ youTube: true });
    await opened(one, 1, { byStreamer: true });
    expect(await unlockedAt(one)).toBeNull();
    await opened(one, 2);
    expect(await unlockedAt(one)).toEqual(at(2));
  });

  it('and with their first confirmed notify-me sign-up (9.5)', async () => {
    const signUp = async (codeId: string | null, over: Partial<NewNotifySignup> = {}) => {
      made += 1;
      const confirmTokenHash = made.toString(16).padStart(64, '0');
      await addNotifySignup(
        sql,
        { send: () => Promise.resolve('job') },
        {
          id: uuidv7(),
          gameSlug: 'horror',
          email: `viewer${made}@example.com`,
          codeId,
          confirmTokenHash,
          uncounted: null,
          consentVersion: 1,
          ip: null,
          requestId: 'request',
          now: at(1),
          ...over,
        },
      );
      return (minute: number) => confirmNotifySignup(sql, confirmTokenHash, at(minute));
    };
    const [one, other] = [await streamer({ youTube: true }), await streamer({ youTube: true })];
    // A throwaway address, a visitor with no code, and one who has not confirmed yet.
    await (
      await signUp(one.codeId, { uncounted: 'disposable' })
    )(2);
    await (
      await signUp(null)
    )(2);
    const confirm = await signUp(one.codeId);
    expect(await unlockedAt(one)).toBeNull();
    await confirm(3);
    expect(await unlockedAt(one)).toEqual(at(3));
    await confirm(4);
    expect(await unlockedAt(one)).toEqual(at(3));
    // Another streamer's link is nothing to do with it.
    await sql.begin((tx) => unlockInvites(tx, { creatorId: other.creatorId, now: at(5) }));
    expect(await unlockedAt(other)).toBeNull();

    // On Twitch it proves nothing of a stream.
    const onTwitch = await streamer();
    await live(onTwitch, 0);
    await (
      await signUp(onTwitch.codeId)
    )(3);
    expect(await unlockedAt(onTwitch)).toBeNull();
  });

  it('never for a suspended or closed account, but during a pause', async () => {
    for (const [status, unlocks] of [
      ['suspended', false],
      ['closed', false],
      ['paused', true],
    ] as const) {
      const one = await streamer({ youTube: true });
      await db.sql`UPDATE creators SET status = ${status} WHERE id = ${one.creatorId}`;
      await opened(one, 1);
      expect(await unlockedAt(one), status).toEqual(unlocks ? at(1) : null);
      expect(await inviteWorks(sql, one.creatorId), status).toBe(unlocks);
    }
    // Unlocked before, it works again once the suspension is over (36.4).
    const one = await streamer({ youTube: true });
    await opened(one, 1);
    for (const [status, works] of [
      ['suspended', false],
      ['active', true],
    ] as const) {
      await db.sql`UPDATE creators SET status = ${status} WHERE id = ${one.creatorId}`;
      expect(await inviteWorks(sql, one.creatorId), status).toBe(works);
    }
  });

  it.each([
    ['a viewer', opened],
    ['a chat command', used],
  ])('and %s never holds up a sign-in that comes at the same moment', async (_what, comes) => {
    const one = await streamer();
    await live(one, 0);
    const signIn = () =>
      issueCreatorCode(sql, {
        creatorId: one.creatorId,
        channelName: 'any',
        platform: 'twitch',
        now: at(1),
      });
    const [signedIn] = await atOnce<unknown>(
      db.sql,
      (tx) => tx`SELECT 1 FROM creators WHERE id = ${one.creatorId} FOR NO KEY UPDATE`,
      [signIn, () => comes(one, 1)],
    );
    expect(signedIn).toEqual({ code: `INVITES${made}`, issued: false });
    expect(await unlockedAt(one)).toEqual(at(1));
  });

  it('whichever of the two comes first, when they come at the same moment', async () => {
    for (const first of ['the viewer', 'word of the stream'] as const) {
      const one = await streamer();
      const viewer = () => opened(one, 6);
      const word = () => live(one, 5);
      await atOnce<unknown>(
        db.sql,
        (tx) => tx`SELECT 1 FROM creators WHERE id = ${one.creatorId} FOR NO KEY UPDATE`,
        first === 'the viewer' ? [viewer, word] : [word, viewer],
      );
      expect(await unlockedAt(one), first).not.toBeNull();
    }
  });
});
