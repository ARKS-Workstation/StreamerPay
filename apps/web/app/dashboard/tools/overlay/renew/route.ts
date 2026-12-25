import { overlayRoutes } from '../../../../../lib/overlay';

/** POST: gives the signed-in creator's stream overlay a new address and ends the old one. */
export const POST = overlayRoutes().renew;
