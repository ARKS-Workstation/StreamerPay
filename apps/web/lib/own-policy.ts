import {
  ACCOUNT_PATH,
  ACTIVATE_PATH,
  checkoutSlugOf,
  creatorHandleOf,
  gameSlugOf,
  LIBRARY_PATH,
} from '@sp/domain';

import { isThankYou } from './checkout-paths';
import { ASK_PATH, CONTACT_PATH } from './paths';

/**
 * Whether an address of ours is a page that may load something from elsewhere: the bot check of its
 * form, a trailer, a player. Only the policy that the page is itself opened with allows that
 * (proxy.ts, which opens it for no other page), so a link to it is a plain one: the router would
 * show it under the policy of the page before.
 */
export function hasOwnPolicy(href: string): boolean {
  const [path = ''] = href.split(/[?#]/, 1);
  return (
    path === ACCOUNT_PATH ||
    path === ACTIVATE_PATH ||
    path === LIBRARY_PATH ||
    path === ASK_PATH ||
    path === CONTACT_PATH ||
    path.startsWith(`${CONTACT_PATH}/`) ||
    gameSlugOf(path) !== null ||
    creatorHandleOf(path) !== null ||
    checkoutSlugOf(path) !== null ||
    isThankYou(path)
  );
}
