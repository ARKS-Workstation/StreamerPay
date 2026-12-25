import { loadEnvironment, twitchEnvironmentSchema } from '@sp/config';
import {
  checkGameDetection,
  GameDetectionError,
  listGameDetection,
  setGameDetection,
  type GameDetectionProblem,
  type GameDetectionSettings,
} from '@sp/db';
import { isStreamName } from '@sp/domain';
import {
  gameLookup,
  TwitchApiError,
  type CallOptions,
  type GameEntry,
  type GameLookup,
} from '@sp/integrations';
import { z } from 'zod';

import { parse, plainText, webConsoleDeps, withConsole, type ConsoleDeps } from './console';
import { errorResponse } from './http';
import { requestLogger } from './log';

/**
 * The console's games (plan 10.1, 14.2): how a Twitch stream is found to be one of ours. A founder
 * looks a game up on IGDB and Twitch, or types its IDs and the names to look for in titles. What
 * the IDs stand for is shown before anything is saved, since a wrong category would have us store
 * the streams of another game (10.6). Saving takes a reason and is audited (`@sp/db`).
 */

export interface GameDeps extends ConsoleDeps {
  /** IGDB and Twitch's list of games; null where our Twitch application is not set up. */
  lookup: GameLookup | null;
}

/** How long a founder waits for IGDB and Twitch before the page says they did not answer. */
const ANSWER_MS = 8_000;
const REQUEST_MS = 3_500;

function makeLookup(): GameLookup | null {
  const env = loadEnvironment(twitchEnvironmentSchema);
  if (!env.TWITCH_CLIENT_ID || !env.TWITCH_CLIENT_SECRET) return null;
  return gameLookup({
    clientId: env.TWITCH_CLIENT_ID,
    clientSecret: env.TWITCH_CLIENT_SECRET,
    timeoutMs: REQUEST_MS,
    ...(env.TWITCH_ID_ORIGIN ? { idOrigin: env.TWITCH_ID_ORIGIN } : {}),
    ...(env.TWITCH_API_ORIGIN ? { apiOrigin: env.TWITCH_API_ORIGIN } : {}),
    ...(env.IGDB_API_ORIGIN ? { igdbOrigin: env.IGDB_API_ORIGIN } : {}),
  });
}

let lookup: GameLookup | null | undefined;

const webGameDeps = (): GameDeps => {
  if (lookup === undefined) lookup = makeLookup();
  return { ...webConsoleDeps(), lookup };
};

/** A game that IGDB or Twitch has, as the page lists it. */
export interface FoundGame {
  name: string;
  igdbId: number | null;
  /** When it came out, or is to; null when IGDB does not say. */
  year: number | null;
  developers: string[];
  category: { id: string; name: string } | null;
}

/** What the settings come to, before they are saved. */
export interface CheckedGame extends GameDetectionSettings {
  /** What the IDs stand for; null when IGDB and Twitch could not be asked. */
  found: { igdb: { name: string; year: number | null } | null; category: string | null } | null;
}

/** The settings as the founder typed them, a name to a line. */
const typedSettings = z.object({
  igdbId: z.string().max(200),
  twitchCategoryId: z.string().max(200),
  streamNames: z.string().max(5_000),
  lastChapter: z.string().max(200),
});

const MAX_NAMES = 10;
const MAX_NAME_LENGTH = 60;

/** Why the settings cannot be taken as they were typed. */
type TypingProblem = 'igdb_id' | 'category_id' | 'stream_names' | 'last_chapter';

class TypingError extends Error {
  constructor(
    readonly code: TypingProblem,
    message: string,
  ) {
    super(message);
  }
}

function readSettings(typed: z.infer<typeof typedSettings>): GameDetectionSettings {
  const igdbId = typed.igdbId.trim();
  if (!/^(?:[1-9]\d{0,14})?$/.test(igdbId)) {
    throw new TypingError('igdb_id', 'An IGDB ID is a number, like 119133.');
  }
  const twitchCategoryId = typed.twitchCategoryId.trim();
  if (!/^\d{0,20}$/.test(twitchCategoryId)) {
    throw new TypingError('category_id', 'A Twitch category ID is a number, like 1264310518.');
  }
  const lines = typed.streamNames
    .split(/\r?\n/)
    .map((line) => line.replace(/[\s\p{Cc}]+/gu, ' ').trim());
  const streamNames = [...new Set(lines.filter((line) => line !== ''))];
  for (const name of streamNames) {
    if (name.length > MAX_NAME_LENGTH) {
      const start = `${name.slice(0, 30)}…`;
      throw new TypingError(
        'stream_names',
        `“${start}” is over ${MAX_NAME_LENGTH} characters. Put each name on its own line.`,
      );
    }
    if (!isStreamName(name)) {
      throw new TypingError(
        'stream_names',
        `“${name}” is too short to look for. A name needs at least two letters or digits.`,
      );
    }
  }
  if (streamNames.length > MAX_NAMES) {
    throw new TypingError('stream_names', `Give at most ${MAX_NAMES} names.`);
  }
  const lastChapter = typed.lastChapter.trim();
  if (!/^[A-Za-z0-9_.-]{0,64}$/.test(lastChapter)) {
    throw new TypingError(
      'last_chapter',
      'A chapter ID is up to 64 letters, digits, dots, hyphens or underscores, like ch3.',
    );
  }
  return {
    igdbId: igdbId === '' ? null : Number(igdbId),
    twitchCategoryId: twitchCategoryId === '' ? null : twitchCategoryId,
    streamNames,
    lastChapter: lastChapter === '' ? null : lastChapter,
  };
}

