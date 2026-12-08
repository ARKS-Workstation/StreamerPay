import { consoleRoutes } from '../../../../lib/console';

/** Signs out. */
export function POST(request: Request): Promise<Response> {
  return consoleRoutes().signOut(request);
}
