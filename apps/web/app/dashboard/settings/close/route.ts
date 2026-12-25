import { closeAccountRoute } from '../../../../lib/own-data';

/** POST `{ close }`: closes the signed-in creator's account, or only its creator side. */
export const POST = closeAccountRoute();
