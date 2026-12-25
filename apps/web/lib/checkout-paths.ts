import { checkoutPath } from '@sp/domain';

/** The addresses of a game's checkout (plan 6.1, design 7.3), all below the checkout's own. */

/** Where the summary is posted. */
export const payPath = (slug: string): string => `${checkoutPath(slug)}/pay`;
