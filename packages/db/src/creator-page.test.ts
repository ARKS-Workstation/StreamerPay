import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startChannelCheck, proveCheckedChannel } from './channel-checks';
import { creatorPage, creatorPageStream, creatorPageVideos } from './creator-page';
import { signInCreator, type PlatformSignIn, type SignedInCreator } from './sign-in';
import { agreeToTerms } from './terms';
import { useMigratedDatabase } from './test-helpers';

/** What a streamer's own page shows (plan 9.9), from their sign-up on, as the app role. */
describe('a streamer’s own page (plan 9.9)', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  const NOW = new Date('2027-01-10T12:00:00Z');
  const PICTURE = 'https://static-cdn.jtvnw.net/jtv_user_pictures/maya-profile_image-300x300.png';
  let n = 0;

  beforeAll(() => {
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  /** A Twitch sign-in no other test uses. */
  function twitch(name: string, over: Partial<PlatformSignIn['channel'] & object> = {}) {
    n += 1;
    const id = String(7000 + n);
    return {
      provider: 'twitch' as const,
      subject: id,
      email: `${name}.${n}@example.com`,
      scopes: [],
      channel: {
        platform: 'twitch' as const,
        platformChannelId: id,
        displayName: name,
        name: name.toLowerCase(),
        avatarUrl: PICTURE,
        ...over,
      },
      lead: null,
      inviterId: null,
      signupsOpen: true,
      now: NOW,
    };
  }
  const agree = ({ userId }: SignedInCreator) =>
    agreeToTerms(app, { userId, document: 'creator', version: '2027-01-01', now: NOW });

  it('shows the channel they signed up with, once they have agreed to the terms', async () => {
    const maya = await signInCreator(app, twitch('Maya'));
    expect(await creatorPage(app, 'maya')).toBeNull();
    await agree(maya);
    // This and no more: nothing here says who is behind the channel.
    expect(await creatorPage(app, 'maya')).toEqual({
      creatorId: maya.creatorId,
      handle: 'maya',
      name: 'Maya',
      code: 'MAYA',
      channels: [{ platform: 'twitch', login: 'maya', url: 'https://www.twitch.tv/maya' }],
      avatarUrl: PICTURE,
      invites: false,
    });
    expect(await creatorPage(app, 'nobody')).toBeNull();
    // Theirs alone unlock (12.2).
    await db.sql`UPDATE creators SET invite_unlocked_at = ${NOW} WHERE id = ${maya.creatorId}`;
    expect(await creatorPage(app, 'maya')).toMatchObject({ invites: true });
    await agree(await signInCreator(app, twitch('Mayo')));
    expect(await creatorPage(app, 'mayo')).toMatchObject({ invites: false });
  });

  it('follows the channel: a new name, login and picture show, and the page stays put', async () => {
    const first = twitch('Before');
    await agree(await signInCreator(app, first));
    await signInCreator(app, {
      ...first,
      channel: { ...first.channel, displayName: 'アフター', name: 'After_All', avatarUrl: null },
    });
    expect(await creatorPage(app, 'before')).toMatchObject({
      name: 'アフター',
      code: 'BEFORE',
      channels: [
        { platform: 'twitch', login: 'after_all', url: 'https://www.twitch.tv/after_all' },
      ],
      avatarUrl: null,
    });
  });

  it('has the channels in the order they were proved, by YouTube’s own address too', async () => {
    const twice = await signInCreator(app, twitch('Twice', { avatarUrl: null }));
    await agree(twice);
    const youTube = {
      platformChannelId: 'UCtwicetwicetwicetwicetw',
      name: 'twiceontube',
      displayName: 'Twice on tube',
      avatarUrl: 'https://yt3.ggpht.com/twice=s240',
    };
    const later = new Date(NOW.getTime() + 60_000);
    const check = await startChannelCheck(app, {
      creatorId: twice.creatorId,
      channel: youTube,
      now: later,
    });
    await proveCheckedChannel(app, {
      creatorId: twice.creatorId,
      checkId: check.status === 'open' ? check.check.id : '',
      seen: youTube,
      now: later,
    });
    expect(await creatorPage(app, 'twice')).toMatchObject({
      name: 'Twice',
      channels: [
        { platform: 'twitch', login: 'twice' },
        {
          platform: 'youtube',
          login: null,
          url: 'https://www.youtube.com/channel/UCtwicetwicetwicetwicetw',
        },
      ],
      // The first one's, or the next one's that has any.
      avatarUrl: 'https://yt3.ggpht.com/twice=s240',
    });
  });

  it('goes by the handle when a channel’s name can’t be read, and links to no channel it can’t name', async () => {
    const odd = await signInCreator(app, twitch('Oddly', { displayName: '\u200B\u3164' }));
    await agree(odd);
    expect(await creatorPage(app, 'oddly')).toMatchObject({ name: 'oddly' });
    // A login no address could have never stops a sign-up: it is only not kept.
    const strange = twitch('Strange', { name: 'strange.name' });
    await agree(await signInCreator(app, strange));
    expect(await creatorPage(app, 'strange_name')).toMatchObject({ name: 'Strange', channels: [] });
  });

  it('is there while they are paused, and gone while suspended or closed', async () => {
    const stays = await signInCreator(app, twitch('Stays'));
    await agree(stays);
    for (const [status, there] of [
      ['paused', true],
      ['suspended', false],
      ['closed', false],
      ['active', true],
    ] as const) {
      await db.sql`UPDATE creators SET status = ${status} WHERE id = ${stays.creatorId}`;
      expect((await creatorPage(app, 'stays')) !== null, status).toBe(there);
    }
  });

  describe('their stream', () => {
    const live = (creatorId: string, isLive = true, platform = 'twitch') => db.sql`
      INSERT INTO live_status (creator_id, platform, is_live, since)
      VALUES (${creatorId}, ${platform}, ${isLive}, ${NOW})
      ON CONFLICT (creator_id, platform) DO UPDATE SET is_live = ${isLive}
    `;
    const stream = (creatorId: string, channelId: string, game: string | null) => db.sql`
      INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id, game_id,
                           game_seen_at, started_at, evidence)
      VALUES (${creatorId}, 'twitch', ${channelId}, ${`s_${channelId}`},
              (SELECT id FROM games WHERE slug = ${game}), now(), ${NOW}, '{}')
    `;

    it('is there while they are live on Twitch, with the game when it is one of ours', async () => {
      const first = twitch('Lively');
      const lively = await signInCreator(app, first);
      await agree(lively);
      expect(await creatorPageStream(app, 'lively')).toBeNull();
      await live(lively.creatorId);
      expect(await creatorPageStream(app, 'lively')).toEqual({ login: 'lively', game: null });
      await stream(lively.creatorId, first.subject, 'horror');
      const [horror] = await db.sql<
        { title: string }[]
      >`SELECT title FROM games WHERE slug = 'horror'`;
      expect(await creatorPageStream(app, 'lively')).toEqual({
        login: 'lively',
        game: { slug: 'horror', title: horror?.title },
      });
      // They have gone on to another game, so Twitch no longer lists the stream as ours.
      const lastSeen = (ago: string) => db.sql`
        UPDATE streams SET game_seen_at = now() - ${ago}::interval
        WHERE creator_id = ${lively.creatorId}
      `;
      await lastSeen('25 minutes');
      expect(await creatorPageStream(app, 'lively')).toEqual({ login: 'lively', game: null });
      // A look at Twitch's list is up to a quarter of an hour old, and says it still does.
      await lastSeen('16 minutes');
      expect((await creatorPageStream(app, 'lively'))?.game?.slug).toBe('horror');
      await db.sql`UPDATE streams SET ended_at = ${NOW} WHERE creator_id = ${lively.creatorId}`;
      expect(await creatorPageStream(app, 'lively')).toEqual({ login: 'lively', game: null });
      await live(lively.creatorId, false);
      expect(await creatorPageStream(app, 'lively')).toBeNull();
      // Live on YouTube is something else: the page plays Twitch.
      await live(lively.creatorId, true, 'youtube');
      expect(await creatorPageStream(app, 'lively')).toBeNull();
    });

    it('is nobody’s who has no page', async () => {
      const gone = await signInCreator(app, twitch('Vanished'));
      await live(gone.creatorId);
      // Not agreed yet.
      expect(await creatorPageStream(app, 'vanished')).toBeNull();
      await agree(gone);
      expect(await creatorPageStream(app, 'vanished')).not.toBeNull();
      await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${gone.creatorId}`;
      expect(await creatorPageStream(app, 'vanished')).toBeNull();
      expect(await creatorPageStream(app, 'nobody')).toBeNull();
    });

    it('is the channel that streams our game, or none, when they have two', async () => {
      const two = await signInCreator(app, twitch('Twofold'));
      await agree(two);
      await db.sql`
        INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, login,
                              verified_via)
        VALUES (${two.creatorId}, 'twitch', '7900', 'Second', 'second_channel', 'oauth')
      `;
      await live(two.creatorId);
      expect(await creatorPageStream(app, 'twofold')).toBeNull();
      await stream(two.creatorId, '7900', null);
      expect(await creatorPageStream(app, 'twofold')).toEqual({
        login: 'second_channel',
        game: null,
      });
    });

    it('is none when we don’t know what Twitch calls the channel', async () => {
      const strange = await signInCreator(app, twitch('Nameless', { name: 'name.less' }));
      await agree(strange);
      await live(strange.creatorId);
      expect(await creatorPageStream(app, 'name_less')).toBeNull();
    });
  });

  it('has their three latest videos, each with its own page on YouTube', async () => {
    const maker = await signInCreator(app, twitch('Maker'));
    await agree(maker);
    const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000);
    for (const [id, title, publishedAt, game] of [
      ['old_video', 'The first one', day(1), 'horror'],
      ['undated', 'No date', null, 'horror'],
      ['newest-_1', '  Best\u202E of  \n Cozy ', day(4), 'cozy'],
      ['wordless', '\u200B\u3164', day(3), null],
      ['middle', 'Third night', day(2), 'horror'],
    ] as const) {
      await db.sql`
        INSERT INTO videos (creator_id, platform, platform_channel_id, platform_video_id, game_id,
                            title, published_at, evidence)
        VALUES (${maker.creatorId}, 'youtube', 'UCaaaaaaaaaaaaaaaaaaaaaa', ${id},
                (SELECT id FROM games WHERE slug = ${game}), ${title}, ${publishedAt}, '{}')
      `;
    }
    const titles = Object.fromEntries(
      (await db.sql<{ slug: string; title: string }[]>`SELECT slug, title FROM games`).map(
        ({ slug, title }) => [slug, title],
      ),
    );
    expect(await creatorPageVideos(app, maker.creatorId)).toEqual([
      {
        id: 'newest-_1',
        url: 'https://www.youtube.com/watch?v=newest-_1',
        // What could turn the words beside it around is gone, as in a channel's name.
        title: 'Best of Cozy',
        game: titles.cozy,
        publishedAt: day(4),
      },
      {
        id: 'wordless',
        url: 'https://www.youtube.com/watch?v=wordless',
        title: null,
        game: null,
        publishedAt: day(3),
      },
      {
        id: 'middle',
        url: 'https://www.youtube.com/watch?v=middle',
        title: 'Third night',
        game: titles.horror,
        publishedAt: day(2),
      },
    ]);
  });

  it('keeps a login only as Twitch writes them, and only for Twitch (the database’s rule)', async () => {
    const ruled = await signInCreator(app, twitch('Ruled'));
    const set = (login: string | null, platform = 'twitch') =>
      db.sql`UPDATE channels SET login = ${login}, platform = ${platform}
             WHERE creator_id = ${ruled.creatorId}`;
    for (const [login, platform] of [
      ['Ruled', 'twitch'],
      ['ruled/videos', 'twitch'],
      ['', 'twitch'],
      ['r'.repeat(26), 'twitch'],
      ['ruled', 'youtube'],
    ] as const) {
      await expect(set(login, platform), `${platform}:${login}`).rejects.toThrow(/channels_login/);
    }
    await set(null, 'youtube');
    await set('r'.repeat(25));
  });
});
