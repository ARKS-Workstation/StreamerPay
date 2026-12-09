import { leadImportRoutes } from '../../../../../lib/lead-import';

/** Imports the new leads of an uploaded CSV; founders only, audited (plan 11.1). */
export async function POST(request: Request): Promise<Response> {
  return leadImportRoutes().import(request);
}
