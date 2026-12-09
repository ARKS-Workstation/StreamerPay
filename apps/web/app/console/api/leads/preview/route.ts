import { leadImportRoutes } from '../../../../../lib/lead-import';

/** Reads an uploaded lead CSV and sorts every row; founders only, writes nothing (plan 11.1). */
export async function POST(request: Request): Promise<Response> {
  return leadImportRoutes().preview(request);
}
