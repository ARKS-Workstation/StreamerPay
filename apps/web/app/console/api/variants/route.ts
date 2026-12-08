import { variantRoutes } from '../../../../lib/variants';

/** Saves a draft's wording, or a rewrite as a new draft; owners only, audited (plan 11.6). */
export function POST(request: Request): Promise<Response> {
  return variantRoutes().saveDraft(request);
}
