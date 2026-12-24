import { replyImportRoutes } from '../../../../../lib/reply-import';

/** What an uploaded mailbox export holds for our leads; writes nothing. Founders only (plan 11.1). */
export async function POST(request: Request): Promise<Response> {
  return replyImportRoutes().preview(request);
}
