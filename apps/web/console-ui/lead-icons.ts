import type { LeadRow } from '@sp/db';
import {
  CircleAlert,
  CircleDashed,
  CirclePause,
  CircleSlash,
  CircleX,
  MailCheck,
  Send,
  UserCheck,
  type LucideIcon,
} from 'lucide-react';

/** Each lead status's icon: a status is never told by colour alone. */
export const LEAD_STATUS_ICON: Readonly<Record<LeadRow['status'], LucideIcon>> = {
  imported: CircleDashed,
  in_sequence: Send,
  engaged: MailCheck,
  signed_up: UserCheck,
  unsubscribed: CirclePause,
  bounced: CircleX,
  complained: CircleAlert,
  not_a_streamer: CircleSlash,
};
