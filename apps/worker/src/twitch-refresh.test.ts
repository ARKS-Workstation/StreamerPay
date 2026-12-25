import { agreeToTerms, creatorPage, forgetTwitchChannel, migrate, signInCreator } from '@sp/db';
import { twitchHelix } from '@sp/integrations';
import { TwitchStandIn } from '@sp/integrations/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { refreshTwitch } from './twitch-refresh';

const SIGNED_UP = new Date('2027-01-10T12:00:00Z');
const hours = (count: number) => new Date(SIGNED_UP.getTime() + count * 3_600_000);
const picture = (name: string) =>
  `https://static-cdn.jtvnw.net/jtv_user_pictures/${name}-profile_image-300x300.png`;

describe('keeping up with the names of Twitch channels (plan 9.9)', () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  let twitch: TwitchStandIn;
  let nextId = 7100;

  beforeAll(async () => {
    await migrate(db.url);
    sql = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => sql.end({ timeout: 5 }));
  beforeEach(async () => {
    await db.sql`UPDATE creators SET status = 'closed'`;
    twitch = new TwitchStandIn();
  });

  const refresh = (now: Date) =>
    refreshTwitch({ sql, helix: twitchHelix(twitch.settings), clock: () => now });

  /** What Twitch says of a channel from now on. */
  const twitchHas = (id: string, login: string, displayName: string, avatarUrl = picture(login)) =>
    twitch.accounts.set(id, { createdAt: SIGNED_UP, login, displayName, avatarUrl });

  /** Signs a streamer in with Twitch, as Twitch then calls their channel. */
  async function signIn(id: string, name: string, now: Date) {
    const login = name.toLowerCase();
    twitchHas(id, login, name);
    return signInCreator(sql, {
      provider: 'twitch',
      subject: id,
      email: `${id}@example.test`,
      scopes: [],
      channel: {
        platform: 'twitch',
        platformChannelId: id,
        displayName: name,
        name: login,
        avatarUrl: picture(login),
      },
      lead: null,
      inviterId: null,
      signupsOpen: true,
      now,
    });
  }
  /** Somebody with a page. */
  async function streamer(name: string) {
    const id = String((nextId += 1));
    const { userId, creatorId } = await signIn(id, name, SIGNED_UP);
    await agreeToTerms(sql, { userId, document: 'creator', version: '1.0', now: SIGNED_UP });
    return { id, userId, creatorId };
  }
  const refreshedAt = async (id: string) => {
    const [row] = await db.sql<{ at: Date | null }[]>`
      SELECT refreshed_at AS at FROM channels WHERE platform_channel_id = ${id}
    `;
    return row?.at;
  };

  it('leads to a renamed channel by its new name, with no sign-in; the page and the code stay', async () => {
    const { id } = await streamer('Maya');
    expect(await creatorPage(sql, 'maya')).toMatchObject({
      name: 'Maya',
      channels: [{ login: 'maya', url: 'https://www.twitch.tv/maya' }],
    });
    twitchHas(id, 'maya_after_dark', 'Maya_After_Dark', picture('dark'));
    expect(await refresh(hours(1))).toEqual({ channels: 1, missing: 0, changed: 1 });
    expect(await creatorPage(sql, 'maya')).toMatchObject({
      handle: 'maya',
      code: 'MAYA',
      name: 'Maya_After_Dark',
      channels: [{ login: 'maya_after_dark', url: 'https://www.twitch.tv/maya_after_dark' }],
      avatarUrl: picture('dark'),
    });
    expect(await refreshedAt(id)).toEqual(hours(1));
  });

  it('writes nothing while nothing has changed', async () => {
    const { id } = await streamer('Steady');
    expect(await refresh(hours(1))).toEqual({ channels: 1, missing: 0, changed: 0 });
    expect(await refreshedAt(id)).toBeNull();
  });

  it('never undoes what a sign-in has brought since Twitch was asked', async () => {
    const { id } = await streamer('Quick');
    const helix = twitchHelix(twitch.settings);
    // Twitch answers with the old name; the owner signs in with the new one before it is written.
    const slow = {
      users: async (...asked: Parameters<typeof helix.users>) => {
        const users = await helix.users(...asked);
        await signIn(id, 'Quicker', hours(1.01));
        return users;
      },
    };
    twitchHas(id, 'between', 'Between');
    const { changed } = await refreshTwitch({ sql, helix: slow, clock: () => hours(1) });
    expect(changed).toBe(0);
    expect(await creatorPage(sql, 'quick')).toMatchObject({ channels: [{ login: 'quicker' }] });
  });

  it('takes a picture only from Twitch’s own, and a login only as addresses have them', async () => {
    const { id } = await streamer('Careful');
    twitchHas(id, 'careful/videos', 'Careful', 'https://evil.example/p.png');
    await refresh(hours(1));
    expect(await creatorPage(sql, 'careful')).toMatchObject({ channels: [], avatarUrl: null });
  });

  it('leaves a channel Twitch does not give as it was, and the others go on', async () => {
    const gone = await streamer('Goner');
    const here = await streamer('Heron');
    twitch.accounts.delete(gone.id);
    twitchHas(here.id, 'heron2', 'Heron2');
    expect(await refresh(hours(1))).toEqual({ channels: 2, missing: 1, changed: 1 });
    expect(await creatorPage(sql, 'goner')).toMatchObject({ channels: [{ login: 'goner' }] });
    expect(await creatorPage(sql, 'heron')).toMatchObject({ channels: [{ login: 'heron2' }] });
  });

  it('does not ask about someone who has disconnected us at Twitch, or closed their account', async () => {
    const left = await streamer('Leaver');
    const closed = await streamer('Closer');
    await sql.begin((tx) => forgetTwitchChannel(tx, { twitchUserId: left.id, now: hours(0.5) }));
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${closed.creatorId}`;
    twitchHas(left.id, 'elsewhere', 'Elsewhere');
    expect(await refresh(hours(1))).toEqual({ channels: 0, missing: 0, changed: 0 });
    expect(twitch.calls).toEqual([]);
    expect(await creatorPage(sql, 'leaver')).toMatchObject({ channels: [{ login: 'leaver' }] });
  });

  it('fails, for the job to try again, when Twitch does not answer', async () => {
    await streamer('Patient');
    twitch.fail(500, /GET users/, 10);
    await expect(refresh(hours(1))).rejects.toThrow(/did not give the users/);
    twitch.recover();
    expect(await refresh(hours(1))).toMatchObject({ channels: 1 });
  });
});
