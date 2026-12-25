import { payoutDetailsRoutes } from '../../../../../lib/payout-details';

/** POST `{ name, country, bank }`: takes the bank account that a creator is paid to. */
export const POST = payoutDetailsRoutes().save;
