import { activateRoutes } from '../../../lib/activate';

/** POST `{ code }`: what is asking with the code a person typed (plan 8.2). */
export function POST(request: Request): Promise<Response> {
  return activateRoutes().find(request);
}
