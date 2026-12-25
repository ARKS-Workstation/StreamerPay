import { confirmRoute } from '../../../../lib/refunds';

/** POST `{ order }`: takes the refund that our rules allow (plan 6.6). */
export const POST = confirmRoute();
