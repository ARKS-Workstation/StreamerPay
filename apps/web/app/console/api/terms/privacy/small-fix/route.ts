import { accountNewsRoutes } from '../../../../../../lib/account-news';

/** Writes down that the new Privacy Policy is a small fix, of which nobody hears; founders only. */
export async function POST(request: Request): Promise<Response> {
  return accountNewsRoutes().smallFix(request);
}
