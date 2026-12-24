import { replyImportRoutes } from '../../../../../../lib/reply-import';

/** Imports the channel links and requests to stop from old replies; founders only, audited. */
export async function POST(request: Request): Promise<Response> {
  return replyImportRoutes().import(request);
}
