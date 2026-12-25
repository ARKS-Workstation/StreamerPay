import { accountNewsRoutes } from '../../../../../../lib/account-news';

/** Tells everybody who has a game that it moves to another company; founders only. */
export async function POST(request: Request): Promise<Response> {
  return accountNewsRoutes().transfer.announce(request);
}
