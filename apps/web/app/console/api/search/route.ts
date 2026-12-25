import { consoleSearchRoute } from '../../../../lib/console-search';

/** What the command palette finds; founders only (design 7.2). */
export async function POST(request: Request): Promise<Response> {
  return consoleSearchRoute()(request);
}
