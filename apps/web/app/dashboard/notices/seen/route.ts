import { noticesSeenRoute } from '../../../../lib/notices';

/** POST `{ newest, read }`: the signed-in creator's dashboard showed them our notices. */
export const POST = noticesSeenRoute();
