import { describe, expect, it } from 'vitest';

import { TwitchStandIn } from './fixtures';
import { IGDB } from './fixtures/igdb';
import { HELIX, recorded, type RecordedAnswer } from './fixtures/twitch-helix';
import { gameLookup } from './game-lookup';
import { igdb, type IgdbSettings } from './igdb';
import { TwitchApiError } from './twitch';
import { TwitchRateLimitedError } from './twitch-app';

interface Sent {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

/** IGDB and Helix as recorded, answering in order; time only passes when the client sleeps. */
function recordings(replies: (RecordedAnswer | Error)[], settings: Partial<IgdbSettings> = {}) {
  const queue = [...replies];
  const sent: Sent[] = [];
  const slept: number[] = [];
  let tokens = 0;
  const fetch = ((url: string, init: RequestInit = {}) => {
    if (new URL(url).pathname === '/oauth2/token') {
      tokens += 1;
      const body = { ...HELIX.token.body, access_token: `app-token-${tokens}` };
      return Promise.resolve(recorded({ ...HELIX.token, body }));
    }
    sent.push({
      url,
      method: init.method ?? 'GET',
      headers: new Headers(init.headers),
      body: typeof init.body === 'string' ? init.body : '',
    });
    const reply = queue.shift() ?? new Error('nothing recorded');
    return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(recorded(reply));
  }) as typeof globalThis.fetch;
  const all: IgdbSettings = {
    clientId: 'clientid123456',
    clientSecret: 'fixture-client-secret-value',
    fetch,
    clock: () => 1_797_000_000_000,
    sleep: (ms) => {
      slept.push(ms);
      return Promise.resolve();
    },
    ...settings,
  };
  return { settings: all, sent, slept };
}

const bearers = (sent: Sent[]) => sent.map((call) => call.headers.get('authorization'));

describe('IGDB (plan 10.1)', () => {
  it('searches by name with the Twitch application’s token', async () => {
    const r = recordings([IGDB.search]);
    expect(await igdb(r.settings).search('night shift')).toEqual([
      { id: 301_204, name: 'Night Shift: Dubai', year: 2027, developers: ['Sample Studio'] },
      { id: 88_120, name: 'Night Shift', year: null, developers: ['One Dev'] },
      { id: 4077, name: 'The Night Shift', year: null, developers: [] },
    ]);
    const [call] = r.sent;
    expect([call?.method, call?.url]).toEqual(['POST', 'https://api.igdb.com/v4/games']);
    expect(call?.headers.get('client-id')).toBe('clientid123456');
    expect(call?.headers.get('authorization')).toBe('Bearer app-token-1');
    expect(call?.body).toBe(
      'search "night shift"; fields name,first_release_date,involved_companies.developer,' +
        'involved_companies.company.name; limit 10;',
    );
  });

  it('keeps what is typed inside the search text', async () => {
    const r = recordings([IGDB.none]);
    await igdb(r.settings).search('  Night "Shift"; fields *; where id = 1;\n\\');
    expect(r.sent[0]?.body).toMatch(/^search "Night Shift fields \* where id = 1"; fields name,/);
    // Nothing is left of this one to search for.
    expect(await igdb(r.settings).search(' "; ')).toEqual([]);
    expect(r.sent).toHaveLength(1);
  });

  it('gives a game by its ID, and null for one there is not', async () => {
    const r = recordings([IGDB.one, IGDB.none]);
    const client = igdb(r.settings);
    expect(await client.game(301_204)).toMatchObject({ id: 301_204, name: 'Night Shift: Dubai' });
    expect(r.sent[0]?.body).toMatch(/ where id = 301204;$/);
    expect(await client.game(9)).toBeNull();
    for (const wrong of [0, -1, 1.5, Number.NaN]) {
      await expect(client.game(wrong)).rejects.toBeInstanceOf(TypeError);
    }
    expect(r.sent).toHaveLength(2);
  });

  it('waits a second when it asked too often, and gives up on the third refusal', async () => {
    const r = recordings([IGDB.tooMany, IGDB.one, IGDB.tooMany, IGDB.tooMany, IGDB.tooMany]);
    const client = igdb(r.settings);
    expect(await client.game(301_204)).not.toBeNull();
    expect(r.slept).toEqual([1000]);
    await expect(client.game(301_204)).rejects.toBeInstanceOf(TwitchRateLimitedError);
    expect(r.sent).toHaveLength(5);
  });

  it('replaces a refused token once', async () => {
    const r = recordings([IGDB.unauthorized, IGDB.one, IGDB.unauthorized, IGDB.unauthorized]);
    const client = igdb(r.settings);
    expect(await client.game(301_204)).not.toBeNull();
    expect(bearers(r.sent)).toEqual(['Bearer app-token-1', 'Bearer app-token-2']);
    await expect(client.game(301_204)).rejects.toMatchObject({ status: 401 });
    expect(r.sent).toHaveLength(4);
  });

  it('says what went wrong, and never takes an odd answer for an empty one', async () => {
    const fails = async (...replies: (RecordedAnswer | Error)[]) => {
      const error: unknown = await igdb(recordings(replies).settings)
        .search('x')
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TwitchApiError);
      return (error as Error).message;
    };
    expect(await fails(IGDB.syntaxError)).toBe(
      'IGDB did not give the games (HTTP 400: Syntax Error)',
    );
    const down = new Error('fetch failed');
    expect(await fails(down, down)).toBe('IGDB could not be reached: fetch failed');
    expect(await fails({ ...IGDB.none, body: { games: [] } })).toMatch(/has no list$/);
    expect(await fails({ ...IGDB.none, body: [{ id: 'x' }] })).toMatch(/unknown shape$/);
  });
});

describe('looking a game up (plan 10.1)', () => {
  it('puts each IGDB entry with its Twitch category, and one application token does for both', async () => {
    const r = recordings([IGDB.search, IGDB.categories]);
    const found = await gameLookup(r.settings).byName(' night shift ');
    expect(
      found.map(({ igdb: game, category }) => [game?.id ?? null, category?.id ?? null]),
    ).toEqual([
      [301_204, '1690801234'],
      [88_120, null],
      [4077, null],
      // On Twitch under that very name, and in no IGDB entry found.
      [null, '509900'],
      [null, '509901'],
    ]);
    expect(r.sent[1]?.url).toBe(
      'https://api.twitch.tv/helix/games?name=night+shift&igdb_id=301204&igdb_id=88120&igdb_id=4077',
    );
    expect(bearers(r.sent)).toEqual(['Bearer app-token-1', 'Bearer app-token-1']);
  });

  it('says what two IDs stand for, and asks only about those given', async () => {
    const twitch = new TwitchStandIn();
    twitch.games.push(
      { name: 'Night Shift: Dubai', categoryId: '1690801234', igdbId: 301_204 },
      { name: 'Just Chatting', categoryId: '509658', igdbId: null },
    );
    const lookup = gameLookup(twitch.settings);
    const both = await lookup.byIds({ igdbId: 301_204, twitchCategoryId: '509658' });
    expect([both.igdb?.name, both.category?.name]).toEqual(['Night Shift: Dubai', 'Just Chatting']);
    const unknown = { igdbId: 5, twitchCategoryId: '404404404' };
    expect(await lookup.byIds(unknown)).toEqual({ igdb: null, category: null });
    twitch.calls.length = 0;
    const nothing = { igdb: null, category: null };
    expect(await lookup.byIds({ igdbId: null, twitchCategoryId: null })).toEqual(nothing);
    expect(twitch.calls).toEqual([]);
  });
});
