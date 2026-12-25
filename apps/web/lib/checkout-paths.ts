import { checkoutPath } from '@sp/domain';

/** The addresses of a game's checkout (plan 6.1, design 7.3), all below the checkout's own. */

/** Where the summary is posted. */
export const payPath = (slug: string): string => `${checkoutPath(slug)}/pay`;
/** Our page that leads on to Stripe's. */
export const toPaymentPath = (slug: string): string => `${checkoutPath(slug)}/go`;
/** Where Stripe sends a buyer who has paid. */
export const thankYouPath = (slug: string): string => `${checkoutPath(slug)}/thank-you`;
