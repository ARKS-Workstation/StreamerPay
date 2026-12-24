import { signOutRoute } from '../../lib/sign-out';

/** POST `returnTo`, `everywhere`: signs out, here or on every device. */
export const POST = signOutRoute();
