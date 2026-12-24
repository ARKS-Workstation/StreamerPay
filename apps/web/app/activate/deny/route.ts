import { activateRoutes } from '../../../lib/activate';

/** POST `{ activation }`: turns a device down (plan 8.2). */
export function POST(request: Request): Promise<Response> {
  return activateRoutes().deny(request);
}
