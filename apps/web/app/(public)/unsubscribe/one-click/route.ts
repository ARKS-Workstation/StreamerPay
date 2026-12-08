import { unsubscribeRoutes } from '../../../../lib/unsubscribe';

/** POST: one-click unsubscribe from the mail provider (RFC 8058). */
export function POST(request: Request): Promise<Response> {
  return unsubscribeRoutes().oneClick(request);
}

/** GET: the page with the button; a GET never unsubscribes. */
export function GET(request: Request): Response {
  return unsubscribeRoutes().oneClickGet(request);
}