const STATUS: Record<GameDetectionProblem, number> = {
  unknown_game: 404,
  igdb_taken: 409,
  category_taken: 409,
  unchanged: 409,
};

const asFound = ({ igdb, category }: GameEntry): FoundGame => ({
  name: igdb?.name ?? category?.name ?? '',
  igdbId: igdb?.id ?? category?.igdbId ?? null,
  year: igdb?.year ?? null,
  developers: igdb?.developers ?? [],
  category: category ? { id: category.id, name: category.name } : null,
});

const json = (body: object) => Response.json(body, { headers: { 'Cache-Control': 'no-store' } });

export function gameRoutes(getDeps: () => GameDeps = webGameDeps) {
  /** Runs `body` for a founder; what is wrong with the settings goes to the page in words. */
  const forFounder = (
    request: Request,
    body: (deps: GameDeps, founderId: string) => Promise<Response>,
  ) =>
    withConsole<object>(async (_request, _context, { founder }) => {
      try {
        return await body(getDeps(), founder.userId);
      } catch (error) {
        if (error instanceof TypingError) {
          return errorResponse(request, 422, error.code, error.message);
        }
        if (error instanceof GameDetectionError) {
          return errorResponse(request, STATUS[error.code], error.code, error.message);
        }
        throw error;
      }
    }, getDeps)(request, {});

  /** What IGDB and Twitch say; null when they do not, within the time a founder waits for it. */
  const ask = async <T>(
    request: Request,
    question: (options: CallOptions) => Promise<T>,
  ): Promise<T | null> => {
    const signal = AbortSignal.timeout(ANSWER_MS);
    try {
      return await question({ signal });
    } catch (error) {
      if (!(error instanceof TwitchApiError || signal.aborted)) throw error;
      requestLogger(request.headers).warn(
        { err: error, event: 'console.games.lookup' },
        'IGDB or Twitch did not answer',
      );
      return null;
    }
  };

  return {
    /** POST `{ name }`: the games that IGDB and Twitch have under a name, the closest first. */
    lookup: (request: Request) =>
      forFounder(request, async ({ lookup }) => {
        const body = await parse(request, z.object({ name: plainText(100) }));
        if (!body.ok) return body.response;
        if (!lookup) {
          return errorResponse(
            request,
            503,
            'not_set_up',
            'Looking a game up needs our Twitch application, which isn’t set up here. Type the IDs instead.',
          );
        }
        const games = await ask(request, (options) => lookup.byName(body.value.name, options));
        if (!games) {
          return errorResponse(
            request,
            503,
            'no_answer',
            'IGDB or Twitch didn’t answer. Try again in a minute, or type the IDs.',
          );
        }
        return json({ games: games.map(asFound) });
      }),

    /**
     * POST the settings as typed: what they come to, and what their IDs stand for. An ID that
     * nobody has is refused; when IGDB and Twitch cannot be asked, `found` is null.
     */
    check: (request: Request, slug: string) =>
      forFounder(request, async ({ sql, lookup }) => {
        const body = await parse(request, typedSettings);
        if (!body.ok) return body.response;
        const settings = readSettings(body.value);
        checkGameDetection(await listGameDetection(sql), slug, settings);
        const { igdbId, twitchCategoryId } = settings;
        const entry = lookup && (await ask(request, (options) => lookup.byIds(settings, options)));
        if (!entry) return json({ ...settings, found: null } satisfies CheckedGame);
        if (igdbId !== null && !entry.igdb) {
          return errorResponse(request, 422, 'igdb_unknown', 'IGDB has no game with this ID.');
        }
        if (twitchCategoryId !== null && !entry.category) {
          const message = 'Twitch has no category with this ID.';
          return errorResponse(request, 422, 'category_unknown', message);
        }
        const igdb = entry.igdb && { name: entry.igdb.name, year: entry.igdb.year };
        const found = { igdb, category: entry.category?.name ?? null };
        return json({ ...settings, found } satisfies CheckedGame);
      }),

    /** POST the settings as typed and a `reason`: saves them, for the streams from now on. */
    save: (request: Request, slug: string) =>
      forFounder(request, async ({ sql, clock }, founderId) => {
        const body = await parse(request, typedSettings.extend({ reason: plainText(500) }));
        if (!body.ok) return body.response;
        const settings = readSettings(body.value);
        const now = (clock ?? (() => new Date()))();
        await setGameDetection(sql, slug, settings, { founderId, reason: body.value.reason, now });
        return json(settings);
      }),
  };
}
