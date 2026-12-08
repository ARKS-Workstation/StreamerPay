import { consoleRoutes } from '../../../../../lib/console';

/** Options to sign in to the console with a passkey. */
export function POST(request: Request): Promise<Response> {
  return consoleRoutes().signInOptions(request);
}
