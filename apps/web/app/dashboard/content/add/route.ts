import { ownVideoRoutes } from '../../../../lib/own-videos';

/** POST `{ link, game }`: adds a video of the signed-in creator's that names none of our games. */
export const POST = ownVideoRoutes().add;
