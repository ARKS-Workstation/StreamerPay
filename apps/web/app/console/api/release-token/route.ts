import { releaseRoutes } from '../../../../lib/releases';

/** A release token for `release-cli` (plan 8.4); owners only, with a reason, audited. */
export function POST(request: Request): Promise<Response> {
  return releaseRoutes().makeToken(request);
}
