import { findLeadsRoute } from '../../../../../lib/leads';

/** Finds leads by an address, a name or a channel; founders only (plan 14.2). */
export async function POST(request: Request): Promise<Response> {
  return findLeadsRoute()(request);
}
