import { newAddressRoutes } from '../../../../../lib/new-address';

/** POST `{ email }`: sends the link that confirms a creator's new address there. */
export const POST = newAddressRoutes().ask;
