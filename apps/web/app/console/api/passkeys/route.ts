import { consoleRoutes } from '../../../../lib/console';

/** Registers a passkey; through a link this also signs the founder in. */
export function POST(request: Request): Promise<Response> {
  return consoleRoutes().register(request);
}
