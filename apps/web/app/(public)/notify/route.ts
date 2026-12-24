import { notifyRoutes } from '../../../lib/notify';

/** POST: a sign-up from a game's notify-me form (plan 9.5). */
export function POST(request: Request): Promise<Response> {
  return notifyRoutes().signUp(request);
}
