import { releaseRoutes } from '../../../../../lib/releases';

/** Ends the signed-in owner's release token; audited. */
export function POST(request: Request): Promise<Response> {
  return releaseRoutes().endToken(request);
}
