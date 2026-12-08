import { consoleRoutes } from '../../../../lib/console';

/** Every kill switch and the status banner; owners only. */
export function GET(request: Request): Promise<Response> {
  return consoleRoutes().switches(request);
}
