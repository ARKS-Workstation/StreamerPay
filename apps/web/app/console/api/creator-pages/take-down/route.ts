import { pageTakedownRoutes } from '../../../../../lib/page-takedowns';

/** Takes a creator's page, its picture or a video on it down; founders only, audited. */
export function POST(request: Request): Promise<Response> {
  return pageTakedownRoutes().takeDown(request);
}
