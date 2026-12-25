import { overlayRoutes } from '../../../../../lib/overlay';

/** POST `{ alertAt?, counterAt?, counter?, calm? }`: changes the signed-in creator's overlay. */
export const POST = overlayRoutes().save;
