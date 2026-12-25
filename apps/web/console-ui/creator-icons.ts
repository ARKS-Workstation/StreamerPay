import type { CreatorStanding } from '@sp/db';
import type { StatusTone } from '@sp/ui/components';
import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleSlash,
  CircleX,
  Clock,
  type LucideIcon,
} from 'lucide-react';

/** Where an account stands, never told by colour alone. */
export const STANDING_ICON: Readonly<Record<CreatorStanding, LucideIcon>> = {
  open: CircleCheck,
  joining: CircleDashed,
  suspended: CircleSlash,
  closed: CircleX,
};

/** What a case asks of us: its words say which one it is. */
export const CASE_ICON: Readonly<Record<StatusTone, LucideIcon>> = {
  success: CircleCheck,
  info: Clock,
  warning: CircleDot,
  danger: CircleAlert,
  neutral: CircleX,
};
