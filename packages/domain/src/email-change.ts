import { NEW_ADDRESS_PATH } from './dashboard-paths';
import { messageLink } from './message-link';

/**
 * The link that proves a creator's new address (Creator Terms 26.6), on the page where they gave it.
 * The address itself stands in the email's record, so the link shows it to nobody.
 */
export const {
  token: emailChangeToken,
  url: emailChangeUrl,
  read: readEmailChangeToken,
} = messageLink('email-change:v1', NEW_ADDRESS_PATH);
