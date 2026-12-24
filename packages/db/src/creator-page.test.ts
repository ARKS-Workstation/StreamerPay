import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startChannelCheck, proveCheckedChannel } from './channel-checks';
import { creatorPage } from './creator-page';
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
    });
    expect(await creatorPage(app, 'nobody')).toBeNull();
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
