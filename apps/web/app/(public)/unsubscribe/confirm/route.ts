import { unsubscribeRoutes } from '../../../../lib/unsubscribe';

/** POST `t`: the unsubscribe page's button (design 7.3). */
export function POST(request: Request): Promise<Response> {
  return unsubscribeRoutes().confirm(request);
}
