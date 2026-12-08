import { consoleRoutes } from '../../../../../lib/console';

/** Options to register a passkey: through an invite or recovery link, or a second one. */
export function POST(request: Request): Promise<Response> {
  return consoleRoutes().registrationOptions(request);
}
