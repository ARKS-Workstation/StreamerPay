import { findCreatorsRoute } from '../../../../../lib/creators';

/** Finds creators by a page, a code, a channel or an address; founders only (plan 14.2). */
export async function POST(request: Request): Promise<Response> {
  return findCreatorsRoute()(request);
}
