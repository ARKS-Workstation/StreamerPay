import { activateRoutes } from '../../../lib/activate';

/** POST `{ device }`: removes one of the person's devices, to make room (P11). */
export function POST(request: Request): Promise<Response> {
  return activateRoutes().remove(request);
}
