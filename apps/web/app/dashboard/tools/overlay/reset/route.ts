import { overlayRoutes } from '../../../../../lib/overlay';

/** POST: the signed-in creator's "this stream" counter starts at 0 again. */
export const POST = overlayRoutes().reset;
