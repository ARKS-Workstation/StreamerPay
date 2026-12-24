import { releaseRoutes } from '../../../../lib/releases';

/** The releases of a game on a platform, for `release-cli`; with a release token only. */
export function GET(request: Request): Promise<Response> {
  return releaseRoutes().list(request);
}

/** Registers a signed release (plan 8.4); with a release token only, audited. */
export function POST(request: Request): Promise<Response> {
  return releaseRoutes().register(request);
}
