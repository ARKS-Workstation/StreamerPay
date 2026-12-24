import { TwitchApiError } from './twitch';
import {
  appRequests,
  fields,
  refusal,
  twitchAppToken,
  TwitchRateLimitedError,
  type Answer,
  type CallOptions,
  type TwitchAppSettings,
  type TwitchAppToken,
} from './twitch-app';

/**
 * IGDB, the games database that Twitch's categories come from (plan 10.1). Twitch runs it, and it
 * takes our Twitch application's token. A request is a query in IGDB's own language, as text.
 */
export const IGDB_API_ORIGIN = 'https://api.igdb.com';

export interface IgdbSettings extends TwitchAppSettings {
  /** Default `IGDB_API_ORIGIN`. */
  igdbOrigin?: string;
}

export interface IgdbGame {
  id: number;
  name: string;
  /** When it first came out, or is to; null when IGDB has no date. */
  year: number | null;
  developers: string[];
}

export interface Igdb {
  /** The games that match a name, the closest first. */
  search(name: string, options?: CallOptions): Promise<IgdbGame[]>;
  /** The game with this ID; null when there is none. */
  game(id: number, options?: CallOptions): Promise<IgdbGame | null>;
}

const FIELDS =
  'fields name,first_release_date,involved_companies.developer,involved_companies.company.name;';

const SEARCH_LIMIT = 10;

/** IGDB takes four requests a second. One over that is refused, and good again a second later. */
const THROTTLED_WAIT_MS = 1000;
const MAX_THROTTLED = 2;

function readGame(entry: unknown): IgdbGame | null {
  const game = fields(entry);
  const { id, name, first_release_date: released, involved_companies: companies } = game;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return null;
  if (typeof name !== 'string' || name === '') return null;
  const year =
    typeof released === 'number' ? new Date(released * 1000).getUTCFullYear() : Number.NaN;
  const developers = (Array.isArray(companies) ? (companies as unknown[]) : [])
    .map(fields)
    .filter(({ developer }) => developer === true)
    .map(({ company }) => fields(company).name)
    .filter((developer): developer is string => typeof developer === 'string' && developer !== '');
  return { id, name, year: Number.isNaN(year) ? null : year, developers };
}

export function igdb(
  settings: IgdbSettings,
  token: TwitchAppToken = twitchAppToken(settings),
): Igdb {
  const requests = appRequests(settings, 'IGDB');
  const url = `${(settings.igdbOrigin ?? IGDB_API_ORIGIN).replace(/\/+$/, '')}/v4/games`;

  const query = async (body: string, { signal }: CallOptions): Promise<IgdbGame[]> => {
    let refused: string | undefined;
    let answer: Answer;
    for (let throttled = 0; ;) {
      const bearer = await token.get(refused);
      answer = await requests.send(
        url,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${bearer}`,
            'Client-ID': settings.clientId,
            Accept: 'application/json',
            'Content-Type': 'text/plain',
          },
          body,
        },
        signal,
      );
      if (answer.status === 429) {
        throttled += 1;
        if (throttled > MAX_THROTTLED) {
          throw new TwitchRateLimitedError(new Date(requests.clock() + THROTTLED_WAIT_MS));
        }
        await requests.sleep(THROTTLED_WAIT_MS, signal);
      } else if (answer.status === 401 && refused === undefined) {
        refused = bearer;
      } else {
        break;
      }
    }
    const what = 'IGDB did not give the games';
    if (answer.status !== 200) {
      // A query it cannot read is answered with a list of one error.
      const [error] = Array.isArray(answer.body) ? (answer.body as unknown[]) : [];
      const said = error ? { message: fields(error).title } : answer.body;
      throw refusal(what, { ...answer, body: said });
    }
    if (!Array.isArray(answer.body)) throw new TwitchApiError(`${what}: its answer has no list`);
    const games = answer.body.map(readGame).filter((game) => game !== null);
    if (answer.body.length > 0 && games.length === 0) {
      throw new TwitchApiError(`${what}: its answer has an unknown shape`);
    }
    return games;
  };

  return {
    search: async (name, options = {}) => {
      // A quote would end the text early. None of these help a search, so they are left out.
      const text = name.replace(/[\s\p{Cc}"\\;]+/gu, ' ').trim();
      if (text === '') return [];
      return query(`search "${text}"; ${FIELDS} limit ${SEARCH_LIMIT};`, options);
    },
    game: async (id, options = {}) => {
      if (!Number.isSafeInteger(id) || id <= 0) throw new TypeError('not an IGDB ID');
      return (await query(`${FIELDS} where id = ${id};`, options))[0] ?? null;
    },
  };
}
