import { activateRoutes } from '../../../lib/activate';

/** POST `{ activation }`: approves a device (plan 8.2). */
export function POST(request: Request): Promise<Response> {
  return activateRoutes().approve(request);
}
