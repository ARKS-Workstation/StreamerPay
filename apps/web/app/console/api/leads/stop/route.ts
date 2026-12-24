import { stopEmailsRoute } from '../../../../../lib/stop-emails';

/** Stops emails to an address for somebody who asked; founders only, audited (plan 3.7, 11.1). */
export async function POST(request: Request): Promise<Response> {
  return stopEmailsRoute()(request);
}
