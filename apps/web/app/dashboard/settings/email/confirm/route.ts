import { newAddressRoutes } from '../../../../../lib/new-address';

/** POST `t`: gives the signed-in creator the address whose link they opened. */
export const POST = newAddressRoutes().confirm;
