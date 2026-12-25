import { askRoute } from '../../../lib/refunds';

/** POST `{ order }`: asks for a refund, and gets the answer of our rules (plan 6.6). */
export const POST = askRoute();
