import { pageTakedownRoutes } from '../../../../../lib/page-takedowns';

/** Puts back what was taken down of a creator's page; founders only, audited. */
export function POST(request: Request): Promise<Response> {
  return pageTakedownRoutes().putBack(request);
}
