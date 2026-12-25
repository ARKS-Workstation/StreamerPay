import { accountNewsRoutes } from '../../../../../../lib/account-news';

/** Shows the email about a new Privacy Policy as it would go out; founders only. */
export async function POST(request: Request): Promise<Response> {
  return accountNewsRoutes().policy.check(request);
}
