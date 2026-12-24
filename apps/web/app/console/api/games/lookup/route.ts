import { gameRoutes } from '../../../../../lib/games';

/** Looks a game up on IGDB and Twitch by name; founders only (plan 10.1). */
export async function POST(request: Request): Promise<Response> {
  return gameRoutes().lookup(request);
}
