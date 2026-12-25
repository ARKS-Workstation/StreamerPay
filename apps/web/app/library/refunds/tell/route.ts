import { tellRoute } from '../../../../lib/refunds';

/** POST `{ order, path, message, details }`: tells a person what is wrong (plan 6.6). */
export const POST = tellRoute();
