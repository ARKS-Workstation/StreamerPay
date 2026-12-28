import { terms } from '@sp/config';
import { chatReplies, type ChatCommand } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { chatReply } from './chat';
import { seedPlay } from './fixtures';
import { signInCreator, type PlatformSignIn } from './sign-in';
import { agreeToTerms } from './terms';
import { useMigratedDatabase } from './test-helpers';
import { recordLinkLook } from './video-links';
import { recordVideo, type VideoFacts } from './videos';
import { watchYouTubeChannel } from './websub';
import { broadcastMissed } from './youtube-live';

/** What the chat commands find in the database, from a sign-up on, as the app role. */
describe('chat replies from the database (plan 9.8, T40)', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  const NOW = new Date('2027-01-10T12:00:00Z');
  const YOUTUBE = 'UCmayamayamayamayamayama';
  const replies = chatReplies('https://streamerpay.example', terms);
  const say = async (command: ChatCommand, code: string | null = 'MAYA') =>
    (await chatReply(app, replies, command, code)).text;

  /** Signs a Twitch streamer up, and has them agree to the terms unless told not to. */
  async function join(name: string, over: Partial<PlatformSignIn['channel'] & object> = {}) {
    const id = String(5000 + name.length * 100 + name.charCodeAt(0));
    const creator = await signInCreator(app, {
      provider: 'twitch',
      subject: id,
      email: `${name.toLowerCase()}@example.com`,
      scopes: [],
      channel: {
        platform: 'twitch',
        platformChannelId: id,
        displayName: name,
        name: name.toLowerCase(),
        avatarUrl: null,
        ...over,
      },
      lead: null,
      inviterId: null,
      signupsOpen: true,
      now: NOW,
    });
    await agreeToTerms(app, {
      userId: creator.userId,
      document: 'creator',
      version: '1.0',
      now: NOW,
    });
    return creator;
  }

  let maya: { userId: string; creatorId: string };
  beforeAll(async () => {
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    maya = await join('Maya');
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(async () => {
    await db.sql`DELETE FROM streams`;
    await db.sql`DELETE FROM youtube_broadcasts`;
    await db.sql`DELETE FROM websub_subscriptions`;
    await db.sql`DELETE FROM videos`;
    await db.sql`DELETE FROM live_status`;
    await db.sql`UPDATE games SET status = 'on_sale'`;
    await db.sql`UPDATE games SET title = 'Night Shift' WHERE slug = 'horror'`;
    await db.sql`UPDATE games SET title = 'Moss Garden' WHERE slug = 'cozy'`;
    await db.sql`
      UPDATE creators SET status = 'active', invite_unlocked_at = NULL WHERE id = ${maya.creatorId}
    `;
  });

  const live = (isLive: boolean) => db.sql`
    INSERT INTO live_status (creator_id, platform, is_live, since, updated_at)
    VALUES (${maya.creatorId}, 'twitch', ${isLive}, ${NOW}, ${NOW})
    ON CONFLICT (creator_id, platform) DO UPDATE SET is_live = EXCLUDED.is_live
  `;
  const streamed = (
    game: string,
    started: string,
    ended: string | null,
    seen: string | null = '1 minute',
  ) =>
    db.sql`
      INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id, game_id,
                           started_at, ended_at, evidence, game_seen_at)
      SELECT creator_id, 'twitch', platform_channel_id, gen_random_uuid()::text,
             (SELECT id FROM games WHERE slug = ${game}), ${started}::timestamptz,
             ${ended}::timestamptz, '{}', now() - ${seen}::interval
      FROM channels WHERE creator_id = ${maya.creatorId}
    `;
  const published = (game: string | null, at: string) => db.sql`
    INSERT INTO videos (creator_id, platform, platform_channel_id, platform_video_id, game_id,
                        published_at, evidence)
    VALUES (${maya.creatorId}, 'youtube', ${YOUTUBE},
            substr(md5(${at}), 1, 11), (SELECT id FROM games WHERE slug = ${game}), ${at},
            ${db.sql.json({ seen: [{ by: 'title', game, at }] })})
  `;

  it('gives the code’s discount and the page it opens, however the code is written', async () => {
    const expected =
      'Use code MAYA for 10% off any of our games: streamerpay.example/c/maya (Maya earns a commission)';
    expect(await say('code')).toBe(expected);
    expect(await say('code', 'maya')).toBe(expected);
  });

  it('answers an old code with the one they have now', async () => {
    await db.sql`
      INSERT INTO creator_codes (creator_id, code, is_primary)
      VALUES (${maya.creatorId}, 'MAYA_OLD', false)
    `;
    const reply = await chatReply(app, replies, 'code', 'MAYA_OLD');
    expect(reply.text).toMatch(/^Use code MAYA for /);
    const [old] = await db.sql<{ id: string }[]>`
      SELECT id FROM creator_codes WHERE code = 'MAYA_OLD'
    `;
    // Counted for the code that was asked for (plan 9.8).
    expect(reply.creator).toEqual(
      expect.objectContaining({ creatorId: maya.creatorId, codeId: old?.id }),
    );
  });

  it('promises the discount for later while no game can be bought', async () => {
    await db.sql`UPDATE games SET status = 'announced'`;
    expect(await say('code')).toContain("10% off any of our games once they're out: ");
    await db.sql`UPDATE games SET status = 'on_sale' WHERE slug = 'szr'`;
    expect(await say('code')).toContain('10% off any of our games: ');
  });

  describe('!game', () => {
    const page = "Maya's games, code applied: streamerpay.example/c/maya (Maya earns a commission)";
    const horror = (says: string) =>
      `Maya ${says} Night Shift. Code MAYA gets you 10% off: streamerpay.example/games/horror?code=MAYA (Maya earns a commission)`;

    it('follows the game on their stream', async () => {
      await live(true);
      await streamed('horror', '2027-01-10T11:00:00Z', null);
      // Newer, but not what they are showing.
      await published('cozy', '2027-01-10T11:30:00Z');
      expect(await say('game')).toBe(horror('is playing'));
    });

    it('is the latest game of their streams and videos when they are not live with one', async () => {
      expect(await say('game')).toBe(page);
      await streamed('horror', '2027-01-08T18:00:00Z', '2027-01-08T21:00:00Z');
      expect(await say('game')).toBe(horror('last played'));
      await published('cozy', '2027-01-09T12:00:00Z');
      expect(await say('game')).toContain('Maya last played Moss Garden. ');
      // One we could not tell the game of says nothing.
      await published(null, '2027-01-10T09:00:00Z');
      expect(await say('game')).toContain('Maya last played Moss Garden. ');
      // Live with something else, or with something we do not know: still the last of ours.
      await live(true);
      expect(await say('game')).toContain('Maya last played Moss Garden. ');
    });

    it('no longer says they play it once they have gone on to another game, or offline', async () => {
      await live(true);
      await streamed('horror', '2027-01-10T11:00:00Z', null, '25 minutes');
      expect(await say('game')).toBe(horror('last played'));
      await db.sql`UPDATE streams SET game_seen_at = now()`;
      expect(await say('game')).toBe(horror('is playing'));
      await live(false);
      expect(await say('game')).toBe(horror('last played'));
    });

    it('does not say that they play what is only a guess by the title of their stream', async () => {
      await live(true);
      await streamed('cozy', '2027-01-10T11:00:00Z', null, null);
      expect(await say('game')).toContain('Maya last played Moss Garden. ');
      // On their other channel, and since earlier, something is on for sure.
      await streamed('horror', '2027-01-10T10:00:00Z', null);
      expect(await say('game')).toBe(horror('is playing'));
    });

    it('is the game of the video that is live on YouTube, for as long as it is', async () => {
      await published('cozy', '2027-01-10T11:00:00Z');
      await published('horror', '2027-01-10T11:30:00Z');
      await db.sql`
        INSERT INTO websub_subscriptions (creator_id, channel_id)
        VALUES (${maya.creatorId}, ${YOUTUBE})
      `;
      await db.sql`
        INSERT INTO youtube_broadcasts (platform_video_id, channel_id, checked_at, next_check_at)
        SELECT platform_video_id, ${YOUTUBE}, now(), now() FROM videos
        WHERE game_id = (SELECT id FROM games WHERE slug = 'cozy')
      `;
      // Announced only, and still when it is the newest of all: nobody has played it.
      expect(await say('game')).toBe(horror('last played'));
      await db.sql`
        UPDATE videos SET published_at = published_at + interval '2 hours'
        WHERE game_id = (SELECT id FROM games WHERE slug = 'cozy')
      `;
      expect(await say('game')).toBe(horror('last played'));
      await db.sql`UPDATE youtube_broadcasts SET started_at = now()`;
      expect(await say('game')).toContain('Maya is playing Moss Garden. ');
      await db.sql`DELETE FROM youtube_broadcasts`;
      expect(await say('game')).toContain('Maya last played Moss Garden. ');
      await db.sql`DELETE FROM websub_subscriptions`;
    });

    describe('while a video that names none of our games is live on YouTube', () => {
      const minutes = (count: number) => new Date(+NOW + count * 60_000);
      const video = (given: Partial<VideoFacts> = {}): VideoFacts => ({
        ...{ id: 'hardcore012', channelId: YOUTUBE, title: 'Minecraft hardcore day 12' },
        ...{ description: '', tags: [], publishedAt: NOW, durationSeconds: null, isPublic: true },
        ...{ broadcast: 'live', scheduledStartAt: null, startedAt: NOW, endedAt: null },
        ...given,
      });
      const looked = (minute: number, given?: Partial<VideoFacts>) =>
        recordVideo(app, video(given), minutes(minute));
      beforeEach(async () => {
        await db.sql`UPDATE games SET stream_names = ARRAY[title] WHERE slug IN ('horror', 'cozy')`;
        const channel = { creatorId: maya.creatorId, channelId: YOUTUBE, now: NOW };
        await app.begin((tx) => watchYouTubeChannel(tx, channel));
      });

      it('does not say that they play what its description only mentions', async () => {
        await looked(5, { description: 'Get Moss Garden with my code' });
        expect(await say('game')).toContain('Maya last played Moss Garden. ');
        await looked(10, { title: 'Moss Garden, day one' });
        expect(await say('game')).toContain('Maya is playing Moss Garden. ');
        // YouTube did not show it at the last look, so it may be over.
        await broadcastMissed(app, { videoId: 'hardcore012', at: minutes(15) });
        expect(await say('game')).toContain('Maya last played Moss Garden. ');
      });

      it('names none that only their playing it some days ago speaks for', async () => {
        const from = new Date(+NOW - 5 * 86_400_000);
        await seedPlay(db.sql, { creatorId: maya.creatorId, from, minutes: 30 });
        expect(await looked(5)).toBe('ours');
        expect(await say('game')).toBe(page);
        await streamed('cozy', '2027-01-08T18:00:00Z', '2027-01-08T21:00:00Z');
        expect(await say('game')).toContain('Maya last played Moss Garden. ');
        // Their link under it says that it is about our game, and still not that it is on.
        const look = { found: 'link' } as const;
        await recordLinkLook(app, { videoId: 'hardcore012', look, at: minutes(6) });
        expect(await say('game')).toBe(horror('last played'));
      });
    });

    it('never names a game the store has retired', async () => {
      await streamed('horror', '2027-01-08T18:00:00Z', '2027-01-08T21:00:00Z');
      await db.sql`UPDATE games SET status = 'retired' WHERE slug = 'horror'`;
      expect(await say('game')).toBe(page);
    });

    it('promises the discount for when a game that is not out yet can be bought', async () => {
      await db.sql`UPDATE games SET status = 'announced' WHERE slug = 'horror'`;
      await streamed('horror', '2027-01-08T18:00:00Z', '2027-01-08T21:00:00Z');
      expect(await say('game')).toContain("gets you 10% off once it's out: ");
    });
  });

  describe('!earn', () => {
    const plain =
      'Stream our games, get 30% of each sale after sales tax and card fees. Free to join: streamerpay.example/join';

    it('gives the invite link once it is unlocked, and before that the plain sign-up page', async () => {
      expect(await say('earn')).toBe(plain);
      await db.sql`UPDATE creators SET invite_unlocked_at = now() WHERE id = ${maya.creatorId}`;
      const invite =
        'Stream our games, get 30% of each sale after sales tax and card fees. Join via Maya: streamerpay.example/join?ref=MAYA (Maya earns a referral share, paid by us)';
      expect(await say('earn')).toBe(invite);
      // Paused emails and offers do not lock it again (Creator Terms 36.4).
      await db.sql`UPDATE creators SET status = 'paused' WHERE id = ${maya.creatorId}`;
      expect(await say('earn')).toBe(invite);
    });

    it('gives nobody credit who may not have it', async () => {
      await db.sql`UPDATE creators SET invite_unlocked_at = now() WHERE id = ${maya.creatorId}`;
      await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${maya.creatorId}`;
      expect(await say('earn')).toBe(plain);
      expect(await say('earn', 'NOBODY')).toBe(plain);
      expect(await say('earn', null)).toBe(plain);
    });
  });

  it('says the same of every code that nobody can use, and never why', async () => {
    const none = 'This code does not work right now. Our games: streamerpay.example';
    for (const status of ['suspended', 'closed']) {
      await db.sql`UPDATE creators SET status = ${status} WHERE id = ${maya.creatorId}`;
      expect(await chatReply(app, replies, 'code', 'MAYA')).toEqual({ text: none, creator: null });
      expect(await say('game')).toBe(none);
    }
    expect(await say('code', 'NOBODY')).toBe(none);
    expect(await say('game', null)).toBe(none);
  });

  it('stays quiet about a streamer who has not agreed to the terms', async () => {
    const zoe = await signInCreator(app, {
      provider: 'twitch',
      subject: '99',
      email: 'zoe@example.com',
      scopes: [],
      channel: {
        platform: 'twitch',
        platformChannelId: '99',
        displayName: 'Zoë',
        name: 'zoe',
        avatarUrl: null,
      },
      lead: null,
      inviterId: null,
      signupsOpen: true,
      now: NOW,
    });
    expect((await chatReply(app, replies, 'code', 'ZOE')).creator).toBeNull();
    await agreeToTerms(app, { userId: zoe.userId, document: 'creator', version: '1.0', now: NOW });
    expect(await say('code', 'ZOE')).toBe(
      'Use code ZOE for 10% off any of our games: streamerpay.example/c/zoe (Zoe earns a commission)',
    );
  });

  it('links to the store, not to a page we have taken down', async () => {
    const [founder] = await db.sql<{ id: string }[]>`
      WITH u AS (
        INSERT INTO users (email, email_normalized)
        VALUES ('founder@example.com', 'founder@example.com') RETURNING id
      )
      INSERT INTO founders (user_id) SELECT id FROM u RETURNING user_id AS id
    `;
    await db.sql`
      INSERT INTO page_takedowns (creator_id, part, taken_down_by, taken_down_at, reason)
      VALUES (${maya.creatorId}, 'page', ${founder?.id ?? ''}, ${NOW}, 'A reported picture.')
    `;
    const reply =
      'Use code MAYA for 10% off any of our games: streamerpay.example (Maya earns a commission)';
    expect(await say('code')).toBe(reply);
    expect(await say('game')).toBe(reply);
    await db.sql`DELETE FROM page_takedowns`;
  });
});
