import { accountNewsRoutes } from '../../../../../../lib/account-news';

/** Announces a new Privacy Policy to everybody with an account; founders only. */
export async function POST(request: Request): Promise<Response> {
  return accountNewsRoutes().policy.announce(request);
}
