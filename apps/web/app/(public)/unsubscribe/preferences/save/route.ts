import { unsubscribeRoutes } from '../../../../../lib/unsubscribe';

/** POST `t` and the switches that are on: the preferences page's "Save" (design 7.3). */
export function POST(request: Request): Promise<Response> {
  return unsubscribeRoutes().savePreferences(request);
}
