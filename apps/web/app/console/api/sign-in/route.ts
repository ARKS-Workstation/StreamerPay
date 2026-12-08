import { consoleRoutes } from '../../../../lib/console';

/** Signs a founder in with a passkey. */
export function POST(request: Request): Promise<Response> {
  return consoleRoutes().signIn(request);
}
