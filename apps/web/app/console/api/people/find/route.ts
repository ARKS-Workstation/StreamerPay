import { peopleRoutes } from '../../../../../lib/people';

/** Finds people by an address, a name, a handle, a code or a channel; founders only (plan 14.2). */
export async function POST(request: Request): Promise<Response> {
  return peopleRoutes().find(request);
}
