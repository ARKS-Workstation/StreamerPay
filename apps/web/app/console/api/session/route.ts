import { consoleRoutes } from '../../../../lib/console';

/** The signed-in founder; 401 without a passkey session. */
export function GET(request: Request): Promise<Response> {
  return consoleRoutes().session(request);
}
