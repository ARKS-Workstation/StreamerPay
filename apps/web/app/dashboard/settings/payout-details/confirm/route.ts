import { payoutDetailsRoutes } from '../../../../../lib/payout-details';

/** POST `t`: makes the new bank details count whose link the signed-in creator opened. */
export const POST = payoutDetailsRoutes().confirm;
