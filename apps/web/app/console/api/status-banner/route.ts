import { consoleRoutes } from '../../../../lib/console';

/** Shows or hides the site's status banner, with a reason; owners only, audited (plan 3.8). */
export function POST(request: Request): Promise<Response> {
  return consoleRoutes().setStatusBanner(request);
}
