import { peopleRoutes } from '../../../../../lib/people';

/** Lets emails to an address through again; founders only, audited (Privacy Policy 17.5). */
export async function POST(request: Request): Promise<Response> {
  return peopleRoutes().unblock(request);
}
