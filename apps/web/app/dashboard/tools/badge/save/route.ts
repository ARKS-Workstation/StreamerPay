import { saveBadgeRoute } from '../../../../../lib/badge';

/** POST `{ enabled?, corner?, size?, opacity?, saleFlash? }`: changes the creator's badge. */
export const POST = saveBadgeRoute();
