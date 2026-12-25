import { accountNewsRoutes } from '../../../../../../lib/account-news';

/** Shows the email about a game that moves to another company; founders only. */
export async function POST(request: Request): Promise<Response> {
  return accountNewsRoutes().transfer.check(request);
}
