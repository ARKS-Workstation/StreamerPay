import { moneySeenRoute } from '../../../../lib/seen-money';

/** POST `{ clearedCents, … }`: what the signed-in creator's dashboard showed them of their money. */
export const POST = moneySeenRoute();
