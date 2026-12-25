import { founderShortcutsRoute } from '../../../../../lib/founder-settings';

/** The founder's own choice about single-key shortcuts (design 8.2). */
export async function POST(request: Request): Promise<Response> {
  return founderShortcutsRoute()(request);
}
